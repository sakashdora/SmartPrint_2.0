import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.LOCALAPPDATA = mkdtempSync(join(tmpdir(), 'smartprint-connect-test-'));

const { openDatabase } = await import('../server/db.js');
const { createApp } = await import('../server/index.js');
const { classifyConnection, normalizePaperSizes, probePrinterCapabilities } = await import('../server/printer-capabilities.js');
const { getWindowsPrinters } = await import('../connector/sumatra-helper.js');
const { createBridgeHandler, isTrustedOrigin } = await import('../connector/local-bridge.js');

test('classifyConnection distinguishes USB, Wi-Fi, Ethernet/LAN, TCP/IP, Shared, and Virtual printers', () => {
  assert.equal(classifyConnection({ name: 'HP LaserJet 1020', port: 'USB003' }).kind, 'usb');
  assert.equal(classifyConnection({ name: 'Brother WiFi', port: 'WSD-1234' }).kind, 'wifi');
  assert.equal(classifyConnection({ name: 'Office Ethernet Printer', port: 'IP_192.168.1.50' }).kind, 'ethernet');
  assert.equal(classifyConnection({ name: 'Canon LBP', port: 'IP_192.168.1.55' }).kind, 'tcpip');
  assert.equal(classifyConnection({ name: '\\\\PRINT-SRV\\HP-Floor2', port: '\\\\PRINT-SRV\\HP-Floor2' }).kind, 'shared');
  assert.equal(classifyConnection({ name: 'Microsoft Print to PDF', port: 'PORTPROMPT:' }).kind, 'virtual');
});

test('normalizePaperSizes maps Windows PageMediaSize names cleanly', () => {
  assert.deepEqual(normalizePaperSizes(['ISOA4', 'NorthAmericaLetter', 'NorthAmericaLegal', 'ISOA4']), ['A4', 'Letter', 'Legal']);
  assert.deepEqual(normalizePaperSizes(['NorthAmerica4x6', 'JapanLPhoto', 'OtherMetricFolio', 'NorthAmericaTabloid']), ['4x6 Photo', 'L Photo', 'Folio', 'Tabloid']);
});

test('local bridge trusts PrintFlow and smartprint-2-0 origins, blocks untrusted origins, and guards /shutdown', async () => {
  assert.equal(isTrustedOrigin('https://smartprint-2-0.onrender.com'), true);
  assert.equal(isTrustedOrigin('https://printflow-2-0.onrender.com'), true);
  assert.equal(isTrustedOrigin('https://evil.example'), false);

  let shutdownCalled = false;
  const handler = createBridgeHandler({
    state: () => ({ base: 'http://localhost:3000', linked: false, needsRelink: false, printer: '', linkedPrinters: [] }),
    printers: async () => [],
    pair: async () => ({ printer: 'P1' }),
    shutdown: async () => { shutdownCalled = true; }
  });
  const srv = (await import('node:http')).createServer(handler);
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    const port = srv.address().port;
    const forbidden = await fetch(`http://127.0.0.1:${port}/shutdown`, { method: 'POST', headers: { Origin: 'https://smartprint-2-0.onrender.com' } });
    assert.equal(forbidden.status, 403);
    const missingHeader = await fetch(`http://127.0.0.1:${port}/shutdown`, { method: 'POST', headers: { Origin: 'http://127.0.0.1' } });
    assert.equal(missingHeader.status, 403);
    const allowed = await fetch(`http://127.0.0.1:${port}/shutdown`, { method: 'POST', headers: { Origin: 'http://127.0.0.1', 'X-PrintFlow-Takeover': '1' } });
    assert.equal(allowed.status, 200);
    await new Promise(r => setTimeout(r, 80));
    assert.equal(shutdownCalled, true);
  } finally {
    await new Promise(r => srv.close(r));
  }
});

async function startServer(t) {
  const db = await openDatabase({ url: null, path: ':memory:' });
  const service = await createApp({ database: db });
  const server = service.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await service.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (path, { method = 'GET', body, cookie, token } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return {
      status: res.status,
      body: (res.headers.get('content-type') || '').includes('json') ? await res.json() : null,
      cookie: res.headers.get('set-cookie')?.split(';')[0]
    };
  };
  const login = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'owner@smartprint.local', password: 'SmartPrintDemo!2026' })
  });
  const owner = login.headers.get('set-cookie')?.split(';')[0];
  return { db, request, owner };
}

test('connect, disconnect, reconnect, set-default, targeted test-print, and diagnostics lifecycle', async t => {
  const { db, request, owner } = await startServer(t);

  // 1. Connect Printer A (USB mono) and Printer B (Wi-Fi colour duplex)
  const pA = await request('/api/owner/printers/autoconnect', {
    method: 'POST', cookie: owner,
    body: {
      name: 'HP LaserJet 1020', color: false, duplex: false, manual: false,
      portName: 'USB003', driverName: 'HP LaserJet 1020', connectionType: 'Wired USB Cable',
      isDefault: true, paperSizes: ['A4', 'Letter'], resolutionDpi: 600,
      machineName: 'SHOP-PC-1', connectorId: 'conn-1', connectorVersion: '3.1.0'
    }
  });
  assert.equal(pA.status, 200);

  const pB = await request('/api/owner/printers/autoconnect', {
    method: 'POST', cookie: owner,
    body: {
      name: 'Brother DCP-T820DW', color: true, duplex: true, manual: false,
      portName: 'IP_192.168.1.44', driverName: 'Brother DCP-T820DW Printer', connectionType: 'TCP/IP Network',
      isDefault: false, paperSizes: ['A4', 'Legal'], resolutionDpi: 1200,
      machineName: 'SHOP-PC-1', connectorId: 'conn-1', connectorVersion: '3.1.0'
    }
  });
  assert.equal(pB.status, 200);

  // Both connectors check in
  assert.equal((await request('/api/device/heartbeat', { method: 'POST', token: pA.body.token })).status, 200);
  assert.equal((await request('/api/device/heartbeat', { method: 'POST', token: pB.body.token })).status, 200);

  // 2. Verify metadata persisted
  const list1 = await request('/api/owner/devices', { cookie: owner });
  assert.equal(list1.status, 200);
  assert.equal(list1.body.length, 2);
  const devA = list1.body.find(d => d.id === pA.body.id);
  const devB = list1.body.find(d => d.id === pB.body.id);
  assert.equal(devA.port_name, 'USB003');
  assert.deepEqual(devA.paper_sizes, ['A4', 'Letter']);
  assert.equal(devB.machine_name, 'SHOP-PC-1');

  // 3. Set Printer B as default
  const defRes = await request(`/api/owner/devices/${devB.id}/default`, { method: 'POST', cookie: owner });
  assert.equal(defRes.status, 200);
  const list2 = await request('/api/owner/devices', { cookie: owner });
  assert.equal(list2.body.find(d => d.id === devB.id).is_default, 1);
  assert.equal(list2.body.find(d => d.id === devA.id).is_default, 0);

  // 4. Targeted test print for Printer B: Printer A MUST NOT claim it!
  const tp = await request(`/api/owner/devices/${devB.id}/test-print`, { method: 'POST', cookie: owner });
  assert.equal(tp.status, 200);
  assert.ok(tp.body.orderId);

  const claimByA = await request('/api/device/claim', { method: 'POST', token: pA.body.token });
  assert.equal(claimByA.status, 200);
  assert.equal(claimByA.body, null, 'Printer A must never claim a test print targeted at Printer B');

  const claimByB = await request('/api/device/claim', { method: 'POST', token: pB.body.token });
  assert.equal(claimByB.status, 200);
  assert.equal(claimByB.body.id, tp.body.orderId, 'Printer B claims its own targeted test print');

  // Track test-print stage
  const tpStatus = await request(`/api/owner/devices/${devB.id}/test-print/${tp.body.orderId}`, { cookie: owner });
  assert.equal(tpStatus.status, 200);
  assert.equal(tpStatus.body.stage, 'claimed_by_connector');

  // 5. Diagnostics & Shop Isolation
  const diag = await request(`/api/owner/devices/${devB.id}/diagnostics`, { cookie: owner });
  assert.equal(diag.status, 200);
  assert.equal(diag.body.connector_id, 'conn-1');
  assert.equal(diag.body.recent_jobs.length, 1);

  await db.query("INSERT INTO users (id,email,password,role) VALUES ('u-iso','iso@x.test','x','owner')");
  await db.query("INSERT INTO shops (id,owner_id,slug,name,location,status) VALUES ('shop-iso','u-iso','iso-shop','Iso','Here','active')");
  await db.query("INSERT INTO devices (id,shop_id,name,token,active) VALUES ('dev-iso','shop-iso','Other','tok-iso',1)");
  assert.equal((await request('/api/owner/devices/dev-iso/diagnostics', { cookie: owner })).status, 404);

  // 6. Disconnect Printer A and Reconnect it (must reactivate active=1)
  assert.equal((await request(`/api/owner/devices/${devA.id}`, { method: 'DELETE', cookie: owner })).status, 200);
  const afterDel = await request('/api/owner/devices', { cookie: owner });
  assert.equal(afterDel.body.find(d => d.id === devA.id).active, 0);

  const reA = await request('/api/owner/printers/autoconnect', {
    method: 'POST', cookie: owner,
    body: { name: 'HP LaserJet 1020', color: false, duplex: false, manual: false }
  });
  assert.equal(reA.status, 200);
  const afterRe = await request('/api/owner/devices', { cookie: owner });
  assert.equal(afterRe.body.find(d => d.id === devA.id).active, 1);
});

test('local-bridge /set-default and /refresh endpoints work with trusted origin', async () => {
  let defaultCalled = '';
  let refreshCalled = false;
  const handler = createBridgeHandler({
    state: () => ({ base: 'http://localhost:3000', connectorId: 'c1', connectorVersion: '3.1.0', machineName: 'PC', linked: true, needsRelink: false, printer: 'P1', linkedPrinters: [] }),
    printers: async () => [],
    pair: async () => ({ printer: 'P1' }),
    setDefault: async ({ printer }) => { defaultCalled = printer; },
    refresh: async () => { refreshCalled = true; return { printers: [], lastScanAt: new Date().toISOString() }; }
  });
  const server = (await import('node:http')).createServer(handler);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const port = server.address().port;
    const r1 = await fetch(`http://127.0.0.1:${port}/set-default`, { method: 'POST', headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' }, body: JSON.stringify({ printer: 'HP LaserJet 1020' }) });
    assert.equal(r1.status, 200);
    assert.equal(defaultCalled, 'HP LaserJet 1020');
    const r2 = await fetch(`http://127.0.0.1:${port}/refresh`, { method: 'POST', headers: { Origin: 'http://localhost:3000' } });
    assert.equal(r2.status, 200);
    assert.equal(refreshCalled, true);
  } finally {
    await new Promise(r => server.close(r));
  }
});

test('the live dashboard can scan and rescan a new unpaired Windows connector', async t => {
  const production = 'https://printflow-2-0.onrender.com';
  const scannedAt = '2026-12-02T10:00:00.000Z';
  const rescannedAt = '2026-12-02T10:01:00.000Z';
  const printer = { name: 'Shop USB Printer', portName: 'USB001' };
  const unplugged = { ...printer, status: 'Offline' };
  let scanState = { lastScanAt: null, lastScanError: null };
  let scans = 0;
  let scanFailed = false;
  const server = (await import('node:http')).createServer(createBridgeHandler({
    state: () => ({ base: 'http://localhost:3000', linked: false, ...scanState }),
    drivers: async () => ['Shop USB Driver'],
    printers: async ({ fresh }) => {
      scans++;
      if (scanFailed) scanState.lastScanError = 'Windows could not read the printer queues.';
      else scanState = { lastScanAt: fresh ? rescannedAt : scannedAt, lastScanError: null };
      return [fresh ? unplugged : printer];
    }
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, { origin = production, method = 'GET' } = {}) => fetch(base + path, { method, headers: { Origin: origin } });

  const preflight = await request('/pair', { method: 'OPTIONS' });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), production);

  const initial = await request('/status?drivers=1');
  assert.equal(initial.status, 200);
  assert.equal(initial.headers.get('access-control-allow-origin'), production);
  const status = await initial.json();
  assert.equal(status.linked, false);
  assert.equal(status.lastScanAt, scannedAt);
  assert.deepEqual(status.printers, [printer]);
  assert.deepEqual(status.drivers, ['Shop USB Driver']);

  const retry = await request('/status?fresh=1&drivers=1');
  assert.equal(retry.status, 200);
  const refreshed = await retry.json();
  assert.deepEqual(refreshed.printers, [unplugged]);
  assert.equal(refreshed.lastScanAt, rescannedAt);

  scanFailed = true;
  const failed = await request('/status?fresh=1&drivers=1');
  const failedScan = await failed.json();
  assert.equal(failedScan.lastScanError, 'Windows could not read the printer queues.');
  assert.equal(failedScan.lastScanAt, rescannedAt);

  const unrelated = await request('/status', { origin: 'https://other.onrender.com' });
  assert.equal(unrelated.status, 403);
  assert.equal(unrelated.headers.get('access-control-allow-origin'), null);
  await unrelated.json();
  assert.equal(scans, 3);
});

test('shop-scoped connector pairing prevents silent shop hijacking, supports transfer, device release, and last-printer disconnect', async t => {
  const { request, owner } = await startServer(t);
  const pt1 = await request('/api/owner/connectors/pairing-token', { method: 'POST', cookie: owner });
  assert.equal(pt1.status, 200);
  assert.ok(pt1.body.pairingToken);

  const pair1 = await request('/api/owner/connectors/pair', {
    method: 'POST', cookie: owner,
    body: { connectorId: 'conn-multi-1', machineId: 'm1', machineName: 'SHOP-PC', version: '3.1.0', pairingToken: pt1.body.pairingToken }
  });
  assert.equal(pair1.status, 200);
  assert.equal(pair1.body.shopId, 'shop-demo');

  // Reusing a pairing token fails
  const replay = await request('/api/owner/connectors/pair', {
    method: 'POST', cookie: owner,
    body: { connectorId: 'conn-multi-1', pairingToken: pt1.body.pairingToken }
  });
  assert.equal(replay.status, 400);

  // Connect two printers on shop-demo using this connector
  const dev1 = await request('/api/owner/printers/autoconnect', {
    method: 'POST', cookie: owner,
    body: { name: 'HP LaserJet 1020', connectorId: 'conn-multi-1' }
  });
  assert.equal(dev1.status, 200);
  assert.equal((await request('/api/device/heartbeat', { method: 'POST', token: dev1.body.token })).status, 200);

  const dev2 = await request('/api/owner/printers/autoconnect', {
    method: 'POST', cookie: owner,
    body: { name: 'Brother DCP-T820DW', connectorId: 'conn-multi-1' }
  });
  assert.equal(dev2.status, 200);
  assert.equal((await request('/api/device/heartbeat', { method: 'POST', token: dev2.body.token })).status, 200);

  // Register and sign in as a second shop owner on the same PC
  const reg2 = await request('/api/auth/register', {
    method: 'POST',
    body: { email: 'shop2@x.test', password: 'AnotherStrongPassword!2026', name: 'Digital Store Two', location: 'Main Street', acceptTerms: true }
  });
  assert.equal(reg2.status, 201);
  const login2 = await request('/api/auth/login', {
    method: 'POST',
    body: { email: 'shop2@x.test', password: 'AnotherStrongPassword!2026' }
  });
  assert.equal(login2.status, 200);
  const owner2 = login2.cookie;

  // Shop 2 calling /release on Shop 1's connector fails (404), as expected
  assert.equal((await request('/api/owner/connectors/release', {
    method: 'POST', cookie: owner2, body: { connectorId: 'conn-multi-1' }
  })).status, 404);

  // Shop 2 querying /api/owner/connectors?connectorId=... immediately sees the ownership conflict
  const preCheck = await request('/api/owner/connectors?connectorId=conn-multi-1', { cookie: owner2 });
  assert.equal(preCheck.status, 200);
  assert.deepEqual(preCheck.body.conflict, { connectorId: 'conn-multi-1', elsewhere: true });

  // Shop 2 trying to pair without transfer gets 409 with structured ownership_conflict details
  const pt2a = await request('/api/owner/connectors/pairing-token', { method: 'POST', cookie: owner2 });
  const conflict = await request('/api/owner/connectors/pair', {
    method: 'POST', cookie: owner2,
    body: { connectorId: 'conn-multi-1', pairingToken: pt2a.body.pairingToken }
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'connector.ownership_conflict');
  assert.doesNotMatch(JSON.stringify(conflict.body), /Campus Print Studio/, 'another shop is never named');

  // Transfer without pairingToken is rejected (400)
  const noTok = await request('/api/owner/connectors/pair', {
    method: 'POST', cookie: owner2,
    body: { connectorId: 'conn-multi-1', transfer: true }
  });
  assert.equal(noTok.status, 400);

  // Pairing token was NOT consumed by the rolled-back 409, so transfer succeeds with it!
  const transfer = await request('/api/owner/connectors/pair', {
    method: 'POST', cookie: owner2,
    body: { connectorId: 'conn-multi-1', machineId: 'm1', machineName: 'SHOP-PC', version: '3.1.0', pairingToken: pt2a.body.pairingToken, transfer: true }
  });
  assert.equal(transfer.status, 200);
  assert.equal(transfer.body.transferred, true);
  assert.equal(transfer.body.shopName, 'Digital Store Two');

  // Old shop's devices were deactivated and their tokens immediately rejected (401)
  assert.equal((await request('/api/device/heartbeat', { method: 'POST', token: dev1.body.token })).status, 401);
  assert.equal((await request('/api/device/heartbeat', { method: 'POST', token: dev2.body.token })).status, 401);

  // New shop can now connect its printer on the transferred connector
  const devShop2 = await request('/api/owner/printers/autoconnect', {
    method: 'POST', cookie: owner2,
    body: { name: 'HP LaserJet 1020', connectorId: 'conn-multi-1' }
  });
  assert.equal(devShop2.status, 200);
  const beat2 = await request('/api/device/heartbeat', { method: 'POST', token: devShop2.body.token });
  assert.equal(beat2.status, 200);
  assert.equal(beat2.body.shopName, 'Digital Store Two');

  // Connector self-release via /api/device/release revokes ownership so Shop 1 can pair back cleanly
  const selfRel = await request('/api/device/release', {
    method: 'POST', token: devShop2.body.token, body: { connectorId: 'conn-multi-1' }
  });
  assert.equal(selfRel.status, 200);
  assert.equal((await request('/api/device/heartbeat', { method: 'POST', token: devShop2.body.token })).status, 401);

  const ptBack = await request('/api/owner/connectors/pairing-token', { method: 'POST', cookie: owner });
  const pairBack = await request('/api/owner/connectors/pair', {
    method: 'POST', cookie: owner,
    body: { connectorId: 'conn-multi-1', pairingToken: ptBack.body.pairingToken }
  });
  assert.equal(pairBack.status, 200);

  // Reconnect both devices on Shop 1; disconnecting one keeps connector active, disconnecting the last revokes it
  const re1 = await request('/api/owner/printers/autoconnect', { method: 'POST', cookie: owner, body: { name: 'HP LaserJet 1020', connectorId: 'conn-multi-1' } });
  const re2 = await request('/api/owner/printers/autoconnect', { method: 'POST', cookie: owner, body: { name: 'Brother DCP-T820DW', connectorId: 'conn-multi-1' } });
  assert.equal((await request(`/api/owner/devices/${re1.body.id}`, { method: 'DELETE', cookie: owner })).status, 200);
  assert.equal((await request('/api/owner/connectors', { cookie: owner })).body.connectors[0].status, 'active');
  assert.equal((await request(`/api/owner/devices/${re2.body.id}`, { method: 'DELETE', cookie: owner })).status, 200);
  assert.equal((await request('/api/owner/connectors', { cookie: owner })).body.connectors[0].status, 'revoked');

  // Device with NULL connector_id is still deactivated when /api/device/release passes connectorId
  const legacyDev = await request('/api/owner/printers/autoconnect', { method: 'POST', cookie: owner, body: { name: 'Legacy Queue' } });
  assert.equal(legacyDev.status, 200);
  const legacyRel = await request('/api/device/release', { method: 'POST', token: legacyDev.body.token, body: { connectorId: 'conn-multi-1' } });
  assert.equal(legacyRel.status, 200);
  assert.equal((await request('/api/device/heartbeat', { method: 'POST', token: legacyDev.body.token })).status, 401);
});

test('same shop supports multiple PCs with identical printer names and clean system switching', async t => {
  const { request, owner } = await startServer(t);

  // Pair PC-1 and PC-2 to the same shop
  const pt1 = await request('/api/owner/connectors/pairing-token', { method: 'POST', cookie: owner });
  assert.equal((await request('/api/owner/connectors/pair', {
    method: 'POST', cookie: owner,
    body: { connectorId: 'conn-pc-1', machineId: 'm-pc1', machineName: 'COUNTER-1', version: '3.1.0', pairingToken: pt1.body.pairingToken }
  })).status, 200);

  const pt2 = await request('/api/owner/connectors/pairing-token', { method: 'POST', cookie: owner });
  assert.equal((await request('/api/owner/connectors/pair', {
    method: 'POST', cookie: owner,
    body: { connectorId: 'conn-pc-2', machineId: 'm-pc2', machineName: 'COUNTER-2', version: '3.1.0', pairingToken: pt2.body.pairingToken }
  })).status, 200);

  // Both PCs connect a printer with the exact same Windows queue name simultaneously
  const d1 = await request('/api/owner/printers/autoconnect', {
    method: 'POST', cookie: owner,
    body: { name: 'HP LaserJet 1020', connectorId: 'conn-pc-1', machineName: 'COUNTER-1' }
  });
  const d2 = await request('/api/owner/printers/autoconnect', {
    method: 'POST', cookie: owner,
    body: { name: 'HP LaserJet 1020', connectorId: 'conn-pc-2', machineName: 'COUNTER-2' }
  });
  assert.equal(d1.status, 200);
  assert.equal(d2.status, 200);
  assert.notEqual(d1.body.id, d2.body.id, 'each PC gets its own independent device record');

  // Both PCs heartbeat and report scanned printers without clobbering each other
  assert.equal((await request('/api/device/heartbeat', { method: 'POST', token: d1.body.token })).status, 200);
  assert.equal((await request('/api/device/heartbeat', { method: 'POST', token: d2.body.token })).status, 200);
  await request('/api/device/printers/scanned', {
    method: 'POST', token: d1.body.token,
    body: { printers: [{ name: 'HP LaserJet 1020' }, { name: 'PC1 Extra' }], connector: { id: 'conn-pc-1', machineName: 'COUNTER-1' } }
  });
  await request('/api/device/printers/scanned', {
    method: 'POST', token: d2.body.token,
    body: { printers: [{ name: 'HP LaserJet 1020' }, { name: 'PC2 Extra' }], connector: { id: 'conn-pc-2', machineName: 'COUNTER-2' } }
  });
  const scanned = await request('/api/owner/printers/scan', { cookie: owner });
  const names = scanned.body.map(p => p.name);
  assert.ok(names.includes('PC1 Extra') && names.includes('PC2 Extra'), 'scanned printers from multiple PCs are merged');

  const list = await request('/api/owner/devices', { cookie: owner });
  assert.equal(list.body.filter(d => d.active).length, 2);

  // Now simulate replacing COUNTER-1 with a new PC-3 (COUNTER-3) via replaceDeviceId
  const pt3 = await request('/api/owner/connectors/pairing-token', { method: 'POST', cookie: owner });
  assert.equal((await request('/api/owner/connectors/pair', {
    method: 'POST', cookie: owner,
    body: { connectorId: 'conn-pc-3', machineId: 'm-pc3', machineName: 'COUNTER-3', version: '3.1.0', pairingToken: pt3.body.pairingToken }
  })).status, 200);

  const d3 = await request('/api/owner/printers/autoconnect', {
    method: 'POST', cookie: owner,
    body: { name: 'HP LaserJet 1020', connectorId: 'conn-pc-3', machineName: 'COUNTER-3', replaceDeviceId: d1.body.id }
  });
  assert.equal(d3.status, 200);
  assert.equal((await request('/api/device/heartbeat', { method: 'POST', token: d3.body.token })).status, 200);
  assert.equal((await request('/api/device/heartbeat', { method: 'POST', token: d1.body.token })).status, 401, 'old COUNTER-1 device is deactivated');
  assert.equal((await request('/api/device/heartbeat', { method: 'POST', token: d2.body.token })).status, 200, 'COUNTER-2 stays active');

  // COUNTER-1 connector is automatically revoked because it has no remaining active printers, and its scanned list is cleared
  const conns = (await request('/api/owner/connectors', { cookie: owner })).body.connectors;
  assert.equal(conns.find(c => c.id === 'conn-pc-1').status, 'revoked');
  assert.equal(conns.find(c => c.id === 'conn-pc-2').status, 'active');
  assert.equal(conns.find(c => c.id === 'conn-pc-3').status, 'active');

  const scannedAfter = (await request('/api/owner/printers/scan', { cookie: owner })).body.map(p => p.name);
  assert.equal(scannedAfter.includes('PC1 Extra'), false, 'retired PC scanned printers are removed');
  assert.equal(scannedAfter.includes('PC2 Extra'), true, 'active PC2 scanned printers remain');
});

test('printer-connect UI end-to-end: cross-shop transfer, broken-state recovery, rollback, and disconnect', async t => {
  const { upsertPrinter, removePrinter, normalizeConfig } = await import('../connector/config.js');
  const { createServer } = await import('node:http');
  const db = await openDatabase({ url: null, path: ':memory:' });
  const service = await createApp({ database: db });
  const srv = service.app.listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const serverBase = `http://127.0.0.1:${srv.address().port}`;

  // Simulated Windows connector backed by real connector/config.js + real createBridgeHandler
  let cfg = normalizeConfig({ ConnectorId: 'ui-conn-1', Url: serverBase });
  let shopId = null;
  let shopName = null;
  let workers = new Map();
  let failNextBridgePair = false;
  const bridgeHandler = createBridgeHandler({
    state: () => {
      const list = [...workers.values()];
      return {
        base: cfg.Url || serverBase,
        connectorId: cfg.ConnectorId,
        connectorVersion: '3.1.1',
        machineId: 'ui-m1',
        machineName: 'SHOP-UI-PC',
        shopId,
        shopName,
        lastHeartbeatAt: list[0]?.lastHeartbeatAt || null,
        lastScanAt: new Date().toISOString(),
        lastScanError: null,
        linked: list.some(w => !w.authFailed),
        needsRelink: list.length > 0 && list.every(w => w.authFailed),
        printer: list[0]?.name || '',
        linkedPrinters: list.map(w => ({ name: w.name, authFailed: w.authFailed }))
      };
    },
    printers: async () => [{ name: 'HP LaserJet 1020', portName: 'USB001', driverName: 'HP LaserJet 1020', connectionType: 'Wired USB Cable', isWired: true, isWifi: false, isDefault: true, color: false, duplex: false, windowsState: 'ready', windowsBlocking: false, verified: true, paperSizes: ['A4'] }],
    drivers: async () => [],
    pair: async ({ url, token, printer, shopId: reqShopId, shopName: reqShopName, replace = false }) => {
      if (failNextBridgePair) { failNextBridgePair = false; throw Object.assign(new Error('Simulated bridge failure'), { status: 500 }); }
      const beatRes = await fetch(url + '/api/device/heartbeat', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ connectorId: cfg.ConnectorId, machineName: 'SHOP-UI-PC', version: '3.1.1' })
      });
      const beat = await beatRes.json();
      if (!beatRes.ok) throw Object.assign(new Error(beat.error || 'Rejected'), { status: 400 });
      const resShopId = beat.shopId || reqShopId;
      const resShopName = beat.shopName || reqShopName;
      cfg = upsertPrinter(cfg, { url, name: printer, token, shopId: resShopId, shopName: resShopName, replace });
      if (replace || (shopId && resShopId && shopId !== resShopId)) workers.clear();
      shopId = resShopId;
      shopName = resShopName;
      workers.set(printer.toLowerCase(), { name: printer, token, authFailed: false, lastHeartbeatAt: new Date().toISOString() });
      return { printer, shopId, shopName };
    },
    unpair: async ({ printer }) => {
      workers.delete(printer.toLowerCase());
      cfg = removePrinter(cfg, printer);
      if (!cfg.Printers.length) { shopId = null; shopName = null; }
      return { printer, remaining: workers.size };
    },
    release: async () => {
      const active = [...workers.values()].find(w => !w.authFailed);
      if (active) {
        await fetch(serverBase + '/api/device/release', {
          method: 'POST',
          headers: { Authorization: `Bearer ${active.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ connectorId: cfg.ConnectorId })
        }).catch(() => {});
      }
      workers.clear();
      shopId = null;
      shopName = null;
      cfg = normalizeConfig({ ...cfg, Printers: [], ShopId: null, ShopName: null, Token: '', Printer: '' });
      return { released: true };
    }
  });
  const bridgeSrv = createServer(bridgeHandler);
  await new Promise(r => bridgeSrv.listen(0, '127.0.0.1', r));
  const bridgeBase = `http://127.0.0.1:${bridgeSrv.address().port}`;
  const { stopUpdates } = await import('../public/live.js');
  t.after(async () => {
    stopUpdates();
    await new Promise(r => bridgeSrv.close(r));
    await new Promise(r => srv.close(r));
    await service.close();
  });

  // Minimal DOM + browser globals shim to execute real public/printer-connect.js
  function parseAttrs(str) {
    const attrs = {};
    const re = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
    let m;
    while ((m = re.exec(str))) attrs[m[1]] = m[2] ?? '';
    return attrs;
  }
  class FakeEl {
    constructor(tag, attrs = {}) {
      this.tagName = tag.toUpperCase();
      this.attrs = attrs;
      this.dataset = {};
      for (const [k, v] of Object.entries(attrs)) {
        if (k.startsWith('data-')) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          this.dataset[camel] = v;
        }
      }
      this.id = attrs.id || '';
      this.disabled = 'disabled' in attrs;
      this.textContent = '';
      this.listeners = {};
    }
    addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); }
    set onclick(fn) { this.listeners.click = fn ? [fn] : []; }
    async click() {
      const ev = { currentTarget: this, target: this, preventDefault() {} };
      for (const fn of (this.listeners.click || [])) await fn(ev);
    }
  }
  let currentHtml = '';
  let elements = [];
  const doc = {
    activeElement: null,
    hidden: false,
    body: {},
    querySelectorAll(sel) {
      const attrMatch = sel.match(/^\[([a-zA-Z0-9_-]+)\]$/);
      if (attrMatch) return elements.filter(el => attrMatch[1] in el.attrs);
      return [];
    },
    querySelector(sel) {
      if (sel.startsWith('#')) return elements.find(el => el.id === sel.slice(1)) || null;
      return null;
    },
    getElementById(id) { return elements.find(el => el.id === id) || null; }
  };
  const prevGlobals = {
    document: globalThis.document,
    location: globalThis.location,
    confirm: globalThis.confirm,
    fetch: globalThis.fetch
  };
  let confirmAnswer = true;
  let activeCookie = '';
  const notices = [];
  const origFetch = prevGlobals.fetch;
  globalThis.document = doc;
  globalThis.location = { origin: serverBase };
  globalThis.confirm = () => confirmAnswer;
  globalThis.fetch = (url, init = {}) => {
    const target = String(url);
    if (target.startsWith('http://127.0.0.1:17650')) {
      return origFetch(bridgeBase + target.slice('http://127.0.0.1:17650'.length), {
        ...init,
        headers: { ...(init.headers || {}), Origin: serverBase }
      });
    }
    return origFetch(url, init);
  };
  t.after(() => {
    globalThis.document = prevGlobals.document;
    globalThis.location = prevGlobals.location;
    globalThis.confirm = prevGlobals.confirm;
    globalThis.fetch = prevGlobals.fetch;
  });

  const api = async (path, { method = 'GET', body } = {}) => {
    const res = await origFetch(serverBase + path, {
      method,
      headers: {
        Origin: serverBase,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(activeCookie ? { Cookie: activeCookie } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || 'Failed'), { status: res.status, details: data });
    return data;
  };
  const escape = v => String(v ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const workspace = html => {
    currentHtml = html;
    elements = [];
    const tagRe = /<(button|input|form)\b([^>]*)>/gi;
    let m;
    while ((m = tagRe.exec(html))) elements.push(new FakeEl(m[1], parseAttrs(m[2])));
  };
  const notify = msg => notices.push(msg);

  const { renderPrinterConnectPage } = await import('../public/printer-connect.js');

  // 1. Login as Shop 1 and connect HP LaserJet 1020 via UI
  const l1 = await origFetch(serverBase + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: serverBase },
    body: JSON.stringify({ email: 'owner@smartprint.local', password: 'SmartPrintDemo!2026' })
  });
  activeCookie = l1.headers.get('set-cookie').split(';')[0];

  await renderPrinterConnectPage({ api, workspace, escape, notify });
  let connectBtn = elements.find(e => 'data-pc-connect' in e.attrs && !e.disabled);
  assert.ok(connectBtn, 'Shop 1 sees enabled Connect button');
  await connectBtn.click();
  assert.equal(cfg.ShopId, 'shop-demo');
  assert.equal(cfg.Printers.length, 1);

  // 2. Register & sign in as Shop 2 ("Digital Store Two") on the same PC
  await origFetch(serverBase + '/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: serverBase },
    body: JSON.stringify({ email: 'ui-shop2@x.test', password: 'AnotherStrongPassword!2026', name: 'Digital Store Two', location: 'Market Road', acceptTerms: true })
  });
  const l2 = await origFetch(serverBase + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: serverBase },
    body: JSON.stringify({ email: 'ui-shop2@x.test', password: 'AnotherStrongPassword!2026' })
  });
  activeCookie = l2.headers.get('set-cookie').split(';')[0];

  // Opening Printers on Shop 2 shows ownership conflict banner and disables Connect
  await renderPrinterConnectPage({ api, workspace, escape, notify });
  assert.match(currentHtml, /This computer is not set up for your shop yet/);
  assert.doesNotMatch(currentHtml, /Campus Print Studio/, 'another shop is never named');
  const releaseBtn = doc.getElementById('pc-release-transfer');
  assert.ok(releaseBtn);
  assert.equal(elements.find(e => 'data-pc-connect' in e.attrs).disabled, true);

  // Clicking "Release & Pair to This Shop" transfers ownership and unblocks Connect
  confirmAnswer = true;
  await releaseBtn.click();
  assert.equal(cfg.Printers.length, 0);
  assert.equal(shopId, null);
  connectBtn = elements.find(e => 'data-pc-connect' in e.attrs && !e.disabled);
  assert.ok(connectBtn, 'Connect is enabled after Release & Pair');

  // If local bridge /pair fails on Connect, newly created Shop 2 device row is rolled back
  failNextBridgePair = true;
  await connectBtn.click();
  assert.equal((await api('/api/owner/devices')).filter(d => d.active).length, 0, 'failed bridge pair rolls back device row');

  // Connecting succeeds on retry
  connectBtn = elements.find(e => 'data-pc-connect' in e.attrs && !e.disabled);
  await connectBtn.click();
  const shop2Devs = await api('/api/owner/devices');
  assert.equal(shop2Devs.filter(d => d.active).length, 1);
  assert.equal(shopName, 'Digital Store Two');

  // 3. Simulate pre-fix broken state: local settings.json wiped while server still owns ui-conn-1 under Shop 2
  workers.clear();
  shopId = null;
  shopName = null;
  cfg = normalizeConfig({ ConnectorId: 'ui-conn-1', Url: serverBase, Printers: [] });

  // Switch back to Shop 1: page load immediately detects server-side conflict via ?connectorId=
  activeCookie = l1.headers.get('set-cookie').split(';')[0];
  await renderPrinterConnectPage({ api, workspace, escape, notify });
  assert.doesNotMatch(currentHtml, /Digital Store Two/);
  assert.ok(doc.getElementById('pc-release-transfer'));

  // Release & connect Shop 1 cleanly
  await doc.getElementById('pc-release-transfer').click();
  await elements.find(e => 'data-pc-connect' in e.attrs && !e.disabled).click();
  assert.equal(cfg.ShopId, 'shop-demo');

  // 4. Test direct Connect 409 recovery path (e.g., if Shop 2 page was loaded before Shop 1 paired, then Shop 2 clicks Connect)
  // Simulate Shop 2 having loaded page when connector was unowned, while Shop 1 now owns ui-conn-1
  const pt2direct = await api('/api/owner/connectors/pairing-token', { method: 'POST' }); // Shop 1 is active
  void pt2direct;
  workers.clear(); shopId = null; shopName = null;
  cfg = normalizeConfig({ ConnectorId: 'ui-conn-1', Url: serverBase, Printers: [] });
  activeCookie = l2.headers.get('set-cookie').split(';')[0];
  // Temporarily make ?connectorId check return null on render by hiding connectorId during render? No, easier:
  // Render Shop 2 while ui-conn-1 is revoked, then Shop 1 pairs ui-conn-1 behind the scenes, then Shop 2 clicks Connect!
  await api('/api/owner/connectors/pair', { method: 'POST', body: { connectorId: 'ui-conn-1', pairingToken: (await api('/api/owner/connectors/pairing-token', { method: 'POST' })).pairingToken, transfer: true } });
  await api('/api/owner/connectors/release', { method: 'POST', body: { connectorId: 'ui-conn-1' } });
  await renderPrinterConnectPage({ api, workspace, escape, notify });
  let staleConnectBtn = elements.find(e => 'data-pc-connect' in e.attrs && !e.disabled);
  assert.ok(staleConnectBtn);
  // Now Shop 1 pairs ui-conn-1 in the background before Shop 2 clicks Connect
  activeCookie = l1.headers.get('set-cookie').split(';')[0];
  await api('/api/owner/connectors/pair', { method: 'POST', body: { connectorId: 'ui-conn-1', pairingToken: (await api('/api/owner/connectors/pairing-token', { method: 'POST' })).pairingToken } });
  // Clicking Cancel aborts cleanly, re-renders, and detects the new conflict banner
  activeCookie = l2.headers.get('set-cookie').split(';')[0];
  confirmAnswer = false;
  await staleConnectBtn.click();
  assert.equal((await api('/api/owner/devices')).filter(d => d.active).length, 0, 'cancelling transfer does not connect');
  assert.ok(doc.getElementById('pc-release-transfer'), 're-render after cancel surfaces the conflict banner');

  // Repeat stale-tab race with confirmAnswer = true to verify direct Connect 409 recovery path
  await api('/api/owner/connectors/pair', { method: 'POST', body: { connectorId: 'ui-conn-1', pairingToken: (await api('/api/owner/connectors/pairing-token', { method: 'POST' })).pairingToken, transfer: true } });
  await api('/api/owner/connectors/release', { method: 'POST', body: { connectorId: 'ui-conn-1' } });
  await renderPrinterConnectPage({ api, workspace, escape, notify });
  staleConnectBtn = elements.find(e => 'data-pc-connect' in e.attrs && !e.disabled);
  assert.ok(staleConnectBtn);
  activeCookie = l1.headers.get('set-cookie').split(';')[0];
  await api('/api/owner/connectors/pair', { method: 'POST', body: { connectorId: 'ui-conn-1', pairingToken: (await api('/api/owner/connectors/pairing-token', { method: 'POST' })).pairingToken } });
  activeCookie = l2.headers.get('set-cookie').split(';')[0];
  confirmAnswer = true;
  await staleConnectBtn.click();
  const shop2Id = (await api('/api/owner/connectors')).shop.id;
  assert.equal(cfg.ShopId, shop2Id, 'direct Connect 409 recovery transfers and connects to Shop 2');

  // Disconnect last printer via UI revokes connector and clears local ShopId
  const discBtn = elements.find(e => 'data-pc-disconnect' in e.attrs);
  assert.ok(discBtn);
  await discBtn.click();
  assert.equal(cfg.ShopId, null);
  assert.equal(cfg.Printers.length, 0);
  assert.equal((await api('/api/owner/connectors')).connectors[0].status, 'revoked');

  // 3. Foreign software / different-origin connector (e.g. AkyTeq on localhost:3001) is completely ignored
  globalThis.fetch = (url, init = {}) => {
    const target = String(url);
    if (target.startsWith('http://127.0.0.1:17650/status') || target.startsWith('http://localhost:17650/status') ||
        target.startsWith('http://127.0.0.1:17651/status') || target.startsWith('http://localhost:17651/status')) {
      return Promise.resolve(Response.json({
        app: 'smartprint-connector',
        linked: true,
        server: 'http://localhost:3001',
        shopId: 'akyteq-shop',
        shopName: 'AkyTeq'
      }));
    }
    return origFetch(url, init);
  };
  await renderPrinterConnectPage({ api, workspace, escape, notify });
  assert.doesNotMatch(currentHtml, /AkyTeq/);
  assert.doesNotMatch(currentHtml, /localhost:3001/);
  assert.doesNotMatch(currentHtml, /This computer is not set up for your shop yet/);
});

test('cloud-relay auto-connect connects ready physical printers, skips virtual/offline, and respects owner requirements', async t => {
  const { db, request, owner } = await startServer(t);
  const pt = await request('/api/owner/connectors/pairing-token', { method: 'POST', cookie: owner });
  assert.equal(pt.status, 200);

  const reg = await request('/api/connector/register', {
    method: 'POST',
    body: {
      connectorId: 'conn-auto-1',
      machineId: 'm-auto-1',
      machineName: 'AUTO-SHOP-PC',
      version: '3.2.0',
      pairingToken: pt.body.pairingToken
    }
  });
  assert.equal(reg.status, 200);
  const connTok = reg.body.connectorToken;
  assert.ok(connTok);

  const scannedList = [
    { name: 'Canon PIXMA Ready', portName: 'USB001', driverName: 'Canon G3010', connectionType: 'Wired USB Cable', color: true, duplex: false, isDefault: true, isVirtual: false, windowsBlocking: false },
    { name: 'HP LaserJet Ready', portName: 'IP_192.168.1.90', driverName: 'HP LaserJet Pro', connectionType: 'TCP/IP Network', color: false, duplex: true, isDefault: false, isVirtual: false, windowsBlocking: false },
    { name: 'Microsoft Print to PDF', portName: 'PORTPROMPT:', driverName: 'Microsoft Print To PDF', isVirtual: true, windowsBlocking: false },
    { name: 'Epson Unplugged USB', portName: 'USB002', driverName: 'Epson L3250', isVirtual: false, windowsBlocking: true, windowsState: 'usb_missing' }
  ];

  const sync1 = await request('/api/connector/printers/autoconnect', {
    method: 'POST',
    token: connTok,
    body: { printers: scannedList, respectManualDisconnect: true, alreadyLinked: [] }
  });
  assert.equal(sync1.status, 200);
  assert.equal(sync1.body.connected.length, 2);
  assert.deepEqual(sync1.body.connected.map(p => p.name).sort(), ['Canon PIXMA Ready', 'HP LaserJet Ready']);

  const devs1 = await request('/api/owner/devices', { cookie: owner });
  assert.equal(devs1.body.filter(d => d.active).length, 2);
  const canon = devs1.body.find(d => d.name === 'Canon PIXMA Ready');
  const hp = devs1.body.find(d => d.name === 'HP LaserJet Ready');
  assert.equal(canon.color, 1);
  assert.equal(hp.duplex, 1);

  // Shop owner customizes Canon capabilities manually and disconnects HP
  const customize = await request(`/api/owner/devices/${canon.id}`, {
    method: 'PATCH',
    cookie: owner,
    body: { color: false, duplex: true }
  });
  assert.equal(customize.status, 200);
  const delHp = await request(`/api/owner/devices/${hp.id}`, { method: 'DELETE', cookie: owner });
  assert.equal(delHp.status, 200);

  // Re-sync respects manual disconnect for HP and keeps owner requirements on Canon
  const sync2 = await request('/api/connector/printers/autoconnect', {
    method: 'POST',
    token: connTok,
    body: { printers: scannedList, respectManualDisconnect: true, alreadyLinked: ['Canon PIXMA Ready'] }
  });
  assert.equal(sync2.status, 200);
  assert.equal(sync2.body.connected.length, 0);
  assert.ok(sync2.body.skipped.some(s => s.name === 'HP LaserJet Ready' && s.reason === 'manually_disconnected'));
  assert.ok(sync2.body.skipped.some(s => s.name === 'Canon PIXMA Ready' && s.reason === 'already_linked'));

  const devs2 = await request('/api/owner/devices', { cookie: owner });
  const canonAfter = devs2.body.find(d => d.id === canon.id);
  const hpAfter = devs2.body.find(d => d.id === hp.id);
  assert.equal(canonAfter.cap_source, 'manual');
  assert.equal(canonAfter.color, 0);
  assert.equal(canonAfter.duplex, 1);
  assert.equal(hpAfter.active, 0);

  // Explicit reconnect when respectManualDisconnect: false re-enables HP
  const sync3 = await request('/api/connector/printers/autoconnect', {
    method: 'POST',
    token: connTok,
    body: { printers: [scannedList[1]], respectManualDisconnect: false }
  });
  assert.equal(sync3.status, 200);
  assert.equal(sync3.body.connected.length, 1);
  const devs3 = await request('/api/owner/devices', { cookie: owner });
  assert.equal(devs3.body.find(d => d.id === hp.id).active, 1);
  void db;
});

test('browser Scan Printers auto-connects ready physical printers and displays printers page directly', async t => {
  const { normalizeConfig } = await import('../connector/config.js');
  const db = await openDatabase({ url: null, path: ':memory:' });
  const service = await createApp({ database: db });
  const srv = service.app.listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const serverBase = `http://127.0.0.1:${srv.address().port}`;
  const { createServer } = await import('node:http');

  let cfg = normalizeConfig({ ConnectorId: 'ui-scan-conn', Url: serverBase, Printers: [] });
  let shopId = null;
  let shopName = null;
  const workers = new Map();
  const scannedPrinters = [
    { name: 'Brother Auto Ready', portName: 'USB004', driverName: 'Brother HL-L2350DW', connectionType: 'Wired USB Cable', color: false, duplex: true, isDefault: true, isVirtual: false, windowsBlocking: false },
    { name: 'Epson Offline', portName: 'USB005', driverName: 'Epson L3150', connectionType: 'Wired USB Cable', color: true, duplex: false, isDefault: false, isVirtual: false, windowsBlocking: true, windowsState: 'offline' }
  ];

  const bridgeSrv = createServer(createBridgeHandler({
    state: () => ({
      base: serverBase,
      connectorId: cfg.ConnectorId,
      connectorVersion: '3.2.0',
      machineId: 'scan-mach-1',
      machineName: 'SCAN-PC',
      shopId,
      shopName,
      linked: workers.size > 0,
      needsRelink: false,
      printer: [...workers.values()][0]?.name || '',
      linkedPrinters: [...workers.values()].map(w => ({ name: w.name, authFailed: false }))
    }),
    printers: async () => scannedPrinters,
    drivers: async () => [],
    pair: async ({ url, token, printer, shopId: reqShopId, shopName: reqShopName }) => {
      shopId = reqShopId;
      shopName = reqShopName;
      cfg = normalizeConfig({ ...cfg, Url: url, ShopId: shopId, ShopName: shopName });
      workers.set(printer.toLowerCase(), { name: printer, token });
      return { printer, shopId, shopName };
    }
  }));
  await new Promise(r => bridgeSrv.listen(0, '127.0.0.1', r));
  const bridgeBase = `http://127.0.0.1:${bridgeSrv.address().port}`;
  const { stopUpdates } = await import('../public/live.js');

  class FakeEl {
    constructor(tag, attrs = {}) {
      this.tagName = tag.toUpperCase();
      this.attrs = attrs;
      this.id = attrs.id || '';
      this.disabled = 'disabled' in attrs;
      this.textContent = '';
      this.listeners = {};
    }
    addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); }
    set onclick(fn) { this.listeners.click = fn ? [fn] : []; }
    async click() {
      const ev = { currentTarget: this, target: this, preventDefault() {} };
      for (const fn of (this.listeners.click || [])) await fn(ev);
    }
  }
  let currentHtml = '';
  let elements = [];
  const doc = {
    activeElement: null,
    hidden: false,
    body: {},
    querySelectorAll(sel) {
      const attrMatch = sel.match(/^\[([a-zA-Z0-9_-]+)\]$/);
      if (attrMatch) return elements.filter(el => attrMatch[1] in el.attrs);
      return [];
    },
    querySelector(sel) {
      if (sel.startsWith('#')) return elements.find(el => el.id === sel.slice(1)) || null;
      return null;
    },
    getElementById(id) { return elements.find(el => el.id === id) || null; }
  };
  const prevGlobals = {
    document: globalThis.document,
    location: globalThis.location,
    confirm: globalThis.confirm,
    fetch: globalThis.fetch
  };
  const notices = [];
  const origFetch = prevGlobals.fetch;
  globalThis.document = doc;
  globalThis.location = { origin: serverBase };
  globalThis.confirm = () => true;
  globalThis.fetch = (url, init = {}) => {
    const target = String(url);
    if (target.startsWith('http://127.0.0.1:17650')) {
      return origFetch(bridgeBase + target.slice('http://127.0.0.1:17650'.length), {
        ...init,
        headers: { ...(init.headers || {}), Origin: serverBase }
      });
    }
    return origFetch(url, init);
  };
  t.after(async () => {
    stopUpdates();
    globalThis.document = prevGlobals.document;
    globalThis.location = prevGlobals.location;
    globalThis.confirm = prevGlobals.confirm;
    globalThis.fetch = prevGlobals.fetch;
    await new Promise(r => bridgeSrv.close(r));
    await new Promise(r => srv.close(r));
    await service.close();
  });

  const login = await origFetch(serverBase + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: serverBase },
    body: JSON.stringify({ email: 'owner@smartprint.local', password: 'SmartPrintDemo!2026' })
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const api = async (path, { method = 'GET', body } = {}) => {
    const res = await origFetch(serverBase + path, {
      method,
      headers: { Origin: serverBase, Cookie: cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || 'Failed'), { status: res.status, details: data });
    return data;
  };
  const escape = v => String(v ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const workspace = html => {
    currentHtml = html;
    elements = [];
    const tagRe = /<(button|input|form)\b([^>]*)>/gi;
    let m;
    while ((m = tagRe.exec(html))) {
      const attrs = {};
      const attrRe = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
      let a;
      while ((a = attrRe.exec(m[2]))) attrs[a[1]] = a[2] ?? '';
      elements.push(new FakeEl(m[1], attrs));
    }
  };
  const { renderPrinterConnectPage } = await import('../public/printer-connect.js');

  await renderPrinterConnectPage({ api, workspace, escape, notify: msg => notices.push(msg) });
  // Normal Printers screen shows Scan Printers directly and keeps Zero-Install collapsed by default
  assert.ok(doc.getElementById('pc-scan-btn'), 'Scan Printers button is present directly');
  assert.ok(doc.getElementById('pc-connect-all'), 'Connect Ready button shows for ready printer');
  assert.doesNotMatch(currentHtml, /<details class="panel" open>/);

  // Clicking Scan Printers auto-connects the Ready physical printer while leaving the Offline one unconnected
  await doc.getElementById('pc-scan-btn').click();
  const devs = await api('/api/owner/devices');
  assert.equal(devs.filter(d => d.active).length, 1);
  assert.equal(devs.find(d => d.active).name, 'Brother Auto Ready');
  assert.ok(notices.some(n => n.includes('Auto-connected 1 ready printer: Brother Auto Ready')));

  // Verify probing continues past 403 on port 17650 to port 17652
  const prevPortFetch = globalThis.fetch;
  globalThis.fetch = (url, init = {}) => {
    const target = String(url);
    if (target.startsWith('http://127.0.0.1:17650') || target.startsWith('http://localhost:17650')) {
      return Promise.resolve(new Response(JSON.stringify({ error: 'Origin not allowed.' }), { status: 403, headers: { 'Content-Type': 'application/json' } }));
    }
    if (target.startsWith('http://127.0.0.1:17651') || target.startsWith('http://localhost:17651')) {
      return Promise.reject(new Error('ECONNREFUSED'));
    }
    if (target.startsWith('http://127.0.0.1:17652')) {
      return origFetch(bridgeBase + target.slice('http://127.0.0.1:17652'.length), {
        ...init,
        headers: { ...(init.headers || {}), Origin: serverBase }
      });
    }
    return origFetch(url, init);
  };
  await renderPrinterConnectPage({ api, workspace, escape, notify: msg => notices.push(msg) });
  assert.match(currentHtml, /Brother Auto Ready/, 'Fallback probing reaches port 17652 past a 403 on 17650');
  globalThis.fetch = prevPortFetch;
});

test('Windows integration: real getWindowsPrinters and probePrinterCapabilities on win32', { skip: process.platform !== 'win32' }, async () => {
  const printers = await getWindowsPrinters();
  assert.ok(Array.isArray(printers));
  if (printers.length > 0) {
    assert.ok(printers[0].Name);
    const caps = await probePrinterCapabilities(printers.slice(0, 2).map(p => p.Name));
    assert.ok(caps instanceof Map);
  }
});
