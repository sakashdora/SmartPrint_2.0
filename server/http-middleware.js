import { createGzip } from 'node:zlib';
import { digest, mfaPolicy, clientIp, limitRate } from './security.js';

const now = () => new Date().toISOString();

export function gzipMiddleware() {
  return (req, res, next) => {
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
  };
}

export function securityAndSessionMiddleware({ db, readCache, config, fail }) {
  return async (req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; script-src 'self' https://checkout.razorpay.com; style-src 'self' https://fonts.googleapis.com 'unsafe-inline'; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob:; frame-src 'self' blob: https://api.razorpay.com https://checkout.razorpay.com; connect-src 'self' https://api.razorpay.com https://checkout.razorpay.com http://127.0.0.1:17650 http://localhost:17650 http://127.0.0.1:17651 http://localhost:17651 http://127.0.0.1:17652 http://localhost:17652; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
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
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && req.path.startsWith('/api/v2/edu/') && req.user) await limitRate(db, 'edu-mutations', req.user.id, 240);
    if (req.path === '/api/quotes' || req.path === '/api/uploads') await limitRate(db, 'uploads', callerIp, 60, 900);
    if (req.path.startsWith('/api/auth/')) await limitRate(db, 'auth', callerIp, 40, 900);
    next();
  };
}

export function errorHandlerMiddleware() {
  return (error, req, res, next) => {
    if (res.headersSent) return next(error);
    const status = error.status ?? (error.type === 'entity.too.large' ? 413 : 500);
    if (status === 500) console.error('Request failed:', error);
    res.status(status).json({
      error: status === 500 ? 'Something went wrong. Please try again.' : error.message,
      ...(status < 500 && /^[a-z]+\.[a-z_]+$/.test(String(error.code ?? '')) ? { code: error.code } : {})
    });
  };
}
