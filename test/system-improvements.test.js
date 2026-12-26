import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boot, pdf } from './helpers/edu.js';
import { AgentCore } from '../agent/core.js';
import {
  simulatedDriver,
  cupsDriver,
  createDriver,
  parseLpstatPrinters,
  parseLpoptions,
  mapCupsStatus,
  trackCompletion
} from '../agent/drivers.js';
import { systemdUnit, launchdPlist, windowsTaskXml, installService } from '../agent/service.js';
import { CircuitBreaker } from '../server/circuit-breaker.js';
import { configureStorage, deleteExternalObjectKeys, sweepObjectStore, pendingExternalDeleteCount } from '../server/storage.js';
import { loadKey, encrypt, decrypt } from '../server/security.js';
import { isPrinterStatusBlocking } from '../server/printer-health.js';

const OWNER_PASSWORD = 'SmartPrintDemo!2026';

test('CUPS parser, driver, platform selector, and service manifests work cross-platform', async () => {
  assert.equal(mapCupsStatus('printer HP is idle. enabled since ...'), 'Ready');
  assert.equal(mapCupsStatus('printer HP disabled since ... - media-jam'), 'Paper jam');
  assert.equal(mapCupsStatus('printer HP now printing. toner-low'), 'Toner low');
  assert.equal(mapCupsStatus('printer HP stopped. toner-empty'), 'No toner');

  const lpP = [
    'printer Canon_USB is idle.  enabled since Mon',
    '\tAlerts: toner-low',
    'printer Xerox_Net disabled since Tue',
    '\treason: media-empty'
  ].join('\n');
  const lpV = [
    'device for Canon_USB: usb://Canon/LBP2900',
    'device for Xerox_Net: ipp://192.168.1.50/ipp/print'
  ].join('\n');
  assert.deepEqual(parseLpstatPrinters(lpP, lpV), [
    { name: 'Canon_USB', uri: 'usb://Canon/LBP2900', connection: 'usb', status: 'Toner low' },
    { name: 'Xerox_Net', uri: 'ipp://192.168.1.50/ipp/print', connection: 'network', status: 'Paper out' }
  ]);

  assert.deepEqual(
    parseLpoptions('ColorModel/Color Mode: *Gray RGB\nDuplex/2-Sided Printing: None *DuplexNoTumble DuplexTumble'),
    { color: true, duplex: true }
  );
  assert.deepEqual(parseLpoptions('ColorModel/Color Mode: *Gray'), { color: false, duplex: undefined });

  const calls = [];
  const driver = cupsDriver({
    execImpl: async (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'lp') return { stdout: 'request id is Xerox_Net-42 (1 file(s))' };
      if (cmd === 'lpstat') return { stdout: '' };
      return { stdout: '' };
    }
  });
  const printRes = await driver.print({
    printerName: 'Xerox_Net',
    pdfPath: '/tmp/doc.pdf',
    options: { color: 'color', duplex: true, copies: 3 }
  });
  assert.equal(printRes.outcome, 'completed');
  assert.equal(calls[0][0], 'lp');
  assert.ok(calls[0][1].includes('print-color-mode=color'));
  assert.ok(calls[0][1].includes('sides=two-sided-long-edge'));
  assert.ok(calls[0][1].includes('3'));

  assert.equal(typeof createDriver({ simulate: true }).printed, 'object');
  assert.equal(typeof createDriver({ platform: 'linux' }).listPrinters, 'function');

  assert.match(systemdUnit({ dir: '/etc/smartprint', portalPort: 17640 }), /ExecStart=.*launcher\.js.*--portal.*17640/);
  assert.match(launchdPlist({ dir: '/Library/SmartPrint' }), /<key>KeepAlive<\/key><true\/>/);
  assert.match(windowsTaskXml({ dir: 'C:\\Agent' }), /<RestartOnFailure>/);
  const dryLinux = installService({ platform: 'linux', dir: '/tmp/sp-agent', dryRun: true });
  assert.equal(dryLinux.installed, false);
  assert.match(dryLinux.target, /smartprint-agent\.service$/);
});

test('trackCompletion calls removeJob when a print job times out', async () => {
  let removedId = null;
  const res = await trackCompletion({
    list: async () => [{ Id: 99, DocumentName: 'doc.pdf', PagesPrinted: 2, JobStatus: 'Error' }],
    fileName: 'doc.pdf',
    intervalMs: 0,
    errorLimitMs: -1,
    sleepImpl: async () => {},
    removeJob: async id => { removedId = id; }
  });
  assert.equal(res.outcome, 'failed');
  assert.equal(res.pages, 2);
  assert.equal(removedId, 99);
});

test('agent recovers cleanly from crash in claimed state and retries recoverable printer errors with backoff', async t => {
  const ctx = await boot(t), admin = await ctx.org('agent-reliability');
  const dir = mkdtempSync(join(tmpdir(), 'agent-rel-'));
  let core;
  t.after(() => { core?.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });

  let attempts = 0;
  const driver = simulatedDriver({
    onPrint: () => {
      attempts++;
      if (attempts === 1) return { outcome: 'failed', error: 'Printer offline temporarily', nothingPrinted: true, recoverable: true };
      return { outcome: 'completed', pages: 1 };
    }
  });

  const created = await ctx.call('/api/v2/edu/agents', { method: 'POST', cookie: admin.cookie, body: { name: 'Retry PC' } });
  core = new AgentCore({ dir, driver, url: ctx.base, vaultMode: 'file', printRetryDelaysMs: [1, 2] });
  await core.enroll(created.body.enrolmentCode);
  await core.cycle();

  // 1) Simulate crash while state === 'claimed' (real server claim interrupted before download finished)
  const job1 = await ctx.job(admin.orgId);
  const printerId = Object.values(core.printerIds)[0];
  const claimRes = await fetch(`${ctx.base}/api/agent/v2/jobs/claim`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${core.credential}`, 'X-Agent-Instance': core.instanceId, 'Content-Type': 'application/json' },
    body: JSON.stringify({ printerIds: [printerId], waitSeconds: 0 })
  });
  const claimed = (await claimRes.json()).jobs[0];
  core.db.prepare(
    'INSERT INTO journal (attempt_id,job_id,printer_id,lease_token,state,options,pages,created) VALUES (?,?,?,?,?,?,?,?)'
  ).run(claimed.attemptId, job1, printerId, claimed.leaseToken, 'claimed', '{}', 1, new Date().toISOString());
  await core.cycle();
  assert.equal(core.liveJournal().length, 0, 'claimed entry dropped cleanly after crash');
  assert.equal(attempts, 0, 'crashed claimed entry does not call driver directly');
  const [row1] = await ctx.db.query('SELECT status FROM print_jobs WHERE id=$1', [job1]);
  assert.equal(row1.status, 'failed', 'job failed cleanly with nothingPrinted so operator can retry');

  // 2) Recoverable pre-spool failure retries with backoff and finishes cleanly on attempt 2
  const job2 = await ctx.job(admin.orgId);
  await core.cycle();
  assert.equal(attempts, 2);
  assert.equal(driver.printed.length, 2);
  const [row2] = await ctx.db.query('SELECT status FROM print_jobs WHERE id=$1', [job2]);
  assert.equal(row2.status, 'completed');
});

test('blocking printer faults prevent Edu job claims and emit agent_health_events', async t => {
  const ctx = await boot(t), admin = await ctx.org('health-block');
  assert.equal(isPrinterStatusBlocking('Paper jam'), true);
  assert.equal(isPrinterStatusBlocking('Toner low'), false);
  assert.equal(isPrinterStatusBlocking('Ready'), false);

  let status = 'Ready';
  const driver = {
    async listPrinters() { return [{ name: 'Hall Printer', color: false, duplex: false, status }]; },
    async print() { return { outcome: 'completed', pages: 1 }; }
  };
  const dir = mkdtempSync(join(tmpdir(), 'agent-health-'));
  let core;
  t.after(() => { core?.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const created = await ctx.call('/api/v2/edu/agents', { method: 'POST', cookie: admin.cookie, body: { name: 'Health PC' } });
  core = new AgentCore({ dir, driver, url: ctx.base, vaultMode: 'file', reportMs: 0, heartbeatMs: 0 });
  await core.enroll(created.body.enrolmentCode);
  await core.cycle();

  const jobId = await ctx.job(admin.orgId);
  status = 'Paper jam';
  await core.cycle(); // reports Paper jam -> blocked from claiming jobId
  const [jobAfterFault] = await ctx.db.query('SELECT status FROM print_jobs WHERE id=$1', [jobId]);
  assert.equal(jobAfterFault.status, 'queued', 'jammed printer must not claim job');

  const faultEvents = await ctx.db.query("SELECT kind FROM agent_health_events WHERE org_id=$1 ORDER BY created", [admin.orgId]);
  assert.ok(faultEvents.some(e => e.kind === 'printer.fault'));

  status = 'Ready';
  await core.cycle();
  const [jobAfterRecovery] = await ctx.db.query('SELECT status FROM print_jobs WHERE id=$1', [jobId]);
  assert.equal(jobAfterRecovery.status, 'completed');
  const allEvents = await ctx.db.query("SELECT kind FROM agent_health_events WHERE org_id=$1 ORDER BY created", [admin.orgId]);
  assert.ok(allEvents.some(e => e.kind === 'printer.recovered'));
});

test('CircuitBreaker, pending S3 delete retry, and FILE_ENCRYPTION_KEYS rotation work as designed', async t => {
  const breaker = new CircuitBreaker({ name: 'TestAPI', failureThreshold: 2, cooldownMs: 50, maxConcurrent: 1 });
  // 4xx does not trip circuit
  await assert.rejects(() => breaker.exec(async () => { throw Object.assign(new Error('bad input'), { status: 400 }); }), /bad input/);
  assert.equal(breaker.status().state, 'closed');
  // Two 5xx trip circuit
  for (let i = 0; i < 2; i++) {
    await assert.rejects(() => breaker.exec(async () => { throw Object.assign(new Error('down'), { status: 503 }); }), /down/);
  }
  assert.equal(breaker.status().state, 'open');
  await assert.rejects(() => breaker.exec(async () => 'ok'), /temporarily unavailable/);
  await new Promise(r => setTimeout(r, 60));
  assert.equal(await breaker.exec(async () => 'recovered'), 'recovered');
  assert.equal(breaker.status().state, 'closed');

  // Pending S3 delete queue retries on sweepObjectStore
  const { db } = await boot(t);
  let failDeletes = true;
  const deleted = [];
  configureStorage({
    client: {
      async put() {},
      async get() { return Buffer.alloc(0); },
      async delete(k) {
        if (failDeletes) throw new Error('transient R2 timeout');
        deleted.push(k);
      }
    },
    master: loadKey()
  });
  t.after(() => configureStorage({ env: {}, master: loadKey() }));
  await deleteExternalObjectKeys(['shop/docs/demo/doc-1']);
  assert.equal(pendingExternalDeleteCount(), 1);
  failDeletes = false;
  const purged = await sweepObjectStore(db);
  assert.equal(purged, 1);
  assert.deepEqual(deleted, ['shop/docs/demo/doc-1']);
  assert.equal(pendingExternalDeleteCount(), 0);

  // Key rotation via FILE_ENCRYPTION_KEYS
  const oldHex = '1'.repeat(64);
  const newHex = '2'.repeat(64);
  const prevKey = process.env.FILE_ENCRYPTION_KEY;
  const prevKeys = process.env.FILE_ENCRYPTION_KEYS;
  t.after(() => {
    prevKey === undefined ? delete process.env.FILE_ENCRYPTION_KEY : (process.env.FILE_ENCRYPTION_KEY = prevKey);
    prevKeys === undefined ? delete process.env.FILE_ENCRYPTION_KEYS : (process.env.FILE_ENCRYPTION_KEYS = prevKeys);
  });
  delete process.env.FILE_ENCRYPTION_KEYS;
  process.env.FILE_ENCRYPTION_KEY = oldHex;
  const oldSealed = encrypt(Buffer.from('secret-doc-v1'), loadKey());

  process.env.FILE_ENCRYPTION_KEYS = `v2:${newHex},v1:${oldHex}`;
  const rotatedRing = loadKey();
  assert.equal(decrypt(oldSealed, rotatedRing).toString(), 'secret-doc-v1');
  const newSealed = encrypt(Buffer.from('secret-doc-v2'), rotatedRing);
  assert.equal(decrypt(newSealed, Buffer.from(newHex, 'hex')).toString(), 'secret-doc-v2');
});

test('raw binary upload chunks and customer real-time SSE order stream work end-to-end', async t => {
  const { call, base } = await boot(t);
  const pdfBytes = await pdf(2);

  // 1) Raw binary upload (zero Base64 overhead) -> quote -> cash order
  const up = await call('/api/uploads', { method: 'POST', body: { slug: 'campus-print', name: 'binary.pdf', size: pdfBytes.length } });
  assert.equal(up.status, 201);
  const rawPut = await fetch(`${base}/api/uploads/${up.body.id}/chunks/0`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${up.body.token}` },
    body: pdfBytes
  });
  assert.equal(rawPut.status, 200);

  const quoteRes = await call('/api/quotes', {
    method: 'POST',
    body: { slug: 'campus-print', files: [{ uploadId: up.body.id, token: up.body.token }], options: { color: 'bw', duplex: false, layout: 'single', copies: 1 } }
  });
  assert.equal(quoteRes.status, 201);
  assert.equal(quoteRes.body.pages, 2);

  const orderRes = await call('/api/orders', {
    method: 'POST',
    bearer: quoteRes.body.token,
    body: { quoteId: quoteRes.body.id, method: 'cash', fileName: 'binary.pdf' }
  });
  assert.equal(orderRes.status, 201);

  // 2) Customer SSE stream requires valid receipt token and pushes live status updates
  const unauthorized = await fetch(`${base}/api/orders/${orderRes.body.id}/stream`, { headers: { Authorization: 'Bearer wrong' } });
  assert.equal(unauthorized.status, 404);

  const ac = new AbortController();
  t.after(() => ac.abort());
  const streamRes = await fetch(`${base}/api/orders/${orderRes.body.id}/stream`, {
    headers: { Authorization: `Bearer ${orderRes.body.token}` },
    signal: ac.signal
  });
  assert.equal(streamRes.status, 200);
  const reader = streamRes.body.getReader();
  const decoder = new TextDecoder();
  let seen = '';
  const readUntil = async predicate => {
    const deadline = Date.now() + 5000;
    while (!predicate(seen) && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += decoder.decode(value, { stream: true });
    }
    return seen;
  };

  await readUntil(txt => txt.includes('event: connected'));
  assert.match(seen, /event: connected/);

  // Owner confirms cash payment -> SSE pushes order update immediately
  const login = await call('/api/auth/login', { method: 'POST', body: { email: 'owner@smartprint.local', password: OWNER_PASSWORD } });
  const cashRes = await call(`/api/owner/orders/${orderRes.body.id}/cash`, { method: 'POST', cookie: login.cookie });
  assert.equal(cashRes.status, 200);

  await readUntil(txt => txt.includes('event: order'));
  assert.match(seen, /"status":"queued"/);
  ac.abort();
});

test('assertTransition, reserve-first idempotency, pages_printed, and cash->online payment guard', async t => {
  const { assertTransition } = await import('../server/state-machine.js');
  const { withIdempotency } = await import('../server/idempotency.js');

  // 1) assertTransition rejects illegal transitions with 409 + stable code
  assert.doesNotThrow(() => assertTransition('queued', 'printing', 'device'));
  assert.throws(
    () => assertTransition('completed', 'queued', 'owner'),
    err => err.status === 409 && err.code === 'order.invalid_transition'
  );

  // 2) reserve-first withIdempotency replays results, blocks concurrent in-flight, and cleans up on error
  const { db, call, base } = await boot(t);
  let runs = 0;
  const first = await withIdempotency(db, {
    key: 'idem-key-1',
    actor: 'u1',
    operation: 'op.test',
    handler: async () => { runs++; return { status: 201, body: { ok: true, n: runs } }; }
  });
  const second = await withIdempotency(db, {
    key: 'idem-key-1',
    actor: 'u1',
    operation: 'op.test',
    handler: async () => { runs++; return { status: 201, body: { ok: true, n: runs } }; }
  });
  assert.equal(runs, 1);
  assert.equal(first.replayed, false);
  assert.equal(second.replayed, true);
  assert.deepEqual(second.body, { ok: true, n: 1 });

  await assert.rejects(
    () => withIdempotency(db, {
      key: 'idem-fail-1',
      actor: 'u1',
      operation: 'op.test',
      handler: async () => { throw new Error('boom'); }
    }),
    /boom/
  );
  // Key was released on failure so retry succeeds
  const afterFail = await withIdempotency(db, {
    key: 'idem-fail-1',
    actor: 'u1',
    operation: 'op.test',
    handler: async () => ({ status: 200, body: { retried: true } })
  });
  assert.equal(afterFail.replayed, false);
  assert.deepEqual(afterFail.body, { retried: true });

  // 3) Cash order cannot call /api/orders/:id/payment to switch to online
  const pdfBytes = await pdf(1);
  const up = await call('/api/uploads', { method: 'POST', body: { slug: 'campus-print', name: 'cash.pdf', size: pdfBytes.length } });
  await fetch(`${base}/api/uploads/${up.body.id}/chunks/0`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${up.body.token}` },
    body: pdfBytes
  });
  const q = await call('/api/quotes', {
    method: 'POST',
    body: { slug: 'campus-print', files: [{ uploadId: up.body.id, token: up.body.token }], options: { color: 'bw', duplex: false, layout: 'single', copies: 1 } }
  });
  const cashOrder = await call('/api/orders', {
    method: 'POST',
    bearer: q.body.token,
    body: { quoteId: q.body.id, method: 'cash', fileName: 'cash.pdf' }
  });
  assert.equal(cashOrder.status, 201);
  const flipAttempt = await call(`/api/orders/${cashOrder.body.id}/payment`, {
    method: 'POST',
    bearer: cashOrder.body.token
  });
  assert.equal(flipAttempt.status, 409);
  assert.equal(flipAttempt.body.code, 'order.not_payable_online');
});

test('UPI bank-statement CSV import reconciles matched, pending, and unmatched references', async t => {
  const { db, call, base } = await boot(t);
  const login = await call('/api/auth/login', { method: 'POST', body: { email: 'owner@smartprint.local', password: OWNER_PASSWORD } });
  const [shop] = await db.query("SELECT id FROM shops WHERE slug='campus-print'");

  // Configure shop UPI
  assert.equal((await call('/api/owner/payments', { method: 'PUT', cookie: login.cookie, body: { upi_id: 'shop@upi', payee: 'Campus Print' } })).status, 200);

  const makeUpiOrder = async (ref, { paid = false } = {}) => {
    const orderId = crypto.randomUUID();
    const docId = crypto.randomUUID();
    const ts = new Date().toISOString();
    await db.query(
      "INSERT INTO orders (id,shop_id,document_id,token,options,pages,sides,sheets,amount,method,payment,status,created) VALUES ($1,$2,$3,$4,'{}',1,1,1,200,'upi',$5,$6,$7)",
      [orderId, shop.id, docId, `tok-${orderId}`, paid ? 'paid' : 'pending', paid ? 'queued' : 'awaiting_payment', ts]
    );
    await db.query(
      'INSERT INTO upi_receipts (order_id,upi_id,payee,reference,reported_at) VALUES ($1,$2,$3,$4,$5)',
      [orderId, 'shop@upi', 'Campus Print', ref, ts]
    );
    return { id: orderId };
  };

  const paidOrder = await makeUpiOrder('111122223333', { paid: true });
  const pendingOrder = await makeUpiOrder('444455556666');
  const missingOrder = await makeUpiOrder('777788889999');

  const csv = [
    'Date,Description,Ref,Amount',
    '2026-12-19,UPI CR,111122223333,2.00',
    '2026-12-19,UPI CR,444455556666,2.00',
    '2026-12-19,UPI CR,999900001111,5.00',
    '2026-12-19,UPI DUP,111122223333,2.00'
  ].join('\n');

  const res = await call('/api/owner/upi-reconcile/import', { method: 'POST', cookie: login.cookie, body: { csv } });
  assert.equal(res.status, 200);
  assert.equal(res.body.totalReferences, 3);
  assert.deepEqual(res.body.matched.map(r => r.orderId), [paidOrder.id]);
  assert.deepEqual(res.body.pendingMatches.map(r => r.orderId), [pendingOrder.id]);
  assert.deepEqual(res.body.unmatchedInCsv, ['999900001111']);
  assert.deepEqual(res.body.unmatchedOrders.map(r => r.orderId), [missingOrder.id]);

  // Empty CSV rejected
  const bad = await call('/api/owner/upi-reconcile/import', { method: 'POST', cookie: login.cookie, body: { csv: '   ' } });
  assert.equal(bad.status, 400);
});

test('sign-up requires Terms & Conditions acceptance and records consent', async t => {
  const { db, call } = await boot(t);

  // Missing acceptTerms rejected
  const missing = await call('/api/auth/register', {
    method: 'POST',
    body: { email: 'no-terms@shop.test', password: 'StrongPassword!2026', name: 'No Terms Shop', location: 'Main St' }
  });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.code, 'auth.terms_required');

  // With acceptTerms: true succeeds and stores timestamp + version
  const ok = await call('/api/auth/register', {
    method: 'POST',
    body: { email: 'terms-ok@shop.test', password: 'StrongPassword!2026', name: 'Terms OK Shop', location: 'Main St', acceptTerms: true }
  });
  assert.equal(ok.status, 201);
  const [user] = await db.query('SELECT terms_accepted_at, terms_version FROM users WHERE email=$1', ['terms-ok@shop.test']);
  assert.ok(user?.terms_accepted_at);
  assert.equal(user.terms_version, '2026-12');
});

test('T+2 settlement hold, 5% default fee, and admin settlement policy updates work end-to-end', async t => {
  const prevKey = process.env.RAZORPAY_KEY_ID;
  const prevSec = process.env.RAZORPAY_KEY_SECRET;
  const prevMode = process.env.PAYMENT_SETTLEMENT_MODE;
  process.env.RAZORPAY_KEY_ID = 'rzp_test_t2';
  process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret_t2_123';
  process.env.PAYMENT_SETTLEMENT_MODE = 'single_merchant';
  t.after(() => {
    prevKey === undefined ? delete process.env.RAZORPAY_KEY_ID : (process.env.RAZORPAY_KEY_ID = prevKey);
    prevSec === undefined ? delete process.env.RAZORPAY_KEY_SECRET : (process.env.RAZORPAY_KEY_SECRET = prevSec);
    prevMode === undefined ? delete process.env.PAYMENT_SETTLEMENT_MODE : (process.env.PAYMENT_SETTLEMENT_MODE = prevMode);
  });

  const { db, call } = await boot(t);
  const admin = await call('/api/auth/login', { method: 'POST', body: { email: 'admin@smartprint.local', password: 'AdminPassword!2026' } });
  // Fallback if admin email differs in seed helper: check users table
  let adminCookie = admin.cookie;
  if (admin.status !== 200) {
    const [adm] = await db.query("SELECT email FROM users WHERE role='admin' LIMIT 1");
    const l = await call('/api/auth/login', { method: 'POST', body: { email: adm.email, password: OWNER_PASSWORD } });
    adminCookie = l.cookie;
  }
  const owner = await call('/api/auth/login', { method: 'POST', body: { email: 'owner@smartprint.local', password: OWNER_PASSWORD } });

  // 1) Admin fee-rules defaults to 500 bps (5%) and T+2 settlement
  const initialFees = await call('/api/admin/online-payments/fee-rules', { cookie: adminCookie });
  assert.equal(initialFees.status, 200);
  assert.equal(initialFees.body.defaultFeeBps, 500);
  assert.equal(initialFees.body.settlementDays, 2);

  // Save owner UPI payout destination
  assert.equal((await call('/api/owner/online-payments/bank', {
    method: 'POST',
    cookie: owner.cookie,
    body: { method: 'upi', upiId: 'shop@okaxis' }
  })).status, 200);

  // Seed a completed paid online order completed right now (within T+2) with 5% fee (10000 gross -> 500 fee -> 9500 net)
  const orderId = crypto.randomUUID();
  const docId = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  await db.query(
    "INSERT INTO orders (id,shop_id,document_id,token,options,pages,sides,sheets,amount,method,payment,status,created,deleted_at,completed_at) VALUES ($1,'shop-demo',$2,$3,'{}',10,10,10,10000,'online','paid','completed',$4,$4,$4)",
    [orderId, docId, `tok-${orderId}`, nowIso]
  );
  await db.query(
    "INSERT INTO transactions (id,order_id,shop_id,amount,method,reference,created) VALUES ($1,$2,'shop-demo',10000,'online','pay_t2_1',$3)",
    [crypto.randomUUID(), orderId, nowIso]
  );
  await db.query(
    "INSERT INTO order_gateway_finance (order_id,mode,route_account_id,transfer_amount,transfer_state,settlement_state) VALUES ($1,'test',NULL,9500,'processed','on_hold')",
    [orderId]
  );

  // Within T+2: available is empty, pendingSettlement has 1 order
  const pendingView = await call('/api/owner/payout-requests', { cookie: owner.cookie });
  assert.equal(pendingView.status, 200);
  assert.equal(pendingView.body.settlementDays, 2);
  assert.equal(pendingView.body.available.length, 0);
  assert.equal(pendingView.body.pendingSettlement.count, 1);
  assert.equal(pendingView.body.pendingSettlement.net, 9500);

  // Direct payout request is blocked with 409 during T+2 window
  const blocked = await call('/api/owner/payout-requests', {
    method: 'POST',
    cookie: owner.cookie,
    body: {
      requestId: crypto.randomUUID(),
      accountId: 'merchant:shop-demo',
      orderIds: [orderId],
      expectedGross: 10000,
      expectedFee: 500,
      expectedNet: 9500
    }
  });
  assert.equal(blocked.status, 409);

  // Admin updates settlement policy to T+0 -> order unlocks immediately
  const upd = await call('/api/admin/online-payments/settlement-policy', {
    method: 'PUT',
    cookie: adminCookie,
    body: { settlementDays: 0 }
  });
  assert.equal(upd.status, 200);
  assert.equal(upd.body.settlementDays, 0);

  const unlockedView = await call('/api/owner/payout-requests', { cookie: owner.cookie });
  assert.equal(unlockedView.body.available.length, 1);
  assert.equal(unlockedView.body.pendingSettlement.count, 0);

  // Admin publishes a 6% fee rule -> persists in fee-rules
  const pub = await call('/api/admin/online-payments/fee-rules', {
    method: 'POST',
    cookie: adminCookie,
    body: { shopId: '', percentageBps: 600, fixedPaise: 0, minPaise: 0, maxPaise: null }
  });
  assert.equal(pub.status, 201);
  const afterFees = await call('/api/admin/online-payments/fee-rules', { cookie: adminCookie });
  assert.equal(afterFees.body.rules[0].percentage_bps, 600);
});

test('payout request, hold/resume/approve notifications, and admin notification feed work end-to-end', async t => {
  const prevKey = process.env.RAZORPAY_KEY_ID;
  const prevSec = process.env.RAZORPAY_KEY_SECRET;
  const prevMode = process.env.PAYMENT_SETTLEMENT_MODE;
  process.env.RAZORPAY_KEY_ID = 'rzp_test_notif';
  process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret_notif_123';
  process.env.PAYMENT_SETTLEMENT_MODE = 'single_merchant';
  t.after(() => {
    prevKey === undefined ? delete process.env.RAZORPAY_KEY_ID : (process.env.RAZORPAY_KEY_ID = prevKey);
    prevSec === undefined ? delete process.env.RAZORPAY_KEY_SECRET : (process.env.RAZORPAY_KEY_SECRET = prevSec);
    prevMode === undefined ? delete process.env.PAYMENT_SETTLEMENT_MODE : (process.env.PAYMENT_SETTLEMENT_MODE = prevMode);
  });

  const { db, call } = await boot(t);
  const [adm] = await db.query("SELECT email FROM users WHERE role='admin' LIMIT 1");
  const admin = await call('/api/auth/login', { method: 'POST', body: { email: adm.email, password: OWNER_PASSWORD } });
  const owner = await call('/api/auth/login', { method: 'POST', body: { email: 'owner@smartprint.local', password: OWNER_PASSWORD } });

  // Owner cannot access admin notifications
  assert.equal((await call('/api/admin/notifications', { cookie: owner.cookie })).status, 403);

  // Set T+0 and save UPI destination
  assert.equal((await call('/api/admin/online-payments/settlement-policy', { method: 'PUT', cookie: admin.cookie, body: { settlementDays: 0 } })).status, 200);
  assert.equal((await call('/api/owner/online-payments/bank', { method: 'POST', cookie: owner.cookie, body: { method: 'upi', upiId: 'shop@okaxis' } })).status, 200);

  const orderId = crypto.randomUUID();
  const docId = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  await db.query(
    "INSERT INTO orders (id,shop_id,document_id,token,options,pages,sides,sheets,amount,method,payment,status,created,deleted_at,completed_at) VALUES ($1,'shop-demo',$2,$3,'{}',5,5,5,5000,'online','paid','completed',$4,$4,$4)",
    [orderId, docId, `tok-${orderId}`, nowIso]
  );
  await db.query(
    "INSERT INTO transactions (id,order_id,shop_id,amount,method,reference,created) VALUES ($1,$2,'shop-demo',5000,'online','pay_notif_1',$3)",
    [crypto.randomUUID(), orderId, nowIso]
  );
  await db.query(
    "INSERT INTO order_gateway_finance (order_id,mode,route_account_id,transfer_amount,transfer_state,settlement_state) VALUES ($1,'test',NULL,4750,'processed','on_hold')",
    [orderId]
  );

  // Submit payout request -> shop notification + admin notification feed updated
  const reqId = crypto.randomUUID();
  const reqRes = await call('/api/owner/payout-requests', {
    method: 'POST',
    cookie: owner.cookie,
    body: { requestId: reqId, accountId: 'merchant:shop-demo', orderIds: [orderId], expectedGross: 5000, expectedFee: 250, expectedNet: 4750 }
  });
  assert.equal(reqRes.status, 201);

  const adminFeed = await call('/api/admin/notifications', { cookie: admin.cookie });
  assert.equal(adminFeed.status, 200);
  assert.ok(adminFeed.body.pendingPayouts >= 1);
  assert.ok(adminFeed.body.items.some(i => i.id === `payout:${reqId}` && i.kind === 'payout_requested'));

  // Hold -> Resume -> Approve
  assert.equal((await call(`/api/admin/payout-requests/${reqId}/decision`, {
    method: 'POST', cookie: admin.cookie, body: { decision: 'hold', reason: 'Checking UTR', confirmed: true }
  })).status, 200);
  assert.equal((await call(`/api/admin/payout-requests/${reqId}/decision`, {
    method: 'POST', cookie: admin.cookie, body: { decision: 'resume', confirmed: true }
  })).status, 200);
  assert.equal((await call(`/api/admin/payout-requests/${reqId}/decision`, {
    method: 'POST', cookie: admin.cookie, body: { decision: 'approve', confirmed: true, expectedNet: 4750, transferReference: 'UTR99887766' }
  })).status, 200);

  const ownerFeed = await call('/api/owner/notifications', { cookie: owner.cookie });
  assert.equal(ownerFeed.status, 200);
  const events = ownerFeed.body.notifications.map(n => n.event_type);
  assert.ok(events.includes('finance.payout_requested'));
  assert.ok(events.includes('finance.payout_held'));
  assert.ok(events.includes('finance.payout_resumed'));
  assert.ok(events.includes('finance.payout_transferred'));
});

test('prepareRazorpayOrder recovers from stuck creating:<uuid> markers and notifies on payment_review', async t => {
  const prevKey = process.env.RAZORPAY_KEY_ID;
  const prevSec = process.env.RAZORPAY_KEY_SECRET;
  const prevHook = process.env.RAZORPAY_WEBHOOK_SECRET;
  const prevMode = process.env.PAYMENT_SETTLEMENT_MODE;
  const origFetch = globalThis.fetch;

  process.env.RAZORPAY_KEY_ID = 'rzp_test_rec';
  process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret_rec_123';
  process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_test_rec_123';
  process.env.PAYMENT_SETTLEMENT_MODE = 'single_merchant';

  let nextReceiptItems = [];
  let failPostOrder = false;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith('https://api.razorpay.com/v1/orders?receipt=')) {
      return new Response(JSON.stringify({ items: nextReceiptItems }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (u === 'https://api.razorpay.com/v1/orders' && init?.method === 'POST') {
      if (failPostOrder) {
        return new Response(JSON.stringify({ error: { description: 'Bad request' } }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      const body = JSON.parse(init.body);
      return new Response(JSON.stringify({ id: 'order_rec_fresh_1', amount: body.amount, currency: 'INR', receipt: body.receipt }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return origFetch(url, init);
  };

  t.after(() => {
    globalThis.fetch = origFetch;
    prevKey === undefined ? delete process.env.RAZORPAY_KEY_ID : (process.env.RAZORPAY_KEY_ID = prevKey);
    prevSec === undefined ? delete process.env.RAZORPAY_KEY_SECRET : (process.env.RAZORPAY_KEY_SECRET = prevSec);
    prevHook === undefined ? delete process.env.RAZORPAY_WEBHOOK_SECRET : (process.env.RAZORPAY_WEBHOOK_SECRET = prevHook);
    prevMode === undefined ? delete process.env.PAYMENT_SETTLEMENT_MODE : (process.env.PAYMENT_SETTLEMENT_MODE = prevMode);
  });

  const { db, call, base } = await boot(t);
  const owner = await call('/api/auth/login', { method: 'POST', body: { email: 'owner@smartprint.local', password: OWNER_PASSWORD } });
  const dev = await call('/api/owner/devices', { method: 'POST', cookie: owner.cookie, body: { name: 'Recovery Printer', color: false, duplex: false } });
  assert.equal((await call('/api/device/heartbeat', { method: 'POST', bearer: dev.body.token })).status, 200);

  const createOnlineOrder = async () => {
    const pdfBytes = await pdf(1);
    const up = await call('/api/uploads', { method: 'POST', body: { slug: 'campus-print', name: 'rec.pdf', size: pdfBytes.length } });
    await origFetch(`${base}/api/uploads/${up.body.id}/chunks/0`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${up.body.token}` },
      body: pdfBytes
    });
    const q = await call('/api/quotes', {
      method: 'POST',
      body: { slug: 'campus-print', files: [{ uploadId: up.body.id, token: up.body.token }], options: { color: 'bw', duplex: false, layout: 'single', copies: 1 } }
    });
    const ord = await call('/api/orders', { method: 'POST', bearer: q.body.token, body: { quoteId: q.body.id, method: 'online', fileName: 'rec.pdf' } });
    assert.equal(ord.status, 201);
    return ord.body;
  };

  // Case A: 400 on POST /v1/orders clears creating:<uuid> so retry succeeds cleanly
  const ordA = await createOnlineOrder();
  failPostOrder = true;
  assert.equal((await call(`/api/orders/${ordA.id}/payment`, { method: 'POST', bearer: ordA.token })).status, 503);
  const [rowA] = await db.query('SELECT provider_order FROM orders WHERE id=$1', [ordA.id]);
  assert.equal(rowA.provider_order, null, '4xx failure rolls back creating marker');
  failPostOrder = false;
  const retryA = await call(`/api/orders/${ordA.id}/payment`, { method: 'POST', bearer: ordA.token });
  assert.equal(retryA.status, 200);
  assert.equal(retryA.body.order_id, 'order_rec_fresh_1');

  // Case B: Stuck creating:<uuid> recovers existing Razorpay order via receipt lookup
  const ordB = await createOnlineOrder();
  await db.query("UPDATE orders SET provider_order='creating:stuck-1' WHERE id=$1", [ordB.id]);
  nextReceiptItems = [{ id: 'order_rec_existing_2', amount: 200, currency: 'INR', receipt: ordB.id }];
  const retryB = await call(`/api/orders/${ordB.id}/payment`, { method: 'POST', bearer: ordB.token });
  assert.equal(retryB.status, 200);
  assert.equal(retryB.body.order_id, 'order_rec_existing_2');

  // Case C: Webhook capture with amount_refunded > 0 flags payment_review AND notifies shop
  const { createHmac } = await import('node:crypto');
  const evtBody = JSON.stringify({
    event: 'payment.captured',
    payload: { payment: { entity: { id: 'pay_ref_review_1', order_id: 'order_rec_existing_2', amount: 200, currency: 'INR', status: 'captured', amount_refunded: 50 } } }
  });
  const sig = createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(evtBody).digest('hex');
  const wh = await origFetch(`${base}/api/payments/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig, 'x-razorpay-event-id': 'evt_review_1' },
    body: evtBody
  });
  assert.equal(wh.status, 200);
  const [ordBStatus] = await db.query('SELECT status FROM orders WHERE id=$1', [ordB.id]);
  assert.equal(ordBStatus.status, 'payment_review');
  const ownerNotifs = await call('/api/owner/notifications', { cookie: owner.cookie });
  assert.ok(ownerNotifs.body.notifications.some(n => n.event_type === 'payment.review_required' && n.order_id === ordB.id));
});
