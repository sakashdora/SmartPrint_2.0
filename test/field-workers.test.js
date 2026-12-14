import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../server/db.js';
import { createApp } from '../server/index.js';
import { permissionsOf, landingFor } from '../server/permissions.js';

test('field_worker permissions and landing route follow matrix', () => {
  assert.equal(landingFor({ role: 'field_worker' }), '#field');
  const perms = permissionsOf({ role: 'field_worker' });
  assert.ok(perms.includes('field.shops.create'));
  assert.ok(perms.includes('field.razorpay.test'));
  assert.equal(perms.includes('registrations.review'), false);
});

test('field worker onboarding, maintenance, test print, Razorpay ₹1 test, and admin progress tracking', async t => {
  const prevEnv = {
    RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID,
    RAZORPAY_KEY_SECRET: process.env.RAZORPAY_KEY_SECRET,
    RAZORPAY_WEBHOOK_SECRET: process.env.RAZORPAY_WEBHOOK_SECRET,
    RAZORPAY_LIVE_ENABLED: process.env.RAZORPAY_LIVE_ENABLED,
    PAYMENT_SETTLEMENT_MODE: process.env.PAYMENT_SETTLEMENT_MODE
  };
  process.env.RAZORPAY_KEY_ID = 'rzp_test_field_123';
  process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret_123456';
  process.env.RAZORPAY_WEBHOOK_SECRET = 'rzp_wh_secret_123456';
  process.env.RAZORPAY_LIVE_ENABLED = 'false';
  process.env.PAYMENT_SETTLEMENT_MODE = 'single_merchant';

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const href = String(url);
    if (href === 'https://api.razorpay.com/v1/orders') {
      const body = JSON.parse(opts.body);
      return new Response(JSON.stringify({
        id: 'order_rzp_field_001',
        amount: body.amount,
        currency: body.currency,
        receipt: body.receipt,
        status: 'created'
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (href === 'https://api.razorpay.com/v1/payments/pay_rzp_field_001') {
      return new Response(JSON.stringify({
        id: 'pay_rzp_field_001',
        order_id: 'order_rzp_field_001',
        amount: 100,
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

  t.after(async () => {
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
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
      cookie: res.headers.get('set-cookie')?.split(';')[0],
      data: res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text()
    };
  }

  // 1. Admin signs in and creates a field worker
  const adminLogin = await call('/api/auth/login', {
    method: 'POST',
    body: { email: 'admin@smartprint.local', password: 'SmartPrintDemo!2026' }
  });
  assert.equal(adminLogin.status, 200);
  const adminCookie = adminLogin.cookie;

  const createdWorker = await call('/api/admin/field-workers', {
    method: 'POST',
    cookie: adminCookie,
    body: {
      fullName: 'Aarav Field',
      email: 'aarav.field@smartprint.local',
      phone: '+91 90000 11111',
      region: 'South Zone',
      password: 'FieldWorkerPass!2026'
    }
  });
  assert.equal(createdWorker.status, 201);
  const workerId = createdWorker.data.id;

  // 2. Field worker signs in and verifies role boundary
  const fwLogin = await call('/api/auth/login', {
    method: 'POST',
    body: { email: 'aarav.field@smartprint.local', password: 'FieldWorkerPass!2026' }
  });
  assert.equal(fwLogin.status, 200);
  assert.equal(fwLogin.data.role, 'field_worker');
  const fwCookie = fwLogin.cookie;

  // Field worker cannot access admin endpoints or unassigned shop-demo
  assert.equal((await call('/api/admin/field-workers', { cookie: fwCookie })).status, 403);
  assert.equal((await call('/api/owner/devices', { cookie: fwCookie, headers: { 'X-Shop-Id': 'shop-demo' } })).status, 403);

  // 3. Field worker onboards a new shop (starts pending)
  const onboarded = await call('/api/field/shops', {
    method: 'POST',
    cookie: fwCookie,
    body: {
      shopName: 'Metro Copy Point',
      location: 'Station Road, Gate 2',
      ownerEmail: 'metro.owner@smartprint.local',
      ownerPassword: 'MetroOwnerPass!2026',
      notes: 'On-site visit #1'
    }
  });
  assert.equal(onboarded.status, 201);
  assert.equal(onboarded.data.status, 'pending');
  const shopId = onboarded.data.id;
  const shopSlug = onboarded.data.slug;

  // Pending shop must remain hidden from public walk-in customers
  assert.equal((await call(`/api/shops/${shopSlug}`)).status, 404);

  // Field worker cannot access owner-only financial routes even on an assigned shop
  for (const forbiddenPath of ['/api/owner/transactions', '/api/owner/online-payments', '/api/owner/payout-requests', '/api/owner/payments']) {
    const res = await call(forbiddenPath, { cookie: fwCookie, headers: { 'X-Shop-Id': shopId } });
    assert.equal(res.status, 403, `Expected 403 for field_worker on ${forbiddenPath}`);
  }

  // 4. Configure pricing & QR
  const priceUpdate = await call('/api/owner/prices', {
    method: 'PUT',
    cookie: fwCookie,
    headers: { 'X-Shop-Id': shopId },
    body: { bw: 250, color: 1200 }
  });
  assert.equal(priceUpdate.status, 200);
  const qrRes = await call('/api/owner/qr', { cookie: fwCookie, headers: { 'X-Shop-Id': shopId } });
  assert.equal(qrRes.status, 200);
  assert.ok(qrRes.data.url.includes(shopSlug));

  // 5. Pair connector + connect printer + diagnostic test print on pending shop
  const pairRes = await call('/api/owner/connectors/pair', {
    method: 'POST',
    cookie: fwCookie,
    headers: { 'X-Shop-Id': shopId },
    body: { connectorId: 'conn-field-1', machineName: 'COUNTER-PC-1', version: '2.0.0' }
  });
  assert.equal(pairRes.status, 200);

  const autoconnect = await call('/api/owner/printers/autoconnect', {
    method: 'POST',
    cookie: fwCookie,
    headers: { 'X-Shop-Id': shopId },
    body: {
      name: 'HP LaserJet Pro M404',
      color: false,
      duplex: true,
      connectorId: 'conn-field-1',
      machineName: 'COUNTER-PC-1'
    }
  });
  assert.equal(autoconnect.status, 200);
  const deviceId = autoconnect.data.id;
  const deviceToken = autoconnect.data.token;

  // Connector/device heartbeat online
  assert.equal((await call('/api/device/heartbeat', { method: 'POST', token: deviceToken })).status, 200);

  // Queue diagnostic test print
  const testPrint = await call(`/api/owner/devices/${deviceId}/test-print`, {
    method: 'POST',
    cookie: fwCookie,
    headers: { 'X-Shop-Id': shopId }
  });
  assert.equal(testPrint.status, 200);
  const testOrderId = testPrint.data.orderId;

  // Pending shop CAN still dispatch diagnostic test print to the device
  const claimed = await call('/api/device/claim', { method: 'POST', token: deviceToken });
  assert.equal(claimed.status, 200);
  assert.equal(claimed.data.id, testOrderId);
  assert.equal((await call(`/api/device/jobs/${testOrderId}/events`, {
    method: 'POST',
    token: deviceToken,
    headers: { 'X-Lease-Token': claimed.data.token },
    body: { event: 'submitted' }
  })).status, 200);
  assert.equal((await call(`/api/device/jobs/${testOrderId}/events`, {
    method: 'POST',
    token: deviceToken,
    headers: { 'X-Lease-Token': claimed.data.token },
    body: { event: 'awaiting_confirmation' }
  })).status, 200);

  // Confirm physical diagnostic test print passed
  const confirmTest = await call(`/api/field/shops/${shopId}/test-print/verify`, {
    method: 'POST',
    cookie: fwCookie,
    body: { passed: true, orderId: testOrderId, deviceId }
  });
  assert.equal(confirmTest.status, 200);
  assert.equal(confirmTest.data.checklist.testPrintStatus, 'passed');

  // 6. End-to-end ₹1 Razorpay test-mode verification
  const rzpStart = await call(`/api/field/shops/${shopId}/razorpay-test`, {
    method: 'POST',
    cookie: fwCookie,
    body: {}
  });
  assert.equal(rzpStart.status, 200);
  assert.equal(rzpStart.data.amount, 100);
  assert.equal(rzpStart.data.order_id, 'order_rzp_field_001');

  const signature = createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update('order_rzp_field_001|pay_rzp_field_001')
    .digest('hex');
  const rzpVerify = await call(`/api/field/shops/${shopId}/razorpay-test/verify`, {
    method: 'POST',
    cookie: fwCookie,
    body: {
      internalOrderId: rzpStart.data.internalOrderId,
      razorpay_order_id: 'order_rzp_field_001',
      razorpay_payment_id: 'pay_rzp_field_001',
      razorpay_signature: signature
    }
  });
  assert.equal(rzpVerify.status, 200);
  assert.equal(rzpVerify.data.verified, true);
  assert.equal(rzpVerify.data.checklist.completedSteps, 6);
  assert.equal(rzpVerify.data.checklist.percent, 100);

  // 7. Submit for admin approval and verify Admin progress dashboard data
  const submitRes = await call(`/api/field/shops/${shopId}/submit`, {
    method: 'POST',
    cookie: fwCookie,
    body: { note: 'All setup checks complete on site.' }
  });
  assert.equal(submitRes.status, 200);

  const roster = await call('/api/admin/field-workers', { cookie: adminCookie });
  assert.equal(roster.status, 200);
  const wRow = roster.data.find(w => w.id === workerId);
  assert.ok(wRow);
  assert.equal(wRow.metrics.assignedShops, 1);
  assert.equal(wRow.metrics.readyForApproval, 1);
  assert.equal(wRow.metrics.testPrintsPassed, 1);
  assert.equal(wRow.metrics.razorpayTestsPassed, 1);
  assert.equal(wRow.metrics.avgCompletionPct, 100);

  const workerDetail = await call(`/api/admin/field-workers/${workerId}`, { cookie: adminCookie });
  assert.equal(workerDetail.status, 200);
  assert.equal(workerDetail.data.shops.length, 1);
  assert.equal(workerDetail.data.shops[0].checklist.razorpayPaymentId, 'pay_rzp_field_001');
  assert.ok(workerDetail.data.activity.length >= 4);

  // Admin approves and activates shop -> public shop endpoint becomes available
  const approveRes = await call(`/api/admin/shops/${shopId}/status`, {
    method: 'POST',
    cookie: adminCookie,
    body: { status: 'active' }
  });
  assert.equal(approveRes.status, 200);
  assert.equal((await call(`/api/shops/${shopSlug}`)).status, 200);

  // Admin suspends field worker -> invalidates session and blocks login
  assert.equal((await call(`/api/admin/field-workers/${workerId}`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { status: 'suspended' }
  })).status, 200);
  assert.equal((await call('/api/field/shops', { cookie: fwCookie })).status, 401);
  assert.equal((await call('/api/auth/login', {
    method: 'POST',
    body: { email: 'aarav.field@smartprint.local', password: 'FieldWorkerPass!2026' }
  })).status, 403);
});

test('SQLite existing users CHECK constraint migrates cleanly to allow field_worker', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-fw-migrate-'));
  const dbPath = join(dir, 'legacy.sqlite');

  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('owner','admin','customer')), status TEXT NOT NULL DEFAULT 'active');
    INSERT INTO users (id, email, password, role) VALUES ('u1', 'legacy@smartprint.local', 'hash', 'owner');
  `);
  legacy.close();

  const db = await openDatabase({ url: null, path: dbPath });
  t.after(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  await db.migrate();
  await db.query("INSERT INTO users (id, email, password, role) VALUES ('fw1', 'fw@smartprint.local', 'hash', 'field_worker')");
  const rows = await db.query("SELECT id, role FROM users WHERE id='fw1'");
  assert.equal(rows[0].role, 'field_worker');
});
