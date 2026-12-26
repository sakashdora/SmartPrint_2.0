import { createWorker, createKeepAwake } from '../connector/worker.js';
import { sweepLeases } from '../server/devices.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { openDatabase } from '../server/db.js';
import { createApp } from '../server/index.js';

const audit = (tx, actor, action, target) => tx.query('INSERT INTO audit (id,actor,action,target,created) VALUES ($1,$2,$3,$4,$5)', [crypto.randomUUID(), actor, action, target, new Date().toISOString()]);
const ago = ms => new Date(Date.now() - ms).toISOString();

async function start(t) {
  const db = await openDatabase({ url: null, path: ':memory:' });
  const service = await createApp({ database: db });
  const server = service.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => { const closed = new Promise(resolve => server.close(resolve)); server.closeAllConnections(); await closed; await service.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = 'GET', body, cookie, token, lease } = {}) => {
    const response = await fetch(base + path, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(lease ? { 'X-Lease-Token': lease } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return { status: response.status, body: await response.json().catch(() => null), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  };
  const owner = (await call('/api/auth/login', { method: 'POST', body: { email: 'owner@smartprint.local', password: 'SmartPrintDemo!2026' } })).cookie;
  const pdf = async () => { const doc = await PDFDocument.create(); doc.addPage(); return Buffer.from(await doc.save()).toString('base64'); };
  const order = async (options = {}, { pay = true } = {}) => {
    const quote = await call('/api/quotes', { method: 'POST', body: { slug: 'campus-print', files: [{ data: await pdf(), name: 'a.pdf' }], options } });
    const created = await call('/api/orders', { method: 'POST', token: quote.body.token, body: { quoteId: quote.body.id, method: 'cash' } });
    assert.equal(created.status, 201);
    if (pay) assert.equal((await call(`/api/owner/orders/${created.body.id}/cash`, { method: 'POST', cookie: owner })).status, 200);
    return { id: created.body.id, token: created.body.token };
  };
  const printer = async (name, extra = {}) => {
    const paired = await call('/api/owner/devices', { method: 'POST', cookie: owner, body: { name, ...extra } });
    assert.equal(paired.status, 201);
    const device = { id: paired.body.id, token: paired.body.token };
    await call('/api/device/heartbeat', { method: 'POST', token: device.token, body: {} });
    return device;
  };
  const report = (device, health, info = {}) => call('/api/device/printers/scanned', { method: 'POST', token: device.token, body: { printers: [], health, ...info } });
  const claim = device => call('/api/device/claim', { method: 'POST', token: device.token });
  const remote = async (extra = {}) => call('/api/owner/print-job', { method: 'POST', cookie: owner, body: { file: { data: await pdf(), name: 'r.pdf' }, options: { color: 'bw' }, ...extra } });
  const pairPc = async id => {
    const code = (await call('/api/owner/connectors/pairing-token', { method: 'POST', cookie: owner, body: {} })).body.linkCode;
    const reg = await call('/api/connector/register', { method: 'POST', body: { connectorId: id, linkCode: code, machineName: id } });
    assert.equal(reg.status, 200);
    return reg.body.connectorToken;
  };
  return { base, db, call, owner, order, printer, report, claim, remote, pairPc };
}


const statusOf = async (db, id) => (await db.query('SELECT status FROM orders WHERE id=$1', [id]))[0].status;
const openTab = (call, owner) => call('/api/owner/print-station/heartbeat', { method: 'POST', cookie: owner, body: { active: true } });

test('an open shop tab never takes a paid job away from the shop printer', async t => {
  const { db, call, owner, order, printer, report, claim } = await start(t);
  const hp = await printer('HP Counter');
  await report(hp, { code: 0 });
  await openTab(call, owner);
  const job = await order();
  assert.equal((await call(`/api/owner/orders/${job.id}/browser-claim`, { method: 'POST', cookie: owner })).status, 409);
  assert.equal(await statusOf(db, job.id), 'queued');
  assert.equal((await claim(hp)).body?.id, job.id, 'the printer gets it');

  // a jammed printer is still the shop's printer: the job waits for it instead of vanishing behind a dialog
  await report(hp, { code: 0x8 });
  const second = await order();
  assert.equal((await call(`/api/owner/orders/${second.id}/browser-claim`, { method: 'POST', cookie: owner })).status, 409);
  assert.equal(await statusOf(db, second.id), 'queued');
});

test('a shop without a printer still prints from its open tab, and an unanswered print dialog comes back to the owner', async t => {
  const { db, call, owner, order } = await start(t);
  await openTab(call, owner);
  const job = await order();
  assert.equal((await call(`/api/owner/orders/${job.id}/browser-claim`, { method: 'POST', cookie: owner })).status, 200);
  await sweepLeases(db);
  assert.equal(await statusOf(db, job.id), 'printing', 'the owner has time to answer the dialog');
  await db.query("UPDATE order_history SET created=$1 WHERE order_id=$2", [ago(11 * 60000), job.id]);
  await sweepLeases(db);
  assert.equal(await statusOf(db, job.id), 'needs_review');
});

test('printing does not need any open tab, and a job queued by another server is found during the wait', async t => {
  const { db, call, order, printer, report } = await start(t);
  const hp = await printer('HP Counter');
  await report(hp, { code: 0 });
  const job = await order({}, { pay: false });
  const waiting = call('/api/device/claim?wait=12000', { method: 'POST', token: hp.token });
  await new Promise(resolve => setTimeout(resolve, 700));
  // written straight to the database: this server process is told nothing
  await db.query("UPDATE orders SET payment='paid', status='queued' WHERE id=$1", [job.id]);
  const started = Date.now();
  assert.equal((await waiting).body?.id, job.id);
  assert.ok(Date.now() - started < 5000, `found after ${Date.now() - started} ms`);
});

test('customers can order while the printer has a problem, and are told nothing about the shop equipment', async t => {
  const { db, call, order, printer, report, claim } = await start(t);
  const hp = await printer('HP Secret Name');
  await report(hp, { code: 0x10 });
  const job = await order();
  const seen = await call(`/api/orders/${job.id}`, { token: job.token });
  assert.equal(seen.body.waiting_for_printer, true);
  assert.ok(seen.body.shop_name);
  assert.ok(!('target_device_id' in seen.body));
  assert.doesNotMatch(JSON.stringify([seen.body, (await call('/api/shops/campus-print')).body]), /HP Secret|paper_out|connector/i);
  await report(hp, { code: 0 });
  assert.equal((await claim(hp)).body?.id, job.id, 'it prints when the printer is back');
  assert.equal(await statusOf(db, job.id), 'printing');
});

test('customer and shop pages are told at once, and the reload is not served from cache', async t => {
  const { base, call, owner, order, printer, report } = await start(t);
  const hp = await printer('HP Counter');
  await report(hp, { code: 0 });
  const job = await order();
  const stop = new AbortController();
  t.after(() => stop.abort());
  const listen = async (path, headers) => {
    const response = await fetch(base + path, { headers, signal: stop.signal });
    const log = { text: '' };
    (async () => { const d = new TextDecoder(); for await (const part of response.body) log.text += d.decode(part, { stream: true }); })().catch(() => {});
    return log;
  };
  const customer = await listen(`/api/orders/${job.id}/stream`, { Authorization: `Bearer ${job.token}` });
  const shop = await listen('/api/owner/notifications/stream', { Cookie: owner });
  await new Promise(resolve => setTimeout(resolve, 100));
  await call('/api/owner/workspace', { cookie: owner }); // fills the short cache
  await report(hp, { code: 0x8 });
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.match(customer.text, /event: order/);
  assert.doesNotMatch(customer.text, /HP|jam/i);
  assert.match(shop.text, /event: change/);
  const fresh = await call('/api/owner/workspace', { cookie: owner });
  assert.equal(fresh.body.devices[0].health.state, 'paper_jam', 'the reload after the message gets the new state, not a cached one');
});

const fakeServer = fail => {
  const events = [];
  const fetchImpl = async (url, { body } = {}) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/document')) {
      if (fail.document-- > 0) throw new Error('fetch failed');
      return new Response(Buffer.from('%PDF-1.4 test'), { status: 200 });
    }
    const event = JSON.parse(body).event;
    if (event === 'awaiting_confirmation' && fail.done-- > 0) throw new Error('fetch failed');
    events.push(event);
    return Response.json({ ok: true });
  };
  return { events, fetchImpl };
};
const makeJobWorker = (server, print) => createWorker({ name: 'P', token: 't', getBase: () => 'http://shop.test', root: mkdtempSync(join(tmpdir(), 'pf-worker-')), print, fetchImpl: server.fetchImpl, sleep: async () => {} });
const job = { id: '11111111-2222-4333-8444-555555555555', token: 'lease', attempt: 1, options: {} };

test('a network drop during a job neither loses it nor reports a finished print as failed', async () => {
  const server = fakeServer({ document: 2, done: 7 });
  let prints = 0;
  const worker = makeJobWorker(server, async () => { prints++; return { method: 'test' }; });
  assert.equal(await worker.printJob(job), 'printed');
  assert.equal(prints, 1);
  assert.deepEqual(server.events, ['submitted', 'awaiting_confirmation']);
  assert.equal(await worker.printJob(job), 'duplicate', 'the record that it was printed is kept');
  assert.equal(prints, 1);
});

test('keep-awake runs only while printers are linked, once, and restarts if its helper dies', () => {
  const started = [];
  const spawnImpl = () => { const on = {}; const child = { on: (e, f) => { on[e] = f; }, killed: false, kill() { this.killed = true; }, exit: () => on.exit() }; started.push(child); return child; };
  const awake = createKeepAwake({ spawnImpl, windows: true });
  awake.set(false); assert.equal(started.length, 0);
  awake.set(true); awake.set(true); assert.equal(started.length, 1);
  started[0].exit(); awake.set(true); assert.equal(started.length, 2);
  awake.set(false); assert.equal(started[1].killed, true);
});
