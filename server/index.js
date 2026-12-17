import express from 'express';
import { randomUUID, createHmac, timingSafeEqual } from 'node:crypto';
import { createGzip } from 'node:zlib';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import QRCode from 'qrcode';
import { openDatabase } from './db.js';
import { createReadCache } from './read-cache.js';
import { token, digest, hashPassword, checkPassword, loadKey, encrypt, decrypt, mfaPolicy, clientIp } from './security.js';
import { evaluateDevice, shopPrinterAvailability, describeAbilities, stationReadiness } from './printer-health.js';
import { sendPrintEmail } from './mailer.js';
import { detectManufacturer } from './printer-capabilities.js';
import { price, validateOptions } from './print-options.js';
import { configuration } from './config.js';
import { authRoutes } from './auth.js';
import { limitRate } from './security.js';
import { processDocument, localProcess, supportsLocalPreparation } from './process-client.js';
import { deviceRoutes, sweepLeases, queuePreparation } from './devices.js';
import { paymentRoutes } from './payments.js';
import { shopFinance } from './shop-finance.js';
import { notificationRoutes, createNotification } from './notifications.js';
import { uploadRoutes, resolveUploads, sendPdf } from './uploads.js';
import { getIdempotentResult, saveIdempotentResult } from './idempotency.js';
import { requestLogger, logEvent } from './logger.js';
import { applyMigrations } from './migrations.js';
import { platformRoutes } from './platform.js';
import { fieldWorkerRoutes, syncShopProgressFromEvent } from './field-workers.js';
import { agentRoutes } from './agents.js';
import { eduRoutes } from './edu.js';
import { offlineRoutes, sweepReservations } from './offline.js';
import { topupWebhook, topupRoutes } from './topups.js';
import { monitoringRoutes, runMonitoring } from './monitoring.js';
import { webhookRoutes, runDeliveries } from './webhooks.js';
import { configureStorage, sweepObjectStore, saveShopDocument, readShopDocumentBytes, deleteShopDocument, deleteExternalObjectKeys } from './storage.js';
import { sweepAttempts } from './queue.js';
import { createBusinessOrg, backfillBusinessOrgs } from './orgs.js';

const now = () => new Date().toISOString();
const fail = (status, message) => Object.assign(new Error(message), { status });
export async function createApp({ database, seed = true } = {}) {
  const config = configuration();
  // A developer machine whose .env points at the real database writes real customer data. Say so loudly.
  if (!config.production && !database && process.env.DATABASE_URL) {
    try {
      const host = new URL(process.env.DATABASE_URL).hostname;
      if (!['localhost', '127.0.0.1', '::1', 'db'].includes(host)) {
        console.warn(`[SmartPrint DB] WARNING: this non-production server is using the remote database "${host}". Anything you do here changes that database. Use a separate Neon branch for development and testing.`);
        if (process.env.REFUSE_REMOTE_DB_IN_DEV === 'true') throw new Error('REFUSE_REMOTE_DB_IN_DEV is set: not starting a development server against a remote database.');
      }
    } catch (error) { if (/REFUSE_REMOTE_DB_IN_DEV/.test(error.message)) throw error; }
  }
  const db = database ?? await openDatabase();
  const readCache = createReadCache(db);
  try {
    await db.migrate();
    console.log(`[SmartPrint DB] Database schema verified and up to date (${db.kind}).`);
  } catch (migrationError) {
    console.warn('[SmartPrint DB] Automatic startup migration warning:', migrationError.message);
  }
  // Record and verify versioned changes. A change that did not land is reported loudly; set
  // REQUIRE_MIGRATIONS=true to refuse to start in any environment; production refuses by default.
  const migrated = await applyMigrations(db, { log: message => console.log(message) });
  if (migrated.failed) {
    const message = '[SmartPrint DB] Migration ' + migrated.failed.id + ' could not be applied: ' + migrated.failed.error + '. Run npm run migrate with the database owner login (MIGRATION_DATABASE_URL).';
    // In production a half-migrated database must stop the deploy (the previous version keeps serving) rather than start and fail requests.
    if (process.env.REQUIRE_MIGRATIONS === 'true' || (config.production && process.env.ALLOW_PENDING_MIGRATIONS !== 'true')) throw new Error(message);
    console.error(message);
  }
  const key = loadKey();
  console.log(`[SmartPrint] Education documents are stored in: ${configureStorage({ master: key })}`);
  if (seed && !process.env.DATABASE_URL && !config.production) {
    for (const [id, email, role] of [['owner-demo', 'owner@smartprint.local', 'owner'], ['admin-demo', 'admin@smartprint.local', 'admin']]) {
      await db.query('INSERT INTO users (id,email,password,role) VALUES ($1,$2,$3,$4) ON CONFLICT(id) DO NOTHING', [id, email, await hashPassword('SmartPrintDemo!2026'), role]);
    }
    await db.query("INSERT INTO shops (id,owner_id,slug,name,location,status) VALUES ('shop-demo','owner-demo','campus-print','Campus Print Studio','Ground floor · Near the main gate','active') ON CONFLICT(id) DO NOTHING");  }
  // Every shop belongs to exactly one business organization. Idempotent; normally a no-op after the migration.
  try { await db.transaction(tx => backfillBusinessOrgs(tx)); } catch (error) { console.warn('[SmartPrint DB] Organization backfill skipped:', error.message); }
  const app = express();
  app.disable('x-powered-by');
  app.use(requestLogger);
  app.use((req, res, next) => {
    const accept = String(req.headers['accept-encoding'] || '');
    if (req.method === 'HEAD' || !/\bgzip\b/i.test(accept)) return next();
    let decided = false;
    let gzip = null;
    const origWriteHead = res.writeHead.bind(res);
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    const decide = (firstLen = 0) => {
      if (decided) return;
      decided = true;
      if (res.statusCode === 204 || res.statusCode === 206 || res.statusCode === 304) return;
      if (res.getHeader('content-encoding')) return;
      const ct = String(res.getHeader('content-type') || '');
      if (/^text\/event-stream\b/i.test(ct)) return;
      if (!/^(text\/|application\/(json|javascript|ecmascript|wasm|xml)|image\/svg\+xml)/i.test(ct)) return;
      const cl = Number(res.getHeader('content-length'));
      if (Number.isFinite(cl) && cl > 0 && cl < 1024) return;
      if (!Number.isFinite(cl) && firstLen > 0 && firstLen < 1024) return;
      res.removeHeader('content-length');
      const etag = res.getHeader('etag');
      if (typeof etag === 'string' && !etag.startsWith('W/')) res.setHeader('etag', `W/${etag}`);
      res.setHeader('Content-Encoding', 'gzip');
      const prevVary = res.getHeader('vary');
      res.setHeader('Vary', prevVary ? `${prevVary}, Accept-Encoding` : 'Accept-Encoding');
      gzip = createGzip({ level: 4, chunkSize: 32 * 1024 });
      const onResDrain = () => { if (gzip) gzip.resume(); };
      res.on('drain', onResDrain);
      gzip.on('data', chunk => {
        if (!origWrite(chunk)) gzip.pause();
      });
      gzip.on('drain', () => res.emit('drain'));
      gzip.on('end', () => {
        res.removeListener('drain', onResDrain);
        origEnd();
      });
      gzip.on('error', () => {
        res.removeListener('drain', onResDrain);
        gzip = null;
        origEnd();
      });
    };
    res.writeHead = function (statusCode, reasonPhrase, headers) {
      if (typeof reasonPhrase === 'object' && reasonPhrase !== null) { headers = reasonPhrase; reasonPhrase = undefined; }
      res.statusCode = statusCode;
      if (headers) for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
      decide(Number(res.getHeader('content-length')) || 2048);
      return origWriteHead(statusCode, reasonPhrase);
    };
    res.write = function (chunk, encoding, cb) {
      if (!decided) decide(chunk ? Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding : 'utf8') : 0);
      if (gzip) return gzip.write(chunk, encoding, cb);
      return origWrite(chunk, encoding, cb);
    };
    res.end = function (chunk, encoding, cb) {
      if (!decided) decide(chunk ? Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding : 'utf8') : 0);
      if (gzip) {
        if (typeof encoding === 'function') { cb = encoding; encoding = undefined; }
        if (cb) gzip.once('end', cb);
        if (chunk) gzip.write(chunk, encoding);
        gzip.end();
        return res;
      }
      return origEnd(chunk, encoding, cb);
    };
    next();
  });
  if (config.production) app.set('trust proxy', 1);

  app.use(async (req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; script-src 'self' https://checkout.razorpay.com; style-src 'self' https://fonts.googleapis.com 'unsafe-inline'; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob:; frame-src 'self' blob: https://api.razorpay.com https://checkout.razorpay.com; connect-src 'self' https://api.razorpay.com https://checkout.razorpay.com http://127.0.0.1:17631 http://localhost:17631; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
    });
    if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
    if (config.production) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && req.path !== '/api/payments/webhook' && !req.path.startsWith('/api/device/') && !req.path.startsWith('/api/connector/') && !req.path.startsWith('/api/agent/') && !req.path.startsWith('/api/v2/payments/webhook/')) {
      let origin = req.headers.origin;
      if (!origin && req.headers.referer) {
        try { origin = new URL(req.headers.referer).origin; } catch {}
      }
      if (config.production && !origin) {
        const secFetchSite = req.headers['sec-fetch-site'];
        if (secFetchSite !== 'same-origin') return next(fail(403, 'Request origin is not allowed.'));
      }
      if (origin) {
        const allowed = new Set([config.origin]);
        if (req.headers.host) {
          const proto = req.headers['x-forwarded-proto'] || (req.secure || config.production ? 'https' : 'http');
          allowed.add(`${proto}://${req.headers.host}`);
          allowed.add(`https://${req.headers.host}`);
          if (!config.production) allowed.add(`http://${req.headers.host}`);
        }
        if (!config.production) {
          allowed.add('http://localhost:3000');
          allowed.add('http://127.0.0.1:3000');
          allowed.add('http://localhost:' + (process.env.PORT || 3000));
          allowed.add('http://127.0.0.1:' + (process.env.PORT || 3000));
        }
        if (process.env.PUBLIC_BASE_URL) {
          try { allowed.add(new URL(process.env.PUBLIC_BASE_URL).origin); } catch {}
        }
        for (const hostVar of ['RENDER_EXTERNAL_HOSTNAME', 'KOYEB_PUBLIC_DOMAIN', 'RAILWAY_PUBLIC_DOMAIN', 'RAILWAY_STATIC_URL', 'VERCEL_URL', 'VERCEL_PROJECT_PRODUCTION_URL', 'CF_PAGES_URL']) {
          if (process.env[hostVar]) allowed.add(`https://${process.env[hostVar]}`);
        }
        if (process.env.CLOUDFLARE_TUNNEL_URL) {
          try { allowed.add(new URL(process.env.CLOUDFLARE_TUNNEL_URL).origin); } catch {}
        }
        if (!allowed.has(origin)) return next(fail(403, 'Request origin is not allowed.'));
      }
    }

    const sessionId = req.headers.cookie ? req.headers.cookie.split(';').map(c => c.trim()).find(v => v.startsWith('sp_session='))?.slice(11) : null;
    if (sessionId) {
      req.sessionId = digest(sessionId);
      const cachedAuth = await readCache.remember(`session:${req.sessionId}`, async () => {
        const [row] = await db.query(
          `SELECT u.*, s.mfa, s.last_seen, s.expires AS session_expires,
                  sh.id AS _shop_id, sh.owner_id AS _shop_owner_id, sh.slug AS _shop_slug,
                  sh.name AS _shop_name, sh.location AS _shop_location, sh.status AS _shop_status,
                  sh.bw AS _shop_bw, sh.color AS _shop_color, sh.version AS _shop_version,
                  sh.organization_id AS _shop_organization_id
           FROM sessions s
           JOIN users u ON u.id=s.user_id
           LEFT JOIN shops sh ON sh.owner_id=u.id
           WHERE s.id=$1 AND s.expires>$2`,
          [req.sessionId, now()]
        );
        return row || null;
      }, { tags: row => (row ? [`user:${row.id}`, ...(row._shop_id ? [`shop:${row._shop_id}`] : [])] : []), ttlMs: 4500 });
      const user = cachedAuth && (!cachedAuth.session_expires || cachedAuth.session_expires > now()) ? { ...cachedAuth } : null;
      // Administrator accounts (platform admins and institution/department administrators) are signed out after a period
      // of inactivity. Shop owners, staff and students keep the plain 8-hour session, exactly as before. Activity is
      // written at most once a minute, and the role lookup only happens when a session has already been idle that long.
      const idleMs = Number(process.env.ADMIN_IDLE_MINUTES || 60) * 60000;
      let expired = false;
      if (user && user.last_seen && Date.now() - Date.parse(user.last_seen) > idleMs) {
        expired = user.role === 'admin' || (await db.query("SELECT 1 FROM memberships WHERE user_id=$1 AND role IN ('institution_admin','department_admin')", [user.id])).length > 0;
      }
      if (expired) {
        readCache.invalidateSession(req.sessionId);
        await db.query('DELETE FROM sessions WHERE id=$1', [req.sessionId]);
      } else if (user) {
        if (!user.last_seen || Date.now() - Date.parse(user.last_seen) > 60000) {
          if (cachedAuth) cachedAuth.last_seen = now();
          db.query('UPDATE sessions SET last_seen=$1 WHERE id=$2', [now(), req.sessionId]).catch(() => {});
        }
        delete user.password;
        if (user.status === 'suspended' || user.status === 'disabled') {
          req.user = null;
        } else {
          const policy = mfaPolicy(user, user.mfa, config.production);
          if (user.role === 'owner' && user._shop_id) {
            req._shop = {
              id: user._shop_id,
              owner_id: user._shop_owner_id,
              slug: user._shop_slug,
              name: user._shop_name,
              location: user._shop_location,
              status: user._shop_status,
              bw: (user._shop_bw ?? null) !== null ? Number(user._shop_bw) : user._shop_bw,
              color: (user._shop_color ?? null) !== null ? Number(user._shop_color) : user._shop_color,
              version: (user._shop_version ?? null) !== null ? Number(user._shop_version) : user._shop_version,
              organization_id: user._shop_organization_id ?? null
            };
          }
          req.user = { id: user.id, email: user.email, role: user.role, status: user.status || 'active', shopStatus: req._shop?.status || null, mfa: Boolean(user.mfa), mfaRequired: policy.mfaRequired, ...(policy.graceEnds ? { mfaGraceEnds: policy.graceEnds } : {}) };
        }
      }
    }
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && readCache.enabled) {
      res.on('finish', () => {
        if (res.statusCode >= 500) return;
        if (req.sessionId && (req.path.startsWith('/api/auth/') || req.path === '/api/me')) readCache.invalidateSession(req.sessionId);
        if (req.user?.id) readCache.invalidateUser(req.user.id);
        if (req._shop?.id) readCache.invalidateShop(req._shop.id);
        const targetShopId = req.headers['x-shop-id'] || /^\/api\/admin\/shops\/([^/]+)/.exec(req.path)?.[1];
        if (targetShopId) readCache.invalidateShop(String(targetShopId));
        if (req.path.startsWith('/api/admin/') || req.path.startsWith('/api/owner/') || req.path.startsWith('/api/field-workers')) {
          readCache.invalidateAdmin();
        }
      });
    }
    const callerIp = clientIp(req);
    if (['POST', 'PUT', 'DELETE'].includes(req.method) && !req.path.startsWith('/api/device/') && !req.path.startsWith('/api/agent/') && !req.path.startsWith('/api/v2/edu/') && !req.path.startsWith('/api/v2/payments/webhook/') && req.path !== '/api/payments/webhook' && !req.path.includes('/chunks/')) await limitRate(db, 'mutations', callerIp, 120);
    // Institution users share campus network addresses, so their writes are limited per person instead of per address.
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && req.path.startsWith('/api/v2/edu/') && req.user) await limitRate(db, 'edu-mutations', req.user.id, 240);
    if (req.path === '/api/quotes' || req.path === '/api/uploads') await limitRate(db, 'uploads', callerIp, 60, 900);
    if (req.path.startsWith('/api/auth/')) await limitRate(db, 'auth', callerIp, 40, 900);
    next();
  });
  const requireRole = (...roles) => (req, res, next) => !req.user ? next(fail(401, 'Please sign in.')) : req.user.mfaRequired ? next(fail(403, 'Set up your authenticator before using this workspace.')) : !roles.includes(req.user.role) ? next(fail(403, 'This action is not available for your account.')) : next();
  const audit = (tx, actor, action, target) => tx.query('INSERT INTO audit (id,actor,action,target,created) VALUES ($1,$2,$3,$4,$5)', [randomUUID(), actor, action, target, now()]);
  const finance = shopFinance({ db, config, audit });
  const requireAutomaticPrinter = config.production || config.paymentMode === 'live' || config.route;
  const ownerShop = async req => {
    if (req._shop) return req._shop;
    if (req.user?.role === 'field_worker') {
      const shopId = String(req.headers['x-shop-id'] || req.query.shopId || '').trim();
      if (!shopId) throw fail(400, 'Select a shop before managing it.');
      const [assigned] = await db.query("SELECT 1 FROM field_worker_shops WHERE shop_id=$1 AND worker_id=$2 AND status='active'", [shopId, req.user.id]);
      if (!assigned) throw fail(403, 'You are not assigned to maintain this shop.');
      const [shop] = await db.query('SELECT * FROM shops WHERE id=$1', [shopId]);
      if (!shop) throw fail(404, 'Shop not found.');
      req._shop = shop;
      return shop;
    }
    const [shop] = await db.query('SELECT * FROM shops WHERE owner_id=$1', [req.user.id]);
    if (!shop) throw fail(404, 'Shop not found.');
    req._shop = shop;
    return shop;
  };
  const ownerOrder = async req => { const shop = await ownerShop(req); const [order] = await db.query('SELECT * FROM orders WHERE id=$1 AND shop_id=$2', [req.params.id, shop.id]); if (!order) throw fail(404, 'Order not found.'); return order; };
  const bearer = req => req.headers.authorization?.replace(/^Bearer /, '') ?? '';
  const publicOrder = row => {
    const { token: secret, document_id, provider_order, ...safe } = row;
    const parsedOptions = typeof row.options === 'string' ? JSON.parse(row.options) : (row.options || {});
    return {
      ...safe,
      file_name: parsedOptions.file_name || row.file_name || 'document.pdf',
      priority: parsedOptions.priority ?? row.priority ?? 0,
      options: parsedOptions
    };
  };
  const collect = async (tx, order, reference, review = false) => {
    const changed = await tx.query("UPDATE orders SET payment='paid', status=CASE WHEN $3=0 AND status='awaiting_payment' AND EXISTS (SELECT id FROM documents WHERE id=orders.document_id AND expires>$2) THEN 'queued' ELSE 'payment_review' END WHERE id=$1 AND payment='pending' RETURNING id, status", [order.id, now(), review ? 1 : 0]);
    if (!changed.length) return false;
    const targetStatus = changed[0].status;
    await tx.query('INSERT INTO transactions (id,order_id,shop_id,amount,method,reference,created) VALUES ($1,$2,$3,$4,$5,$6,$7)', [randomUUID(), order.id, order.shop_id, order.amount, order.method, reference, now()]);
    await tx.query('INSERT INTO order_history (id,order_id,from_status,to_status,actor,action,detail,created) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [randomUUID(), order.id, order.status, targetStatus, 'system', 'payment.collected', reference, now()]);
    if (order.method === 'online') {
      await finance.flushSignals(tx, reference);
      await finance.captureReady(tx, order.id);
      await finance.syncLedger(tx, order.id);
    }
    readCache.invalidateShop(order.shop_id);
    readCache.invalidateAdmin();
    return targetStatus === 'queued';
  };
  const dispatchPaidOrder = async order => {
    if (!order?.id || !order?.shop_id) return;
    readCache.invalidateShop(order.shop_id);
    notifyShopJobReady(order.shop_id);
    let parsed = {};
    try { parsed = typeof order.options === 'string' ? JSON.parse(order.options) : (order.options || {}); } catch {}
    const fileName = parsed.file_name || order.file_name || 'document.pdf';
    const [station, activeConnectors] = await Promise.all([
      stationReadiness(db, order.shop_id),
      db.query('SELECT id FROM devices WHERE shop_id=$1 AND active=1 AND heartbeat>$2 LIMIT 1', [order.shop_id, new Date(Date.now() - 180000).toISOString()])
    ]);
    const useEmailToPrint = station.emailReady && (station.mode === 'email' || (station.mode === 'auto' && !activeConnectors.length && !station.browserOnline));

    if (useEmailToPrint) {
      try {
        const [doc] = await db.query("SELECT d.* FROM documents d JOIN orders o ON o.document_id=d.id WHERE o.id=$1 AND o.status='queued' AND o.payment='paid' AND d.expires>$2", [order.id, now()]);
        if (doc) {
          const pdfBytes = await readShopDocumentBytes(doc, key);
          const mailed = await sendPrintEmail(db, {
            to: station.printerEmail,
            subject: `SmartPrint Order #${order.id.slice(0, 8).toUpperCase()} - ${fileName}`,
            text: `Paid SmartPrint order #${order.id.slice(0, 8).toUpperCase()} (${order.pages} pages, ${parsed.copies || 1} copy/copies).`,
            filename: fileName,
            bytes: pdfBytes
          });
          if (mailed.sent) {
            await db.transaction(async tx => {
              const changed = await tx.query("UPDATE orders SET status='awaiting_confirmation' WHERE id=$1 AND status='queued' AND payment='paid' RETURNING id", [order.id]);
              if (changed.length) {
                await tx.query('INSERT INTO order_history (id,order_id,from_status,to_status,actor,action,detail,created) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [randomUUID(), order.id, 'queued', 'awaiting_confirmation', 'system', 'print.emailed', station.printerEmail, now()]);
                await audit(tx, 'system', 'print.email_dispatched', order.id);
              }
            });
          }
        }
      } catch (err) {
        console.warn('[EmailToPrint] Dispatch warning:', err.message);
      }
    }

    createNotification(db, {
      shopId: order.shop_id,
      orderId: order.id,
      eventType: 'payment.confirmed',
      title: 'Online Payment Confirmed',
      body: `Order #${order.id.slice(0, 8).toUpperCase()} (₹${(order.amount / 100).toFixed(2)}) paid via Razorpay. ${useEmailToPrint ? 'Sent to Cloud Email Printer.' : 'Ready for automatic printing.'}`,
      data: { orderId: order.id, method: 'online', amount: order.amount, fileName, autoPrint: !useEmailToPrint }
    }).catch(() => {});
  };
  app.post('/api/payments/webhook', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret) throw fail(503, 'The Razorpay webhook is not configured.');
    if (!Buffer.isBuffer(req.body)) throw fail(400, 'Expected a JSON webhook body.');
    const expected = createHmac('sha256', secret).update(req.body).digest();
    const signature = req.headers['x-razorpay-signature'] ?? '';
    if (!/^[a-f0-9]{64}$/.test(signature) || !timingSafeEqual(Buffer.from(signature, 'hex'), expected)) throw fail(401, 'Invalid signature.');
    let event;
    try { event = JSON.parse(req.body.toString()); } catch { throw fail(400, 'Invalid webhook JSON.'); }
    if (typeof event?.event !== 'string') throw fail(400, 'Missing webhook type.');
    const eventId = req.headers['x-razorpay-event-id'];
    if (!eventId) throw fail(400, 'Missing event id.');
    const payment = event.payload?.payment?.entity;
    let capturedOrder = null;
    await db.transaction(async tx => {
      const inserted = await tx.query('INSERT INTO payment_events (id,created) VALUES ($1,$2) ON CONFLICT(id) DO NOTHING RETURNING id', [eventId, now()]);
      if (!inserted.length) return;
      if (event.event === 'payment.failed') {
        if (payment?.status !== 'failed' || typeof payment.id !== 'string' || !/^pay_[a-zA-Z0-9_]+$/.test(payment.id)) return;
        const [order] = await tx.query("SELECT id,status FROM orders WHERE provider_order=$1 AND method='online' AND payment='pending'", [payment.order_id ?? '']);
        if (order) await tx.query('INSERT INTO order_history (id,order_id,from_status,to_status,actor,action,detail,created) VALUES ($1,$2,$3,$3,$4,$5,$6,$7)',
          [randomUUID(), order.id, order.status, 'gateway', 'payment.attempt_failed', payment.id, now()]);
        return;
      }
      if (!['payment.captured','order.paid'].includes(event.event)) return finance.acceptEvent(tx, event, eventId);
      if (event.event === 'order.paid') {
        const provider = event.payload?.order?.entity;
        if (!payment || provider?.status !== 'paid' || provider.id !== payment.order_id ||
            provider.amount !== payment.amount || provider.currency !== 'INR') return;
      }
      const [order] = await tx.query('SELECT * FROM orders WHERE provider_order=$1', [payment?.order_id ?? '']);
      if (!order) return;
      if (payment.status !== 'captured' || payment.currency !== 'INR' || payment.amount !== order.amount || order.method !== 'online' ||
          typeof payment.id !== 'string' || !/^pay_[a-zA-Z0-9_]+$/.test(payment.id)) throw fail(409, 'Payment does not match order.');
      await tx.query('UPDATE orders SET id=id WHERE id=$1', [order.id]);
      const [prior] = await tx.query("SELECT reference FROM transactions WHERE order_id=$1 AND method='online'", [order.id]);
      if (prior && prior.reference !== payment.id) {
        await audit(tx, 'gateway', 'payment.additional_capture_requires_review', order.id);
        return;
      }
      const queued = await collect(tx, order, payment.id, payment.amount_refunded > 0);
      await audit(tx, 'gateway', 'payment.captured', order.id);
      if (queued) capturedOrder = order;
    });
    if (capturedOrder) await dispatchPaidOrder(capturedOrder);
    res.json({ received: true });
  });
  topupWebhook(app, { db });
  app.use(express.json({ limit: config.production ? '2mb' : '29mb' }));
  app.use((req, res, next) => { req.body ??= {}; next(); });
  const buildHealth = () => ({
    mode: config.production ? 'production' : 'development',
    payments: config.payments,
    paymentMode: config.paymentMode || (config.payments ? 'test' : 'disabled'),
    settlementMode: config.route ? 'razorpay_route' : 'single_merchant',
    razorpay: {
      mode: config.paymentMode || (config.payments ? 'test' : 'disabled'),
      settlement: config.route ? 'razorpay_route' : 'single_merchant',
      webhookConfigured: Boolean(process.env.RAZORPAY_WEBHOOK_SECRET)
    },
    automaticPrinting: true,
    office: Boolean(process.env.PROCESSOR_URL) || process.env.CONNECTOR_PROCESSING === 'true',
    demo: !process.env.DATABASE_URL && !config.production,
    commit: (process.env.RENDER_GIT_COMMIT || process.env.VERCEL_GIT_COMMIT_SHA || '').slice(0, 7) || null,
    version: '1.0.2',
    timestamp: new Date().toISOString()
  });
  app.get('/api/health', (req, res) => res.json(buildHealth()));
  app.get('/api/boot', (req, res) => res.json({ health: buildHealth(), user: req.user ?? null }));
  let notifyShopJobReady = () => {};
  authRoutes(app, db, key, config);
  uploadRoutes(app, db, key);
  const deviceApi = deviceRoutes(app, { db, key, ownerShop, requireRole, audit, maintenance: () => maintain(), onProgress: evt => { if (evt?.shopId) readCache.invalidateShop(evt.shopId); return syncShopProgressFromEvent(db, evt); }, readCache });
  if (deviceApi?.notifyShopJobReady) notifyShopJobReady = deviceApi.notifyShopJobReady;
  paymentRoutes(app, { db, ownerOrder, requireRole, collect, audit, onOrderQueued: shopId => { readCache.invalidateShop(shopId); notifyShopJobReady(shopId); } });
  notificationRoutes(app, {
    db, ownerShop, requireRole,
    onStationPing: shopId => {
      const ts = now();
      readCache.invalidateShop(shopId);
      db.query(
        "INSERT INTO shop_print_stations (shop_id, mode, station_heartbeat, updated_at) VALUES ($1,'auto',$2,$2) ON CONFLICT(shop_id) DO UPDATE SET station_heartbeat=CASE WHEN shop_print_stations.mode IN ('auto','browser') THEN $2 ELSE shop_print_stations.station_heartbeat END, updated_at=$2",
        [shopId, ts]
      ).catch(() => {});
    }
  });
  app.post('/api/auth/register', async (req, res) => {
    const email = String(req.body.email ?? '').trim().toLowerCase(), password = String(req.body.password ?? ''), name = String(req.body.name ?? '').trim(), location = String(req.body.location ?? '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 || password.length < 12 || password.length > 128 || name.length < 2 || name.length > 100 || !location || location.length > 200) throw fail(400, 'Use a valid email, 12–128 character password, shop name and location.');
    const id = randomUUID(), shopId = randomUUID();
    try { await db.transaction(async tx => {
      await tx.query("INSERT INTO users (id,email,password,role) VALUES ($1,$2,$3,'owner')", [id, email, await hashPassword(password)]);
      await tx.query('INSERT INTO shops (id,owner_id,slug,name,location) VALUES ($1,$2,$3,$4,$5)', [shopId, id, `shop-${shopId.slice(0, 8)}`, name, location]);
      await createBusinessOrg(tx, { id: shopId, owner_id: id, slug: `shop-${shopId.slice(0, 8)}`, name, status: 'pending' });
      await audit(tx, id, 'shop.registered', shopId);
    }); } catch (error) { if (String(error.message).toLowerCase().includes('unique')) throw fail(409, 'This email is already registered.'); throw error; }
    res.status(201).json({ message: 'Shop registered successfully! Platform admin approval is required before your shop can accept customer orders. Sign in to configure prices and connect printers.' });
  });
  app.get('/api/shops', async (req, res) => {
    res.json(await readCache.remember('public:shops', () => db.query("SELECT s.slug, s.name, s.location, s.bw, s.color FROM shops s WHERE s.status='active' ORDER BY s.name LIMIT 10"), { ttlMs: 10000 }));
  });
  app.get('/api/shops/:slug', async (req, res) => {
    const slug = String(req.params.slug || '');
    const payload = await readCache.remember(`shop-slug:${slug}`, async () => {
      const [shop] = await db.query("SELECT s.id,s.slug,s.name,s.location,s.bw,s.color,s.version,s.status,p.upi_id FROM shops s LEFT JOIN shop_payments p ON p.shop_id=s.id WHERE s.slug=$1 AND s.status='active'", [slug]);
      if (!shop) throw fail(404, 'This shop is not accepting new orders.');
      // What the shop's printers can do, so the order page only offers options the shop can actually print.
      // Counts every connected (active) printer, so a printer that is briefly offline does not hide an option.
      const [devices, allowOnline, station] = await Promise.all([
        db.query('SELECT * FROM devices WHERE shop_id=$1 AND active=1', [shop.id]),
        finance.allowCheckout(shop.id),
        stationReadiness(db, shop.id)
      ]);
      // printersReady counts printers that are connected, not paused and not reporting a fault right now; customers only
      // see this count (never printer names, faults or paper/toner detail).
      const ready = devices.filter(d => evaluateDevice(d).claimable);
      const printersReady = ready.length + (station.ready ? 1 : 0);
      // colorAvailable / duplexAvailable: some connected printer OR active print station CAN do it.
      const onlinePayments = (!requireAutomaticPrinter || printersReady > 0) && allowOnline;
      const colorAvailable = devices.some(d => Number(d.color) === 1) || (station.ready && station.stationColor);
      const duplexAvailable = devices.some(d => Number(d.duplex) === 1) || (station.ready && station.stationDuplex);
      const colorReady = ready.some(d => Number(d.color) === 1) || (station.ready && station.stationColor);
      const duplexReady = ready.some(d => Number(d.duplex) === 1) || (station.ready && station.stationDuplex);
      return { ...shop, onlinePayments, colorAvailable, duplexAvailable, colorReady, duplexReady, printerCount: devices.length + (station.ready ? 1 : 0), printersReady, printMode: station.mode };
    }, { ttlMs: 4000 });
    res.json(payload);
  });
  class ConcurrencyQueue {
    constructor(maxConcurrent = 8, timeoutMs = 30000) {
      this.maxConcurrent = maxConcurrent;
      this.timeoutMs = timeoutMs;
      this.active = 0;
      this.waiting = [];
    }
    async acquire() {
      if (this.active < this.maxConcurrent) {
        this.active++;
        return;
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = this.waiting.findIndex(item => item.resolve === resolve);
          if (idx !== -1) this.waiting.splice(idx, 1);
          reject(fail(429, 'Document processing is busy with several concurrent files. Please try again shortly.'));
        }, this.timeoutMs);
        this.waiting.push({ resolve, timer });
      });
    }
    release() {
      this.active--;
      if (this.waiting.length > 0) {
        const next = this.waiting.shift();
        clearTimeout(next.timer);
        this.active++;
        next.resolve();
      }
    }
  }
  const documentQueue = new ConcurrencyQueue(8, 30000);
  app.post('/api/quotes', async (req, res) => {
    const [shop] = await db.query("SELECT * FROM shops WHERE slug=$1 AND status='active'", [req.body.slug]);
    if (!shop) throw fail(404, 'This shop is not accepting orders.');
    let files;
    try { files = await resolveUploads(req.body.files, shop.id, db, key); }
    catch (error) { throw fail(400, error.message); }
    const local = supportsLocalPreparation(files) && (process.env.CONNECTOR_PROCESSING !== 'true' || req.body.preferServer === true);
    if (!local && (config.production || process.env.CONNECTOR_PROCESSING === 'true')) {
      const [onlineDevice] = await db.query('SELECT id FROM devices WHERE shop_id=$1 AND active=1 AND heartbeat>$2', [shop.id, new Date(Date.now() - 180000).toISOString()]);
      if (onlineDevice) return res.status(202).json(await queuePreparation(req, db, shop));
    }
    await documentQueue.acquire();
    let options, prepared;
    try {
      options = validateOptions(req.body.options);
      prepared = await (local ? localProcess(files, options) : processDocument(files, options));
    } catch (error) {
      throw fail(400, `Unable to prepare file: ${error.message}`);
    } finally {
      documentQueue.release();
    }
    const quote = { id: randomUUID(), token: token(), ...price(prepared.pages, options, shop), pages: prepared.pages, options, expires: new Date(Date.now() + 15 * 60000).toISOString() };
    const documentId = randomUUID(), sealed = encrypt(prepared.bytes, key);
    await db.transaction(async tx => {
      await saveShopDocument(tx, { id: documentId, shopId: shop.id, sealed, expires: new Date(Date.now() + 86400000).toISOString() });
      await tx.query('INSERT INTO quotes (id,shop_id,document_id,token,options,pages,sides,sheets,amount,version,expires) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [quote.id, shop.id, documentId, digest(quote.token), JSON.stringify(options), quote.pages, quote.sides, quote.sheets, quote.amount, shop.version, quote.expires]);
      // Keep encrypted source uploads until their short expiry so option edits do not re-upload them.
    });
    res.status(201).json(quote);
  });
  app.post('/api/quotes/:id/reprice', async (req, res) => {
    const result = await db.transaction(async tx => {
      const [previous] = await tx.query('SELECT * FROM quotes WHERE id=$1 AND token=$2 AND used=0 AND expires>$3', [req.params.id, digest(bearer(req)), now()]);
      if (!previous) throw fail(409, 'Quote expired or already ordered. Prepare a new quote.');
      const [shop] = await tx.query("SELECT * FROM shops WHERE id=$1 AND status='active'", [previous.shop_id]);
      const [document] = await tx.query('SELECT id FROM documents WHERE id=$1 AND expires>$2', [previous.document_id, now()]);
      if (!shop || !document) throw fail(409, 'Shop or print file is unavailable.');
      let options;
      // Only override the fields the client sent; an omitted field keeps the quoted value.
      const changes = Object.fromEntries(['copies', 'duplex'].filter(k => req.body[k] !== undefined).map(k => [k, req.body[k]]));
      try { options = validateOptions({ ...JSON.parse(previous.options), ...changes }); }
      catch (error) { throw fail(400, error.message); }
      const changed = await tx.query('UPDATE quotes SET used=1 WHERE id=$1 AND used=0 RETURNING id', [previous.id]);
      if (!changed.length) throw fail(409, 'Quote already ordered or updated.');
      const quote = { id: randomUUID(), token: token(), ...price(previous.pages, options, shop), pages: previous.pages, options, expires: new Date(Date.now() + 15 * 60000).toISOString() };
      await tx.query('INSERT INTO quotes (id,shop_id,document_id,token,options,pages,sides,sheets,amount,version,expires) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [quote.id, shop.id, previous.document_id, digest(quote.token), JSON.stringify(options), quote.pages, quote.sides, quote.sheets, quote.amount, shop.version, quote.expires]);
      return quote;
    });
    res.status(201).json(result);
  });
  app.get('/api/quotes/:id/preview', async (req, res) => {
    const [quote] = await db.query('SELECT * FROM quotes WHERE id=$1 AND token=$2 AND expires>$3 AND used=0', [req.params.id, digest(bearer(req)), now()]);
    if (!quote) throw fail(404, 'Preview expired. Prepare it again.');
    const [doc] = await db.query('SELECT * FROM documents WHERE id=$1', [quote.document_id]);
    if (!doc) throw fail(404, 'File has expired.'); sendPdf(req, res, await readShopDocumentBytes(doc, key));
  });
  const prepareRazorpayOrder = async (order, { skipPrinterCheck = false } = {}) => {
    const keyId = process.env.RAZORPAY_KEY_ID, secret = process.env.RAZORPAY_KEY_SECRET;
    if (!config.payments || !keyId || !secret) throw fail(503, 'Online payments are unavailable.');
    if (order.method !== 'online') throw fail(409, 'This order uses counter payment. To pay online, choose Razorpay on your next order.');
    if (!order.provider_order) {
      const [docRows, availability] = await Promise.all([
        db.query('SELECT id FROM documents WHERE id=$1 AND expires>$2', [order.document_id, now()]),
        skipPrinterCheck ? Promise.resolve({ available: true, manual: false }) : shopPrinterAvailability(db, order.shop_id, JSON.parse(order.options))
      ]);
      if (!docRows.length) throw fail(409, 'The print file expired. Upload it again before paying.');
      if (!availability.available || (requireAutomaticPrinter && availability.manual)) {
        throw fail(409, (availability.reason ?? 'This shop needs a connected printer for online checkout.') + ' You have not been charged.');
      }
      const marker = `creating:${randomUUID()}`;
      const transfers = await finance.claimCheckout(order, marker);
      const response = await fetch('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        headers: { Authorization: `Basic ${Buffer.from(`${keyId}:${secret}`).toString('base64')}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount: order.amount, currency: 'INR', receipt: order.id, ...(transfers ? { transfers } : {}) }),
        signal: AbortSignal.timeout(15000)
      });
      if (!response.ok) throw fail(503, 'Payment setup needs reconciliation. Contact the shop; do not pay twice.');
      const provider = await response.json();
      if (typeof provider.id !== 'string' || !/^order_[a-zA-Z0-9_]+$/.test(provider.id) ||
          provider.amount !== order.amount || provider.currency !== 'INR' || provider.receipt !== order.id) {
        throw fail(503, 'Payment setup could not be verified.');
      }
      await db.transaction(async tx => {
        const saved = await tx.query('UPDATE orders SET provider_order=$1 WHERE id=$2 AND provider_order=$3 RETURNING id', [provider.id, order.id, marker]);
        if (!saved.length) throw fail(409, 'Payment setup changed. Refresh the receipt before paying.');
        await tx.query('UPDATE order_gateway_finance SET next_check=$1 WHERE order_id=$2', [new Date(Date.now() + 60_000).toISOString(), order.id]);
      });
      return { key: keyId, order_id: provider.id, amount: order.amount, currency: 'INR' };
    }
    if (order.provider_order.startsWith('creating:')) throw fail(409, 'Payment setup needs reconciliation. Contact the shop.');
    const [docRows, gatewayRows] = await Promise.all([
      db.query('SELECT id FROM documents WHERE id=$1 AND expires>$2', [order.document_id, now()]),
      db.query('SELECT mode FROM order_gateway_finance WHERE order_id=$1', [order.id])
    ]);
    if (!docRows.length) throw fail(409, 'The print file expired. Upload it again before paying.');
    if (gatewayRows[0] && gatewayRows[0].mode !== config.paymentMode) throw fail(409, 'This checkout was opened in a different Razorpay mode. Contact the shop.');
    return { key: keyId, order_id: order.provider_order, amount: order.amount, currency: 'INR' };
  };

  app.post('/api/orders', async (req, res) => {
    if (!['cash', 'online'].includes(req.body.method)) throw fail(400, 'Choose Razorpay online checkout or cash at the counter.');
    if (req.body.method === 'online' && !config.payments) throw fail(503, 'Online payments are not configured. Please pay at the counter.');
    const quoteId = req.body.quoteId;
    if (!quoteId) throw fail(400, 'Missing quote identifier. Prepare a preview first.');
    const idempKey = req.headers['idempotency-key'];
    if (idempKey) {
      const cached = await getIdempotentResult(db, idempKey, bearer(req) || req.ip, 'order.create');
      if (cached) return res.status(cached.status).json(cached.body);
    }
    if (req.body.method === 'online') {
      // Do not take card/UPI money for a job the shop's printers cannot print right now.
      const [pending] = await db.query('SELECT shop_id, options FROM quotes WHERE id=$1 AND token=$2 AND used=0 AND expires>$3', [quoteId, digest(bearer(req)), now()]);
      if (pending) {
        const availability = await shopPrinterAvailability(db, pending.shop_id, JSON.parse(pending.options));
        if (!availability.available || (requireAutomaticPrinter && availability.manual)) {
          throw fail(409, (availability.reason ?? 'This shop needs a connected printer for online checkout.') + ' Choose cash at the counter, or try again shortly. You have not been charged.');
        }
      }
    }
    const receipt = token(), id = randomUUID();
    const fileName = String(req.body.fileName || 'document.pdf').slice(0, 150);
    let createdOrderRow = null;
    const result = await db.transaction(async tx => {
      const [quote] = await tx.query(
        'SELECT q.* FROM quotes q JOIN shops s ON s.id=q.shop_id JOIN documents d ON d.id=q.document_id WHERE q.id=$1 AND q.token=$2 AND q.expires>$3 AND s.status=\'active\' AND d.expires>$3',
        [quoteId, digest(bearer(req)), now()]
      );
      if (!quote) throw fail(409, 'Quote expired or already used. Prepare a new preview.');
      if (quote.used === 1) {
        if (idempKey) {
          const cached = await getIdempotentResult(tx, idempKey, bearer(req) || req.ip, 'order.create');
          if (cached) return cached.body;
        }
        throw fail(409, 'This quote has already been ordered.');
      }
      if (req.body.method === 'online' && !await finance.allowCheckout(quote.shop_id, tx, quote.amount)) {
        throw fail(409, 'Online checkout is unavailable for this shop. Choose a counter payment.');
      }
      if (req.body.method === 'online' && quote.amount < 100) throw fail(409, 'Online checkout requires at least ₹1. Choose a counter payment.');
      const claimed = await tx.query('UPDATE quotes SET used=1 WHERE id=$1 AND used=0 RETURNING id', [quote.id]);
      if (!claimed.length) throw fail(409, 'This quote has already been ordered.');
      const opts = JSON.parse(quote.options);
      opts.file_name = fileName;
      opts.priority = 0;
      const createdAt = now();
      await tx.query('INSERT INTO orders (id,shop_id,document_id,token,options,pages,sides,sheets,amount,method,created) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [id, quote.shop_id, quote.document_id, digest(receipt), JSON.stringify(opts), quote.pages, quote.sides, quote.sheets, quote.amount, req.body.method, createdAt]);
      createdOrderRow = {
        id, shop_id: quote.shop_id, document_id: quote.document_id, options: JSON.stringify(opts),
        pages: quote.pages, sides: quote.sides, sheets: quote.sheets, amount: quote.amount,
        method: req.body.method, payment: 'pending', status: 'awaiting_payment', created: createdAt,
        file_name: fileName, priority: 0, provider_order: null
      };
      if (req.user?.role === 'customer') await tx.query('INSERT INTO shop_checkout_buyers (order_id,user_id) VALUES ($1,$2)', [id, req.user.id]);
      await tx.query('INSERT INTO order_history (id,order_id,from_status,to_status,actor,action,detail,created) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [randomUUID(), id, 'created', 'awaiting_payment', 'customer', 'order.created', req.body.method, createdAt]);
      const orderPayload = { id, token: receipt };
      if (idempKey) {
        await saveIdempotentResult(tx, idempKey, bearer(req) || req.ip, 'order.create', id, 201, orderPayload);
      }
      createNotification(db, {
        shopId: quote.shop_id,
        orderId: id,
        eventType: 'order.created',
        title: 'New Print Order Placed',
        body: `Order #${id.slice(0, 8).toUpperCase()}: ${quote.pages} pages (${req.body.method.toUpperCase()} - ₹${(quote.amount / 100).toFixed(2)})`,
        data: { orderId: id, pages: quote.pages, amount: quote.amount, method: req.body.method, fileName }
      }).catch(() => {});
      return orderPayload;
    });
    if (createdOrderRow && req.body.method === 'online' && req.body.preparePayment === true) {
      try {
        result.payment = await prepareRazorpayOrder(createdOrderRow, { skipPrinterCheck: true });
      } catch (err) {
        result.paymentError = err.message;
      }
    }
    if (createdOrderRow) result.order = { ...publicOrder(createdOrderRow), queue_position: 1 };
    res.status(201).json(result);
  });
  app.get('/api/orders/:id', async (req, res) => {
    const [order] = await db.query('SELECT * FROM orders WHERE id=$1 AND token=$2', [req.params.id, digest(bearer(req))]);
    if (!order) throw fail(404, 'Order not found. Use your private receipt.');
    const [activeOrders, status] = await Promise.all([
      order.status === 'queued'
        ? db.query("SELECT id, options, created FROM orders WHERE shop_id=$1 AND status IN ('queued','printing')", [order.shop_id])
        : Promise.resolve([]),
      order.method === 'online' ? finance.receiptStatus(order.id) : Promise.resolve({})
    ]);
    let queuePosition = 1;
    if (order.status === 'queued') {
      const currentPriority = JSON.parse(order.options).priority || 0;
      queuePosition = Math.max(1, activeOrders.filter(o => {
        const p = JSON.parse(o.options).priority || 0;
        return p > currentPriority || (p === currentPriority && o.created <= order.created);
      }).length);
    }
    res.json({ ...publicOrder(order), ...status, queue_position: queuePosition });
  });
  app.post('/api/orders/:id/payment', async (req, res) => {
    const [order] = await db.query("SELECT * FROM orders WHERE id=$1 AND token=$2 AND payment='pending' AND status='awaiting_payment'", [req.params.id, digest(bearer(req))]);
    if (!order) throw fail(404, 'Payable order not found.');
    res.json(await prepareRazorpayOrder(order));
  });
  app.post('/api/orders/:id/payment/verify', async (req, res) => {
    const [order] = await db.query("SELECT * FROM orders WHERE id=$1 AND token=$2", [req.params.id, digest(bearer(req))]);
    if (!order) throw fail(404, 'Order not found.');
    if (order.payment === 'paid') return res.json({ verified: true, status: order.status });
    if (order.method !== 'online' || order.payment !== 'pending') throw fail(409, 'Order is not awaiting an online payment.');

    const { razorpay_payment_id, razorpay_order_id, razorpay_signature } = req.body;
    if (typeof razorpay_payment_id !== 'string' || !/^pay_[a-zA-Z0-9_]+$/.test(razorpay_payment_id) ||
        typeof razorpay_order_id !== 'string' || !razorpay_order_id.startsWith('order_') ||
        typeof razorpay_signature !== 'string' || !/^[a-f0-9]{64}$/.test(razorpay_signature)) {
      throw fail(400, 'Invalid payment verification credentials.');
    }

    if (order.provider_order !== razorpay_order_id) {
      throw fail(400, 'Payment order identifier mismatch.');
    }

    const keyId = process.env.RAZORPAY_KEY_ID, secret = process.env.RAZORPAY_KEY_SECRET;
    if (!config.payments || !keyId || !secret) throw fail(503, 'Online payment verification unavailable.');

    const expected = createHmac('sha256', secret).update(`${order.provider_order}|${razorpay_payment_id}`).digest();
    if (!timingSafeEqual(Buffer.from(razorpay_signature, 'hex'), expected)) {
      throw fail(400, 'Invalid payment signature verification.');
    }

    // Checkout signs successful authorizations. Only a captured payment can release a print job.
    let payment;
    try {
      const response = await fetch(`https://api.razorpay.com/v1/payments/${razorpay_payment_id}`, {
        headers: { Authorization: `Basic ${Buffer.from(`${keyId}:${secret}`).toString('base64')}` },
        signal: AbortSignal.timeout(10000)
      });
      if (response.ok) payment = await response.json();
    } catch {
      throw fail(503, 'Razorpay could not confirm the payment. Check again shortly.');
    }
    if (!payment) throw fail(503, 'Razorpay could not confirm the payment. Check again shortly.');
    if (payment.id !== razorpay_payment_id || payment.order_id !== order.provider_order ||
        payment.amount !== order.amount || payment.currency !== 'INR') throw fail(409, 'Payment does not match order.');
    if (payment.status === 'authorized') return res.status(202).json({ verified: false, status: 'awaiting_capture' });
    if (payment.status !== 'captured') throw fail(409, 'Razorpay has not captured this payment.');

    let queuedOrder = null;
    await db.transaction(async tx => {
      const inserted = await tx.query('INSERT INTO payment_events (id,created) VALUES ($1,$2) ON CONFLICT(id) DO NOTHING RETURNING id', [razorpay_payment_id, now()]);
      if (!inserted.length) return;
      const queued = await collect(tx, order, razorpay_payment_id, payment.amount_refunded > 0);
      await audit(tx, 'gateway.verify', 'payment.verified', order.id);
      if (queued) queuedOrder = order;
    });
    if (queuedOrder) await dispatchPaidOrder(queuedOrder);

    const [updated] = await db.query('SELECT status, payment FROM orders WHERE id=$1', [order.id]);
    res.json({ verified: updated.payment === 'paid', status: updated.status });
  });
  const shopMaintainer = requireRole('owner', 'field_worker');
  const qrCache = new Map();
  const getOwnerOrders = async shopId => {
    const rows = await db.query(
      `SELECT o.*,
              CASE WHEN pl.order_id IS NOT NULL THEN 1 ELSE 0 END AS automatic,
              d.name AS printer_name
       FROM orders o
       LEFT JOIN print_leases pl ON pl.order_id=o.id
       LEFT JOIN devices d ON d.id=pl.device_id
       WHERE o.shop_id=$1
       ORDER BY o.created DESC
       LIMIT 200`,
      [shopId]
    );
    const formatted = rows.map(publicOrder);
    const statusTier = status => {
      if (['printing', 'awaiting_confirmation'].includes(status)) return 1;
      if (status === 'queued') return 2;
      if (['awaiting_payment', 'payment_review'].includes(status)) return 3;
      if (['needs_review', 'failed'].includes(status)) return 4;
      return 5;
    };
    formatted.sort((a, b) => {
      const tierA = statusTier(a.status);
      const tierB = statusTier(b.status);
      if (tierA !== tierB) return tierA - tierB;
      if (tierA === 1) return a.created.localeCompare(b.created);
      if (tierA === 2) {
        if ((b.priority || 0) !== (a.priority || 0)) return (b.priority || 0) - (a.priority || 0);
        return a.created.localeCompare(b.created);
      }
      return b.created.localeCompare(a.created);
    });
    return formatted;
  };
  const getOwnerSummary = async shopId => {
    const [[collections], [refunds], [orders]] = await Promise.all([
      db.query('SELECT COUNT(*) AS count,COALESCE(SUM(amount),0) AS amount FROM transactions WHERE shop_id=$1', [shopId]),
      db.query('SELECT COALESCE(SUM(amount),0) AS amount FROM refunds WHERE shop_id=$1', [shopId]),
      db.query("SELECT COUNT(*) AS total,COALESCE(SUM(CASE WHEN status='awaiting_payment' THEN 1 ELSE 0 END),0) AS awaiting_payment,COALESCE(SUM(CASE WHEN status IN ('queued','printing','awaiting_confirmation','needs_review') THEN 1 ELSE 0 END),0) AS active,COALESCE(SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END),0) AS completed FROM orders WHERE shop_id=$1", [shopId])
    ]);
    return { collected: Number(collections.amount), refunded: Number(refunds.amount), net: Number(collections.amount) - Number(refunds.amount), transactions: Number(collections.count), ...Object.fromEntries(Object.entries(orders).map(([k, v]) => [k, Number(v)])) };
  };
  app.get('/api/owner/shop', shopMaintainer, async (req, res) => res.json(await ownerShop(req)));
  app.get('/api/owner/orders', shopMaintainer, async (req, res) => {
    const shop = await ownerShop(req);
    res.json(await readCache.remember(`shop:${shop.id}:orders`, () => getOwnerOrders(shop.id), { tags: [`shop:${shop.id}`] }));
  });
  app.get('/api/owner/summary', shopMaintainer, async (req, res) => {
    const shop = await ownerShop(req);
    res.json(await readCache.remember(`shop:${shop.id}:summary`, () => getOwnerSummary(shop.id), { tags: [`shop:${shop.id}`] }));
  });
  app.get('/api/owner/workspace', shopMaintainer, async (req, res) => {
    const shop = await ownerShop(req);
    const data = await readCache.remember(`shop:${shop.id}:workspace`, async () => {
      const [orders, summary, devices, printStation, availability, payoutDest] = await Promise.all([
        getOwnerOrders(shop.id),
        getOwnerSummary(shop.id),
        deviceApi.listOwnerDevices(shop.id),
        stationReadiness(db, shop.id),
        shopPrinterAvailability(db, shop.id, {}),
        config.route
          ? db.query('SELECT enabled FROM shop_route_accounts WHERE shop_id=$1 AND mode=$2 LIMIT 1', [shop.id, config.paymentMode === 'live' ? 'live' : 'test'])
          : db.query("SELECT 1 FROM shop_payout_destinations WHERE shop_id=$1 LIMIT 1", [shop.id])
      ]);
      let payoutConfigured = config.route ? Boolean(payoutDest[0]?.enabled) : Boolean(payoutDest.length);
      if (!config.route && !payoutConfigured) {
        const [fallback] = await db.query("SELECT 1 FROM shop_payments WHERE shop_id=$1 AND COALESCE(upi_id,'')<>'' LIMIT 1", [shop.id]);
        payoutConfigured = Boolean(fallback);
      }
      return {
        store: shop,
        orders,
        summary,
        devices,
        availability,
        printStation,
        payoutConfigured
      };
    }, { tags: [`shop:${shop.id}`], ttlMs: 3500 });
    res.json(data);
  });
  app.put('/api/owner/prices', shopMaintainer, async (req, res) => {
    const shop = await ownerShop(req), { bw, color } = req.body;
    if (![bw, color].every(n => Number.isInteger(n) && n >= 1 && n <= 100000)) throw fail(400, 'Prices must be ₹0.01–₹1,000 per side.');
    await db.transaction(async tx => { await tx.query('UPDATE shops SET bw=$1,color=$2,version=version+1 WHERE id=$3', [bw, color, shop.id]); await audit(tx, req.user.id, 'prices.updated', shop.id); });
    qrCache.delete(shop.id);
    await syncShopProgressFromEvent(db, { shopId: shop.id, actorId: req.user.id, event: 'pricing_qr', detail: `B&W ₹${(bw / 100).toFixed(2)}, Color ₹${(color / 100).toFixed(2)}` });
    res.json({ ok: true });
  });
  app.get('/api/owner/qr', shopMaintainer, async (req, res) => {
    const shop = await ownerShop(req);
    const base = config.production ? config.origin : `${req.protocol}://${req.headers.host}`;
    const url = new URL(`/?shop=${encodeURIComponent(shop.slug)}`, base).href;
    const cacheKey = `${shop.id}:${url}`;
    let cached = qrCache.get(cacheKey);
    if (!cached) {
      cached = { url, image: await QRCode.toDataURL(url, { width: 1200, margin: 4, errorCorrectionLevel: 'H' }) };
      qrCache.set(cacheKey, cached);
    }
    res.json(cached);
  });
  app.post('/api/owner/orders/:id/complete', shopMaintainer, async (req, res) => {
    const idempKey = req.headers['idempotency-key'];
    if (idempKey) {
      const cached = await getIdempotentResult(db, idempKey, req.user.id, 'order.complete');
      if (cached) return res.status(cached.status).json(cached.body);
    }
    const order = await ownerOrder(req);
    if (req.user.role === 'field_worker' && order.file_name !== 'SmartPrint_Diagnostic_Test.pdf') {
      throw fail(403, 'Field workers can only confirm diagnostic test prints.');
    }
    if (req.body.confirmed !== true) throw fail(400, 'Confirm that the physical print is successful.');
    const deletedKeys = [];
    await db.transaction(async tx => {
      const changed = await tx.query("UPDATE orders SET status='completed',deleted_at=$1 WHERE id=$2 AND status IN ('printing','awaiting_confirmation','needs_review') AND payment='paid' RETURNING id", [now(), order.id]);
      if (!changed.length) {
        if (idempKey && order.status === 'completed') return;
        throw fail(409, 'Only a printing order can be completed.');
      }
      await tx.query('INSERT INTO order_history (id,order_id,from_status,to_status,actor,action,detail,created) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [randomUUID(), order.id, order.status, 'completed', req.user.id, 'print.confirmed.file_deleted', 'physical_output_verified', now()]);
      await deleteShopDocument(tx, order.document_id, { deferDeleteKeys: deletedKeys });
      await tx.query('DELETE FROM print_leases WHERE order_id=$1', [order.id]);
      await audit(tx, req.user.id, 'print.confirmed.file_deleted', order.id);
      if (order.method === 'online') await finance.syncLedger(tx, order.id);
    });
    deleteExternalObjectKeys(deletedKeys).catch(() => {});
    if (order.file_name === 'SmartPrint_Diagnostic_Test.pdf') {
      await syncShopProgressFromEvent(db, { shopId: order.shop_id, actorId: req.user.id, event: 'test_print_passed', orderId: order.id, deviceId: order.target_device_id, detail: 'Diagnostic test print confirmed' });
    }
    createNotification(db, {
      shopId: order.shop_id,
      orderId: order.id,
      eventType: 'print.completed',
      title: 'Print Confirmed & Completed',
      body: `Order #${order.id.slice(0, 8).toUpperCase()} physical output verified. Live file securely deleted.`,
      data: { orderId: order.id }
    }).catch(() => {});
    const result = { ok: true };
    if (idempKey) await saveIdempotentResult(db, idempKey, req.user.id, 'order.complete', order.id, 200, result);
    res.json(result);
  });
  app.use('/api/owner', requireRole('owner'));
  app.get('/api/owner/transactions', async (req, res) => {
    const shop = await ownerShop(req), limit = Number(req.query.limit || 100), offset = Number(req.query.offset || 0);
    const until = String(req.query.until || now());
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0) throw fail(400, 'Invalid transaction page.');
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(until) || !Number.isFinite(Date.parse(until))) throw fail(400, 'Invalid ledger snapshot.');
    res.set('X-Snapshot-At', until);
    res.json(await db.query('SELECT t.*,r.amount AS refund_amount,r.reference AS refund_reference FROM transactions t LEFT JOIN refunds r ON r.order_id=t.order_id WHERE t.shop_id=$1 AND t.created<=$4 ORDER BY t.created DESC,t.id DESC LIMIT $2 OFFSET $3', [shop.id, limit, offset, until]));
  });
  app.post('/api/owner/orders/:id/cash', async (req, res) => {
    const idempKey = req.headers['idempotency-key'];
    if (idempKey) {
      const cached = await getIdempotentResult(db, idempKey, req.user.id, 'order.cash');
      if (cached) return res.status(cached.status).json(cached.body);
    }
    const order = await ownerOrder(req);
    if (order.method !== 'cash' || order.status !== 'awaiting_payment') {
      if (idempKey && order.payment === 'paid') return res.json({ ok: true });
      throw fail(409, 'This order is not awaiting cash payment.');
    }
    await db.transaction(async tx => {
      const [doc] = await tx.query('SELECT id FROM documents WHERE id=$1 AND expires>$2', [order.document_id, now()]);
      if (!doc) throw fail(409, 'The file has expired. Do not collect payment. Ask for a new upload.');
      await collect(tx, order, 'counter');
      await audit(tx, req.user.id, 'cash.collected', order.id);
    });
    notifyShopJobReady(order.shop_id);
    createNotification(db, {
      shopId: order.shop_id,
      orderId: order.id,
      eventType: 'payment.confirmed',
      title: 'Cash Payment Confirmed',
      body: `Order #${order.id.slice(0, 8).toUpperCase()} (₹${(order.amount / 100).toFixed(2)}) cash payment received. Moved to print queue.`,
      data: { orderId: order.id, method: 'cash' }
    }).catch(() => {});
    const result = { ok: true };
    if (idempKey) await saveIdempotentResult(db, idempKey, req.user.id, 'order.cash', order.id, 200, result);
    res.json(result);
  });
  app.post('/api/owner/orders/:id/start', async (req, res) => {
    const idempKey = req.headers['idempotency-key'];
    if (idempKey) {
      const cached = await getIdempotentResult(db, idempKey, req.user.id, 'order.start');
      if (cached) return res.status(cached.status).json(cached.body);
    }
    const order = await ownerOrder(req);
    // The status change and its history row commit together: a failed history write must not leave a silent gap.
    const changed = await db.transaction(async tx => {
      const rows = await tx.query("UPDATE orders SET status='printing' WHERE id=$1 AND payment='paid' AND status='queued' AND EXISTS (SELECT id FROM documents WHERE id=orders.document_id AND expires>$2) RETURNING id", [order.id, now()]);
      if (rows.length) await tx.query('INSERT INTO order_history (id,order_id,from_status,to_status,actor,action,detail,created) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [randomUUID(), order.id, 'queued', 'printing', req.user.id, 'print.started', 'manual', now()]);
      return rows;
    });
    if (!changed.length) {
      if (idempKey && order.status === 'printing') return res.json({ ok: true });
      throw fail(409, 'Only a paid queued order with an available file can start.');
    }
    await audit(db, req.user.id, 'print.started', order.id);
    createNotification(db, {
      shopId: order.shop_id,
      orderId: order.id,
      eventType: 'print.started',
      title: 'Print Started',
      body: `Order #${order.id.slice(0, 8).toUpperCase()} print started.`,
      data: { orderId: order.id }
    }).catch(() => {});
    const result = { ok: true };
    if (idempKey) await saveIdempotentResult(db, idempKey, req.user.id, 'order.start', order.id, 200, result);
    res.json(result);
  });
  app.get('/api/owner/orders/:id/document', async (req, res) => {
    const order = await ownerOrder(req);
    if (order.payment !== 'paid' || !['printing', 'queued'].includes(order.status)) throw fail(409, 'Start a paid order before opening its print file.');
    if (order.status === 'queued') {
      await db.transaction(async tx => {
        const [started] = await tx.query("UPDATE orders SET status='printing' WHERE id=$1 AND status='queued' AND payment='paid' RETURNING id", [order.id]);
        if (!started) throw fail(409, 'The order changed before printing. Refresh the queue.');
        await tx.query('INSERT INTO order_history (id,order_id,from_status,to_status,actor,action,detail,created) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [randomUUID(), order.id, 'queued', 'printing', req.user.id, 'print.started', 'download', now()]);
      });
    }
    if ((await db.query('SELECT order_id FROM print_leases WHERE order_id=$1', [order.id])).length) throw fail(409, 'The connector is handling this print. Check its physical output before taking further action.');
    const [doc] = await db.query("SELECT d.* FROM documents d JOIN orders o ON o.document_id=d.id WHERE o.id=$1 AND o.payment='paid' AND o.status='printing' AND d.expires>$2", [order.id, now()]);
    if (!doc) throw fail(404, 'File no longer available.');
    sendPdf(req, res, await readShopDocumentBytes(doc, key));
  });
  app.use('/api/admin', requireRole('admin'));
  finance.routes(app, { ownerShop, collect });
  app.get('/api/admin/shops', async (req, res) => res.json(await readCache.remember('admin:shops', () => db.query('SELECT s.*,u.email FROM shops s JOIN users u ON u.id=s.owner_id ORDER BY s.name'))));
  app.get('/api/admin/audit', async (req, res) => res.json(await readCache.remember('admin:audit', () => db.query('SELECT id,actor,action,target,created FROM audit ORDER BY created DESC LIMIT 100'))));
  app.post('/api/admin/shops/:id/status', async (req, res) => {
    if (!['active', 'suspended'].includes(req.body.status)) throw fail(400, 'Choose active or suspended.');
    await db.transaction(async tx => { const changed = await tx.query('UPDATE shops SET status=$1 WHERE id=$2 RETURNING id', [req.body.status, req.params.id]); if (!changed.length) throw fail(404, 'Shop not found.'); await tx.query('UPDATE organizations SET status=$1 WHERE legacy_shop_id=$2', [req.body.status, req.params.id]); await audit(tx, req.user.id, `shop.${req.body.status}`, req.params.id); });
    if (req.body.status === 'active') await syncShopProgressFromEvent(db, { shopId: req.params.id, actorId: req.user.id, event: 'shop_approved' });
    res.json({ ok: true });
  });
  app.get('/api/admin/orders', async (req, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit || 50)));
    res.json(await readCache.remember(`admin:orders:${limit}`, async () => {
      const rows = await db.query('SELECT o.*, s.name as shop_name, s.slug as shop_slug FROM orders o JOIN shops s ON s.id=o.shop_id ORDER BY o.created DESC LIMIT $1', [limit]);
      return rows.map(publicOrder);
    }));
  });
  app.get('/api/admin/devices', async (req, res) => {
    res.json(await readCache.remember('admin:devices', async () => {
      const rows = await db.query('SELECT d.id, d.shop_id, d.name, d.active, d.heartbeat, d.color, d.duplex, d.cap_source, d.det_color, d.det_duplex, d.det_at, d.paused, d.paused_note, d.health, d.health_detail, d.health_checked, d.health_source, s.name as shop_name, s.slug as shop_slug FROM devices d JOIN shops s ON s.id=d.shop_id ORDER BY d.active DESC, d.heartbeat DESC');
      return rows.map(({ paused, paused_note, health: _h, health_detail: _d, health_checked: _c, health_source: _s, det_color, det_duplex, det_at, ...row }) => ({ ...row, manufacturer: detectManufacturer(row.name), abilities: describeAbilities({ ...row, det_color, det_duplex, det_at }), is_paused: Number(paused) ? 1 : 0, health: evaluateDevice({ ...row, paused, paused_note, health: _h, health_detail: _d, health_checked: _c, health_source: _s }) }));
    }));
  });
  app.get('/api/admin/payments', async (req, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit || 50)));
    res.json(await readCache.remember(`admin:payments:${limit}`, () => db.query('SELECT t.*, s.name as shop_name, r.amount as refund_amount FROM transactions t JOIN shops s ON s.id=t.shop_id LEFT JOIN refunds r ON r.order_id=t.order_id ORDER BY t.created DESC LIMIT $1', [limit])));
  });
  app.get('/api/admin/stats', async (req, res) => {
    res.json(await readCache.remember('admin:stats', async () => {
      const today = now().slice(0, 10);
      const [[shopCounts], [orderCounts], [transCounts], [refundTotals], deviceRows, dailyOrders] = await Promise.all([
        db.query("SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN status='active' THEN 1 ELSE 0 END),0) AS active, COALESCE(SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END),0) AS pending, COALESCE(SUM(CASE WHEN status='suspended' THEN 1 ELSE 0 END),0) AS suspended FROM shops"),
        db.query("SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END),0) AS completed, COALESCE(SUM(CASE WHEN status IN ('queued','printing') THEN 1 ELSE 0 END),0) AS active_jobs, COALESCE(SUM(CASE WHEN status='printing' THEN 1 ELSE 0 END),0) AS printing, COALESCE(SUM(CASE WHEN status IN ('awaiting_payment','awaiting_confirmation') THEN 1 ELSE 0 END),0) AS awaiting, COALESCE(SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END),0) AS failed, COALESCE(SUM(CASE WHEN status IN ('needs_review','payment_review') THEN 1 ELSE 0 END),0) AS review, COALESCE(SUM(CASE WHEN status='cancelled' THEN 1 ELSE 0 END),0) AS cancelled, COALESCE(SUM(CASE WHEN status='expired' THEN 1 ELSE 0 END),0) AS expired, COALESCE(SUM(CASE WHEN substr(created, 1, 10)=$1 THEN 1 ELSE 0 END),0) AS today FROM orders", [today]),
        db.query("SELECT COUNT(*) AS count, COALESCE(SUM(amount),0) AS total_collected FROM transactions"),
        db.query("SELECT COALESCE(SUM(amount),0) AS total_refunded, COUNT(*) AS count FROM refunds"),
        db.query("SELECT * FROM devices"),
        db.query("SELECT substr(created, 1, 10) AS day, COUNT(*) AS count, COALESCE(SUM(amount),0) AS volume FROM orders GROUP BY substr(created, 1, 10) ORDER BY day DESC LIMIT 7")
      ]);
      return {
        shops: { total: Number(shopCounts.total), active: Number(shopCounts.active), pending: Number(shopCounts.pending), suspended: Number(shopCounts.suspended) },
        orders: {
          total: Number(orderCounts.total),
          completed: Number(orderCounts.completed),
          active: Number(orderCounts.active_jobs),
          awaiting: Number(orderCounts.awaiting),
          failed: Number(orderCounts.failed),
          printing: Number(orderCounts.printing),
          review: Number(orderCounts.review),
          cancelled: Number(orderCounts.cancelled),
          expired: Number(orderCounts.expired),
          today: Number(orderCounts.today)
        },
        // online = the connector checked in within 3 minutes (not "ever checked in"); ready = also not paused and not
        // reporting a fault; attention = connector alive but Windows reports a blocking problem.
        devices: (() => {
          const states = deviceRows.filter(d => Number(d.active) === 1).map(d => evaluateDevice(d));
          return { total: states.length, online: states.filter(s => s.connector_online).length, ready: states.filter(s => s.claimable).length, attention: states.filter(s => s.connector_online && s.blocking && s.state !== 'paused_by_owner').length, verified: states.filter(s => s.verified).length };
        })(),
        transactions: { count: Number(transCounts.count), volume: Number(transCounts.total_collected), refunded: Number(refundTotals.total_refunded), refunds: Number(refundTotals.count), net: Number(transCounts.total_collected) - Number(refundTotals.total_refunded) },
        daily: dailyOrders.reverse()
      };
    }));
  });
  platformRoutes(app, { db, config });
  fieldWorkerRoutes(app, { db, key, config, requireRole, audit, finance, collect });
  agentRoutes(app, { db, key });
  eduRoutes(app, { db, key, config });
  offlineRoutes(app, { db });
  topupRoutes(app, { db, config });
  monitoringRoutes(app, { db });
  webhookRoutes(app, { db });
  app.use('/api', (req, res, next) => next(fail(404, 'API route not found.')));
  app.use('/vendor/pdfjs', express.static('node_modules/pdfjs-dist/build', { index: false, maxAge: '7d', etag: true }));
  app.use('/vendor/pdfjs-fonts', express.static('node_modules/pdfjs-dist/standard_fonts', { index: false, maxAge: '7d', etag: true }));
  app.use('/vendor/pdfjs-wasm', express.static('node_modules/pdfjs-dist/wasm', { index: false, maxAge: '7d', etag: true }));
  app.use(express.static('public', {
    maxAge: '7d',
    setHeaders: (res, filePath) => {
      if (/\.html$/.test(filePath) || /[\\/](sw\.js|manifest\.json)$/.test(filePath)) {
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      } else if (/\.(js|css)$/.test(filePath)) {
        const hasVersion = /\?v=/.test(res.req?.originalUrl || '');
        res.setHeader(
          'Cache-Control',
          hasVersion
            ? 'public, max-age=604800, immutable'
            : 'public, max-age=300, stale-while-revalidate=86400'
        );
      }
    }
  }));
  const publicIndex = resolve(fileURLToPath(new URL('../public/index.html', import.meta.url)));
  app.get(/^\/(workspace|login)(\/.*)?$/, (req, res) => res.sendFile(publicIndex));
  app.get(/^\/(privacy|terms|refund-policy|contact)(\/.*)?$/, (req, res) => res.sendFile(publicIndex));
  const cleanup = async () => {
    const deletedKeys = [];
    await db.transaction(async tx => {
      const expiredChunks = await tx.query('SELECT uc.object_key FROM upload_chunks uc JOIN uploads u ON u.id=uc.upload_id WHERE u.expires<=$1 AND uc.object_key IS NOT NULL', [now()]);
      for (const row of expiredChunks) deletedKeys.push(row.object_key);
      await tx.query('DELETE FROM uploads WHERE expires<=$1', [now()]);
      await tx.query('DELETE FROM preparations WHERE expires<=$1', [now()]);
      const expired = await tx.query('SELECT id, object_key FROM documents WHERE expires<=$1', [now()]);
      for (const doc of expired) {
        if (doc.object_key) deletedKeys.push(doc.object_key);
        await tx.query("UPDATE orders SET status='expired',deleted_at=$1 WHERE document_id=$2 AND status<>'completed'", [now(), doc.id]);
        await tx.query('DELETE FROM documents WHERE id=$1', [doc.id]); await audit(tx, 'cleanup', 'file.expired.deleted', doc.id);
      }
      // A quote lives 15 minutes but its prepared document used to live 24 hours even when nobody ordered it,
      // so anonymous quotes could fill a shop's storage quota for a day. Once every quote of a document has
      // expired (plus a grace period that covers an order being written at the expiry instant) and no order
      // refers to it, the document is deleted. Documents without quotes (owner test pages and remote prints
      // always have an order) are never touched here.
      const grace = new Date(Date.now() - 5 * 60000).toISOString();
      const unquoted = await tx.query('SELECT id, object_key FROM documents WHERE EXISTS (SELECT 1 FROM quotes q WHERE q.document_id=documents.id) AND NOT EXISTS (SELECT 1 FROM quotes q WHERE q.document_id=documents.id AND q.expires>$1) AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.document_id=documents.id)', [grace]);
      for (const doc of unquoted) if (doc.object_key) deletedKeys.push(doc.object_key);
      await tx.query('DELETE FROM documents WHERE EXISTS (SELECT 1 FROM quotes q WHERE q.document_id=documents.id) AND NOT EXISTS (SELECT 1 FROM quotes q WHERE q.document_id=documents.id AND q.expires>$1) AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.document_id=documents.id)', [grace]);
      // Housekeeping for tables that otherwise grow forever. payment_events, orders, transactions, order_history
      // and audit are deliberately kept: they are financial evidence or dedupe records.
      await tx.query('DELETE FROM quotes WHERE expires<=$1', [new Date(Date.now() - 7 * 86400000).toISOString()]);
      await tx.query('DELETE FROM idempotency_keys WHERE expires<=$1', [now()]);
      await tx.query('UPDATE stored_objects SET payload=$1, deleted_at=$2 WHERE expires<=$2 AND deleted_at IS NULL', [Buffer.alloc(0), now()]); // bucket copies are removed by sweepObjectStore
      await tx.query('DELETE FROM email_outbox WHERE created<=$1', [new Date(Date.now() - 14 * 86400000).toISOString()]);
      await tx.query('DELETE FROM auth_tokens WHERE expires<=$1', [new Date(Date.now() - 86400000).toISOString()]);
      await tx.query('DELETE FROM invitations WHERE expires<=$1 AND used_at IS NULL', [new Date(Date.now() - 30 * 86400000).toISOString()]);
      await tx.query('DELETE FROM notifications WHERE created<=$1', [new Date(Date.now() - 90 * 86400000).toISOString()]);
    });
    deleteExternalObjectKeys(deletedKeys).catch(() => {});
  };
  const maintainIntervalMs = Math.max(60000, Number(process.env.SMARTPRINT_MAINTAIN_INTERVAL_MS || 120000));
  const maintain = async () => {
    const isPg = Boolean(db.kind?.includes('PostgreSQL'));
    if (isPg) {
      const [lock] = await db.query('SELECT pg_try_advisory_lock(74619201) AS acquired').catch(() => [{ acquired: true }]);
      if (lock && lock.acquired === false) return;
    }
    try {
      await cleanup(); await sweepLeases(db); await sweepAttempts(db); await sweepReservations(db).catch(error => console.warn('[Offline] reservation sweep failed:', error.message)); await sweepObjectStore(db).catch(error => console.warn('[Storage] sweep failed:', error.message)); await runMonitoring(db).catch(error => console.warn('[Monitoring] run failed:', error.message)); await runDeliveries(db).catch(error => console.warn('[Webhooks] delivery run failed:', error.message)); await db.query('DELETE FROM sessions WHERE expires<=$1', [now()]); await db.query('DELETE FROM rate_limits WHERE expires<=$1', [now()]); await db.query("INSERT INTO worker_status (id,last_success) VALUES ('cleanup',$1) ON CONFLICT(id) DO UPDATE SET last_success=$1", [now()]);
    } finally {
      if (isPg) await db.query('SELECT pg_advisory_unlock(74619201)').catch(() => {});
    }
  };
  const reconcileFinance = async () => {
    await finance.reconcileDue(collect).catch(() => console.warn('[Payments] Reconciliation will retry on the next cycle.'));
    await finance.processPayouts().catch(() => console.warn('[Payouts] The next maintenance cycle will check for work.'));
    await finance.reconcileSettlements().catch(() => console.warn('[Payments] Settlement reporting will retry on the next cycle.'));
  };
  app.get('/maintenance', async (req, res) => { if (!process.env.CRON_SECRET || digest(req.headers.authorization || '') !== digest(`Bearer ${process.env.CRON_SECRET}`)) return res.sendStatus(401); await maintain(); res.json({ ok: true }); });
  app.get('/readyz', async (req, res) => { const [row] = await db.query("SELECT last_success FROM worker_status WHERE id='cleanup'"); const ready = row && Date.now() - Date.parse(row.last_success) < Math.max(180000, maintainIntervalMs * 2); res.status(ready ? 200 : 503).json({ ready: Boolean(ready) }); });
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const status = error.status ?? (error.type === 'entity.too.large' ? 413 : 500);
    if (status === 500) console.error('Request failed:', error);
    res.status(status).json({ error: status === 500 ? 'Something went wrong. Please try again.' : error.message, ...(status < 500 && /^[a-z]+\.[a-z_]+$/.test(String(error.code ?? '')) ? { code: error.code } : {}) });
  });
  const timer = setInterval(() => {
    maintain().catch(() => console.error('Maintenance failed; check database and cleanup alerts.'));
    reconcileFinance();
  }, maintainIntervalMs);
  timer.unref();
  if (process.env.VERCEL) {
    maintain().catch(error => console.warn('[SmartPrint] Initial serverless maintenance sweep deferred:', error.message));
  } else {
    await maintain();
  }
  reconcileFinance();
  return { app, db, cleanup, close: async () => { clearInterval(timer); await db.close(); } };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { app } = await createApp();
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '0.0.0.0';
  const server = app.listen(port, host, () => {
    console.log(`SmartPrint listening on http://${host === '0.0.0.0' ? 'localhost' : host}:${port} (${host}:${port})`);
  });
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`FATAL: Port ${port} is already in use by another process. Please stop the conflicting process or set PORT=<other_port>.`);
      process.exit(1);
    } else {
      console.error('Server error:', err);
    }
  });
}
