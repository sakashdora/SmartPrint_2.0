import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { openDatabase } from '../server/db.js';
import { createApp } from '../server/index.js';
import { createMaintenance } from '../server/maintenance.js';
import { classifyPrinterHealth } from '../server/printer-health.js';
import { alertWaitingJobs } from '../server/print-routing.js';

const audit = (tx, actor, action, target) => tx.query('INSERT INTO audit (id,actor,action,target,created) VALUES ($1,$2,$3,$4,$5)', [crypto.randomUUID(), actor, action, target, new Date().toISOString()]);
const ago = ms => new Date(Date.now() - ms).toISOString();

async function start(t) {
  const db = await openDatabase({ url: null, path: ':memory:' });
  const service = await createApp({ database: db });
  const server = service.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await service.close(); });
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
  return { db, call, owner, order, printer, report, claim, remote, pairPc };
}

test('health: a silent network printer and an uninstalled printer are named and take no work', () => {
  assert.equal(classifyPrinterHealth(0, { networkReachable: false }).state, 'network_unreachable');
  assert.equal(classifyPrinterHealth(0, { networkReachable: false }).blocking, true);
  assert.equal(classifyPrinterHealth(null, { installed: false }).state, 'driver_missing');
  assert.equal(classifyPrinterHealth(0x8, { networkReachable: false }).state, 'paper_jam', 'a fault Windows names is more useful than "unreachable"');
  assert.equal(classifyPrinterHealth(0).state, 'ready', 'older connectors send neither fact and keep working');
  assert.equal(classifyPrinterHealth(null).blocking, false);
});

test('an unreachable or removed printer is not offered jobs, and recovers on the next good report', async t => {
  const { report, printer, claim, order } = await start(t);
  const net = await printer('Net A');
  await order();
  for (const facts of [{ code: 0, networkReachable: false }, { code: null, installed: false }]) {
    assert.equal((await report(net, facts)).status, 200);
    assert.equal((await claim(net)).body, null);
  }
  await report(net, { code: 0, networkReachable: true, installed: true });
  assert.ok((await claim(net)).body?.id);
});

test('remote print goes to the chosen printer only, and is refused when it is not ready', async t => {
  const { db, report, printer, claim, remote } = await start(t);
  const a = await printer('Printer A'), b = await printer('Printer B');
  const sent = await remote({ deviceId: b.id });
  assert.equal(sent.status, 201);
  assert.equal(sent.body.deviceId, b.id);
  assert.equal((await db.query('SELECT target_device_id FROM orders WHERE id=$1', [sent.body.orderId]))[0].target_device_id, b.id);
  assert.equal((await claim(a)).body, null, 'another printer must not take it');
  assert.equal((await claim(b)).body.id, sent.body.orderId);
  assert.equal((await remote({ deviceId: a.id, options: { color: 'color' } })).status, 409);
  assert.equal((await remote({ deviceId: 'someone-elses-printer' })).status, 404);
  await report(a, { code: 0x8 }); await report(b, { code: 0x8 });
  const refused = await remote();
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /Paper jam/);
});

test('a waiting job can be moved to another printer, but never once a printer has it', async t => {
  const { call, owner, order, printer, report, claim, remote } = await start(t);
  const a = await printer('Printer A'), b = await printer('Printer B');
  const job = (await remote({ deviceId: a.id })).body.orderId;
  await report(a, { code: 0x10 });
  const listed = (await call('/api/owner/orders', { cookie: owner })).body.find(o => o.id === job);
  assert.equal(listed.waiting.code, 'target_unavailable');
  assert.match(listed.waiting.message, /Out of paper/);
  const move = (id, deviceId, cookie = owner) => call(`/api/owner/orders/${id}/reroute`, { method: 'POST', cookie, body: { deviceId } });
  assert.equal((await move(job, a.id)).status, 409, 'a jammed or empty printer is not a valid choice');
  assert.equal((await move(job, b.id)).status, 200);
  assert.equal((await claim(b)).body.id, job);
  assert.equal((await move(job, b.id)).status, 409, 'moving a claimed job could print it twice');
  const colour = await order({ color: 'color' });
  assert.equal((await move(colour.id, b.id)).status, 409);
  assert.equal((await move(colour.id, b.id, null)).status, 401);
});

test('one shop cannot move, rename or target another shop\'s jobs, printers and computers', async t => {
  const { db, call, owner, order, printer } = await start(t);
  await printer('Mine');
  await db.query("INSERT INTO users (id,email,password,role) SELECT 'u2','other@x.test',password,'owner' FROM users WHERE email='owner@smartprint.local'");
  await db.query("INSERT INTO shops (id,owner_id,slug,name,location,status) VALUES ('s2','u2','other','Other','X','active')");
  await db.query("INSERT INTO devices (id,shop_id,name,token,active,heartbeat) VALUES ('d2','s2','Theirs','t2',1,$1)", [ago(0)]);
  await db.query("INSERT INTO connectors (id,shop_id,status,created) VALUES ('c2','s2','active',$1)", [ago(0)]);
  const mine = await order();
  assert.equal((await call(`/api/owner/orders/${mine.id}/reroute`, { method: 'POST', cookie: owner, body: { deviceId: 'd2' } })).status, 404);
  assert.equal((await call('/api/owner/devices/d2', { method: 'PATCH', cookie: owner, body: { displayName: 'x' } })).status, 404);
  assert.equal((await call('/api/owner/connectors/c2', { method: 'PATCH', cookie: owner, body: { displayName: 'x' } })).status, 404);
});

test('a failed job can be retried on a different printer', async t => {
  const { db, call, owner, printer, claim, remote } = await start(t);
  const a = await printer('Printer A'), b = await printer('Printer B');
  const job = (await remote({ deviceId: a.id })).body.orderId;
  const lease = (await claim(a)).body;
  assert.equal((await call(`/api/device/jobs/${job}/events`, { method: 'POST', token: a.token, lease: lease.token, body: { event: 'failed', error: 'x' } })).status, 200);
  assert.equal((await call(`/api/owner/orders/${job}/retry`, { method: 'POST', cookie: owner, body: { deviceId: b.id } })).status, 200);
  assert.equal((await claim(a)).body, null);
  assert.equal((await claim(b)).body.id, job);
  assert.equal(Number((await db.query('SELECT COUNT(*) AS n FROM print_leases WHERE order_id=$1', [job]))[0].n), 1);
});

test('the shop default is the owner\'s: a scan cannot change it, and it goes first', async t => {
  const { db, call, owner, printer, report, claim, order } = await start(t);
  const a = await printer('Printer A'), b = await printer('Printer B');
  assert.equal((await call(`/api/owner/devices/${b.id}/default`, { method: 'POST', cookie: owner, body: {} })).status, 200);
  await report(a, { code: 0 }, { printerInfo: { isDefault: true } });
  await report(b, { code: 0 }, { printerInfo: { isDefault: false } });
  const rows = Object.fromEntries((await db.query('SELECT id,is_default,os_default FROM devices')).map(d => [d.id, [d.is_default, d.os_default]]));
  assert.deepEqual([rows[a.id], rows[b.id]], [[0, 1], [1, 0]]);
  const job = await order();
  assert.equal((await claim(a)).body, null, 'left to the default printer at first');
  await db.query("UPDATE order_history SET created=$1 WHERE order_id=$2", [ago(20000), job.id]);
  assert.equal((await claim(a)).body.id, job.id, 'another printer steps in when the default does not take it');
  const second = await order();
  await report(b, { code: 0x8 });
  assert.equal((await call(`/api/owner/orders/${job.id}/resolve-failed`, { method: 'POST', cookie: owner, body: { confirmed: true } })).status, 200);
  assert.equal((await claim(a)).body.id, second.id, 'no waiting when the default printer is jammed');
});

test('owner names for a printer and a computer do not touch the Windows name', async t => {
  const { db, call, owner, printer, pairPc } = await start(t);
  const a = await printer('HP LaserJet 1020');
  await pairPc('pc-1');
  assert.equal((await call(`/api/owner/devices/${a.id}`, { method: 'PATCH', cookie: owner, body: { displayName: '  Front desk ' } })).status, 200);
  assert.equal((await call('/api/owner/connectors/pc-1', { method: 'PATCH', cookie: owner, body: { displayName: 'Counter PC' } })).status, 200);
  assert.deepEqual({ ...(await db.query('SELECT name,display_name FROM devices WHERE id=$1', [a.id]))[0] }, { name: 'HP LaserJet 1020', display_name: 'Front desk' });
  assert.equal((await call('/api/owner/connectors', { cookie: owner })).body.connectors[0].display_name, 'Counter PC');
  assert.equal((await call(`/api/owner/devices/${a.id}`, { method: 'PATCH', cookie: owner, body: { displayName: 'x'.repeat(61) } })).status, 400);
  assert.equal((await call(`/api/owner/devices/${a.id}`, { method: 'PATCH', cookie: owner, body: { displayName: '' } })).body.displayName, null);
});

test('a cloud-linked computer survives losing its last printer, and Remove computer still revokes it', async t => {
  const { call, owner, pairPc } = await start(t);
  const pc = await pairPc('pc-1');
  const linked = await call('/api/connector/printers/autoconnect', { method: 'POST', token: pc, body: { printers: [{ name: 'USB A', portName: 'USB001' }] } });
  assert.equal((await call(`/api/owner/devices/${linked.body.connected[0].id}`, { method: 'DELETE', cookie: owner })).status, 200);
  assert.equal((await call('/api/connector/heartbeat', { method: 'POST', token: pc, body: {} })).status, 200);
  assert.equal((await call('/api/owner/connectors/release', { method: 'POST', cookie: owner, body: { connectorId: 'pc-1' } })).status, 200);
  assert.equal((await call('/api/connector/heartbeat', { method: 'POST', token: pc, body: {} })).status, 401);
});

test('6-digit link codes cannot be guessed at speed', async t => {
  const { call } = await start(t);
  const statuses = [];
  for (let i = 0; i < 12; i++) statuses.push((await call('/api/connector/register', { method: 'POST', body: { connectorId: 'evil', linkCode: String(100000 + i) } })).status);
  assert.deepEqual(statuses, [...Array(10).fill(400), 429, 429]);
});

test('a device key is delivered to the connector once and not kept', async t => {
  const { db, call, owner, pairPc } = await start(t);
  const pc = await pairPc('pc-1');
  await call('/api/owner/connectors/pc-1/command', { method: 'POST', cookie: owner, body: { type: 'connect-printer', payload: { name: 'A', deviceToken: 'top-secret' } } });
  const beat = await call('/api/connector/heartbeat', { method: 'POST', token: pc, body: {} });
  assert.equal(beat.body.commands[0].payload.deviceToken, 'top-secret');
  assert.doesNotMatch(JSON.stringify(await db.query('SELECT * FROM connector_commands')), /top-secret/);
});

test('two computers with a printer of the same name are both listed', async t => {
  const { call, owner, pairPc } = await start(t);
  for (const id of ['pc-1', 'pc-2']) await call('/api/connector/heartbeat', { method: 'POST', token: await pairPc(id), body: { machineName: id, printers: [{ name: 'HP Shared', portName: 'IP_10.0.0.5' }] } });
  const list = (await call('/api/owner/printers/scan', { cookie: owner })).body.filter(p => p.name === 'HP Shared');
  assert.deepEqual(list.map(p => p.connectorId).sort(), ['pc-1', 'pc-2']);
});

test('file expiry closes only waiting orders, keeps every other outcome, and reports paid ones', async t => {
  const { db, order } = await start(t);
  const ids = {};
  for (const status of ['queued', 'cancelled', 'failed', 'printing', 'needs_review', 'awaiting_confirmation', 'completed']) {
    ids[status] = (await order()).id;
    await db.query('UPDATE orders SET status=$1 WHERE id=$2', [status, ids[status]]);
  }
  ids.unpaid = (await order({}, { pay: false })).id;
  await db.query('UPDATE documents SET expires=$1', [ago(1000)]);
  await createMaintenance({ db, finance: {}, collect: null, audit }).cleanup();
  const now = Object.fromEntries((await db.query('SELECT id,status FROM orders')).map(o => [o.id, o.status]));
  assert.equal(now[ids.queued], 'expired');
  assert.equal(now[ids.unpaid], 'expired');
  for (const status of ['cancelled', 'failed', 'printing', 'needs_review', 'awaiting_confirmation', 'completed']) assert.equal(now[ids[status]], status);
  const notices = await db.query("SELECT order_id FROM notifications WHERE event_type='print.expired_unprinted'");
  assert.deepEqual(notices.map(n => n.order_id), [ids.queued]);
});

test('the owner is told once about a paid job no printer can take', async t => {
  const { db, call, order, printer, report } = await start(t);
  const job = await order();
  await db.query('UPDATE orders SET created=$1', [ago(300000)]);
  assert.equal(await alertWaitingJobs(db), 0, 'a shop without printers prints by hand');
  const a = await printer('Printer A');
  assert.equal(await alertWaitingJobs(db), 0, 'a ready printer will take it');
  await report(a, { code: 0x10 });
  assert.equal(await alertWaitingJobs(db), 1);
  assert.equal(await alertWaitingJobs(db), 0, 'not repeated, also after a restart');
  const receipt = await call(`/api/orders/${job.id}`, { token: job.token });
  assert.equal(receipt.body.waiting_for_printer, true);
});

test('paying for an unknown order is 404, for an order in the wrong state 409', async t => {
  const { call, order } = await start(t);
  const paid = await order();
  assert.equal((await call('/api/orders/nope/payment', { method: 'POST', token: 'x' })).status, 404);
  const refused = await call(`/api/orders/${paid.id}/payment`, { method: 'POST', token: paid.token });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /already paid/);
});

test('the setup checklist follows the real records', async t => {
  const { db, call, owner, printer, pairPc } = await start(t);
  const step = async key => (await call('/api/owner/setup', { cookie: owner })).body.steps.find(s => s.key === key);
  assert.equal((await step('computer')).done, false);
  assert.equal((await step('test_print')).done, false);
  await pairPc('pc-1');
  const a = await printer('Printer A');
  assert.equal((await step('computer')).done, true);
  assert.equal((await step('printer')).done, true);
  const sent = await call(`/api/owner/devices/${a.id}/test-print`, { method: 'POST', cookie: owner, body: {} });
  assert.equal((await step('test_print')).done, false, 'a page that was only sent does not count');
  await db.query("UPDATE orders SET status='completed' WHERE id=$1", [sent.body.orderId]);
  assert.equal((await step('test_print')).done, true);
  assert.equal((await call('/api/owner/setup')).status, 401);
});
