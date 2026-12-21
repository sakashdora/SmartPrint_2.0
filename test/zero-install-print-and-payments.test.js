import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import { openDatabase } from '../server/db.js';
import { createApp } from '../server/index.js';
import { applyMigrations } from '../server/migrations.js';

test('zero-install browser print station, real-time Razorpay SSE auto-print, cloud email-to-print, and encrypted bank payouts', async t => {
  const prevEnv = {
    RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID,
    RAZORPAY_KEY_SECRET: process.env.RAZORPAY_KEY_SECRET,
    RAZORPAY_WEBHOOK_SECRET: process.env.RAZORPAY_WEBHOOK_SECRET,
    RAZORPAY_LIVE_ENABLED: process.env.RAZORPAY_LIVE_ENABLED,
    PAYMENT_SETTLEMENT_MODE: process.env.PAYMENT_SETTLEMENT_MODE,
    NODE_ENV: process.env.NODE_ENV
  };
  process.env.RAZORPAY_KEY_ID = 'rzp_test_zero_123';
  process.env.RAZORPAY_KEY_SECRET = 'rzp_test_zero_secret_123';
  process.env.RAZORPAY_WEBHOOK_SECRET = 'rzp_zero_wh_secret_123';
  process.env.RAZORPAY_LIVE_ENABLED = 'false';
  process.env.PAYMENT_SETTLEMENT_MODE = 'single_merchant';
  process.env.NODE_ENV = 'test';

  let orderCounter = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const href = String(url);
    if (href === 'https://api.razorpay.com/v1/orders') {
      orderCounter++;
      const body = JSON.parse(opts.body);
      return new Response(JSON.stringify({
        id: `order_zero_${orderCounter}`,
        amount: body.amount,
        currency: body.currency,
        receipt: body.receipt,
        status: 'created'
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (href.startsWith('https://api.razorpay.com/v1/payments/')) {
      const pid = href.split('/').pop();
      const oid = pid === 'pay_zero_1' ? 'order_zero_1' : 'order_zero_2';
      return new Response(JSON.stringify({
        id: pid,
        order_id: oid,
        amount: 200,
        currency: 'INR',
        status: 'captured',
        amount_refunded: 0
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return realFetch(url, opts);
  };

  const db = await openDatabase({ url: null, path: ':memory:' });
  const service = await createApp({ database: db });
  const server = service.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  let sseAbort = null;
  let reader = null;
  t.after(async () => {
    try { sseAbort?.abort(); } catch {}
    try { await reader?.cancel(); } catch {}
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    await service.close();
  });

  async function call(path, { method = 'GET', body, cookie, token, headers = {} } = {}) {
    const res = await realFetch(base + path, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return {
      status: res.status,
      headers: res.headers,
      cookie: res.headers.get('set-cookie')?.split(';')[0],
      data: res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text()
    };
  }

  // Verify CSP allows Razorpay Checkout frames and connections
  const health = await call('/api/health');
  assert.equal(health.status, 200);
  const csp = health.headers.get('content-security-policy') || '';
  assert.ok(csp.includes('https://checkout.razorpay.com'));
  assert.equal(health.data.razorpay.webhookConfigured, true);

  // Login as shop owner (NO .zip connector or devices registered)
  const ownerLogin = await call('/api/auth/login', {
    method: 'POST',
    body: { email: 'owner@smartprint.local', password: 'SmartPrintDemo!2026' }
  });
  assert.equal(ownerLogin.status, 200);
  const ownerCookie = ownerLogin.cookie;

  // Enable Browser Auto-Print Station with zero connector software
  const stationSave = await call('/api/owner/print-station', {
    method: 'PUT',
    cookie: ownerCookie,
    body: { mode: 'browser', stationColor: true, stationDuplex: true, active: true }
  });
  assert.equal(stationSave.status, 200);
  assert.equal(stationSave.data.browserOnline, true);

  const publicShop = await call('/api/shops/campus-print');
  assert.equal(publicShop.status, 200);
  assert.equal(publicShop.data.onlinePayments, true);
  assert.equal(publicShop.data.colorReady, true);
  assert.equal(publicShop.data.printersReady, 1);

  // Connect SSE stream as owner and watch for real-time payment.confirmed event
  sseAbort = new AbortController();
  const sseRes = await realFetch(base + '/api/owner/notifications/stream', {
    headers: { Cookie: ownerCookie },
    signal: sseAbort.signal
  });
  assert.equal(sseRes.status, 200);
  reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let sseBuffer = '';
  const readUntilEvent = async eventName => {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      if (sseBuffer.includes(eventName)) return sseBuffer;
      const remaining = Math.max(50, deadline - Date.now());
      const next = await Promise.race([
        reader.read(),
        new Promise(resolve => setTimeout(() => resolve({ timeout: true }), remaining))
      ]);
      if (next.timeout || next.done) break;
      sseBuffer += decoder.decode(next.value, { stream: true });
      if (sseBuffer.includes(eventName)) return sseBuffer;
    }
    return sseBuffer;
  };
  await readUntilEvent('event: connected');

  // Create customer PDF upload -> quote -> online order -> Razorpay checkout -> /payment/verify
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText('Zero-install print test');
  const pdfBytes = Buffer.from(await pdf.save());
  const up = await call('/api/uploads', { method: 'POST', body: { slug: 'campus-print', name: 'doc.pdf', size: pdfBytes.length } });
  await call(`/api/uploads/${up.data.id}/chunks/0`, { method: 'PUT', token: up.data.token, body: { data: pdfBytes.toString('base64') } });
  const quote = await call('/api/quotes', { method: 'POST', body: { slug: 'campus-print', files: [{ uploadId: up.data.id, token: up.data.token }], options: { color: 'bw' }, preferServer: true } });
  assert.equal(quote.status, 201);
  const order = await call('/api/orders', { method: 'POST', token: quote.data.token, body: { quoteId: quote.data.id, method: 'online', fileName: 'doc.pdf' } });
  assert.equal(order.status, 201);
  const payInit = await call(`/api/orders/${order.data.id}/payment`, { method: 'POST', token: order.data.token });
  assert.equal(payInit.status, 200);

  const sig = createHmac('sha256', process.env.RAZORPAY_KEY_SECRET).update(`${payInit.data.order_id}|pay_zero_1`).digest('hex');
  const verify = await call(`/api/orders/${order.data.id}/payment/verify`, {
    method: 'POST',
    token: order.data.token,
    body: { razorpay_order_id: payInit.data.order_id, razorpay_payment_id: 'pay_zero_1', razorpay_signature: sig }
  });
  assert.equal(verify.status, 200);
  assert.equal(verify.data.verified, true);

  // SSE stream must receive instant payment.confirmed event with autoPrint: true
  const streamText = await readUntilEvent('payment.confirmed');
  assert.ok(streamText.includes('payment.confirmed'), 'SSE received real-time payment.confirmed');
  assert.ok(streamText.includes(order.data.id));
  await reader.cancel().catch(() => {});
  sseAbort.abort();

  // Atomic browser-claim lock prevents two browser tabs from double-printing
  const claim1 = await call(`/api/owner/orders/${order.data.id}/browser-claim`, { method: 'POST', cookie: ownerCookie });
  assert.equal(claim1.status, 200);
  assert.equal(claim1.data.claimed, true);
  const claim2 = await call(`/api/owner/orders/${order.data.id}/browser-claim`, { method: 'POST', cookie: ownerCookie });
  assert.equal(claim2.status, 409);

  // Confirm physical output completed
  const complete = await call(`/api/owner/orders/${order.data.id}/complete`, {
    method: 'POST',
    cookie: ownerCookie,
    body: { confirmed: true }
  });
  assert.equal(complete.status, 200);

  // Save Shop Bank Account -> verify encrypted at rest & masked to owner
  const saveBank = await call('/api/owner/online-payments/bank', {
    method: 'POST',
    cookie: ownerCookie,
    body: {
      method: 'bank',
      accountHolder: 'Campus Print Studio',
      bankName: 'State Bank of India',
      accountNumber: '123456789012',
      ifsc: 'SBIN0001234'
    }
  });
  assert.equal(saveBank.status, 200);
  assert.equal(saveBank.data.payoutDestination.account_number_last4, '9012');

  const [rawDest] = await db.query("SELECT account_number, account_number_enc, account_number_last4 FROM shop_payout_destinations WHERE shop_id='shop-demo'");
  assert.equal(rawDest.account_number, null, 'Plaintext account number must NOT be stored');
  assert.ok(rawDest.account_number_enc && rawDest.account_number_enc.includes('iv'));
  assert.equal(rawDest.account_number_last4, '9012');

  // Simulate T+2 business days elapsed so order is eligible for payout
  await db.query("UPDATE orders SET completed_at=$1 WHERE id=$2", [new Date(Date.now() - 5 * 86_400_000).toISOString(), order.data.id]);

  // Shop owner requests payout (default 5% platform fee = 10 paise on 200 paise)
  const payoutReqId = randomUUID();
  const reqPayout = await call('/api/owner/payout-requests', {
    method: 'POST',
    cookie: ownerCookie,
    body: {
      requestId: payoutReqId,
      accountId: 'merchant:shop-demo',
      orderIds: [order.data.id],
      expectedGross: 200,
      expectedFee: 10,
      expectedNet: 190
    }
  });
  assert.equal(reqPayout.status, 201);
  assert.equal(reqPayout.data.payoutDestination.account_number, '••••9012');

  // Admin reviews payout -> sees decrypted bank account number, approves with UTR
  const adminLogin = await call('/api/auth/login', {
    method: 'POST',
    body: { email: 'admin@smartprint.local', password: 'SmartPrintDemo!2026' }
  });
  const adminCookie = adminLogin.cookie;
  const adminFinanceList = await call('/api/admin/online-payments', { cookie: adminCookie });
  assert.equal(adminFinanceList.status, 200);
  const demoShopRow = adminFinanceList.data.shops.find(s => s.id === 'shop-demo');
  assert.equal(demoShopRow?.payout_account_last4, '9012', 'Admin shop list exposes masked last4 for encrypted bank account');

  const adminDetailRes = await realFetch(base + `/api/admin/payout-requests/${payoutReqId}`, { headers: { Cookie: adminCookie } });
  assert.equal(adminDetailRes.status, 200);
  assert.equal(adminDetailRes.headers.get('cache-control'), 'no-store');
  const adminDetail = { status: adminDetailRes.status, data: await adminDetailRes.json() };
  assert.equal(adminDetail.data.payoutDestination.account_number, '123456789012');
  assert.equal(adminDetail.data.payoutDestination.ifsc, 'SBIN0001234');
  assert.equal(adminDetail.data.orders[0].gross, 200);
  assert.equal(adminDetail.data.orders[0].fee, 10);
  assert.equal(adminDetail.data.orders[0].net, 190);

  const [bankAudit] = await db.query("SELECT action FROM audit WHERE target=$1 AND action='payout.bank_details_viewed'", [payoutReqId]);
  assert.ok(bankAudit, 'Viewing decrypted bank details is audited');

  // Admin publishes a 5% platform fee rule -> Shop owner sees it reflected on payout-requests
  const feeRuleRes = await call('/api/admin/online-payments/fee-rules', {
    method: 'POST',
    cookie: adminCookie,
    body: { percentageBps: 500, fixedPaise: 0, minPaise: 0 }
  });
  assert.equal(feeRuleRes.status, 201);
  const ownerPayoutsRes = await realFetch(base + '/api/owner/payout-requests', { headers: { Cookie: ownerCookie } });
  assert.equal(ownerPayoutsRes.status, 200);
  assert.equal(ownerPayoutsRes.headers.get('cache-control'), 'no-store');
  const ownerPayouts = await ownerPayoutsRes.json();
  assert.equal(ownerPayouts.activeFeeRule?.percentage_bps, 500);
  assert.equal(ownerPayouts.activeFeeRule?.scope, 'company');

  const approvePayout = await call(`/api/admin/payout-requests/${payoutReqId}/decision`, {
    method: 'POST',
    cookie: adminCookie,
    body: { decision: 'approve', confirmed: true, expectedNet: 190, transferReference: 'UTR9988776655' }
  });
  assert.equal(approvePayout.status, 200);
  assert.equal(approvePayout.data.status, 'settled');
  assert.equal(approvePayout.data.transfer_reference, 'UTR9988776655');

  // Cloud Email-to-Print mode + Razorpay webhook dispatch
  const emailStation = await call('/api/owner/print-station', {
    method: 'PUT',
    cookie: ownerCookie,
    body: { mode: 'email', printerEmail: 'campus-printer@hpeprint.com', stationColor: false, stationDuplex: false }
  });
  assert.equal(emailStation.status, 200);
  assert.equal(emailStation.data.emailReady, true);

  const up2 = await call('/api/uploads', { method: 'POST', body: { slug: 'campus-print', name: 'email-doc.pdf', size: pdfBytes.length } });
  await call(`/api/uploads/${up2.data.id}/chunks/0`, { method: 'PUT', token: up2.data.token, body: { data: pdfBytes.toString('base64') } });
  const q2 = await call('/api/quotes', { method: 'POST', body: { slug: 'campus-print', files: [{ uploadId: up2.data.id, token: up2.data.token }], options: { color: 'bw' }, preferServer: true } });
  const o2 = await call('/api/orders', { method: 'POST', token: q2.data.token, body: { quoteId: q2.data.id, method: 'online', fileName: 'email-doc.pdf', preparePayment: true } });
  assert.equal(o2.status, 201);
  assert.ok(o2.data.payment?.order_id?.startsWith('order_'), 'preparePayment returns Razorpay order in the same roundtrip');
  assert.equal(o2.data.order?.id, o2.data.id);
  const p2 = { data: o2.data.payment };

  const whPayload = JSON.stringify({
    event: 'payment.captured',
    payload: { payment: { entity: { id: 'pay_zero_2', order_id: p2.data.order_id, amount: 200, currency: 'INR', status: 'captured', amount_refunded: 0 } } }
  });
  const whSig = createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(whPayload).digest('hex');
  const whRes = await realFetch(base + '/api/payments/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': whSig, 'x-razorpay-event-id': 'evt_zero_2' },
    body: whPayload
  });
  assert.equal(whRes.status, 200);

  const [emailedOrder] = await db.query('SELECT status FROM orders WHERE id=$1', [o2.data.id]);
  assert.equal(emailedOrder.status, 'awaiting_confirmation');
  const [outboxRow] = await db.query("SELECT to_email, kind FROM email_outbox WHERE kind='print.email' ORDER BY created DESC LIMIT 1");
  assert.equal(outboxRow.to_email, 'campus-printer@hpeprint.com');

  // Unauthenticated access to print-station and browser-claim is rejected
  assert.equal((await call('/api/owner/print-station')).status, 401);
  assert.equal((await call(`/api/owner/orders/${order.data.id}/browser-claim`, { method: 'POST' })).status, 401);
});

test('migration 0031 encrypts legacy plaintext bank account numbers at rest', async t => {
  const db = await openDatabase({ url: null, path: ':memory:' });
  t.after(async () => { await db.close(); });
  await db.migrate();
  await db.query("INSERT INTO users (id, email, password, role) VALUES ('u-mig', 'mig@smartprint.local', 'hash', 'owner')");
  await db.query("INSERT INTO shops (id, owner_id, slug, name, location, status) VALUES ('s-mig', 'u-mig', 's-mig', 'Mig Shop', 'Loc', 'active')");
  await db.query("INSERT INTO shop_payout_destinations (shop_id, method, account_holder, bank_name, account_number, ifsc, updated_at) VALUES ('s-mig', 'bank', 'Holder', 'Bank', '987654321098', 'HDFC0001234', '2026-01-01T00:00:00.000Z')");
  await db.query("DELETE FROM schema_migrations WHERE id='0031_zero_install_print_and_bank_crypto'");
  await applyMigrations(db, { log: () => {} });
  const [row] = await db.query("SELECT account_number, account_number_enc, account_number_last4 FROM shop_payout_destinations WHERE shop_id='s-mig'");
  assert.equal(row.account_number, null);
  assert.ok(row.account_number_enc);
  assert.equal(row.account_number_last4, '1098');
});
