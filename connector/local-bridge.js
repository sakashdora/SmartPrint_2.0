import { createServer } from 'node:http';

// A tiny HTTP endpoint on 127.0.0.1 that lets the PrintFlow Printers page, opened on the shop PC,
// read this PC's real printers and link this connector with one click: the device key goes straight
// from the dashboard to the connector, so the owner never copies a key or a command.
export const BRIDGE_PORT = Number(process.env.PRINTFLOW_BRIDGE_PORT || process.env.SMARTPRINT_BRIDGE_PORT) || 17650;
export const DEFAULT_TRUSTED_ORIGINS = [
  'https://printflow.onrender.com',
  'https://printflow-2-0.onrender.com',
  'https://smartprint-2-0.onrender.com'
];

const originOf = value => { try { return new URL(value).origin; } catch { return ''; } };

// Pages allowed to talk to the connector: the PrintFlow server it is linked to, the hosted PrintFlow
// app, extra origins from PRINTFLOW_TRUSTED_ORIGINS, and a dashboard served from this PC itself.
// Any other website gets no CORS grant, so the browser blocks it from reading or pairing.
export function isTrustedOrigin(origin, { base = '', extra = [] } = {}) {
  if (!origin || origin === 'null') return false;
  if (/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin)) return true;
  if (/^https:\/\/printflow[a-z0-9-]*\.onrender\.com$/i.test(origin)) return true;
  if (originOf(base) === origin) return true;
  return [...DEFAULT_TRUSTED_ORIGINS, ...extra].map(originOf).includes(origin);
}

async function readJson(req, limit = 16384) {
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; if (size > limit) throw Object.assign(new Error('Request too large.'), { status: 413 }); chunks.push(chunk); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw Object.assign(new Error('Invalid JSON.'), { status: 400 }); }
}

// `connector` supplies: state() -> { base, linked, needsRelink, printer, linkedPrinters }, printers() -> list,
// pair({ url, token, printer, replace }) -> { printer } (adds one printer; others stay linked), and optionally
// unpair({ printer }), drivers() -> names, probe({ ip }), addNetworkPrinter({ ip, name, driver }).
// `extraOrigins` adds trusted origins.
export function createBridgeHandler(connector, { extraOrigins = [] } = {}) {
  return async (req, res) => {
    const origin = req.headers.origin || '';
    const trusted = isTrustedOrigin(origin, { base: connector.state().base, extra: extraOrigins });
    const send = (status, body) => {
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        Vary: 'Origin',
        ...(trusted ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Private-Network': 'true' } : {})
      });
      res.end(JSON.stringify(body));
    };
    try {
      const url = new URL(req.url, 'http://127.0.0.1'), path = url.pathname;
      if (req.method === 'OPTIONS') {
        if (!trusted) return send(403, { error: 'Origin not allowed.' });
        res.writeHead(204, {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] || 'Content-Type',
          'Access-Control-Allow-Private-Network': 'true',
          'Access-Control-Max-Age': '600',
          Vary: 'Origin'
        });
        return res.end();
      }
      // A request without a trusted Origin (another website, or a plain script) gets nothing.
      if (!trusted) return send(403, { error: 'Origin not allowed.' });
      if (req.method === 'GET' && path === '/status') {
        const [printers, drivers] = await Promise.all([
          // ?printers=0 is the cheap "is the connector running" check the Printers page polls.
          url.searchParams.get('printers') === '0' ? [] : connector.printers({ fresh: url.searchParams.has('fresh'), includeVirtual: url.searchParams.get('virtual') === '1' }),
          url.searchParams.get('drivers') === '1' && connector.drivers ? connector.drivers() : undefined
        ]);
        const s = connector.state();
        return send(200, {
          app: 'printflow-connector',
          version: 3,
          connectorId: s.connectorId || null,
          connectorVersion: s.connectorVersion || '3.1.2',
          bundleHash: s.bundleHash || null,
          machineId: s.machineId || null,
          machineName: s.machineName || null,
          shopId: s.shopId || null,
          shopName: s.shopName || null,
          lastHeartbeatAt: s.lastHeartbeatAt || null,
          lastScanAt: s.lastScanAt || null,
          lastScanError: s.lastScanError || null,
          linked: s.linked,
          needsRelink: s.needsRelink,
          server: originOf(s.base),
          linkedHere: s.linked && originOf(s.base) === origin,
          printer: s.printer || '',
          // Every printer this PC prints for, and whether each one's device key is currently accepted.
          linkedPrinters: s.linkedPrinters ?? (s.printer ? [{ name: s.printer, authFailed: Boolean(s.needsRelink) }] : []),
          // Drivers already installed in Windows (for adding a network printer); only when asked for.
          ...(drivers !== undefined ? { drivers } : {}),
          printers
        });
      }
      if (req.method === 'POST' && path === '/pair') {
        const body = await readJson(req);
        const target = String(body.url || ''), token = String(body.token || ''), printer = String(body.printer || '').trim().slice(0, 200);
        const shopId = body.shopId ? String(body.shopId).trim().slice(0, 100) : null;
        const shopName = body.shopName ? String(body.shopName).trim().slice(0, 150) : null;
        // A page can only link the connector to its own server.
        if (originOf(target) !== origin) return send(400, { error: 'The server address must match this page.' });
        if (!/^[A-Za-z0-9_-]{16,200}$/.test(token)) return send(400, { error: 'Invalid device key.' });
        const s = connector.state();
        const differentServer = s.linked && originOf(s.base) !== origin;
        const differentShop = s.linked && s.shopId && shopId && s.shopId !== shopId;
        if ((differentServer || differentShop) && body.replace !== true) {
          return send(409, { error: 'linked-elsewhere', server: originOf(s.base), shopId: s.shopId || null, shopName: s.shopName || null });
        }
        const result = await connector.pair({ url: origin, token, printer, ...(shopId ? { shopId } : {}), ...(shopName ? { shopName } : {}), ...(body.replace === true ? { replace: true } : {}) });
        return send(200, { ok: true, printer: result.printer, shopId: result.shopId || shopId, shopName: result.shopName || shopName });
      }
      if (req.method === 'POST' && path === '/release' && connector.release) {
        const result = await connector.release();
        return send(200, { ok: true, ...result });
      }
      if (req.method === 'POST' && path === '/unpair' && connector.unpair) {
        const body = await readJson(req);
        const name = String(body.printer || '').trim().slice(0, 200);
        if (!name) return send(400, { error: 'Choose a printer.' });
        return send(200, { ok: true, ...(await connector.unpair({ printer: name })) });
      }
      if (req.method === 'POST' && path === '/probe' && connector.probe) {
        const body = await readJson(req);
        return send(200, await connector.probe({ ip: body.ip }));
      }
      if (req.method === 'POST' && path === '/discover' && connector.discover) return send(200, await connector.discover());
      if (req.method === 'POST' && path === '/network-printer' && connector.addNetworkPrinter) {
        const body = await readJson(req);
        const added = await connector.addNetworkPrinter({ ip: body.ip, name: body.name, driver: body.driver });
        return send(200, { ok: true, printer: added.name, portName: added.portName });
      }
      if (req.method === 'POST' && path === '/set-default' && connector.setDefault) {
        const body = await readJson(req);
        const name = String(body.printer || '').trim().slice(0, 200);
        if (!name) return send(400, { error: 'Choose a printer.' });
        await connector.setDefault({ printer: name });
        return send(200, { ok: true, printer: name });
      }
      if (req.method === 'POST' && path === '/refresh' && connector.refresh) {
        const result = await connector.refresh();
        return send(200, { ok: true, ...result });
      }
      if (req.method === 'POST' && path === '/shutdown' && connector.shutdown) {
        if (origin !== 'http://127.0.0.1' || req.headers['x-printflow-takeover'] !== '1') {
          return send(403, { error: 'Shutdown only allowed for local connector replacement.' });
        }
        send(200, { ok: true, shuttingDown: true });
        setTimeout(() => { connector.shutdown().catch(() => {}); }, 40);
        return;
      }
      return send(404, { error: 'Not found.' });
    } catch (error) {
      return send(error.status || 500, { error: error.message || 'Connector error.', ...(error.needsAdmin ? { needsAdmin: true, command: error.command } : {}) });
    }
  };
}

export function startBridge(connector, { port = BRIDGE_PORT, extraOrigins = [], log = console.log } = {}) {
  const handler = createBridgeHandler(connector, { extraOrigins });
  const server = createServer(handler);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      // Also bind IPv6 loopback on best-effort basis so http://localhost:<port> answers immediately when Windows resolves localhost to ::1.
      try {
        const v6 = createServer(handler);
        v6.on('error', () => { });
        v6.listen(port, '::1');
        server.once('close', () => { try { v6.close(); } catch { } });
      } catch { }
      log(`  Dashboard link: http://127.0.0.1:${port} (this PC only)`);
      resolve(server);
    });
  });
}
