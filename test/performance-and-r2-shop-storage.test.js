import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gunzipSync } from 'node:zlib';
import { boot, pdf } from './helpers/edu.js';
const OWNER_PASSWORD = 'SmartPrintDemo!2026';
import { configureStorage } from '../server/storage.js';
import { loadKey, limitRate } from '../server/security.js';

function rawGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { agent: false, headers: { Connection: 'close', ...headers } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks)
      }));
    });
    req.on('error', reject);
  });
}

test('HTTP gzip compression compresses large JS/JSON payloads while skipping small responses and Range PDFs', async t => {
  const { base } = await boot(t);

  // Static JS (>1 KB) is gzipped cleanly when Accept-Encoding: gzip is sent
  const jsRes = await rawGet(`${base}/customer.js`, { 'Accept-Encoding': 'gzip' });
  assert.equal(jsRes.status, 200);
  assert.equal(jsRes.headers['content-encoding'], 'gzip');
  const decompressed = gunzipSync(jsRes.body).toString('utf8');
  assert.match(decompressed, /optimizeImageForUpload/);

  // Tiny JSON (< 1 KB) skips compression cleanly
  const healthRes = await rawGet(`${base}/api/health`, { 'Accept-Encoding': 'gzip' });
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers['content-encoding'], undefined);
  assert.equal(JSON.parse(healthRes.body.toString('utf8')).version, '1.0.2');

  // /vendor/pdfjs caches aggressively
  const vendorRes = await rawGet(`${base}/vendor/pdfjs/pdf.worker.mjs`, { 'Accept-Encoding': 'gzip' });
  assert.equal(vendorRes.status, 200);
  assert.match(String(vendorRes.headers['cache-control'] || ''), /max-age=604800/);
});

test('Long-poll /api/device/claim?wait= wakes immediately when an order is paid or printed', async t => {
  const { call, base } = await boot(t);
  const login = await call('/api/auth/login', { method: 'POST', body: { email: 'owner@smartprint.local', password: OWNER_PASSWORD } });
  assert.equal(login.status, 200);
  const owner = login.cookie;

  const printer = await call('/api/owner/printers/autoconnect', {
    method: 'POST', cookie: owner,
    body: { name: 'InstantWake Printer', color: false, duplex: false, connectorId: 'wake-pc-1' }
  });
  assert.equal(printer.status, 200);
  const devToken = printer.body.token;
  assert.equal((await call('/api/device/heartbeat', { method: 'POST', bearer: devToken })).status, 200);

  // Start holding long-poll claim while queue is empty, then queue a test print 80ms later
  const t0 = Date.now();
  const claimPromise = fetch(`${base}/api/device/claim?wait=4000`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${devToken}` }
  }).then(async r => ({ status: r.status, body: await r.json() }));

  await new Promise(r => setTimeout(r, 80));
  const queued = await call(`/api/owner/devices/${printer.body.id}/test-print`, { method: 'POST', cookie: owner });
  assert.equal(queued.status, 200);

  const claimed = await claimPromise;
  const elapsed = Date.now() - t0;
  assert.equal(claimed.status, 200);
  assert.equal(claimed.body?.id, queued.body.orderId);
  assert.ok(elapsed < 2000, `Expected long-poll wakeup under 2000ms, got ${elapsed}ms`);
});

test('Shop uploads and prepared PDFs store ciphertext in S3/R2 when configured and clean up on completion', async t => {
  const { db, call, base } = await boot(t);
  const objects = new Map();
  const deleted = [];
  const mockClient = {
    async put(key, bytes) { objects.set(key, Buffer.from(bytes)); },
    async get(key) {
      if (!objects.has(key)) throw new Error(`Missing object ${key}`);
      return objects.get(key);
    },
    async delete(key) { deleted.push(key); objects.delete(key); }
  };

  configureStorage({ client: mockClient, master: loadKey() });
  t.after(() => configureStorage({ env: {}, master: loadKey() }));

  const login = await call('/api/auth/login', { method: 'POST', body: { email: 'owner@smartprint.local', password: OWNER_PASSWORD } });
  assert.equal(login.status, 200);
  const owner = login.cookie;
  const printer = await call('/api/owner/printers/autoconnect', {
    method: 'POST', cookie: owner,
    body: { name: 'R2 Shop Printer', color: false, duplex: false, connectorId: 'r2-pc-1' }
  });
  const devToken = printer.body.token;
  await call('/api/device/heartbeat', { method: 'POST', bearer: devToken });

  const rawBytes = await pdf();
  const samplePdf = rawBytes.toString('base64');

  // Chunked upload -> S3/R2
  const up = await call('/api/uploads', { method: 'POST', body: { slug: 'campus-print', name: 'notes.pdf', size: rawBytes.length } });
  assert.equal(up.status, 201);
  const chunkPut = await call(`/api/uploads/${up.body.id}/chunks/0`, {
    method: 'PUT', bearer: up.body.token, body: { data: samplePdf }
  });
  assert.equal(chunkPut.status, 200);
  assert.ok(objects.has(`shop/chunks/${up.body.id}/0`), 'upload chunk stored externally in R2/S3');

  const [chunkRow] = await db.query('SELECT payload, object_key FROM upload_chunks WHERE upload_id=$1', [up.body.id]);
  assert.equal(Buffer.from(chunkRow.payload).length, 0, 'DB chunk payload stays 0 bytes');
  assert.equal(chunkRow.object_key, `shop/chunks/${up.body.id}/0`);

  // Quote & Order -> prepared PDF stored in S3/R2
  const quote = await call('/api/quotes', {
    method: 'POST',
    body: { slug: 'campus-print', files: [{ uploadId: up.body.id, token: up.body.token }], options: { color: 'bw', layout: 'single', copies: 1, duplex: false, range: '' } }
  });
  assert.equal(quote.status, 201, JSON.stringify(quote.body));

  const created = await call('/api/orders', {
    method: 'POST', bearer: quote.body.token,
    body: { quoteId: quote.body.id, method: 'cash', fileName: 'notes.pdf' }
  });
  assert.equal(created.status, 201);

  const [orderRow] = await db.query('SELECT document_id FROM orders WHERE id=$1', [created.body.id]);
  const [docRow] = await db.query('SELECT payload, object_key, byte_size FROM documents WHERE id=$1', [orderRow.document_id]);
  assert.equal(Buffer.from(docRow.payload).length, 0, 'DB document payload stays 0 bytes');
  assert.equal(docRow.object_key, `shop/docs/shop-demo/${orderRow.document_id}`);
  assert.ok(Number(docRow.byte_size) > 0);
  assert.ok(objects.has(docRow.object_key), 'document stored externally in R2/S3');

  // Cash collect + device claim + raw Range download (uncompressed PDF)
  assert.equal((await call(`/api/owner/orders/${created.body.id}/cash`, { method: 'POST', cookie: owner })).status, 200);
  const claim = await call('/api/device/claim', { method: 'POST', bearer: devToken });
  assert.equal(claim.body?.id, created.body.id);

  const docDl = await rawGet(`${base}/api/device/jobs/${created.body.id}/document`, {
    Authorization: `Bearer ${devToken}`,
    'X-Lease-Token': claim.body.token,
    'Accept-Encoding': 'gzip',
    Range: 'bytes=0-1048575'
  });
  assert.equal(docDl.status, 206);
  assert.equal(docDl.headers['content-encoding'], undefined, 'Range PDF response must not be gzip-encoded');
  assert.equal(docDl.body.subarray(0, 5).toString('utf8'), '%PDF-');

  // Complete order -> external R2 document deleted cleanly
  assert.equal((await call(`/api/device/jobs/${created.body.id}/events`, {
    method: 'POST', bearer: devToken, headers: { 'X-Lease-Token': claim.body.token }, body: { event: 'submitted' }
  })).status, 200);
  assert.equal((await call(`/api/device/jobs/${created.body.id}/events`, {
    method: 'POST', bearer: devToken, headers: { 'X-Lease-Token': claim.body.token }, body: { event: 'awaiting_confirmation' }
  })).status, 200);
  assert.equal((await call(`/api/owner/orders/${created.body.id}/complete`, {
    method: 'POST', cookie: owner, body: { confirmed: true }
  })).status, 200);

  await new Promise(r => setTimeout(r, 30));
  assert.ok(!objects.has(docRow.object_key), 'R2 document removed after completion');
  assert.ok(deleted.includes(docRow.object_key));
});

test('In-memory limitRate avoids Postgres writes by default while DISTRIBUTED_RATE_LIMITS=true uses DB', async t => {
  const { db } = await boot(t);
  await limitRate(db, 'test-scope', 'user-1', 2, 60);
  await limitRate(db, 'test-scope', 'user-1', 2, 60);
  await assert.rejects(() => limitRate(db, 'test-scope', 'user-1', 2, 60), { status: 429 });
  const sqlRows = await db.query('SELECT COUNT(*) AS n FROM rate_limits');
  assert.equal(Number(sqlRows[0].n), 0, 'in-memory rate limit writes zero DB rows');

  process.env.DISTRIBUTED_RATE_LIMITS = 'true';
  t.after(() => { delete process.env.DISTRIBUTED_RATE_LIMITS; });
  await limitRate(db, 'dist-scope', 'user-2', 2, 60);
  const distRows = await db.query('SELECT COUNT(*) AS n FROM rate_limits');
  assert.equal(Number(distRows[0].n), 1, 'distributed mode persists to rate_limits table');
});
