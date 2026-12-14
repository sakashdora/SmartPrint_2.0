import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDatabase } from '../server/db.js';
import { createApp } from '../server/index.js';
import { createReadCache } from '../server/read-cache.js';
import { swrLoad, dedupeInflight, invalidatePrefix, clearCache } from '../public/cache.js';

test('0032_perf_indexes applies cleanly and batch field-worker / owner order endpoints work across multiple shops', async t => {
  const realFetch = globalThis.fetch;
  const db = await openDatabase({ url: null, path: ':memory:' });
  const service = await createApp({ database: db });
  const server = service.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await service.close();
  });

  async function call(path, { method = 'GET', body, cookie } = {}) {
    const res = await realFetch(base + path, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(cookie ? { Cookie: cookie } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return {
      status: res.status,
      cookie: res.headers.get('set-cookie')?.split(';')[0],
      data: res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text()
    };
  }

  const indexes = await db.query(
    "SELECT name FROM sqlite_master WHERE type='index' AND name IN ('field_worker_shops_shop', 'connectors_shop_created', 'notifications_shop_unread')"
  );
  assert.equal(indexes.length, 3, 'All three 0032 performance indexes should be present');

  const migRows = await db.query("SELECT id FROM schema_migrations WHERE id='0032_perf_indexes'");
  assert.equal(migRows.length, 1);

  const adminLogin = await call('/api/auth/login', {
    method: 'POST',
    body: { email: 'admin@smartprint.local', password: 'SmartPrintDemo!2026' }
  });
  assert.equal(adminLogin.status, 200);
  const adminCookie = adminLogin.cookie;

  const fwRes = await call('/api/admin/field-workers', {
    method: 'POST',
    cookie: adminCookie,
    body: {
      fullName: 'Aarav Field',
      email: 'aarav.perf@smartprint.local',
      phone: '+91 90000 00001',
      region: 'West Zone',
      password: 'FieldUserPass123!'
    }
  });
  assert.equal(fwRes.status, 201);
  const worker = fwRes.data;

  const fwLogin = await call('/api/auth/login', {
    method: 'POST',
    body: { email: 'aarav.perf@smartprint.local', password: 'FieldUserPass123!' }
  });
  assert.equal(fwLogin.status, 200);
  const fwCookie = fwLogin.cookie;

  const shopIds = [];
  for (const i of [1, 2, 3]) {
    const created = await call('/api/field/shops', {
      method: 'POST',
      cookie: fwCookie,
      body: {
        shopName: `FastPrint ${i}`,
        location: `Sector ${i}`,
        ownerEmail: `fastowner${i}@smartprint.local`,
        ownerPassword: 'OwnerPassword123!',
        bw: 200,
        color: 1000
      }
    });
    assert.equal(created.status, 201);
    shopIds.push(created.data.id);
  }

  const listRes = await call('/api/admin/field-workers', { cookie: adminCookie });
  assert.equal(listRes.status, 200);
  const target = listRes.data.find(w => w.id === worker.id);
  assert.ok(target);
  assert.equal(target.metrics.assignedShops, 3);
  assert.equal(target.metrics.pendingShops, 3);

  const detailRes = await call(`/api/admin/field-workers/${worker.id}`, { cookie: adminCookie });
  assert.equal(detailRes.status, 200);
  assert.equal(detailRes.data.shops.length, 3);
  assert.deepEqual(new Set(detailRes.data.shops.map(s => s.id)), new Set(shopIds));

  const fwShopsRes = await call('/api/field/shops', { cookie: fwCookie });
  assert.equal(fwShopsRes.status, 200);
  assert.equal(fwShopsRes.data.shops.length, 3);

  const ownerLogin = await call('/api/auth/login', {
    method: 'POST',
    body: { email: 'fastowner1@smartprint.local', password: 'OwnerPassword123!' }
  });
  assert.equal(ownerLogin.status, 200);
  const ordersRes = await call('/api/owner/orders', { cookie: ownerLogin.cookie });
  assert.equal(ordersRes.status, 200);
  assert.deepEqual(ordersRes.data, []);

  // Consolidated boot, workspace, and printer bundle endpoints
  const unauthBoot = await call('/api/boot');
  assert.equal(unauthBoot.status, 200);
  assert.ok(unauthBoot.data.health?.version);
  assert.equal(unauthBoot.data.user, null);

  const authBoot = await call('/api/boot', { cookie: ownerLogin.cookie });
  assert.equal(authBoot.status, 200);
  assert.equal(authBoot.data.user?.email, 'fastowner1@smartprint.local');
  assert.equal(authBoot.data.user?.role, 'owner');

  const wsRes = await call('/api/owner/workspace', { cookie: ownerLogin.cookie });
  assert.equal(wsRes.status, 200);
  assert.equal(wsRes.data.store?.name, 'FastPrint 1');
  assert.ok(Array.isArray(wsRes.data.orders));
  assert.ok(Array.isArray(wsRes.data.devices));
  assert.equal(typeof wsRes.data.summary?.total, 'number');
  assert.equal(typeof wsRes.data.payoutConfigured, 'boolean');
  assert.ok(wsRes.data.printStation);

  const bundleRes = await call('/api/owner/printers/bundle', { cookie: ownerLogin.cookie });
  assert.equal(bundleRes.status, 200);
  assert.ok(Array.isArray(bundleRes.data.devices));
  assert.ok(Array.isArray(bundleRes.data.reported));
  assert.ok(bundleRes.data.connectorsData?.shop?.id);
  assert.ok(bundleRes.data.station?.mode);
});

test('frontend modules include navigation abort guards, drawer auto-close, non-blocking connector probe, and hidden backdrop override', () => {
  const appJs = readFileSync('public/app.js', 'utf8');
  const liveJs = readFileSync('public/live.js', 'utf8');
  const pcJs = readFileSync('public/printer-connect.js', 'utf8');
  const css = readFileSync('public/premium.css', 'utf8');
  const indexHtml = readFileSync('public/index.html', 'utf8');

  assert.match(appJs, /function beginNavigation\(\)/);
  assert.match(appJs, /function closeSidebarDrawer\(\)/);
  assert.match(appJs, /function workspacePending\(/);
  assert.match(appJs, /isAbortError/);
  assert.match(appJs, /\/api\/boot/);
  assert.match(appJs, /\/api\/owner\/workspace/);
  assert.match(appJs, /function prefetchView\(/);
  assert.match(appJs, /function redirectRoute\(/);
  assert.match(appJs, /_depth/);
  assert.match(appJs, /if \(button\) button\.disabled = true/);
  const shopFinanceJs = readFileSync('public/shop-finance.js', 'utf8');
  assert.match(shopFinanceJs, /Promise\.all\(\[mainPromise,\s*\.\.\.subPromises\]\)/);
  const globalClickMatches = appJs.match(/document\.addEventListener\('click'/g) || [];
  assert.equal(globalClickMatches.length, 1);

  assert.match(liveJs, /new AbortController\(\)/);
  assert.match(liveJs, /\.pc-modal-backdrop/);

  assert.match(pcJs, /connectorDeadUntil/);
  assert.match(pcJs, /updateFilteredCardsInPlace/);
  assert.match(pcJs, /\/api\/owner\/printers\/bundle/);

  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;/);
  assert.match(css, /\.afw-split-grid\s*\{/);
  assert.match(css, /\.workspace-progress-bar/);

  assert.match(indexHtml, /id="sp-fonts"[^>]*media="print"/);
  assert.match(indexHtml, /rel="modulepreload"\s+href="\/cache\.js"/);
  assert.doesNotMatch(indexHtml, /\sonload\s*=/i);
});

test('server read-cache enables on PostgreSQL only and invalidates by tag, and client cache deduplicates + revalidates cleanly', async () => {
  const sqliteCache = createReadCache({ kind: 'SQLite development' });
  assert.equal(sqliteCache.enabled, false);
  let sqliteCalls = 0;
  await sqliteCache.remember('k', async () => ++sqliteCalls);
  await sqliteCache.remember('k', async () => ++sqliteCalls);
  assert.equal(sqliteCalls, 2);

  const pgCache = createReadCache({ kind: 'Neon/PostgreSQL' }, { defaultTtlMs: 4500 });
  assert.equal(pgCache.enabled, true);
  let pgCalls = 0;
  const v1 = await pgCache.remember('shop:s1:ws', async () => ++pgCalls, { tags: ['shop:s1'] });
  const v2 = await pgCache.remember('shop:s1:ws', async () => ++pgCalls, { tags: ['shop:s1'] });
  assert.equal(v1, 1);
  assert.equal(v2, 1);
  assert.equal(pgCalls, 1);
  pgCache.invalidateShop('s1');
  const v3 = await pgCache.remember('shop:s1:ws', async () => ++pgCalls, { tags: ['shop:s1'] });
  assert.equal(v3, 2);
  assert.equal(pgCalls, 2);

  clearCache();
  let inflightCalls = 0;
  const slowLoader = async () => {
    inflightCalls++;
    await new Promise(r => setTimeout(r, 15));
    return { n: inflightCalls };
  };
  const [a, b] = await Promise.all([dedupeInflight('same', slowLoader), dedupeInflight('same', slowLoader)]);
  assert.equal(inflightCalls, 1);
  assert.equal(a.n, 1);
  assert.equal(b.n, 1);

  const seen = [];
  await swrLoad('swr:item', async () => ({ v: 'initial' }), { maxAgeMs: 5000, onData: d => seen.push(d.v) });
  await swrLoad('swr:item', async () => ({ v: 'should-not-run' }), { maxAgeMs: 5000, onData: d => seen.push(d.v) });
  assert.deepEqual(seen, ['initial', 'initial']);
  invalidatePrefix('swr:');
  await swrLoad('swr:item', async () => ({ v: 'after-invalidate' }), { maxAgeMs: 5000, onData: d => seen.push(d.v) });
  assert.deepEqual(seen, ['initial', 'initial', 'after-invalidate']);
  clearCache();
});

test('app.js route guards prevent synchronous redirect loops on unexpected user roles', async () => {
  const noop = () => {};
  const makeEl = () => ({
    innerHTML: '', textContent: '', value: '', hidden: false, disabled: false, dataset: {}, style: {},
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    setAttribute: noop, getAttribute: () => '', removeAttribute: noop, addEventListener: noop,
    querySelector: () => makeEl(), querySelectorAll: () => [], closest: () => null,
    focus: noop, scrollIntoView: noop
  });
  const appEl = makeEl();
  const prevWin = globalThis.window, prevDoc = globalThis.document, prevFetch = globalThis.fetch, prevSess = globalThis.sessionStorage, prevLoc = globalThis.location;
  try {
    globalThis.window = {
      location: { pathname: '/', search: '', hash: '#owner', origin: 'http://127.0.0.1' },
      addEventListener: noop, scrollX: 0, scrollY: 0, scrollTo: noop
    };
    globalThis.location = globalThis.window.location;
    globalThis.document = {
      querySelector: sel => (sel === '#app' ? appEl : makeEl()),
      querySelectorAll: () => [], getElementById: () => makeEl(), addEventListener: noop,
      hidden: false, activeElement: null
    };
    globalThis.sessionStorage = {
      _m: new Map(),
      getItem(k) { return this._m.get(k) ?? null; },
      setItem(k, v) { this._m.set(k, String(v)); },
      removeItem(k) { this._m.delete(k); },
      get length() { return this._m.size; },
      key(i) { return [...this._m.keys()][i]; }
    };
    globalThis.fetch = async path => ({
      ok: true, status: 200, headers: new Headers(),
      json: async () => path === '/api/boot' ? { health: { mode: 'production', version: '1.0.2' }, user: { id: 'bad', role: 'unexpected_role' } } : {}
    });
    await import(`../public/app.js?t=${Date.now()}`);
    await new Promise(r => setTimeout(r, 80));
    assert.doesNotMatch(appEl.innerHTML, /Maximum call stack/);
    assert.match(appEl.innerHTML, /Sign in/);
  } finally {
    globalThis.window = prevWin; globalThis.document = prevDoc; globalThis.fetch = prevFetch; globalThis.sessionStorage = prevSess; globalThis.location = prevLoc;
  }
});
