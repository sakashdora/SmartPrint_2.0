import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { boot, pdf } from './helpers/edu.js';
import { adminDashboard } from '../public/dashboards.js';
import { createBridgeHandler, isTrustedOrigin } from '../connector/local-bridge.js';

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
  // Simulate T+2 business days elapsed
  await db.query("UPDATE orders SET completed_at=$1 WHERE id=$2", [new Date(Date.now() - 5 * 86_400_000).toISOString(), ord.body.id]);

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

test('Connector bridge trusts deployed Render origins, allows localhost fallback, and CSP permits both', async t => {
  assert.equal(isTrustedOrigin('https://printflow.onrender.com'), true);
  assert.equal(isTrustedOrigin('https://printflow-v2.onrender.com'), true);
  assert.equal(isTrustedOrigin('https://smartprint.onrender.com'), false);
  assert.equal(isTrustedOrigin('http://localhost:3000'), true);
  assert.equal(isTrustedOrigin('https://evil.example.com'), false);

  const { db } = await boot(t);
  void db;
  const srv = await import('../server/index.js').then(async ({ createApp }) => {
    const svc = await createApp({ database: await import('../server/db.js').then(m => m.openDatabase({ url: null, path: ':memory:' })) });
    const s = svc.app.listen(0, '127.0.0.1');
    await new Promise(r => s.once('listening', r));
    t.after(async () => { await new Promise(r => s.close(r)); await svc.close(); });
    return `http://127.0.0.1:${s.address().port}`;
  });
  const res = await fetch(`${srv}/api/health`);
  const csp = res.headers.get('content-security-policy') || '';
  assert.match(csp, /http:\/\/127\.0\.0\.1:17650/);
  assert.match(csp, /http:\/\/localhost:17650/);

  // Simulate fallback when 127.0.0.1 is blocked or targetAddressSpace rejects and http://localhost:17650 succeeds
  const { renderPrinterConnectPage } = await import('../public/printer-connect.js');
  const { stopUpdates } = await import('../public/live.js');
  const prev = { fetch: globalThis.fetch, document: globalThis.document, location: globalThis.location };
  t.after(() => { stopUpdates(); Object.assign(globalThis, prev); });

  const calls = [];
  globalThis.location = { origin: 'https://printflow.onrender.com' };
  globalThis.document = { querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, hidden: false, activeElement: null };
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), addr: init.targetAddressSpace ?? null });
    if (String(url).startsWith('http://127.0.0.1:17650')) throw new TypeError('Failed to fetch');
    return Response.json({ app: 'printflow-connector', connectorId: 'fallback-c1', linked: false, printers: [{ name: 'USB Printer', isWired: true }] });
  };

  let html = '';
  const api = async path => path === '/api/owner/devices' ? [] : path === '/api/owner/printers/scan' ? [] : { shop: { id: 's1', name: 'Shop' }, connectors: [] };
  await renderPrinterConnectPage({ api, workspace: h => { html = h; }, escape: v => String(v ?? ''), notify: () => {} });
  assert.ok(calls.some(c => c.url.startsWith('http://localhost:17650')), 'connectorCall falls back to http://localhost:17650');
  assert.match(html, /USB Printer/);
});

test('1-click Connector ZIP download pre-configures origin, and auto-updater verifies checksums atomically', async t => {
  const { mkdtempSync, readFileSync: rf, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { inflateRawSync } = await import('node:zlib');
  const { applyConnectorBundle, computeBundleHash } = await import('../connector/updater.js');
  const { CONNECTOR_VERSION, CONNECTOR_BUNDLE_HASH, CONNECTOR_FILES } = await import('../server/connector-bundle.js');

  const { base, call } = await boot(t);
  const owner = (await call('/api/auth/login', { method: 'POST', body: { email: 'owner@smartprint.local', password: 'SmartPrintDemo!2026' } })).cookie;

  // Unauthenticated download is blocked
  const anon = await fetch(`${base}/api/owner/connector/download`);
  assert.equal(anon.status, 401);

  // Authenticated owner downloads pre-configured ZIP with X-Forwarded-Host origin
  const dl = await fetch(`${base}/api/owner/connector/download`, {
    headers: {
      Cookie: owner,
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-Host': 'custom-shop.onrender.com'
    }
  });
  assert.equal(dl.status, 200);
  assert.equal(dl.headers.get('content-type'), 'application/zip');
  assert.match(dl.headers.get('content-disposition') || '', /PrintFlow-Connector\.zip/);
  const zipBuf = Buffer.from(await dl.arrayBuffer());
  assert.equal(zipBuf.readUInt32LE(0), 0x04034b50, 'Valid ZIP local file header signature');

  // Parse local ZIP entries and decompress .env + package.json to verify validity
  const extracted = new Map();
  let off = 0;
  while (off + 30 <= zipBuf.length && zipBuf.readUInt32LE(off) === 0x04034b50) {
    const compSize = zipBuf.readUInt32LE(off + 18);
    const nameLen = zipBuf.readUInt16LE(off + 26);
    const extraLen = zipBuf.readUInt16LE(off + 28);
    const name = zipBuf.subarray(off + 30, off + 30 + nameLen).toString('utf8');
    const compData = zipBuf.subarray(off + 30 + nameLen + extraLen, off + 30 + nameLen + extraLen + compSize);
    extracted.set(name, inflateRawSync(compData).toString('utf8'));
    off += 30 + nameLen + extraLen + compSize;
  }
  assert.ok(extracted.has('package.json'));
  assert.equal(JSON.parse(extracted.get('package.json')).name, 'printflow-connector');
  assert.equal(JSON.parse(extracted.get('package.json')).type, 'module');
  assert.match(extracted.get('.env') || '', /PRINTFLOW_BRIDGE_PORT=17650/);
  assert.match(extracted.get('.env') || '', /PRINTFLOW_URL=https:\/\/custom-shop\.onrender\.com/);
  assert.match(extracted.get('.env') || '', /PRINTFLOW_TRUSTED_ORIGINS=https:\/\/custom-shop\.onrender\.com/);
  assert.match(extracted.get('.env') || '', /PRINTFLOW_PAIRING_TOKEN=/);
  for (const rel of CONNECTOR_FILES) assert.ok(extracted.has(rel), `ZIP contains ${rel}`);

  // Device heartbeat exposes bundleHash & bundle endpoint returns verifiable bundle
  const dev = await call('/api/owner/printers/autoconnect', { method: 'POST', cookie: owner, body: { name: 'Updater Printer' } });
  const beat = await call('/api/device/heartbeat', { method: 'POST', bearer: dev.body.token });
  assert.equal(beat.status, 200);
  assert.equal(beat.body.latestConnectorVersion, CONNECTOR_VERSION);
  assert.equal(beat.body.connectorBundleHash, CONNECTOR_BUNDLE_HASH);

  assert.equal((await call('/api/device/connector/bundle')).status, 401);
  const bundleRes = await call('/api/device/connector/bundle', { bearer: dev.body.token });
  assert.equal(bundleRes.status, 200);
  assert.equal(bundleRes.body.bundleHash, CONNECTOR_BUNDLE_HASH);

  // Apply bundle into isolated temp directory and verify hashes & tampering rejection
  const sandboxDir = mkdtempSync(join(tmpdir(), 'sp-conn-upd-'));
  const applied = await applyConnectorBundle(bundleRes.body, { appRoot: sandboxDir });
  assert.equal(applied.changed, CONNECTOR_FILES.length);
  assert.equal(computeBundleHash(sandboxDir), CONNECTOR_BUNDLE_HASH);
  assert.ok(existsSync(join(sandboxDir, 'connector/index.js')));
  assert.match(rf(join(sandboxDir, 'connector/index.js'), 'utf8'), /createAutoUpdater/);

  // Re-applying identical bundle makes 0 file writes
  const second = await applyConnectorBundle(bundleRes.body, { appRoot: sandboxDir });
  assert.equal(second.changed, 0);

  // Tampered checksum or path traversal must reject cleanly
  await assert.rejects(
    applyConnectorBundle({
      ...bundleRes.body,
      files: bundleRes.body.files.map((f, i) => i === 0 ? { ...f, content: '// tampered' } : f)
    }, { appRoot: sandboxDir }),
    /Checksum mismatch/
  );
  await assert.rejects(
    applyConnectorBundle({
      ...bundleRes.body,
      files: bundleRes.body.files.map((f, i) => i === 0 ? { ...f, path: '../evil.js' } : f)
    }, { appRoot: sandboxDir }),
    /Unexpected file/
  );
});

test('Cloud-Relay zero-loopback auto-pairing, 6-digit link code, remote commands, and UI control without localhost', async t => {
  const { inflateRawSync } = await import('node:zlib');
  const { base, call } = await boot(t);
  const owner = (await call('/api/auth/login', { method: 'POST', body: { email: 'owner@smartprint.local', password: 'SmartPrintDemo!2026' } })).cookie;

  // 1. Download ZIP and extract baked SMARTPRINT_PAIRING_TOKEN from .env
  const dl = await fetch(`${base}/api/owner/connector/download`, {
    headers: { Cookie: owner, 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'shop.smartprint.test' }
  });
  assert.equal(dl.status, 200);
  const zipBuf = Buffer.from(await dl.arrayBuffer());
  let envContent = '';
  let off = 0;
  while (off + 30 <= zipBuf.length && zipBuf.readUInt32LE(off) === 0x04034b50) {
    const compSize = zipBuf.readUInt32LE(off + 18);
    const nameLen = zipBuf.readUInt16LE(off + 26);
    const extraLen = zipBuf.readUInt16LE(off + 28);
    const name = zipBuf.subarray(off + 30, off + 30 + nameLen).toString('utf8');
    const compData = zipBuf.subarray(off + 30 + nameLen + extraLen, off + 30 + nameLen + extraLen + compSize);
    if (name === '.env') envContent = inflateRawSync(compData).toString('utf8');
    off += 30 + nameLen + extraLen + compSize;
  }
  const tokMatch = envContent.match(/SMARTPRINT_PAIRING_TOKEN=([A-Za-z0-9_-]+)/);
  assert.ok(tokMatch, 'Downloaded .env includes baked pairing token');
  const bakedToken = tokMatch[1];

  // 2. Connector registers over outbound HTTPS using baked token
  const reg = await call('/api/connector/register', {
    method: 'POST',
    body: { pairingToken: bakedToken, connectorId: 'relay-pc-1', machineId: 'm-r1', machineName: 'COUNTER-RELAY', version: '3.2.0' }
  });
  assert.equal(reg.status, 200);
  assert.ok(reg.body.connectorToken);
  const connToken = reg.body.connectorToken;

  // Single-use pairing token cannot be replayed
  assert.equal((await call('/api/connector/register', {
    method: 'POST',
    body: { pairingToken: bakedToken, connectorId: 'relay-pc-x' }
  })).status, 400);

  // Also verify 6-digit Link Code registration
  const ptRes = await call('/api/owner/connectors/pairing-token', { method: 'POST', cookie: owner });
  assert.equal(ptRes.status, 200);
  assert.match(ptRes.body.linkCode, /^\d{6}$/);
  const reg2 = await call('/api/connector/register', {
    method: 'POST',
    body: { linkCode: ptRes.body.linkCode, connectorId: 'relay-pc-2', machineId: 'm-r2', machineName: 'COUNTER-CODE', version: '3.2.0' }
  });
  assert.equal(reg2.status, 200);
  assert.ok(reg2.body.connectorToken);

  // 3. Connector pushes scanned printers and drivers via Cloud-Relay heartbeat
  const beat = await call('/api/connector/heartbeat', {
    method: 'POST', bearer: connToken,
    body: {
      machineName: 'COUNTER-RELAY',
      version: '3.2.0',
      drivers: [{ name: 'Epson L3250 Series', manufacturer: 'Epson' }],
      printers: [{ name: 'Epson L3250 USB', portName: 'USB001', driverName: 'Epson L3250 Series', isWired: true, color: true, duplex: false, windowsState: 'ready', windowsBlocking: false }]
    }
  });
  assert.equal(beat.status, 200);
  assert.deepEqual(beat.body.commands, []);

  // 4. Owner queues a remote command and connector claims + completes it
  const cmdCreate = await call('/api/owner/connectors/relay-pc-1/command', {
    method: 'POST', cookie: owner, body: { type: 'scan', payload: { fresh: true } }
  });
  assert.equal(cmdCreate.status, 201);
  const cmdId = cmdCreate.body.id;

  const beatWithCmd = await call('/api/connector/heartbeat', { method: 'POST', bearer: connToken, body: {} });
  assert.equal(beatWithCmd.body.commands.length, 1);
  assert.equal(beatWithCmd.body.commands[0].id, cmdId);

  const comp = await call(`/api/connector/commands/${cmdId}/complete`, {
    method: 'POST', bearer: connToken,
    body: { ok: true, result: { printers: [{ name: 'Epson L3250 USB', portName: 'USB001', isWired: true, color: true, duplex: false }] } }
  });
  assert.equal(comp.status, 200);

  const cmdCheck = await call(`/api/owner/connector-commands/${cmdId}`, { cookie: owner });
  assert.equal(cmdCheck.status, 200);
  assert.equal(cmdCheck.body.state, 'done');

  // 5. UI renders & works via Cloud Relay even when BOTH 127.0.0.1 & localhost loopback fail completely
  const { renderPrinterConnectPage } = await import('../public/printer-connect.js');
  const { stopUpdates } = await import('../public/live.js');
  const origFetch = globalThis.fetch, origDoc = globalThis.document, origLoc = globalThis.location;
  t.after(() => { stopUpdates(); globalThis.fetch = origFetch; globalThis.document = origDoc; globalThis.location = origLoc; });

  globalThis.location = { origin: base };
  globalThis.document = { querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, hidden: false, activeElement: null };
  globalThis.fetch = (url, init = {}) => {
    const s = String(url);
    if (s.includes(':17650') || s.includes(':17651')) return Promise.reject(new TypeError('Loopback blocked'));
    return origFetch(url, init);
  };
  let html = '';
  const api = async (path, opts = {}) => {
    const res = await origFetch(base + path, {
      method: opts.method || 'GET',
      headers: { Cookie: owner, ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
      ...(opts.body ? { body: JSON.stringify(opts.body) } : {})
    });
    return res.json();
  };
  await renderPrinterConnectPage({ api, workspace: h => { html = h; }, escape: v => String(v ?? ''), notify: () => {} });
  assert.match(html, /Cloud Relay/i, 'UI operates in Cloud-Relay mode when browser loopback fails');
  assert.match(html, /Epson L3250 USB/, 'Cloud-Relay scanned printer is visible without loopback');
  assert.doesNotMatch(html, /WINDOWS CONNECTOR REQUIRED/, 'No blocking setup error when Cloud Relay is online');
});

test('Installer staging script & printflow:// URI pairing helper validation', async () => {
  const { mkdtempSync, existsSync, readFileSync: rf, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFileSync } = await import('node:child_process');

  const tmpStage = mkdtempSync(join(tmpdir(), 'sp-stage-'));
  const tmpAppData = mkdtempSync(join(tmpdir(), 'sp-appdata-'));
  try {
    execFileSync(process.execPath, ['scripts/build-setup-exe.mjs', '--out', tmpStage], { stdio: 'pipe' });
    assert.ok(existsSync(join(tmpStage, 'package.json')));
    assert.ok(existsSync(join(tmpStage, 'smartprint-link.cmd')));
    assert.ok(existsSync(join(tmpStage, 'connector/tray.ps1')));
    assert.ok(existsSync(join(tmpStage, 'connector/link-uri.mjs')));
    assert.ok(existsSync(join(tmpStage, 'installer/../installer/smartprint-setup.iss')) || existsSync('installer/smartprint-setup.iss'));

    // Invalid URI rejected cleanly
    assert.throws(() => {
      execFileSync(process.execPath, ['connector/link-uri.mjs', 'printflow://pair?url=http://evil.com&token=bad'], {
        env: { ...process.env, LOCALAPPDATA: tmpAppData }, stdio: 'pipe'
      });
    });

    // Valid HTTPS URI writes pair-request.json cleanly
    const goodTok = 'AbCdEfGhIjKlMnOpQrStUvWxYz123456';
    execFileSync(process.execPath, ['connector/link-uri.mjs', `printflow://pair?url=https://printflow-2-0.onrender.com&token=${goodTok}`], {
      env: { ...process.env, LOCALAPPDATA: tmpAppData }, stdio: 'pipe'
    });
    const reqFile = join(tmpAppData, 'PrintFlowConnector', 'pair-request.json');
    assert.ok(existsSync(reqFile));
    const parsed = JSON.parse(rf(reqFile, 'utf8'));
    assert.equal(parsed.url, 'https://printflow-2-0.onrender.com');
    assert.equal(parsed.pairingToken, goodTok);
  } finally {
    rmSync(tmpStage, { recursive: true, force: true });
    rmSync(tmpAppData, { recursive: true, force: true });
  }
});
