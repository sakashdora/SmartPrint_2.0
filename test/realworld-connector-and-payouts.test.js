import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { boot, pdf } from './helpers/edu.js';
import { adminDashboard } from '../public/dashboards.js';
import { createBridgeHandler } from '../connector/local-bridge.js';

test('Dead PC -> New PC connector switch, stale heartbeat token rotation, and local bridge readiness', async t => {
  const { db, call } = await boot(t);
  const login = await call('/api/auth/login', { method: 'POST', body: { email: 'owner@smartprint.local', password: 'SmartPrintDemo!2026' } });
  assert.equal(login.status, 200);
  const owner = login.cookie;

  const pt1 = (await call('/api/owner/connectors/pairing-token', { method: 'POST', cookie: owner })).body.pairingToken;
  const pair1 = await call('/api/owner/connectors/pair', {
    method: 'POST', cookie: owner,
    body: { connectorId: 'dead-pc-1', machineId: 'm1', machineName: 'OLD-DEAD-PC', version: '3.1.1', pairingToken: pt1 }
  });
  assert.equal(pair1.status, 200);

  const oldPrinter = await call('/api/owner/printers/autoconnect', {
    method: 'POST', cookie: owner,
    body: { name: 'HP LaserJet M1005', color: false, duplex: false, connectorId: 'dead-pc-1', machineName: 'OLD-DEAD-PC', connectorVersion: '3.1.1' }
  });
  assert.equal(oldPrinter.status, 200);
  assert.equal((await call('/api/device/heartbeat', { method: 'POST', bearer: oldPrinter.body.token })).status, 200);

  // Simulate PC-1 dying permanently (heartbeat expired > 180s ago)
  const staleTime = new Date(Date.now() - 600_000).toISOString();
  await db.query('UPDATE devices SET heartbeat=$1 WHERE id=$2', [staleTime, oldPrinter.body.id]);
  await db.query('UPDATE connectors SET last_heartbeat=$1 WHERE id=$2', [staleTime, 'dead-pc-1']);

  // Check legacy/same-connector adoption when stale: autoconnect rotates token immediately even while active=1
  const ptAdopt = (await call('/api/owner/connectors/pairing-token', { method: 'POST', cookie: owner })).body.pairingToken;
  await call('/api/owner/connectors/pair', {
    method: 'POST', cookie: owner,
    body: { connectorId: 'dead-pc-1', machineId: 'm1', machineName: 'OLD-DEAD-PC', version: '3.1.2', pairingToken: ptAdopt }
  });
  const staleAdopt = await call('/api/owner/printers/autoconnect', {
    method: 'POST', cookie: owner,
    body: { name: 'HP LaserJet M1005', connectorId: 'dead-pc-1', machineName: 'OLD-DEAD-PC' }
  });
  assert.equal(staleAdopt.status, 200);
  // Because PC-1 was offline/stale, new token must work immediately and old token must be replaced in DB
  assert.equal((await call('/api/device/heartbeat', { method: 'POST', bearer: staleAdopt.body.token })).status, 200);

  // Now simulate full dead-PC switch to brand new PC-2 with same owner credentials
  const pt2 = (await call('/api/owner/connectors/pairing-token', { method: 'POST', cookie: owner })).body.pairingToken;
  const pair2 = await call('/api/owner/connectors/pair', {
    method: 'POST', cookie: owner,
    body: { connectorId: 'new-pc-2', machineId: 'm2', machineName: 'NEW-COUNTER-PC', version: '3.1.2', pairingToken: pt2 }
  });
  assert.equal(pair2.status, 200);

  const newPrinter = await call('/api/owner/printers/autoconnect', {
    method: 'POST', cookie: owner,
    body: {
      name: 'HP LaserJet M1005',
      connectorId: 'new-pc-2',
      machineName: 'NEW-COUNTER-PC',
      replaceDeviceId: oldPrinter.body.id
    }
  });
  assert.equal(newPrinter.status, 200);
  assert.equal((await call('/api/device/heartbeat', { method: 'POST', bearer: newPrinter.body.token })).status, 200);

  const conns = (await call('/api/owner/connectors', { cookie: owner })).body.connectors;
  assert.equal(conns.find(c => c.id === 'dead-pc-1').status, 'revoked', 'Dead PC connector is retired when its last printer is switched');
  assert.equal(conns.find(c => c.id === 'new-pc-2').status, 'active');

  const devs = (await call('/api/owner/devices', { cookie: owner })).body;
  assert.equal(devs.find(d => d.id === oldPrinter.body.id).active, 0);
  assert.equal(devs.find(d => d.id === newPrinter.body.id).active, 1);

  // Verify local bridge responds immediately to trusted origins
  const handler = createBridgeHandler({
    state: () => ({ base: 'https://smartprint-2-0.onrender.com', connectorId: 'new-pc-2', machineName: 'NEW-COUNTER-PC', linked: false, needsRelink: false, linkedPrinters: [] }),
    printers: async () => []
  });
  let statusCode = 0, headers = {}, raw = '';
  await handler(
    { method: 'GET', url: '/status?printers=0', headers: { origin: 'https://smartprint-2-0.onrender.com' } },
    { writeHead(code, h) { statusCode = code; headers = h; }, end(body) { raw = body; } }
  );
  assert.equal(statusCode, 200);
  assert.equal(headers['Access-Control-Allow-Origin'], 'https://smartprint-2-0.onrender.com');
  assert.equal(JSON.parse(raw).connectorId, 'new-pc-2');
});

test('Admin panel hides printer status UI while preserving API & test contracts', () => {
  const appJs = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.doesNotMatch(appJs, /\[\s*'admin-printers'\s*,/, 'Admin sidebar must not expose admin-printers tab');

  const html = adminDashboard({
    view: 'admin',
    shops: [{ id: 's1', name: 'Campus', status: 'active', email: 'o@x.in', created: new Date().toISOString() }],
    events: [],
    stats: { shops: { total: 1, active: 1, pending: 0, suspended: 0 }, orders: { total: 5, today: 2, completed: 4 }, devices: { online: 1, total: 3 }, transactions: { volume: 5000 } },
    filter: 'all',
    escape: s => String(s ?? ''),
    badge: s => String(s),
    time: s => String(s),
    empty: (t, b) => `${t}${b}`,
    money: n => `₹${(n / 100).toFixed(2)}`
  });
  assert.doesNotMatch(html, /devices online/i, 'Admin dashboard must not show device/printer online status');
});

test('Live Razorpay UPI auto-print, platform fee deduction, shop payout request, and admin UTR transfer in single_merchant mode', async t => {
  const settings = {
    PAYMENT_SETTLEMENT_MODE: 'single_merchant',
    RAZORPAY_KEY_ID: 'rzp_live_1234567890abcdef',
    RAZORPAY_KEY_SECRET: 'live_secret_fixture',
    RAZORPAY_WEBHOOK_SECRET: 'live_webhook_fixture',
    RAZORPAY_LIVE_ENABLED: 'true'
  };
  const saved = Object.fromEntries(Object.keys(settings).map(name => [name, process.env[name]]));
  Object.assign(process.env, settings);
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const { db, call } = await boot(t);
  const admin = (await call('/api/auth/login', { method: 'POST', body: { email: 'admin@smartprint.local', password: 'SmartPrintDemo!2026' } })).cookie;
  const owner = (await call('/api/auth/login', { method: 'POST', body: { email: 'owner@smartprint.local', password: 'SmartPrintDemo!2026' } })).cookie;

  // Connect printer & go online (required in live mode)
  const dev = await call('/api/owner/printers/autoconnect', {
    method: 'POST', cookie: owner,
    body: { name: 'Canon G3010 UPI Printer', color: true, duplex: true, connectorId: 'conn-upi-1', machineName: 'SHOP-MAIN' }
  });
  assert.equal(dev.status, 200);
  const deviceToken = dev.body.token;
  assert.equal((await call('/api/device/heartbeat', { method: 'POST', bearer: deviceToken })).status, 200);

  // Confirm live single_merchant shop exposes onlinePayments=true without Route onboarding
  const shopPublic = (await call('/api/shops/campus-print')).body;
  assert.equal(shopPublic.onlinePayments, true);

  // Admin publishes a platform charge rule in single_merchant mode: 5% (500 bps) + ₹1 (100 paise)
  const feeRule = await call('/api/admin/online-payments/fee-rules', {
    method: 'POST', cookie: admin,
    body: { shopId: 'shop-demo', percentageBps: 500, fixedPaise: 100, minPaise: 0, maxPaise: null }
  });
  assert.equal(feeRule.status, 201);

  // Mock Razorpay Orders & Payments endpoints (UPI capture)
  const createdOrders = new Map();
  const capturedPayments = new Map();
  let rzpSeq = 0;
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    if (!String(url).startsWith('https://api.razorpay.com/')) return nativeFetch(url, options);
    const path = new URL(url).pathname.replace(/\/$/, '');
    if (path === '/v1/orders' && options.method === 'POST') {
      const body = JSON.parse(options.body);
      assert.equal(body.transfers, undefined, 'single_merchant does not create Route transfers at order creation');
      const id = `order_live_${++rzpSeq}`;
      const ord = { id, amount: body.amount, currency: 'INR', receipt: body.receipt };
      createdOrders.set(id, ord);
      capturedPayments.set(`pay_live_${rzpSeq}`, { id: `pay_live_${rzpSeq}`, order_id: id, amount: body.amount, currency: 'INR', status: 'captured', method: 'upi', amount_refunded: 0 });
      return Response.json(ord);
    }
    if (path.startsWith('/v1/payments/')) {
      const pid = path.split('/').pop();
      return Response.json(capturedPayments.get(pid) ?? {}, { status: capturedPayments.has(pid) ? 200 : 404 });
    }
    throw new Error(`Unexpected Razorpay call: ${path}`);
  });

  // Upload 10-page PDF -> ₹100.00 (color @ ₹10/page = 1000 paise * 10 = 10000 paise)
  const bytes = await pdf(10);
  const up = await call('/api/uploads', { method: 'POST', body: { slug: 'campus-print', name: 'thesis.pdf', size: bytes.length } });
  await call(`/api/uploads/${up.body.id}/chunks/0`, { method: 'PUT', bearer: up.body.token, body: { data: bytes.toString('base64') } });
  const quote = await call('/api/quotes', {
    method: 'POST',
    body: { slug: 'campus-print', files: [{ uploadId: up.body.id, token: up.body.token }], options: { color: 'color', duplex: false, copies: 1 } }
  });
  assert.equal(quote.status, 201);
  assert.equal(quote.body.amount, 10000);

  const ord = await call('/api/orders', { method: 'POST', bearer: quote.body.token, body: { quoteId: quote.body.id, method: 'online', fileName: 'thesis.pdf' } });
  assert.equal(ord.status, 201);

  const checkout = await call(`/api/orders/${ord.body.id}/payment`, { method: 'POST', bearer: ord.body.token });
  assert.equal(checkout.status, 200);
  const rzpOrderId = checkout.body.order_id;
  const rzpPaymentId = `pay_live_${rzpSeq}`;
  const signature = createHmac('sha256', settings.RAZORPAY_KEY_SECRET).update(`${rzpOrderId}|${rzpPaymentId}`).digest('hex');

  // Verify UPI payment -> must immediately queue order for auto-print
  const verify = await call(`/api/orders/${ord.body.id}/payment/verify`, {
    method: 'POST', bearer: ord.body.token,
    body: { razorpay_order_id: rzpOrderId, razorpay_payment_id: rzpPaymentId, razorpay_signature: signature }
  });
  assert.equal(verify.status, 200);
  assert.equal(verify.body.verified, true);
  assert.equal(verify.body.status, 'queued');

  // Connector auto-claims & prints WITHOUT any owner intervention
  const claimed = await call('/api/device/claim', { method: 'POST', bearer: deviceToken });
  assert.equal(claimed.status, 200);
  assert.equal(claimed.body.id, ord.body.id);

  // Check ledger & payout availability before print completion: pending = 9400, fee = 600, available = 0
  const balancesBefore = (await call('/api/owner/online-payments/ledger?mode=live', { cookie: owner })).body.balances;
  assert.deepEqual(
    [balancesBefore.captured, balancesBefore.fee, balancesBefore.pending, balancesBefore.available],
    [10000, 600, 9400, 0]
  );
  assert.deepEqual((await call('/api/owner/payout-requests', { cookie: owner })).body.available, []);

  // Complete print job -> becomes available for payout
  for (const event of ['submitted', 'awaiting_confirmation']) {
    assert.equal((await call(`/api/device/jobs/${ord.body.id}/events`, {
      method: 'POST', bearer: deviceToken, headers: { 'x-lease-token': claimed.body.token }, body: { event }
    })).status, 200);
  }
  assert.equal((await call(`/api/owner/orders/${ord.body.id}/complete`, {
    method: 'POST', cookie: owner, body: { confirmed: true }
  })).status, 200);

  const availRes = await call('/api/owner/payout-requests', { cookie: owner });
  assert.equal(availRes.body.available.length, 1);
  const batch = availRes.body.available[0];
  assert.equal(batch.accountId, 'merchant:shop-demo');
  assert.deepEqual([batch.gross, batch.fee, batch.net], [10000, 600, 9400]);

  // Cannot request payout before saving payout destination
  const reqId = randomUUID();
  const blockedReq = await call('/api/owner/payout-requests', {
    method: 'POST', cookie: owner,
    body: { requestId: reqId, accountId: batch.accountId, orderIds: batch.orderIds, expectedGross: 10000, expectedFee: 600, expectedNet: 9400 }
  });
  assert.equal(blockedReq.status, 409);

  // Reject invalid UPI ID, accept valid bank account destination & mask on owner read
  assert.equal((await call('/api/owner/online-payments/bank', {
    method: 'POST', cookie: owner, body: { method: 'upi', upiId: 'bad-upi' }
  })).status, 400);
  assert.equal((await call('/api/owner/online-payments/bank', {
    method: 'POST', cookie: owner,
    body: { method: 'bank', accountHolder: 'Campus Owner', bankName: 'HDFC Bank', accountNumber: '123456789012', ifsc: 'HDFC0001234' }
  })).status, 200);
  const ownerBankView = (await call('/api/owner/online-payments/bank', { cookie: owner })).body;
  assert.equal(ownerBankView.payoutDestination.account_number_last4, '9012');

  // Owner submits payout request
  const submitted = await call('/api/owner/payout-requests', {
    method: 'POST', cookie: owner,
    body: { requestId: reqId, accountId: batch.accountId, orderIds: batch.orderIds, expectedGross: 10000, expectedFee: 600, expectedNet: 9400 }
  });
  assert.equal(submitted.status, 201);
  assert.equal(submitted.body.payoutDestination.account_number, '••••9012');

  // Admin inspects payout request -> receives full account details for bank/UPI transfer
  const adminDetail = (await call(`/api/admin/payout-requests/${reqId}`, { cookie: admin })).body;
  assert.equal(adminDetail.payoutDestination.account_number, '123456789012');
  assert.equal(adminDetail.payoutDestination.ifsc, 'HDFC0001234');
  assert.deepEqual([adminDetail.gross, adminDetail.fee, adminDetail.net], [10000, 600, 9400]);

  // Validation checks on admin settlement decision
  assert.equal((await call(`/api/admin/payout-requests/${reqId}/decision`, {
    method: 'POST', cookie: owner, body: { decision: 'approve', confirmed: true, expectedNet: 9400, transferReference: 'UTR1234' }
  })).status, 403);
  assert.equal((await call(`/api/admin/payout-requests/${reqId}/decision`, {
    method: 'POST', cookie: admin, body: { decision: 'approve', confirmed: true, expectedNet: 9400, transferReference: 'ab' }
  })).status, 400);
  assert.equal((await call(`/api/admin/payout-requests/${reqId}/decision`, {
    method: 'POST', cookie: admin, body: { decision: 'approve', confirmed: true, expectedNet: 9000, transferReference: 'UTR20261207001' }
  })).status, 409);

  // Admin approves & records UTR transfer
  const settled = await call(`/api/admin/payout-requests/${reqId}/decision`, {
    method: 'POST', cookie: admin,
    body: { decision: 'approve', confirmed: true, expectedNet: 9400, transferReference: 'UTR20261207001' }
  });
  assert.equal(settled.status, 200);
  assert.equal(settled.body.status, 'settled');
  assert.equal(settled.body.transfer_reference, 'UTR20261207001');

  const balancesAfter = (await call('/api/owner/online-payments/ledger?mode=live', { cookie: owner })).body.balances;
  assert.deepEqual(
    [balancesAfter.captured, balancesAfter.fee, balancesAfter.reserved, balancesAfter.settled],
    [10000, 600, 0, 9400]
  );

  // Settled manual payout should not appear as an unmatched settlement discrepancy
  const recon = (await call('/api/admin/online-payments/reconciliation?mode=live', { cookie: admin })).body;
  assert.equal(recon.cases.filter(c => c.id === ord.body.id).length, 0);
});
