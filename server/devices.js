import { randomUUID, randomInt } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { token, digest, decrypt, encrypt } from './security.js';
import { sendPdf, resolveUploads } from './uploads.js';
import { saveShopChunk, readShopChunkBytes, saveShopDocument, readShopDocumentBytes, deleteShopDocument, deleteShopUpload, deleteExternalObjectKeys } from './storage.js';
import { price, validateOptions } from './print-options.js';
import { generateTestPage } from './diagnostic-page.js';
import { localProcess } from './process-client.js';
import { logEvent } from './logger.js';
import { detectManufacturer } from './printer-capabilities.js';
import { createNotification, notifyOrderUpdate, notifyPrinterChange } from './notifications.js';
import { sendPrintEmail } from './mailer.js';
import { printerSupports, evaluateDevice, classifyPrinterHealth, describeAbilities, stationReadiness } from './printer-health.js';
import { buildConnectorZip, connectorBundlePayload, CONNECTOR_VERSION, CONNECTOR_BUNDLE_HASH } from './connector-bundle.js';
import {
  shopScannedPrinters, MAX_SCANNED_PRINTERS, getScannedPrinters, setScannedPrinters, clearScannedPrinters,
  cleanPrinterList, formatPrinterList, scanWindowsPrinters, isLocalRequest
} from './windows-printers.js';
import { connectorRelayRoutes } from './connector-relay.js';
import { waitingReason, requirePrinterFor, preferredPrinter, headStartLeft, deviceLabel, parseOptions, TEST_PAGE_NAME } from './print-routing.js';

export { cleanPrinterList, formatPrinterList, scanWindowsPrinters, isLocalRequest, shopScannedPrinters, printerSupports };

const now = () => new Date().toISOString();
const fail = (status, message) => Object.assign(new Error(message), { status });

export async function queuePreparation(req, db, shop) {
  const files = req.body.files;
  if (!Array.isArray(files) || files.length < 1 || files.length > 2) throw fail(400, 'Choose one document or two images.');
  let options;
  try { options = validateOptions(req.body.options); } catch (error) { throw fail(400, error.message); }
  if (options.layout === 'card' ? files.length !== 2 : files.length !== 1) throw fail(400, 'Choose two images for ID card layout, or one document for other layouts.');
  const id = randomUUID(), secret = token(), ids = []; let total = 0;
  await db.transaction(async tx => {
    await tx.query('UPDATE shops SET version=version WHERE id=$1 RETURNING id', [shop.id]);
    const pending = await tx.query("SELECT files FROM preparations WHERE shop_id=$1 AND state IN ('queued','processing') AND expires>$2", [shop.id, now()]);
    if (pending.length >= 50) throw fail(429, 'This shop is preparing several files. Please try again shortly.');
    const [device] = await tx.query('SELECT id FROM devices WHERE shop_id=$1 AND active=1 AND heartbeat>$2 AND (color=1 OR $3=0) AND (duplex=1 OR $4=0)', [shop.id, new Date(Date.now() - 180000).toISOString(), options.color === 'color' ? 1 : 0, options.duplex ? 1 : 0]);
    if (!device) throw fail(503, 'No online shop printer supports these settings. Ask the shop to connect a compatible printer or choose different colour/sides settings.');
    for (const file of files) {
      const [upload] = await tx.query('SELECT * FROM uploads WHERE id=$1 AND token=$2 AND shop_id=$3 AND expires>$4', [file.uploadId, digest(file.token), shop.id, now()]);
      if (!upload) throw fail(400, 'Upload is missing or expired.');
      const [count] = await tx.query('SELECT COUNT(*) AS count FROM upload_chunks WHERE upload_id=$1', [upload.id]);
      if (Number(count.count) !== Math.ceil(upload.size / 1048576)) throw fail(409, 'Upload is incomplete.');
      total += upload.size; ids.push(upload.id);
    }
    if (total > 20 * 1048576 || new Set(ids).size !== ids.length) throw fail(400, 'Invalid file selection or files exceed 20 MiB.');
    if (pending.some(prep => JSON.parse(prep.files).some(id => ids.includes(id)))) throw fail(409, 'This upload is already being prepared.');
    await tx.query('INSERT INTO preparations (id,shop_id,token,files,options,expires,created) VALUES ($1,$2,$3,$4,$5,$6,$7)', [id, shop.id, digest(secret), JSON.stringify(ids), JSON.stringify(options), new Date(Date.now() + 15 * 60000).toISOString(), now()]);
  });
  return { pending: true, id, token: secret };
}

const alertedOrders = new Set();
// Tells the owner once per order when no online printer can take a queued job, instead of the job
// silently waiting (or being printed on the wrong printer).
export async function alertUnroutableJobs(db, shopId, skipped) {
  for (const { id, options } of skipped.slice(0, 10)) {
    if (alertedOrders.has(id)) continue;
    const [capable] = await db.query('SELECT id FROM devices WHERE shop_id=$1 AND active=1 AND heartbeat>$2 AND (color=1 OR $3=0) AND (duplex=1 OR $4=0) LIMIT 1', [shopId, new Date(Date.now() - 180000).toISOString(), options.color === 'color' ? 1 : 0, options.duplex ? 1 : 0]);
    if (capable) continue;
    const [already] = await db.query("SELECT id FROM notifications WHERE order_id=$1 AND event_type='print.no_compatible_printer' LIMIT 1", [id]);
    if (alertedOrders.size > 5000) alertedOrders.clear();
    alertedOrders.add(id);
    if (already) continue;
    const needs = [options.color === 'color' && 'colour', options.duplex && 'two-sided'].filter(Boolean).join(' and ');
    await createNotification(db, {
      shopId,
      orderId: id,
      eventType: 'print.no_compatible_printer',
      title: 'Job waiting for a compatible printer',
      body: `Order #${id.slice(0, 8).toUpperCase()} needs ${needs} printing, but no connected printer supports it. It stays queued: connect a compatible printer, or print it manually.`,
      data: { orderId: id, color: options.color, duplex: Boolean(options.duplex) }
    });
  }
}

// Keys issued by Connect for an existing printer, waiting for their connector's first check-in.
// Kept in memory: pairing completes within seconds, and an unused key simply expires.
export const pendingKeys = new Map();
const PENDING_KEY_MS = 30 * 60000;
async function activatePendingKey(db, keyDigest) {
  const pending = pendingKeys.get(keyDigest);
  if (!pending) return null;
  pendingKeys.delete(keyDigest);
  if (pending.expires < Date.now()) return null;
  for (const [k, v] of pendingKeys) if (v.deviceId === pending.deviceId || v.expires < Date.now()) pendingKeys.delete(k);
  // The connector that received this key is the one printing from now on; the old key stops working.
  const [device] = await db.query('UPDATE devices SET token=$1, active=1 WHERE id=$2 RETURNING *', [keyDigest, pending.deviceId]);
  return device || null;
}

const BACKLOG_AGE_MS = 10 * 60000, STALE_TEST_MS = 5 * 60000;
// A printer that checks in after being offline (connector restarted, cable or key fixed) would otherwise
// print every order queued in the meantime, nonstop. Old diagnostic test pages are cancelled; if paid
// customer jobs waited longer than 10 minutes, the printer is paused and the owner decides.
export async function holdBacklog(db, device) {
  const testCutoff = new Date(Date.now() - STALE_TEST_MS).toISOString();
  const staleTests = await db.query(
    "UPDATE orders SET status='cancelled', deleted_at=$1 WHERE shop_id=$2 AND status='queued' AND amount=0 AND options LIKE '%SmartPrint_Diagnostic_Test.pdf%' AND created<$3 RETURNING id",
    [now(), device.shop_id, testCutoff]
  );
  const [{ count }] = await db.query(
    "SELECT COUNT(*) AS count FROM orders WHERE shop_id=$1 AND status='queued' AND payment='paid' AND created<$2",
    [device.shop_id, new Date(Date.now() - BACKLOG_AGE_MS).toISOString()]
  );
  const waiting = Number(count);
  if (!waiting) return { cancelledTests: staleTests.length, held: 0 };
  // Persisted: a restart or deploy must not release the backlog this hold exists to stop.
  await db.query('UPDATE devices SET paused=1, paused_note=$1 WHERE id=$2', [`Paused: ${waiting} older job${waiting === 1 ? '' : 's'} waiting`, device.id]);
  await createNotification(db, {
    shopId: device.shop_id,
    eventType: 'print.backlog_held',
    title: `${device.name} paused: ${waiting} job${waiting === 1 ? '' : 's'} waited while it was offline`,
    body: `Check the print queue and cancel anything that is no longer needed, then press Resume on the Printers page to print the rest.${staleTests.length ? ` ${staleTests.length} old test page${staleTests.length === 1 ? ' was' : 's were'} cancelled.` : ''}`,
    data: { deviceId: device.id, waiting }
  });
  return { cancelledTests: staleTests.length, held: waiting };
}

// A name the owner typed for a printer or computer; empty clears it.
function cleanLabel(value) {
  if (value !== null && typeof value !== 'string') throw fail(400, 'Enter a name.');
  const label = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (label.length > 60) throw fail(400, 'Use a name of 60 characters or fewer.');
  return label || null;
}

export function deviceRoutes(app, { db, key, ownerShop, requireRole, audit, maintenance, notifyShopJobReady: externalNotify = null, onProgress = null, readCache = null }) {
  const owner = requireRole('owner', 'field_worker');
  const jobEvents = new EventEmitter();
  jobEvents.setMaxListeners(0);
  const notifyJob = shopId => {
    if (!shopId) return;
    jobEvents.emit(`shop:${shopId}`);
    if (externalNotify) externalNotify(shopId);
  };
  const connectorWriteThrottle = new Map();
  let lastMaintenancePing = 0;

  const getScannedMergedPrinters = async (shopId, req, { fresh = false } = {}) => {
    const localList = process.platform === 'win32' && isLocalRequest(req) ? await scanWindowsPrinters({ fresh }) : [];
    const connectorList = getScannedPrinters(shopId);
    const merged = new Map();
    // The server's own scan has no computer attached, so it only adds printers no connector already listed.
    for (const p of connectorList) if (p?.name) merged.set(`${p.connectorId || ''}\n${p.name}`, p);
    const known = new Set(connectorList.map(p => p?.name));
    for (const p of localList) if (p?.name && !known.has(p.name)) merged.set(`\n${p.name}`, p);
    return Array.from(merged.values());
  };

  app.get('/api/owner/printers/scan', owner, async (req, res) => {
    const shop = await ownerShop(req);
    const fresh = req.query.fresh === '1' || req.query.fresh === 'true';
    res.json(await getScannedMergedPrinters(shop.id, req, { fresh }));
  });

  app.post('/api/owner/printers/scanned-report', owner, async (req, res) => {
    const shop = await ownerShop(req);
    // Only the browser on the server PC can read that PC's printers; remote reports are ignored.
    if (!isLocalRequest(req)) return res.json({ ok: true, count: 0 });
    const list = cleanPrinterList(req.body.printers);
    if (list.length) {
      const existing = getScannedPrinters(shop.id);
      const map = new Map();
      for (const p of [...list, ...existing]) {
        if (!map.has(p.name)) map.set(p.name, p);
      }
      // Newest report first so the bound drops stale names, not fresh ones.
      setScannedPrinters(shop.id, 'local', Array.from(map.values()).slice(0, MAX_SCANNED_PRINTERS));
    }
    res.json({ ok: true, count: list.length });
  });

  app.get('/api/local/printers', owner, async (req, res) => {
    let printers = [];
    if (process.platform === 'win32' && isLocalRequest(req)) {
      try { printers = await scanWindowsPrinters(); } catch { }
    }
    res.json({ ok: true, platform: process.platform, printers });
  });

  app.post('/api/owner/devices/heartbeat', owner, async (req, res) => {
    // Owner web view check-in: return true without spoofing physical hardware heartbeat
    res.json({ ok: true });
  });

  const getOwnerStationData = async shopId => {
    const info = await stationReadiness(db, shopId);
    return {
      shopId,
      mode: info.mode,
      browserOnline: info.browserOnline,
      emailReady: info.emailReady,
      ready: info.ready,
      stationColor: info.stationColor,
      stationDuplex: info.stationDuplex,
      printerEmail: info.printerEmail,
      stationHeartbeat: info.station?.station_heartbeat || null,
      emailProviderConfigured: Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_FROM)
    };
  };

  app.get('/api/owner/print-station', owner, async (req, res) => {
    const shop = await ownerShop(req);
    res.json(await getOwnerStationData(shop.id));
  });

  app.put('/api/owner/print-station', owner, async (req, res) => {
    const shop = await ownerShop(req);
    const mode = req.body.mode ? String(req.body.mode).trim() : 'auto';
    if (!['auto', 'browser', 'email', 'connector'].includes(mode)) {
      throw fail(400, 'Choose auto, browser, email, or connector print mode.');
    }
    const stationColor = req.body.stationColor === true ? 1 : 0;
    const stationDuplex = req.body.stationDuplex === true ? 1 : 0;
    const rawEmail = req.body.printerEmail ? String(req.body.printerEmail).trim().toLowerCase() : null;
    if (rawEmail && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) || rawEmail.length > 254)) {
      throw fail(400, 'Enter a valid printer email address (e.g. myprinter@hpeprint.com).');
    }
    const ts = now();
    const beat = req.body.active === false ? null : ts;
    await db.query(
      `INSERT INTO shop_print_stations (shop_id, mode, station_heartbeat, station_color, station_duplex, printer_email, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT(shop_id) DO UPDATE SET mode=excluded.mode,
         station_heartbeat=COALESCE(excluded.station_heartbeat, shop_print_stations.station_heartbeat),
         station_color=excluded.station_color,
         station_duplex=excluded.station_duplex,
         printer_email=excluded.printer_email,
         updated_at=excluded.updated_at`,
      [shop.id, mode, beat, stationColor, stationDuplex, rawEmail, ts]
    );
    await audit(db, req.user.id, 'print_station.updated', `${shop.id}:${mode}`);
    const info = await stationReadiness(db, shop.id);
    res.json({
      ok: true,
      mode: info.mode,
      browserOnline: info.browserOnline,
      emailReady: info.emailReady,
      ready: info.ready,
      stationColor: info.stationColor,
      stationDuplex: info.stationDuplex,
      printerEmail: info.printerEmail
    });
  });

  app.post('/api/owner/print-station/heartbeat', owner, async (req, res) => {
    const shop = await ownerShop(req);
    const ts = now();
    const active = req.body.active !== false;
    await db.query(
      `INSERT INTO shop_print_stations (shop_id, mode, station_heartbeat, updated_at)
       VALUES ($1,'auto',$2,$3)
       ON CONFLICT(shop_id) DO UPDATE SET station_heartbeat=$2, updated_at=$3`,
      [shop.id, active ? ts : null, ts]
    );
    res.json({ ok: true, active, heartbeat: active ? ts : null });
  });

  app.post('/api/owner/print-station/test-email', owner, async (req, res) => {
    const shop = await ownerShop(req);
    const info = await stationReadiness(db, shop.id);
    const targetEmail = (req.body.printerEmail ? String(req.body.printerEmail).trim().toLowerCase() : info.printerEmail) || '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetEmail)) {
      throw fail(400, 'Save a valid printer email address first.');
    }
    const pdfBytes = await generateTestPage(shop.name, 'Cloud Email-to-Print', {
      summary: `Email target: ${targetEmail}`,
      mode: info.stationColor ? 'colour' : 'black & white'
    });
    const sent = await sendPrintEmail(db, {
      to: targetEmail,
      subject: `Test page - ${shop.name}`,
      text: `Diagnostic test page for ${shop.name}.`,
      filename: 'SmartPrint_Email_Test.pdf',
      bytes: pdfBytes
    });
    await audit(db, req.user.id, 'print_station.email_tested', shop.id);
    res.json({ ok: true, ...sent });
  });

  app.post('/api/owner/orders/:id/browser-claim', requireRole('owner'), async (req, res) => {
    const shop = await ownerShop(req);
    if (!(await stationReadiness(db, shop.id)).browserAllowed) throw fail(409, 'This job is kept for the shop printer.');
    const claimed = await db.transaction(async tx => {
      const [row] = await tx.query(
        "UPDATE orders SET status='printing' WHERE id=$1 AND shop_id=$2 AND payment='paid' AND status='queued' AND target_device_id IS NULL AND EXISTS (SELECT id FROM documents WHERE id=orders.document_id AND expires>$3) RETURNING id",
        [req.params.id, shop.id, now()]
      );
      if (!row) return null;
      await tx.query(
        'INSERT INTO order_history (id,order_id,from_status,to_status,actor,action,detail,created) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [randomUUID(), row.id, 'queued', 'printing', req.user.id, 'print.started', 'browser_auto_print', now()]
      );
      await audit(tx, req.user.id, 'print.browser_claimed', row.id);
      return row;
    });
    if (!claimed) throw fail(409, 'Order was already claimed by another tab or printer.');
    res.json({ ok: true, claimed: true, orderId: claimed.id });
  });

  app.post('/api/owner/devices/:id/heartbeat', owner, async (req, res) => {
    res.json({ ok: true });
  });

  // Links a printer of the shop PC. The Printers page, opened on that PC, gets a fresh device key here
  // and hands it straight to the connector through its local link, so the owner never copies a key.
  // A fresh key is issued every time: whichever connector received it is the one printing.
  const getOwnerConnectorsData = async (shop, checkId = '') => {
    const [rows, other] = await Promise.all([
      db.query(
        'SELECT id, shop_id, machine_id, machine_name, display_name, version, status, drivers_json, last_heartbeat, last_scan, created, revoked_at FROM connectors WHERE shop_id=$1 ORDER BY status ASC, last_heartbeat DESC NULLS LAST, created DESC',
        [shop.id]
      ).catch(() => db.query('SELECT id, shop_id, machine_id, machine_name, version, status, last_heartbeat, last_scan, created, revoked_at FROM connectors WHERE shop_id=$1 ORDER BY status ASC, created DESC', [shop.id])),
      checkId
        ? db.query("SELECT c.id, c.shop_id, c.status, s.name AS shop_name FROM connectors c LEFT JOIN shops s ON s.id=c.shop_id WHERE c.id=$1 AND c.shop_id<>$2 AND c.status='active'", [checkId, shop.id]).then(r => r[0] || null)
        : Promise.resolve(null)
    ]);
    const conflict = other ? { connectorId: other.id, elsewhere: true } : null;
    const nowMs = Date.now();
    const configuredInstallerUrl = String(process.env.CONNECTOR_INSTALLER_URL || '').trim();
    const installerUrl = /^(none|disabled|off)$/i.test(configuredInstallerUrl)
      ? null
      : (configuredInstallerUrl || 'https://github.com/sakashdora/SmartPrint_2.0/releases/latest/download/SmartPrint-Setup.exe');
    return {
      shop: { id: shop.id, name: shop.name, slug: shop.slug },
      latestConnectorVersion: CONNECTOR_VERSION,
      connectorBundleHash: CONNECTOR_BUNDLE_HASH,
      installerUrl,
      connectors: rows.map(c => {
        const beat = c.last_heartbeat ? Date.parse(c.last_heartbeat) : NaN;
        const online = c.status === 'active' && Number.isFinite(beat) && nowMs - beat <= 180000;
        let drivers = [];
        try { const parsed = JSON.parse(c.drivers_json || '[]'); if (Array.isArray(parsed)) drivers = parsed; } catch { }
        const { drivers_json: _dj, ...rest } = c;
        return { ...rest, drivers, online };
      }),
      ...(checkId ? { conflict } : {})
    };
  };

  app.get('/api/owner/connectors', owner, async (req, res) => {
    const shop = await ownerShop(req);
    const checkId = req.query.connectorId ? String(req.query.connectorId).trim().slice(0, 100) : '';
    res.json(await getOwnerConnectorsData(shop, checkId));
  });

  app.patch('/api/owner/connectors/:id', owner, async (req, res) => {
    const shop = await ownerShop(req);
    const displayName = cleanLabel(req.body.displayName);
    const [changed] = await db.query('UPDATE connectors SET display_name=$1 WHERE id=$2 AND shop_id=$3 RETURNING id', [displayName, req.params.id, shop.id]);
    if (!changed) throw fail(404, 'Computer not found.');
    await audit(db, req.user.id, 'connector.renamed', changed.id);
    res.json({ ok: true, id: changed.id, displayName });
  });

  app.get('/api/owner/connector/download', owner, async (req, res) => {
    const shop = await ownerShop(req);
    const rawProto = String(req.get('x-forwarded-proto') || req.protocol || (req.secure ? 'https' : 'http')).split(',')[0].trim();
    const proto = rawProto === 'https' ? 'https' : 'http';
    const host = String(req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim().replace(/[^\w.:-]/g, '');
    const origin = host ? `${proto}://${host}` : '';
    const pairingToken = token();
    const expires = new Date(Date.now() + 24 * 3600_000).toISOString();
    await db.query(
      'INSERT INTO connector_pairings (id, shop_id, token_hash, expires, created) VALUES ($1,$2,$3,$4,$5)',
      [randomUUID(), shop.id, digest(pairingToken), expires, now()]
    );
    const zip = buildConnectorZip({ origin, pairingToken });
    res.set({
      'Content-Type': 'application/zip',
      'Content-Disposition': 'attachment; filename="PrintFlow-Connector.zip"',
      'Cache-Control': 'no-store'
    });
    res.send(zip);
  });

  app.post('/api/owner/connectors/pairing-token', owner, async (req, res) => {
    const shop = await ownerShop(req);
    const raw = token();
    let linkCode = String(randomInt(100000, 1000000));
    // Two shops must never hold the same live code, or a computer could join the wrong one.
    for (let i = 0; i < 5; i++) {
      const [taken] = await db.query('SELECT id FROM connector_pairings WHERE link_code=$1 AND used_at IS NULL AND expires>$2 LIMIT 1', [linkCode, now()]);
      if (!taken) break;
      linkCode = String(randomInt(100000, 1000000));
    }
    const id = randomUUID();
    const expires = new Date(Date.now() + 15 * 60000).toISOString();
    await db.query(
      'INSERT INTO connector_pairings (id, shop_id, token_hash, link_code, expires, created) VALUES ($1,$2,$3,$4,$5,$6)',
      [id, shop.id, digest(raw), linkCode, expires, now()]
    );
    res.json({ ok: true, pairingToken: raw, linkCode, shopId: shop.id, shopName: shop.name, expires });
  });

  app.post('/api/owner/connectors/:id/command', owner, async (req, res) => {
    const shop = await ownerShop(req);
    const connectorId = String(req.params.id || '').trim().slice(0, 100);
    const type = String(req.body.type || '').trim();
    if (!['scan', 'connect-printer', 'disconnect-printer', 'add-network-printer', 'set-default'].includes(type)) {
      throw fail(400, 'Invalid connector command type.');
    }
    const [conn] = await db.query("SELECT id FROM connectors WHERE id=$1 AND shop_id=$2 AND status='active'", [connectorId, shop.id]);
    if (!conn) throw fail(404, 'Active connector not found for this shop.');
    const id = randomUUID();
    const payload = req.body.payload && typeof req.body.payload === 'object' ? req.body.payload : {};
    const expires = new Date(Date.now() + 5 * 60000).toISOString();
    await db.query(
      "INSERT INTO connector_commands (id, shop_id, connector_id, type, payload, state, created, expires) VALUES ($1,$2,$3,$4,$5,'pending',$6,$7)",
      [id, shop.id, connectorId, type, JSON.stringify(payload), now(), expires]
    );
    res.status(201).json({ ok: true, id, state: 'pending' });
  });

  app.get('/api/owner/connector-commands/:id', owner, async (req, res) => {
    const shop = await ownerShop(req);
    const [cmd] = await db.query('SELECT id, connector_id, type, state, result, error, created, completed_at FROM connector_commands WHERE id=$1 AND shop_id=$2', [req.params.id, shop.id]);
    if (!cmd) throw fail(404, 'Command not found.');
    let parsedResult = null;
    try { if (cmd.result) parsedResult = JSON.parse(cmd.result); } catch { }
    res.json({ ...cmd, result: parsedResult });
  });

  app.post('/api/owner/connectors/pair', owner, async (req, res) => {
    const shop = await ownerShop(req);
    const connectorId = String(req.body.connectorId || '').trim().slice(0, 100);
    if (!connectorId) throw fail(400, 'Connector identity is required.');
    const machineId = req.body.machineId ? String(req.body.machineId).trim().slice(0, 120) : null;
    const machineName = req.body.machineName ? String(req.body.machineName).trim().slice(0, 100) : null;
    const version = req.body.version ? String(req.body.version).trim().slice(0, 40) : null;
    const pairingToken = req.body.pairingToken ? String(req.body.pairingToken).trim() : null;
    const transfer = req.body.transfer === true;

    let releasedShopId = null;
    try {
      await db.transaction(async tx => {
        if (transfer && !pairingToken) {
          throw fail(400, 'A pairing token is required to transfer a connector.');
        }
        if (pairingToken) {
          const [p] = await tx.query('SELECT * FROM connector_pairings WHERE token_hash=$1 AND shop_id=$2 AND used_at IS NULL AND expires>$3', [digest(pairingToken), shop.id, now()]);
          if (!p) throw fail(400, 'Pairing token is invalid or expired.');
          await tx.query('UPDATE connector_pairings SET used_at=$1 WHERE id=$2', [now(), p.id]);
        }
        const [existing] = await tx.query('SELECT c.*, s.name AS shop_name FROM connectors c LEFT JOIN shops s ON s.id=c.shop_id WHERE c.id=$1', [connectorId]);
        if (existing && existing.shop_id !== shop.id) {
          if (existing.status === 'active' && !transfer) {
            // The other shop is never named: which shops use this service is nobody else's business.
            throw Object.assign(new Error(`This computer is already set up elsewhere. Move it to ${shop.name} to use its printers here.`), {
              status: 409,
              code: 'connector.ownership_conflict'
            });
          }
          releasedShopId = existing.shop_id;
          await tx.query('UPDATE devices SET active=0 WHERE shop_id=$1 AND connector_id=$2 AND active=1', [existing.shop_id, connectorId]);
          if (existing.status === 'active') {
            await audit(tx, req.user.id, 'connector.transferred', `${connectorId}:${existing.shop_id}->${shop.id}`);
          }
        }
        if (!existing) {
          await tx.query(
            'INSERT INTO connectors (id, shop_id, machine_id, machine_name, version, status, created) VALUES ($1,$2,$3,$4,$5,$6,$7)',
            [connectorId, shop.id, machineId, machineName, version, 'active', now()]
          );
        } else {
          const changedShop = existing.shop_id !== shop.id;
          await tx.query(
            `UPDATE connectors SET shop_id=$1, machine_id=COALESCE($2,machine_id), machine_name=COALESCE($3,machine_name), version=COALESCE($4,version), status=$5, revoked_at=NULL${changedShop ? ', last_heartbeat=NULL, last_scan=NULL' : ''} WHERE id=$6`,
            [shop.id, machineId, machineName, version, 'active', connectorId]
          );
        }
        await audit(tx, req.user.id, 'connector.paired', connectorId);
      });
    } catch (err) {
      if (err.code === 'connector.ownership_conflict') {
        return res.status(409).json({
          error: err.message,
          code: err.code,
          ownerShopName: err.ownerShopName
        });
      }
      throw err;
    }
    if (releasedShopId) {
      clearScannedPrinters(releasedShopId, connectorId);
    }
    onProgress?.({ shopId: shop.id, actorId: req.user.id, event: 'connector_paired', detail: connectorId });
    res.json({ ok: true, connectorId, shopId: shop.id, shopName: shop.name, transferred: Boolean(releasedShopId) });
  });

  app.post('/api/owner/connectors/release', owner, async (req, res) => {
    const shop = await ownerShop(req);
    const connectorId = String(req.body.connectorId || '').trim().slice(0, 100);
    if (!connectorId) throw fail(400, 'Connector identity is required.');
    await db.transaction(async tx => {
      const [existing] = await tx.query('SELECT * FROM connectors WHERE id=$1 AND shop_id=$2', [connectorId, shop.id]);
      if (!existing) throw fail(404, 'Connector not found for this shop.');
      await tx.query("UPDATE connectors SET status='revoked', revoked_at=$1 WHERE id=$2 AND shop_id=$3", [now(), connectorId, shop.id]);
      await tx.query('UPDATE devices SET active=0 WHERE shop_id=$1 AND connector_id=$2', [shop.id, connectorId]);
      await audit(tx, req.user.id, 'connector.released', connectorId);
    });
    clearScannedPrinters(shop.id, connectorId);
    res.json({ ok: true, connectorId });
  });

  // A computer with its own cloud link that is running right now stays paired when its last printer is
  // disconnected, so another printer can be chosen without pairing again. Any other connector has nothing
  // left to do and is retired. "Remove computer" always revokes.
  const staysLinked = async (tx, shopId, connectorId) => {
    const [conn] = await tx.query("SELECT token_hash, last_heartbeat FROM connectors WHERE id=$1 AND shop_id=$2 AND status='active'", [connectorId, shopId]);
    return Boolean(conn?.token_hash) && Date.now() - Date.parse(conn.last_heartbeat ?? '') <= 180000;
  };

  const autoconnectShopPrinter = async ({
    shopId,
    actorId,
    name,
    color: reqColor,
    duplex: reqDuplex,
    manual: reqManual = false,
    portName: rawPort = null,
    driverName: rawDriver = null,
    connectionType: rawConnType = null,
    isDefault: reqDefault = false,
    paperSizes: rawPapers = null,
    resolutionDpi: rawDpi = null,
    machineName: rawMachine = null,
    connectorId: rawConnId = null,
    connectorVersion: rawConnVer = null,
    replaceDeviceId: rawReplaceId = null,
    skipIfManuallyDisconnected = false,
    skipIfAlreadyLinked = false
  }) => {
    const printerName = String(name || '').trim().slice(0, 100);
    if (!printerName) throw fail(400, 'Choose a printer.');

    const capability = val => typeof val === 'boolean' ? (val ? 1 : 0) : undefined;
    const colFlag = capability(reqColor);
    const dupFlag = capability(reqDuplex);
    const manual = reqManual === true && colFlag !== undefined && dupFlag !== undefined;
    const portName = rawPort ? String(rawPort).trim().slice(0, 120) : null;
    const driverName = rawDriver ? String(rawDriver).trim().slice(0, 150) : null;
    const connectionType = rawConnType ? String(rawConnType).trim().slice(0, 60) : null;
    const isDefault = reqDefault === true ? 1 : 0;
    const paperSizes = Array.isArray(rawPapers) ? JSON.stringify(rawPapers.slice(0, 12).map(s => String(s).slice(0, 40))) : null;
    const resolutionDpi = Number.isInteger(Number(rawDpi)) && Number(rawDpi) > 0 ? Number(rawDpi) : null;
    const machineName = rawMachine ? String(rawMachine).trim().slice(0, 100) : null;
    const connectorId = rawConnId ? String(rawConnId).trim().slice(0, 100) : null;
    const connectorVersion = rawConnVer ? String(rawConnVer).trim().slice(0, 40) : null;
    const replaceDeviceId = rawReplaceId ? String(rawReplaceId).trim().slice(0, 100) : null;

    if (replaceDeviceId) {
      let retiredConnId = null;
      await db.transaction(async tx => {
        const [oldDev] = await tx.query('SELECT id, connector_id FROM devices WHERE id=$1 AND shop_id=$2', [replaceDeviceId, shopId]);
        if (oldDev) {
          await tx.query('UPDATE devices SET active=0 WHERE id=$1 AND shop_id=$2', [oldDev.id, shopId]);
          if (oldDev.connector_id && oldDev.connector_id !== connectorId) {
            const [remaining] = await tx.query('SELECT id FROM devices WHERE shop_id=$1 AND connector_id=$2 AND active=1 LIMIT 1', [shopId, oldDev.connector_id]);
            if (!remaining && !(await staysLinked(tx, shopId, oldDev.connector_id))) {
              await tx.query("UPDATE connectors SET status='revoked', revoked_at=$1 WHERE id=$2 AND shop_id=$3 AND status='active'", [now(), oldDev.connector_id, shopId]);
              retiredConnId = oldDev.connector_id;
            }
          }
          await audit(tx, actorId, 'device.switched_system', oldDev.id);
        }
      });
      if (retiredConnId) clearScannedPrinters(shopId, retiredConnId);
    }

    let [device] = connectorId
      ? await db.query(
          "SELECT id, name, active, color, duplex, cap_source, heartbeat, connector_id FROM devices WHERE shop_id=$1 AND LOWER(name) = LOWER($2) AND (connector_id = $3 OR connector_id IS NULL) ORDER BY CASE WHEN connector_id = $3 THEN 0 ELSE 1 END, active DESC LIMIT 1",
          [shopId, printerName, connectorId]
        )
      : await db.query(
          'SELECT id, name, active, color, duplex, cap_source, heartbeat, connector_id FROM devices WHERE shop_id=$1 AND LOWER(name) = LOWER($2) ORDER BY active DESC LIMIT 1',
          [shopId, printerName]
        );

    if (skipIfManuallyDisconnected && device && Number(device.active) === 0) {
      return { skipped: true, reason: 'manually_disconnected', id: device.id, name: device.name };
    }

    if (skipIfAlreadyLinked && device && Number(device.active) === 1 && (!connectorId || !device.connector_id || device.connector_id === connectorId)) {
      await db.query(
        'UPDATE devices SET port_name=COALESCE($1,port_name), driver_name=COALESCE($2,driver_name), connection_type=COALESCE($3,connection_type), paper_sizes=COALESCE($4,paper_sizes), resolution_dpi=COALESCE($5,resolution_dpi), machine_name=COALESCE($6,machine_name), connector_id=COALESCE($7,connector_id), connector_version=COALESCE($8,connector_version) WHERE id=$9',
        [portName, driverName, connectionType, paperSizes, resolutionDpi, machineName, connectorId, connectorVersion, device.id]
      );
      return { skipped: true, reason: 'already_linked', id: device.id, name: device.name, color: Boolean(device.color), duplex: Boolean(device.duplex) };
    }

    const secret = token();
    if (!device) {
      const id = randomUUID();
      await db.query(
        'INSERT INTO devices (id,shop_id,name,token,color,duplex,active,cap_source,port_name,driver_name,connection_type,os_default,paper_sizes,resolution_dpi,machine_name,connector_id,connector_version) VALUES ($1,$2,$3,$4,$5,$6,1,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)',
        [
          id, shopId, printerName, digest(secret), colFlag ?? 0, dupFlag ?? 0,
          manual ? 'manual' : 'driver', portName, driverName, connectionType, isDefault,
          paperSizes || '[]', resolutionDpi, machineName, connectorId, connectorVersion
        ]
      );
      device = { id, name: printerName, active: 1, color: colFlag ?? 0, duplex: dupFlag ?? 0 };
    } else {
      const keep = device.cap_source === 'manual' && !manual;
      const color = keep ? device.color : colFlag ?? device.color, duplex = keep ? device.duplex : dupFlag ?? device.duplex;
      const beatMs = device.heartbeat ? Date.parse(device.heartbeat) : NaN;
      const isOnlineSameConn = Number(device.active) === 1 && (!connectorId || device.connector_id === connectorId) && Number.isFinite(beatMs) && Date.now() - beatMs <= 180000;
      if (!isOnlineSameConn) {
        await db.query(
          'UPDATE devices SET name=$1, token=$2, active=1, heartbeat=NULL, health=NULL, health_detail=NULL, health_checked=NULL, health_source=NULL, color=$3, duplex=$4, cap_source=$5, port_name=COALESCE($6,port_name), driver_name=COALESCE($7,driver_name), connection_type=COALESCE($8,connection_type), os_default=$9, paper_sizes=COALESCE($10,paper_sizes), resolution_dpi=COALESCE($11,resolution_dpi), machine_name=COALESCE($12,machine_name), connector_id=COALESCE($13,connector_id), connector_version=COALESCE($14,connector_version) WHERE id=$15',
          [printerName, digest(secret), color, duplex, manual || keep ? 'manual' : 'driver', portName, driverName, connectionType, isDefault, paperSizes, resolutionDpi, machineName, connectorId, connectorVersion, device.id]
        );
      } else {
        await db.query(
          'UPDATE devices SET name=$1, color=$2, duplex=$3, cap_source=$4, port_name=COALESCE($5,port_name), driver_name=COALESCE($6,driver_name), connection_type=COALESCE($7,connection_type), os_default=$8, paper_sizes=COALESCE($9,paper_sizes), resolution_dpi=COALESCE($10,resolution_dpi), machine_name=COALESCE($11,machine_name), connector_id=COALESCE($12,connector_id), connector_version=COALESCE($13,connector_version) WHERE id=$14',
          [printerName, color, duplex, manual || keep ? 'manual' : 'driver', portName, driverName, connectionType, isDefault, paperSizes, resolutionDpi, machineName, connectorId, connectorVersion, device.id]
        );
        pendingKeys.set(digest(secret), { deviceId: device.id, expires: Date.now() + PENDING_KEY_MS });
      }
      Object.assign(device, { name: printerName, color, duplex });
    }
    await db.query('UPDATE devices SET paused=0, paused_note=NULL WHERE id=$1', [device.id]);
    await audit(db, actorId, 'device.autoconnected', device.id);
    onProgress?.({ shopId, actorId, event: 'printer_connected', deviceId: device.id, detail: device.name });
    return {
      ok: true,
      id: device.id,
      name: device.name,
      token: secret,
      color: Boolean(device.color),
      duplex: Boolean(device.duplex)
    };
  };

  app.post('/api/owner/printers/autoconnect', owner, async (req, res) => {
    const shop = await ownerShop(req);
    const out = await autoconnectShopPrinter({
      shopId: shop.id,
      actorId: req.user.id,
      name: req.body.name,
      color: req.body.color,
      duplex: req.body.duplex,
      manual: req.body.manual === true,
      portName: req.body.portName,
      driverName: req.body.driverName,
      connectionType: req.body.connectionType,
      isDefault: req.body.isDefault === true,
      paperSizes: req.body.paperSizes,
      resolutionDpi: req.body.resolutionDpi,
      machineName: req.body.machineName,
      connectorId: req.body.connectorId,
      connectorVersion: req.body.connectorVersion,
      replaceDeviceId: req.body.replaceDeviceId
    });
    res.json(out);
  });

  const listOwnerDevices = async shopId => {
    const rows = await db.query('SELECT id,name,active,heartbeat,color,duplex,paused,paused_note,cap_source,health,health_detail,health_checked,health_source,det_color,det_duplex,det_at,port_name,driver_name,connection_type,is_default,paper_sizes,resolution_dpi,machine_name,connector_id,connector_version,queue_jobs,display_name,os_default FROM devices WHERE shop_id=$1 ORDER BY active DESC, is_default DESC, name ASC', [shopId]);
    return rows.map(row => {
      const { paused, paused_note, health: _h, health_detail: _d, health_checked: _c, health_source: _s, det_color: _dc, det_duplex: _dd, det_at: _da, paper_sizes, ...d } = row;
      const health = evaluateDevice(row);
      let parsedPapers = [];
      try { parsedPapers = JSON.parse(paper_sizes || '[]'); } catch { }
      return {
        ...d,
        paper_sizes: Array.isArray(parsedPapers) ? parsedPapers : [],
        manufacturer: detectManufacturer(d.name, d.driver_name || ''),
        abilities: { ...describeAbilities(row), paper_sizes: Array.isArray(parsedPapers) ? parsedPapers : [], resolution_dpi: row.resolution_dpi || null },
        is_paused: Number(paused) ? 1 : 0,
        health,
        // Never "Ready" just because the connector is alive: the note says what is actually known.
        status_note: health.connector_online || !d.active ? health.label + (health.detail ? ` (${health.detail})` : '') : 'Offline · connector not running'
      };
    });
  };

  app.get('/api/owner/devices', owner, async (req, res) => {
    const shop = await ownerShop(req);
    res.json(await listOwnerDevices(shop.id));
  });

  app.get('/api/owner/printers/bundle', owner, async (req, res) => {
    const shop = await ownerShop(req);
    const checkId = req.query.connectorId ? String(req.query.connectorId).trim().slice(0, 100) : '';
    const fresh = req.query.fresh === '1' || req.query.fresh === 'true';
    const loadBundle = async () => {
      const [devices, reported, connectorsData, station] = await Promise.all([
        listOwnerDevices(shop.id),
        getScannedMergedPrinters(shop.id, req, { fresh }),
        getOwnerConnectorsData(shop, checkId),
        getOwnerStationData(shop.id)
      ]);
      return { devices, reported, connectorsData, station };
    };
    if (readCache && !fresh && !checkId) {
      res.json(await readCache.remember(`shop:${shop.id}:printers_bundle`, loadBundle, { tags: [`shop:${shop.id}`], ttlMs: 4500 }));
      return;
    }
    res.json(await loadBundle());
  });

  app.post('/api/owner/devices', owner, async (req, res) => {
    const shop = await ownerShop(req), name = String(req.body.name || '').trim();
    if (name.length < 2 || name.length > 100) throw fail(400, 'Enter a printer name.');
    const id = randomUUID(), secret = token();
    await db.query('INSERT INTO devices (id,shop_id,name,token,color,duplex,active,cap_source) VALUES ($1,$2,$3,$4,$5,$6,1,$7)', [
      id, shop.id, name, digest(secret), req.body.color === true ? 1 : 0, req.body.duplex === true ? 1 : 0, 'driver'
    ]);
    await audit(db, req.user.id, 'device.paired', id);
    onProgress?.({ shopId: shop.id, actorId: req.user.id, event: 'printer_connected', deviceId: id, detail: name });
    res.status(201).json({ id, token: secret });
  });

  // The owner states what a printer can do: black & white only or colour, one-sided only or two-sided. What the owner
  // sets is never overwritten by what the connector detects; `useDetected: true` hands control back to detection.
  app.patch('/api/owner/devices/:id', owner, async (req, res) => {
    const shop = await ownerShop(req);
    const [device] = await db.query('SELECT id, color, duplex, cap_source, det_color, det_duplex, det_at FROM devices WHERE id=$1 AND shop_id=$2', [req.params.id, shop.id]);
    if (!device) throw fail(404, 'Printer not found.');
    if (req.body.displayName !== undefined) {
      // Only the label changes. `name` stays the Windows name, because printing depends on it.
      const displayName = cleanLabel(req.body.displayName);
      await db.query('UPDATE devices SET display_name=$1 WHERE id=$2 AND shop_id=$3', [displayName, device.id, shop.id]);
      await audit(db, req.user.id, 'device.renamed', device.id);
      if (typeof req.body.color !== 'boolean' && typeof req.body.duplex !== 'boolean' && req.body.useDetected !== true) return res.json({ ok: true, displayName });
    }
    if (req.body.useDetected === true) {
      // Back to automatic: take what the driver last reported right away (when it has reported); otherwise the next scan fills it in.
      const known = Boolean(device.det_at);
      const color = known ? Number(device.det_color) : device.color, duplex = known ? Number(device.det_duplex) : device.duplex;
      await db.query("UPDATE devices SET cap_source='driver', color=$1, duplex=$2 WHERE id=$3", [color, duplex, device.id]);
      await audit(db, req.user.id, 'device.capabilities_auto', device.id);
      return res.json({ ok: true, cap_source: 'driver', color: Boolean(color), duplex: Boolean(duplex), applied: known });
    }
    if (typeof req.body.color !== 'boolean' && typeof req.body.duplex !== 'boolean') throw fail(400, 'Choose colour and/or two-sided.');
    const color = typeof req.body.color === 'boolean' ? (req.body.color ? 1 : 0) : device.color;
    const duplex = typeof req.body.duplex === 'boolean' ? (req.body.duplex ? 1 : 0) : device.duplex;
    await db.query("UPDATE devices SET color=$1, duplex=$2, cap_source='manual' WHERE id=$3", [color, duplex, device.id]);
    await audit(db, req.user.id, 'device.capabilities_set', device.id);
    res.json({ ok: true, cap_source: 'manual', color: Boolean(color), duplex: Boolean(duplex) });
  });

  app.post('/api/owner/devices/:id/pause', owner, async (req, res) => {
    const shop = await ownerShop(req);
    const [device] = await db.query('SELECT id, paused FROM devices WHERE id=$1 AND shop_id=$2', [req.params.id, shop.id]);
    if (!device) throw fail(404, 'Device not found.');
    const nextState = Number(device.paused) ? 0 : 1;
    await db.query('UPDATE devices SET paused=$1, paused_note=$2 WHERE id=$3', [nextState, nextState ? 'Paused by owner' : null, device.id]);
    await audit(db, req.user.id, nextState ? 'device.paused' : 'device.resumed', device.id);
    if (!nextState) notifyJob(shop.id);
    res.json({ ok: true, is_paused: nextState });
  });

  app.post('/api/owner/devices/:id/default', owner, async (req, res) => {
    const shop = await ownerShop(req);
    const [device] = await db.query('SELECT id, name, active FROM devices WHERE id=$1 AND shop_id=$2 AND active=1', [req.params.id, shop.id]);
    if (!device) throw fail(404, 'Active printer not found.');
    await db.transaction(async tx => {
      await tx.query('UPDATE devices SET is_default=0 WHERE shop_id=$1', [shop.id]);
      await tx.query('UPDATE devices SET is_default=1 WHERE id=$1 AND shop_id=$2', [device.id, shop.id]);
      await audit(tx, req.user.id, 'device.set_default', device.id);
    });
    res.json({ ok: true, id: device.id, name: device.name });
  });

  app.get('/api/owner/devices/:id/diagnostics', owner, async (req, res) => {
    const shop = await ownerShop(req);
    const [device] = await db.query('SELECT id,name,active,heartbeat,color,duplex,paused,paused_note,cap_source,health,health_detail,health_checked,health_source,det_color,det_duplex,det_at,port_name,driver_name,connection_type,is_default,paper_sizes,resolution_dpi,machine_name,connector_id,connector_version,queue_jobs,display_name,os_default FROM devices WHERE id=$1 AND shop_id=$2', [req.params.id, shop.id]);
    if (!device) throw fail(404, 'Printer not found.');
    const leases = await db.query(
      'SELECT l.order_id, l.state, l.detail, l.expires, o.status AS order_status, o.file_name, o.created FROM print_leases l JOIN orders o ON o.id=l.order_id WHERE l.device_id=$1 ORDER BY o.created DESC LIMIT 10',
      [device.id]
    );
    let parsedPapers = [];
    try { parsedPapers = JSON.parse(device.paper_sizes || '[]'); } catch { }
    res.json({
      id: device.id,
      name: device.name,
      active: Boolean(device.active),
      is_default: Boolean(device.is_default),
      port_name: device.port_name || null,
      driver_name: device.driver_name || null,
      connection_type: device.connection_type || null,
      paper_sizes: Array.isArray(parsedPapers) ? parsedPapers : [],
      resolution_dpi: device.resolution_dpi || null,
      machine_name: device.machine_name || null,
      connector_id: device.connector_id || null,
      connector_version: device.connector_version || null,
      queue_jobs: device.queue_jobs ?? 0,
      heartbeat: device.heartbeat || null,
      health: evaluateDevice(device),
      abilities: describeAbilities(device),
      recent_jobs: leases
    });
  });

  app.post('/api/owner/devices/:id/test-print', owner, async (req, res) => {
    const shop = await ownerShop(req);
    const [device] = await db.query('SELECT * FROM devices WHERE id=$1 AND shop_id=$2 AND active=1', [req.params.id, shop.id]);
    if (!device) throw fail(404, 'Active device not found.');
    const evalHealth = evaluateDevice(device);
    if (!evalHealth.connector_online) throw fail(409, `${device.name} is offline: the print service on its computer is not running. Connect it from this page on the shop PC, then try again.`);
    if (evalHealth.state === 'paused_by_owner') throw fail(409, `${device.name} is paused. Resume it before sending a test print.`);
    if (evalHealth.blocking) throw fail(409, `${device.name} cannot accept a test print right now (${evalHealth.label}). Fix the printer issue and refresh status first.`);
    const abilities = describeAbilities(device);
    const testBytes = await generateTestPage(shop.name, device.name, { summary: abilities.source === 'unverified' ? 'not verified yet (treated as black & white, one-sided)' : abilities.summary, mode: device.color ? 'colour' : 'black & white' });
    const docId = randomUUID(), orderId = randomUUID(), receipt = token();
    const sealed = encrypt(testBytes, key);
    const options = { color: device.color ? 'color' : 'bw', duplex: false, copies: 1, layout: 'single', range: '', file_name: 'SmartPrint_Diagnostic_Test.pdf', priority: 100 };
    await db.transaction(async tx => {
      await saveShopDocument(tx, { id: docId, shopId: shop.id, sealed, expires: new Date(Date.now() + 86400000).toISOString() });
      await tx.query("INSERT INTO orders (id,shop_id,document_id,token,options,pages,sides,sheets,amount,method,payment,status,created,file_name,target_device_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'paid','queued',$11,$12,$13)", [orderId, shop.id, docId, digest(receipt), JSON.stringify(options), 1, 1, 1, 0, 'cash', now(), 'SmartPrint_Diagnostic_Test.pdf', device.id]);
      await audit(tx, req.user.id, 'device.test_printed', device.id);
    });
    notifyJob(shop.id);
    onProgress?.({ shopId: shop.id, actorId: req.user.id, event: 'test_print_queued', deviceId: device.id, orderId, detail: device.name });
    res.json({ ok: true, orderId, deviceId: device.id, deviceName: device.name, state: 'queued', message: `Test page queued specifically for ${device.name}. Waiting for Windows spooler acceptance...` });
  });

  app.get('/api/owner/devices/:id/test-print/:orderId', owner, async (req, res) => {
    const shop = await ownerShop(req);
    const [order] = await db.query(
      'SELECT o.id, o.status, o.created, l.state AS lease_state, l.detail AS lease_detail FROM orders o LEFT JOIN print_leases l ON l.order_id=o.id WHERE o.id=$1 AND o.shop_id=$2 AND (o.target_device_id=$3 OR o.target_device_id IS NULL)',
      [req.params.orderId, shop.id, req.params.id]
    );
    if (!order) throw fail(404, 'Test print job not found.');
    const stage = order.status === 'completed' ? 'completed'
      : order.status === 'failed' || order.status === 'needs_review' ? 'failed'
        : order.status === 'awaiting_confirmation' || order.lease_state === 'awaiting_confirmation' ? 'spooler_accepted'
          : order.lease_state === 'submitted' ? 'spooler_submitting'
            : order.lease_state === 'claimed' ? 'claimed_by_connector'
              : order.status === 'cancelled' ? 'cancelled'
                : 'queued';
    res.json({
      orderId: order.id,
      status: order.status,
      leaseState: order.lease_state || null,
      detail: order.lease_detail || null,
      stage
    });
  });

  app.post('/api/owner/print-job', owner, async (req, res) => {
    const shop = await ownerShop(req);
    const connected = (await db.query('SELECT * FROM devices WHERE shop_id=$1 AND active=1 ORDER BY is_default DESC, heartbeat DESC', [shop.id]))
      .map(device => ({ device, health: evaluateDevice(device) }));
    const onlineDevices = connected.filter(c => c.health.claimable).map(c => c.device);
    if (!onlineDevices.length) {
      const nearest = connected.find(c => c.health.connector_online);
      if (nearest) throw fail(409, `No printer is ready. ${deviceLabel(nearest.device)}: ${nearest.health.label}.`);
      throw fail(503, 'No shop printer is currently online. Ensure the print connector is active on your shop computer.');
    }
    const chosenId = req.body.deviceId ? String(req.body.deviceId) : null;
    if (chosenId) await requirePrinterFor(db, shop.id, chosenId, {});
    let onlineDevice = onlineDevices.find(device => device.id === chosenId) ?? onlineDevices[0];

    let files;
    if (req.body.files) {
      files = await resolveUploads(req.body.files, shop.id, db, key);
    } else if (req.body.file?.data) {
      files = [{ data: req.body.file.data, name: req.body.file.name || 'remote_document.pdf' }];
    } else {
      throw fail(400, 'Please select or upload a document to print.');
    }

    let options;
    const fileName = String(req.body.fileName || files[0].name || 'remote_document.pdf').slice(0, 150);
    try {
      options = validateOptions({
        color: req.body.options?.color || (onlineDevice.color ? 'color' : 'bw'),
        duplex: Boolean(req.body.options?.duplex),
        copies: Math.max(1, Math.min(100, Number(req.body.options?.copies) || 1)),
        layout: req.body.options?.layout || 'single',
        range: String(req.body.options?.range || '').trim()
      });
      options.file_name = fileName;
      options.priority = 25;
    } catch (err) {
      throw fail(400, err.message);
    }
    // A colour or two-sided job must go to a printer that can do it, never to whichever printer checked in last.
    onlineDevice = chosenId ? await requirePrinterFor(db, shop.id, chosenId, options) : onlineDevices.find(device => printerSupports(device, options));
    if (!onlineDevice) throw fail(409, 'No online shop printer supports these settings. Choose black & white / single-sided, or connect a compatible printer.');

    let prepared;
    try {
      prepared = await localProcess(files, options);
    } catch (err) {
      throw fail(400, `Unable to prepare print: ${err.message}`);
    }

    const orderId = randomUUID(), docId = randomUUID(), receiptToken = token();
    const sealed = encrypt(prepared.bytes, key);
    const pricing = price(prepared.pages, options, shop);

    await db.transaction(async tx => {
      await saveShopDocument(tx, { id: docId, shopId: shop.id, sealed, expires: new Date(Date.now() + 86400000).toISOString() });
      await tx.query("INSERT INTO orders (id,shop_id,document_id,token,options,pages,sides,sheets,amount,method,payment,status,created,file_name,priority,target_device_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'owner_remote','paid','queued',$10,$11,$12,$13)", [orderId, shop.id, docId, digest(receiptToken), JSON.stringify(options), prepared.pages, pricing.sides, pricing.sheets, 0, now(), fileName, 25, onlineDevice.id]);
      await tx.query('INSERT INTO order_history (id,order_id,from_status,to_status,actor,action,detail,created) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [randomUUID(), orderId, 'created', 'queued', req.user.id, 'owner.remote_print', `Target: ${deviceLabel(onlineDevice)}`, now()]);
      await audit(tx, req.user.id, 'owner.remote_print_submitted', orderId);
    });
    notifyJob(shop.id);

    logEvent('owner.remote_print_submitted', {
      shopId: shop.id,
      orderId,
      ownerId: req.user.id,
      printer: onlineDevice.name,
      pages: prepared.pages,
      options
    });

    res.status(201).json({
      ok: true,
      orderId,
      token: receiptToken,
      printer: deviceLabel(onlineDevice),
      deviceId: onlineDevice.id,
      pages: prepared.pages,
      message: `Print job #${orderId.slice(0, 8).toUpperCase()} (${prepared.pages} ${prepared.pages === 1 ? 'page' : 'pages'}) is queued for ${deviceLabel(onlineDevice)}.`
    });
  });

  app.post('/api/owner/orders/:id/priority', owner, async (req, res) => {
    const shop = await ownerShop(req);
    const [order] = await db.query('SELECT id, options FROM orders WHERE id=$1 AND shop_id=$2', [req.params.id, shop.id]);
    if (!order) throw fail(404, 'Order not found.');
    const opts = JSON.parse(order.options);
    opts.priority = 10;
    await db.query('UPDATE orders SET options=$1 WHERE id=$2', [JSON.stringify(opts), order.id]);
    await audit(db, req.user.id, 'order.prioritized', req.params.id);
    res.json({ ok: true });
  });

  // Moves a job that is still waiting to another printer (deviceId), or to any printer that can print it (null).
  // Only a queued job can move: once a printer has taken it, moving it could print it twice.
  app.post('/api/owner/orders/:id/reroute', owner, async (req, res) => {
    const shop = await ownerShop(req);
    const wanted = req.body.deviceId ?? null;
    if (wanted !== null && typeof wanted !== 'string') throw fail(400, 'Choose a printer.');
    const target = await db.transaction(async tx => {
      const [order] = await tx.query('SELECT id, status, payment, options, target_device_id, file_name FROM orders WHERE id=$1 AND shop_id=$2', [req.params.id, shop.id]);
      if (!order) throw fail(404, 'Order not found.');
      if (order.status !== 'queued') throw fail(409, 'Only a waiting job can be sent to another printer. Refresh and check its status.');
      const options = parseOptions(order);
      if ((options.file_name || order.file_name) === TEST_PAGE_NAME) throw fail(409, 'A test page belongs to one printer. Start a new test from the other printer.');
      const device = wanted ? await requirePrinterFor(tx, shop.id, wanted, options) : null;
      // Conditional on the job still being queued, so it cannot race with a printer claiming it.
      const [moved] = await tx.query("UPDATE orders SET target_device_id=$1 WHERE id=$2 AND status='queued' RETURNING id", [device?.id ?? null, order.id]);
      if (!moved) throw fail(409, 'A printer has just taken this job, so it was not moved.');
      await tx.query('INSERT INTO order_history (id,order_id,from_status,to_status,actor,action,detail,created) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [randomUUID(), order.id, 'queued', 'queued', req.user.id, 'order.rerouted', device ? deviceLabel(device) : 'any printer', now()]);
      await audit(tx, req.user.id, 'order.rerouted', order.id);
      return device;
    });
    notifyJob(shop.id);
    res.json({ ok: true, deviceId: target?.id ?? null, message: target ? `Job sent to ${deviceLabel(target)}.` : 'The next ready printer will take this job.' });
  });

  app.post('/api/owner/orders/:id/retry', owner, async (req, res) => {
    const shop = await ownerShop(req);
    await db.transaction(async tx => {
      await tx.query('UPDATE orders SET id=id WHERE id=$1 AND shop_id=$2', [req.params.id, shop.id]);
      const [order] = await tx.query(
        "SELECT o.*, (SELECT id FROM documents WHERE id=o.document_id AND expires>$3) AS doc_valid FROM orders o WHERE o.id=$1 AND o.shop_id=$2",
        [req.params.id, shop.id, now()]
      );
      if (!order) throw fail(404, 'Order not found.');
      if (order.payment !== 'paid') throw fail(409, 'Only paid orders can be printed or retried.');
      if (order.method === 'online') {
        const [blocked] = await tx.query(`SELECT o.id FROM orders o WHERE o.id=$1 AND (
          EXISTS (SELECT order_id FROM order_refund_requests WHERE order_id=o.id AND state<>'rejected') OR
          EXISTS (SELECT id FROM order_gateway_refunds WHERE order_id=o.id AND state IN ('pending','processed')) OR
          EXISTS (SELECT id FROM order_gateway_disputes WHERE order_id=o.id AND state<>'won'))`, [order.id]);
        if (blocked) throw fail(409, 'A payment refund or dispute must be resolved before retrying this print.');
      }
      if (!order.doc_valid) throw fail(409, 'The document file has expired. Ask the customer to re-upload.');

      const [lease] = await tx.query("SELECT * FROM print_leases WHERE order_id=$1", [order.id]);
      // Re-queueing a printing, printed or uncertain job could print it twice. A review order is
      // retryable only when the connector explicitly reported the print as failed.
      const deviceReportedFailure = order.status === 'needs_review' && lease?.state === 'failed';
      if (order.status !== 'failed' && !deviceReportedFailure) throw fail(409, 'Only a failed print can be retried. Confirm the output or mark the print as failed first.');
      const isLeaseActive = lease && (lease.state === 'claimed' || lease.state === 'submitted') && new Date(lease.expires).getTime() > Date.now();

      if (isLeaseActive && req.body.force !== true) {
        throw fail(409, 'A print attempt is currently in progress. If it is stuck, please wait or check your printer.');
      }

      const opts = typeof order.options === 'string' ? JSON.parse(order.options) : (order.options || {});
      opts.priority = Math.max((opts.priority || 0), 5);
      // The owner may retry on another printer; without a choice the job keeps its printer.
      let targetId = order.target_device_id;
      if (req.body.deviceId !== undefined) targetId = req.body.deviceId ? (await requirePrinterFor(tx, shop.id, req.body.deviceId, opts)).id : null;
      const nextAttempt = (opts.attempt || 1) + 1;
      opts.attempt = nextAttempt;

      // Conditional on the status read above, and taking the order row before the lease row (the same
      // order as device events and cancellation), so a concurrent cancel cannot be re-queued.
      const requeued = await tx.query(
        "UPDATE orders SET status='queued', options=$1, target_device_id=$5 WHERE id=$2 AND status=$3 AND payment='paid' AND EXISTS (SELECT id FROM documents WHERE id=orders.document_id AND expires>$4) RETURNING id",
        [JSON.stringify(opts), order.id, order.status, now(), targetId]
      );
      if (!requeued.length) throw fail(409, 'This order changed while retrying. Refresh and check its status.');
      await tx.query("DELETE FROM print_leases WHERE order_id=$1", [order.id]);

      await tx.query(
        "INSERT INTO order_history (id,order_id,from_status,to_status,actor,action,detail,created) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
        [randomUUID(), order.id, order.status, 'queued', req.user.id, 'order.retried', `Attempt ${nextAttempt}`, now()]
      );

      await audit(tx, req.user.id, 'order.retried', order.id);
    });
    notifyJob(shop.id);
    notifyOrderUpdate(req.params.id, { status: 'queued' }, shop.id);
    res.json({ ok: true, message: 'Print job re-queued for your shop printer.' });
  });
  app.delete('/api/owner/devices/:id', owner, async (req, res) => {
    const shop = await ownerShop(req);
    let retiredConnId = null, keptConnector = false;
    await db.transaction(async tx => {
      const changed = await tx.query('UPDATE devices SET active=0 WHERE id=$1 AND shop_id=$2 RETURNING id, connector_id', [req.params.id, shop.id]);
      if (!changed.length) throw fail(404, 'Device not found.');
      const connId = changed[0].connector_id;
      if (connId) {
        const [remaining] = await tx.query('SELECT id FROM devices WHERE shop_id=$1 AND connector_id=$2 AND active=1 LIMIT 1', [shop.id, connId]);
        if (!remaining && await staysLinked(tx, shop.id, connId)) keptConnector = true;
        else if (!remaining) {
          await tx.query("UPDATE connectors SET status='revoked', revoked_at=$1 WHERE id=$2 AND shop_id=$3 AND status='active'", [now(), connId, shop.id]);
          retiredConnId = connId;
        }
      }
      await audit(tx, req.user.id, 'device.revoked', req.params.id);
    });
    if (retiredConnId) clearScannedPrinters(shop.id, retiredConnId);
    const [otherActive] = await db.query('SELECT id FROM devices WHERE shop_id=$1 AND active=1 LIMIT 1', [shop.id]);
    if (!otherActive && !keptConnector) clearScannedPrinters(shop.id);
    res.json({ ok: true });
  });
  app.get('/api/preparations/:id', async (req, res) => {
    const [prep] = await db.query('SELECT * FROM preparations WHERE id=$1 AND token=$2 AND expires>$3', [req.params.id, digest(req.headers.authorization?.replace(/^Bearer /, '') || ''), now()]);
    if (!prep) throw fail(404, 'Preview preparation expired. Try again.');
    if (prep.state === 'ready') {
      const [quote] = await db.query('SELECT id,options,pages,sides,sheets,amount,expires FROM quotes WHERE id=$1 AND used=0 AND expires>$2', [prep.id, now()]);
      if (!quote) throw fail(409, 'This preparation has expired or has already been ordered. Prepare a new quote.');
      return res.json({ ...quote, options: JSON.parse(quote.options), token: req.headers.authorization.replace(/^Bearer /, '') });
    }
    res.json({ pending: prep.state !== 'failed', state: prep.state, error: prep.error });
  });
  connectorRelayRoutes(app, { db, audit, onProgress, autoconnectPrinter: autoconnectShopPrinter });
  app.use('/api/device', async (req, res, next) => {
    const presented = digest(req.headers.authorization?.replace(/^Bearer /, '') || '');
    let [device] = await db.query('SELECT * FROM devices WHERE token=$1 AND active=1', [presented]);
    if (!device) device = await activatePendingKey(db, presented);
    if (!device) throw fail(401, 'Device credential is invalid or revoked.'); req.device = device;
    const wasOffline = !device.heartbeat || Date.now() - new Date(device.heartbeat).getTime() > 180000;
    await db.query('UPDATE devices SET heartbeat=$1 WHERE id=$2', [now(), device.id]);
    // Coming back online must not print everything that piled up meanwhile without the owner seeing it.
    if (wasOffline) await holdBacklog(db, device).catch(err => console.warn('[SmartPrint Devices] Backlog check failed:', err.message));
    next();
  });
  app.post('/api/device/heartbeat', async (req, res) => {
    const [shop] = await db.query('SELECT id, name FROM shops WHERE id=$1', [req.device.shop_id]);
    const connId = req.body?.connectorId || req.device.connector_id;
    if (connId) {
      const cleanConnId = String(connId).slice(0, 100);
      const nextMachine = req.body?.machineName || null;
      const nextVer = req.body?.version || null;
      const prevWrite = connectorWriteThrottle.get(cleanConnId);
      const changedMeta = (nextMachine && prevWrite?.machineName !== nextMachine) || (nextVer && prevWrite?.version !== nextVer);
      if (!prevWrite || Date.now() - prevWrite.at >= 30000 || changedMeta) {
        connectorWriteThrottle.set(cleanConnId, { at: Date.now(), machineName: nextMachine || prevWrite?.machineName || null, version: nextVer || prevWrite?.version || null });
        if (connectorWriteThrottle.size > 5000) connectorWriteThrottle.clear();
        db.query(
          'UPDATE connectors SET last_heartbeat=$1, machine_name=COALESCE($2,machine_name), version=COALESCE($3,version) WHERE id=$4 AND shop_id=$5 AND status=$6',
          [now(), nextMachine, nextVer, cleanConnId, req.device.shop_id, 'active']
        ).catch(() => { });
      }
    }
    // Respond immediately so device heartbeats are fast (<5ms) and never timeout
    res.json({
      ok: true,
      shopId: req.device.shop_id,
      shopName: shop?.name || null,
      latestConnectorVersion: CONNECTOR_VERSION,
      connectorBundleHash: CONNECTOR_BUNDLE_HASH
    });
    // Run cleanup asynchronously in background only when maintenance interval elapsed (avoids 10s worker_status queries)
    const maintInterval = Math.max(60000, Number(process.env.SMARTPRINT_MAINTAIN_INTERVAL_MS || 120000));
    if (Date.now() - lastMaintenancePing > maintInterval) {
      lastMaintenancePing = Date.now();
      maintenance().catch(() => { });
    }
  });
  app.get('/api/device/connector/bundle', async (req, res) => {
    res.json(connectorBundlePayload());
  });
  app.post('/api/device/release', async (req, res) => {
    const connId = req.body?.connectorId ? String(req.body.connectorId).trim().slice(0, 100) : req.device.connector_id;
    await db.transaction(async tx => {
      if (connId) {
        await tx.query("UPDATE connectors SET status='revoked', revoked_at=$1 WHERE id=$2 AND shop_id=$3", [now(), connId, req.device.shop_id]);
        await tx.query('UPDATE devices SET active=0 WHERE shop_id=$1 AND (connector_id=$2 OR id=$3)', [req.device.shop_id, connId, req.device.id]);
      } else {
        await tx.query('UPDATE devices SET active=0 WHERE id=$1 AND shop_id=$2', [req.device.id, req.device.shop_id]);
      }
      await audit(tx, req.device.id, 'connector.released_by_device', connId || req.device.id);
    });
    if (connId) clearScannedPrinters(req.device.shop_id, connId);
    const [otherActive] = await db.query('SELECT id FROM devices WHERE shop_id=$1 AND active=1 LIMIT 1', [req.device.shop_id]);
    if (!otherActive) clearScannedPrinters(req.device.shop_id);
    res.json({ ok: true });
  });
  app.post('/api/device/printers/scanned', async (req, res) => {
    const list = cleanPrinterList(req.body.printers);
    if (list.length) {
      const sourceKey = req.body.connector?.id ? String(req.body.connector.id).slice(0, 100) : (req.device.connector_id || req.device.id);
      const machineName = req.body.connector?.machineName ? String(req.body.connector.machineName).slice(0, 100) : req.device.machine_name;
      setScannedPrinters(req.device.shop_id, sourceKey, list.map(p => ({ ...p, connectorId: sourceKey, ...(machineName ? { machineName } : {}) })));
    }
    // The connector reports the driver-verified capabilities of the printer it prints to. Only this
    // device's own row is updated, and only from explicit booleans.
    const capabilities = req.body.capabilities;
    if (capabilities && typeof capabilities.color === 'boolean' && typeof capabilities.duplex === 'boolean') {
      await db.query("UPDATE devices SET color=$1, duplex=$2 WHERE id=$3 AND COALESCE(cap_source,'driver')<>'manual'", [capabilities.color ? 1 : 0, capabilities.duplex ? 1 : 0, req.device.id]);
      const paperSizes = Array.isArray(capabilities.paperSizes) ? JSON.stringify(capabilities.paperSizes.slice(0, 12).map(s => String(s).slice(0, 40))) : null;
      const resolutionDpi = Number.isInteger(Number(capabilities.resolutionDpi)) && Number(capabilities.resolutionDpi) > 0 ? Number(capabilities.resolutionDpi) : null;
      await db.query('UPDATE devices SET det_color=$1, det_duplex=$2, det_at=$3, paper_sizes=COALESCE($4,paper_sizes), resolution_dpi=COALESCE($5,resolution_dpi) WHERE id=$6', [capabilities.color ? 1 : 0, capabilities.duplex ? 1 : 0, now(), paperSizes, resolutionDpi, req.device.id]);
    }
    const info = req.body.printerInfo;
    const conn = req.body.connector;
    if ((info && typeof info === 'object') || (conn && typeof conn === 'object')) {
      await db.query(
        'UPDATE devices SET port_name=COALESCE($1,port_name), driver_name=COALESCE($2,driver_name), connection_type=COALESCE($3,connection_type), os_default=COALESCE($4,os_default), queue_jobs=COALESCE($5,queue_jobs), machine_name=COALESCE($6,machine_name), connector_id=COALESCE($7,connector_id), connector_version=COALESCE($8,connector_version) WHERE id=$9',
        [
          info?.portName ? String(info.portName).slice(0, 120) : null,
          info?.driverName ? String(info.driverName).slice(0, 150) : null,
          info?.connectionType ? String(info.connectionType).slice(0, 60) : null,
          typeof info?.isDefault === 'boolean' ? (info.isDefault ? 1 : 0) : null,
          Number.isInteger(Number(info?.jobCount)) ? Number(info.jobCount) : null,
          conn?.machineName ? String(conn.machineName).slice(0, 100) : null,
          conn?.id ? String(conn.id).slice(0, 100) : null,
          conn?.version ? String(conn.version).slice(0, 40) : null,
          req.device.id
        ]
      );
      if (conn?.id) {
        const [existingConn] = await db.query('SELECT id, shop_id FROM connectors WHERE id=$1', [String(conn.id).slice(0, 100)]);
        if (!existingConn) {
          await db.query(
            'INSERT INTO connectors (id, shop_id, machine_id, machine_name, version, status, last_heartbeat, last_scan, created) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
            [String(conn.id).slice(0, 100), req.device.shop_id, conn.machineId ? String(conn.machineId).slice(0, 120) : null, conn.machineName ? String(conn.machineName).slice(0, 100) : null, conn.version ? String(conn.version).slice(0, 40) : null, 'active', now(), now(), now()]
          ).catch(() => { });
        } else if (existingConn.shop_id === req.device.shop_id) {
          await db.query(
            'UPDATE connectors SET last_scan=$1, last_heartbeat=$1, machine_name=COALESCE($2,machine_name), version=COALESCE($3,version) WHERE id=$4 AND shop_id=$5 AND status=$6',
            [now(), conn.machineName ? String(conn.machineName).slice(0, 100) : null, conn.version ? String(conn.version).slice(0, 40) : null, existingConn.id, req.device.shop_id, 'active']
          ).catch(() => { });
        }
      }
    }
    // What Windows says the printer itself is doing. The server classifies the raw spooler status itself, so a
    // connector (or anything holding its key) cannot invent a state name; "code: null" means Windows could not say.
    if (req.body.health && typeof req.body.health === 'object') {
      const reported = req.body.health;
      const verdict = classifyPrinterHealth(reported.code ?? null, { usbPresent: typeof reported.usbPresent === 'boolean' ? reported.usbPresent : null, workOffline: reported.workOffline === true, networkReachable: typeof reported.networkReachable === 'boolean' ? reported.networkReachable : null, installed: typeof reported.installed === 'boolean' ? reported.installed : null });
      const [before] = await db.query('SELECT health FROM devices WHERE id=$1', [req.device.id]);
      await db.query('UPDATE devices SET health=$1, health_detail=$2, health_checked=$3, health_source=$4 WHERE id=$5', [verdict.state, verdict.flags.join(', ').slice(0, 200) || null, now(), 'windows-spooler', req.device.id]);
      if (before?.health !== verdict.state) notifyPrinterChange(req.device.shop_id);
      // One notification per change into a problem, not one per scan.
      if (verdict.blocking && before?.health !== verdict.state) {
        await createNotification(db, {
          shopId: req.device.shop_id,
          eventType: 'printer.problem',
          title: `${deviceLabel(req.device)}: ${verdict.label}`,
          body: `The shop PC reports: ${verdict.label}. Orders are kept and print when it is fixed, or you can send them to another printer.`,
          data: { deviceId: req.device.id, state: verdict.state }
        }).catch(() => { });
      }
    }
    res.json({ ok: true, count: list.length });
  });
  app.post('/api/device/preparations/claim', async (req, res) => {
    const result = await db.transaction(async tx => {
      let [prep] = await tx.query("SELECT * FROM preparations WHERE shop_id=$1 AND device_id=$2 AND state='processing' AND expires>$3 ORDER BY created LIMIT 1", [req.device.shop_id, req.device.id, now()]);
      if (!prep) { const [next] = await tx.query("SELECT * FROM preparations WHERE shop_id=$1 AND state='queued' AND expires>$2 ORDER BY created LIMIT 1", [req.device.shop_id, now()]); if (!next) return null;[prep] = await tx.query("UPDATE preparations SET state='processing',device_id=$1 WHERE id=$2 AND state='queued' RETURNING *", [req.device.id, next.id]); }
      if (!prep) return null;
      const files = []; for (const id of JSON.parse(prep.files)) { const [file] = await tx.query('SELECT id,name,size FROM uploads WHERE id=$1', [id]); if (!file) throw fail(409, 'An input file expired.'); files.push(file); }
      return { id: prep.id, options: JSON.parse(prep.options), files };
    }); res.json(result);
  });
  const ownPrep = async req => { const [prep] = await db.query("SELECT * FROM preparations WHERE id=$1 AND device_id=$2 AND shop_id=$3 AND state='processing' AND expires>$4", [req.params.id, req.device.id, req.device.shop_id, now()]); if (!prep) throw fail(404, 'Preparation not assigned to this device.'); return prep; };
  app.get('/api/device/preparations/:id/files/:file/:part', async (req, res) => {
    const prep = await ownPrep(req); if (!JSON.parse(prep.files).includes(req.params.file)) throw fail(404, 'File not part of this preparation.');
    const [chunk] = await db.query('SELECT * FROM upload_chunks WHERE upload_id=$1 AND part=$2', [req.params.file, Number(req.params.part)]); if (!chunk) throw fail(404, 'Upload part unavailable.'); res.type('application/octet-stream').send(await readShopChunkBytes(chunk, key));
  });
  app.post('/api/device/preparations/:id/result', async (req, res) => {
    const prep = await ownPrep(req); const size = req.body.size;
    if (!Number.isInteger(size) || size < 1 || size > 40 * 1048576) throw fail(400, 'Prepared file is too large.');
    const id = `result-${prep.id}`;
    await db.query('INSERT INTO uploads (id,shop_id,token,name,size,expires) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO NOTHING', [id, prep.shop_id, prep.token, 'prepared.pdf', size, prep.expires]); res.json({ id });
  });
  app.put('/api/device/preparations/:id/result/:part', async (req, res) => {
    const prep = await ownPrep(req); const [upload] = await db.query('SELECT * FROM uploads WHERE id=$1', [`result-${prep.id}`]);
    const part = Number(req.params.part), data = req.body.data;
    if (!upload || !Number.isInteger(part) || part < 0 || part >= Math.ceil(upload.size / 1048576) || typeof data !== 'string' || data.length > 1400000) throw fail(400, 'Invalid result chunk.');
    const bytes = Buffer.from(data, 'base64'); if (bytes.length !== Math.min(1048576, upload.size - part * 1048576)) throw fail(400, 'Invalid result size.');
    const sealed = encrypt(bytes, key); await saveShopChunk(db, { uploadId: upload.id, part, sealed }); res.json({ ok: true });
  });
  app.post('/api/device/preparations/:id/complete', async (req, res) => {
    const pages = req.body.pages;
    if (!Number.isInteger(pages) || pages < 1 || pages > 100) throw fail(400, 'Invalid source page count.');
    const deletedKeys = [];
    await db.transaction(async tx => {
      const [prep] = await tx.query("UPDATE preparations SET state='ready' WHERE id=$1 AND shop_id=$2 AND device_id=$3 AND state='processing' AND expires>$4 RETURNING *", [req.params.id, req.device.shop_id, req.device.id, now()]);
      if (!prep) throw fail(409, 'Preparation already completed or expired.');
      const [upload] = await tx.query('SELECT * FROM uploads WHERE id=$1', [`result-${prep.id}`]);
      const chunks = await tx.query('SELECT * FROM upload_chunks WHERE upload_id=$1 ORDER BY part', [`result-${prep.id}`]);
      if (!upload || chunks.length !== Math.ceil(upload.size / 1048576)) throw fail(409, 'Prepared document is incomplete.');
      const bytes = Buffer.concat(await Promise.all(chunks.map(c => readShopChunkBytes(c, key)))); if (bytes.subarray(0, 5).toString() !== '%PDF-') throw fail(400, 'Prepared result must be a PDF.');
      const [shop] = await tx.query('SELECT * FROM shops WHERE id=$1', [prep.shop_id]), options = validateOptions(JSON.parse(prep.options));
      const quote = price(pages, options, shop), sealed = encrypt(bytes, key), documentId = randomUUID();
      await saveShopDocument(tx, { id: documentId, shopId: shop.id, sealed, expires: new Date(Date.now() + 86400000).toISOString() });
      const expires = new Date(Date.now() + 15 * 60000).toISOString();
      await tx.query('UPDATE preparations SET expires=$1 WHERE id=$2', [expires, prep.id]);
      await tx.query('INSERT INTO quotes (id,shop_id,document_id,token,options,pages,sides,sheets,amount,version,expires) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [prep.id, shop.id, documentId, prep.token, prep.options, pages, quote.sides, quote.sheets, quote.amount, shop.version, expires]);
      await deleteShopUpload(tx, upload.id, { deferDeleteKeys: deletedKeys });
    });
    deleteExternalObjectKeys(deletedKeys).catch(() => {});
    res.json({ ok: true });
  });
  app.post('/api/device/preparations/:id/fail', async (req, res) => {
    const prep = await ownPrep(req);
    const deletedKeys = [];
    await db.transaction(async tx => {
      await tx.query("UPDATE preparations SET state='failed',error=$1 WHERE id=$2", [String(req.body.error || 'Unable to prepare this file. Export it as PDF and retry.').slice(0, 200), prep.id]);
      for (const id of [...JSON.parse(prep.files), `result-${prep.id}`]) await deleteShopUpload(tx, id, { deferDeleteKeys: deletedKeys });
    });
    deleteExternalObjectKeys(deletedKeys).catch(() => {});
    res.json({ ok: true });
  });
  app.post('/api/device/claim', async (req, res) => {
    const waitMs = Math.max(0, Math.min(20000, Number(req.query.wait ?? req.headers['x-wait-ms'] ?? 0) || 0));
    const tryClaim = async () => {
      const leaseToken = token();
      const skipped = [];
      let claimable = false, retryIn = Infinity;
      const result = await db.transaction(async tx => {
        // Serialize claims from duplicated connector processes using the same credential, and read the
        // device's capabilities under that lock so a capability report mid-request is respected.
        const [device] = await tx.query('UPDATE devices SET heartbeat=$1 WHERE id=$2 AND active=1 RETURNING *', [now(), req.device.id]);
        if (!device) return null;
        if (Number(device.paused)) return null;
        // A printer Windows reports as jammed, out of paper, offline, ... is not offered work: the job stays queued
        // (and paid) instead of being sent to a printer that cannot print it.
        if (!evaluateDevice(device).claimable) return null;
        const [existing] = await tx.query("SELECT order_id FROM print_leases WHERE device_id=$1 AND state IN ('claimed','submitted') AND expires>$2", [req.device.id, now()]);
        if (existing) return null;
        claimable = true;
        const candidates = await tx.query("SELECT o.* FROM orders o JOIN shops s ON s.id=o.shop_id WHERE o.shop_id=$1 AND o.status='queued' AND o.payment='paid' AND (s.status='active' OR (s.status='pending' AND o.amount=0 AND o.file_name='SmartPrint_Diagnostic_Test.pdf')) ORDER BY o.created ASC LIMIT 200", [req.device.shop_id]);
        const parsed = candidates.map(o => {
          try { return { order: o, options: typeof o.options === 'string' ? JSON.parse(o.options) : (o.options || {}) }; }
          catch { return { order: o, options: null }; }
        }).filter(c => c.options);
        const preferred = parsed.length ? await preferredPrinter(tx, device) : null;
        parsed.sort((a, b) => ((b.options.priority || 0) - (a.options.priority || 0)) || a.order.created.localeCompare(b.order.created));
        for (const { order, options } of parsed) {
          if (order.target_device_id && order.target_device_id !== req.device.id) continue;
          // An incompatible job stays queued for a capable printer; it is never "only job, print anyway".
          if (!printerSupports(device, options)) { skipped.push({ id: order.id, options }); continue; }
          // The owner's default printer goes first; this one steps in if it has not taken the job shortly.
          const left = await headStartLeft(tx, order, options, preferred);
          if (left) { retryIn = Math.min(retryIn, left); continue; }
          const changed = await tx.query("UPDATE orders SET status='printing' WHERE id=$1 AND status='queued' AND payment='paid' AND EXISTS (SELECT id FROM documents WHERE id=orders.document_id AND expires>$2) RETURNING id", [order.id, now()]);
          if (!changed.length) continue; // taken by another printer or expired; try the next compatible job
          await tx.query("DELETE FROM print_leases WHERE order_id=$1", [order.id]);
          await tx.query("INSERT INTO print_leases (order_id,device_id,token,expires,state) VALUES ($1,$2,$3,$4,'claimed')", [order.id, req.device.id, digest(leaseToken), new Date(Date.now() + 180000).toISOString()]);
          return {
            id: order.id,
            token: leaseToken,
            attempt: options.attempt || 1,
            options
          };
        }
        return null;
      });
      return { result, skipped, claimable, retryIn };
    };
    let attempt = await tryClaim();
    if (!attempt.result && attempt.claimable && waitMs >= 1000) {
      await new Promise(resolve => {
        const keyName = `shop:${req.device.shop_id}`;
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          jobEvents.removeListener(keyName, onWake);
          req.removeListener('close', finish);
          resolve();
        };
        const onWake = () => finish();
        const timer = setTimeout(finish, Math.min(waitMs, attempt.retryIn + 50));
        timer.unref?.();
        // The wake-up only reaches this server process. A payment confirmed on another one is found by this light
        // check: it ends the wait only when the list of waiting jobs changes.
        const waitingJobs = async () => (await db.query("SELECT id,target_device_id FROM orders WHERE shop_id=$1 AND status='queued' AND payment='paid' ORDER BY created LIMIT 50", [req.device.shop_id])).map(o => o.id + (o.target_device_id || '')).join();
        let seen = null;
        const look = async () => {
          if (done) return;
          try { const list = await waitingJobs(); if (seen !== null && list !== seen) return finish(); seen = list; } catch { }
          if (!done) setTimeout(look, 2000).unref?.();
        };
        look();
        jobEvents.on(keyName, onWake);
        req.on('close', finish);
      });
      if (!req.destroyed) attempt = await tryClaim();
    }
    if (attempt.result) notifyOrderUpdate(attempt.result.id, { status: 'printing' }, req.device.shop_id);
    if (!res.headersSent) res.json(attempt.result);
    // Diagnostics run after the response and outside the claim transaction.
    if (attempt.skipped.length) alertUnroutableJobs(db, req.device.shop_id, attempt.skipped).catch(() => { });
  });
  const ownLease = async req => { const [row] = await db.query('SELECT o.*,l.state AS lease_state FROM print_leases l JOIN orders o ON o.id=l.order_id WHERE l.order_id=$1 AND l.device_id=$2 AND l.token=$3 AND l.expires>$4', [req.params.id, req.device.id, digest(req.headers['x-lease-token'] || ''), now()]); if (!row) throw fail(404, 'Print lease expired or does not belong to this device.'); return row; };
  app.get('/api/device/jobs/:id/document', async (req, res) => {
    const order = await ownLease(req);
    if (order.lease_state !== 'claimed' || order.payment !== 'paid' || order.status !== 'printing') throw fail(409, 'This order is no longer available to print.');
    const [doc] = await db.query('SELECT * FROM documents WHERE id=$1 AND expires>$2', [order.document_id, now()]);
    if (!doc) throw fail(404, 'Document expired.');
    sendPdf(req, res, await readShopDocumentBytes(doc, key));
  });
  app.post('/api/device/jobs/:id/events', async (req, res) => {
    const order = await ownLease(req), event = req.body.event;
    if (!['submitted', 'awaiting_confirmation', 'failed'].includes(event)) throw fail(400, 'Unknown print event.');
    if (event === 'submitted' && order.lease_state !== 'claimed') throw fail(409, 'Job was already submitted. Do not reprint.');
    if (event === 'awaiting_confirmation' && order.lease_state !== 'submitted') throw fail(409, 'Job has not been submitted.');
    let nextStatus = null;
    await db.transaction(async tx => {
      const targetStatus = event === 'failed' ? (order.lease_state === 'submitted' ? 'needs_review' : 'failed') : event === 'submitted' ? 'printing' : event;
      nextStatus = targetStatus;
      const current = await tx.query("UPDATE orders SET status=$1 WHERE id=$2 AND status='printing' AND payment='paid' RETURNING id", [targetStatus, order.id]);
      if (!current.length) throw fail(409, 'This print has already been resolved.');
      const rawPages = req.body.pages_printed;
      const pagesPrinted = Number.isInteger(rawPages) && rawPages >= 0 ? rawPages : null;
      const baseErrorMsg = String(req.body.error || '');
      const errorMsg = pagesPrinted !== null
        ? `${baseErrorMsg ? baseErrorMsg + ' ' : ''}(pages_printed=${pagesPrinted})`
        : baseErrorMsg;
      const changed = await tx.query('UPDATE print_leases SET state=$1,expires=$2,detail=$3 WHERE order_id=$4 AND state=$5 RETURNING order_id', [event, new Date(Date.now() + 600000).toISOString(), errorMsg, order.id, order.lease_state]);
      if (!changed.length) throw fail(409, 'Print state changed. Do not resubmit.');
      await tx.query('INSERT INTO order_history (id,order_id,from_status,to_status,actor,action,detail,created) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [randomUUID(), order.id, order.status, targetStatus, req.device.id, `device.${event}`, errorMsg || event, now()]);
      await audit(tx, req.device.id, `device.${event}`, order.id);
    });
    if (nextStatus) notifyOrderUpdate(order.id, { status: nextStatus }, order.shop_id);
    if (order.file_name === 'SmartPrint_Diagnostic_Test.pdf' && event === 'failed') {
      onProgress?.({ shopId: order.shop_id, actorId: req.device.id, event: 'test_print_failed', orderId: order.id, deviceId: req.device.id, detail: String(req.body.error || 'failed') });
    }
    const pagesPrintedOut = Number.isInteger(req.body.pages_printed) && req.body.pages_printed >= 0 ? req.body.pages_printed : undefined;
    res.json(pagesPrintedOut !== undefined ? { ok: true, pages_printed: pagesPrintedOut } : { ok: true });
  });
  app.post('/api/owner/orders/:id/resolve-failed', owner, async (req, res) => {
    if (req.body.confirmed !== true) throw fail(400, 'Check the physical output and stop any remaining Windows print queue job first.');
    const shop = await ownerShop(req);
    await db.transaction(async tx => {
      const changed = await tx.query("UPDATE orders SET status='failed' WHERE id=$1 AND shop_id=$2 AND status IN ('needs_review','awaiting_confirmation','printing') RETURNING id, status", [req.params.id, shop.id]);
      if (!changed.length) throw fail(409, 'This order does not need print review.');
      await tx.query('DELETE FROM print_leases WHERE order_id=$1', [req.params.id]);
      await tx.query('INSERT INTO order_history (id,order_id,from_status,to_status,actor,action,detail,created) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [randomUUID(), req.params.id, changed[0].status, 'failed', req.user.id, 'print.stopped_by_owner', 'manual_stop', now()]);
      await audit(tx, req.user.id, 'print.stopped_by_owner', req.params.id);
    });
    notifyOrderUpdate(req.params.id, { status: 'failed' }, shop.id);
    res.json({ ok: true });
  });
  app.post('/api/owner/orders/:id/cancel', owner, async (req, res) => {
    const shop = await ownerShop(req);
    const deletedKeys = [];
    const result = await db.transaction(async tx => {
      const [current] = await tx.query('SELECT o.*, l.state AS lease_state FROM orders o LEFT JOIN print_leases l ON l.order_id=o.id WHERE o.id=$1 AND o.shop_id=$2', [req.params.id, shop.id]);
      if (!current) throw fail(404, 'Order not found.');
      if (current.status === 'cancelled') return { ok: true, alreadyCancelled: true };
      const refusal = cancelRefusal(current);
      if (refusal) throw fail(409, refusal);
      // The order row is locked first (as in device events), so this races cleanly with a connector
      // reporting "submitted": exactly one of the two wins.
      const [order] = await tx.query("UPDATE orders SET status='cancelled',deleted_at=$1 WHERE id=$2 AND shop_id=$3 AND status=$4 RETURNING *", [now(), current.id, shop.id, current.status]);
      if (!order) {
        const [latest] = await tx.query('SELECT status FROM orders WHERE id=$1', [current.id]);
        if (latest?.status === 'cancelled') return { ok: true, alreadyCancelled: true };
        throw fail(409, 'This order changed while cancelling. Refresh and check its status.');
      }
      if (current.status === 'printing') {
        // Claimed but not yet sent to Windows: the connector only prints after the server accepts its
        // "submitted" event, which requires this lease. Removing it stops the job before printing.
        const released = await tx.query("DELETE FROM print_leases WHERE order_id=$1 AND state='claimed' RETURNING order_id", [order.id]);
        if (!released.length) throw fail(409, CANCEL_SENT_TO_PRINTER);
      } else {
        await tx.query('DELETE FROM print_leases WHERE order_id=$1', [order.id]);
      }
      await deleteShopDocument(tx, order.document_id, { deferDeleteKeys: deletedKeys });
      await tx.query('INSERT INTO order_history (id,order_id,from_status,to_status,actor,action,detail,created) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [randomUUID(), order.id, order.status, 'cancelled', req.user.id, 'order.cancelled', 'manual', now()]);
      await audit(tx, req.user.id, 'order.cancelled', order.id);
      return { ok: true };
    });
    deleteExternalObjectKeys(deletedKeys).catch(() => {});
    notifyOrderUpdate(req.params.id, { status: 'cancelled' }, shop.id);
    res.json(result);
  });
  return { notifyShopJobReady: notifyJob, listOwnerDevices };
}
const CANCEL_SENT_TO_PRINTER = 'This job was already sent to the printer, so it cannot be cancelled. Check the printer: confirm the output, or choose “Print failed / stop” and then cancel.';
// Returns why an order cannot be cancelled safely, or null when it can.
export function cancelRefusal(order) {
  if (['awaiting_payment', 'queued', 'failed', 'expired', 'payment_review'].includes(order.status)) return null;
  if (order.status === 'printing') {
    if (order.lease_state === 'claimed') return null;
    if (order.lease_state) return CANCEL_SENT_TO_PRINTER;
    return 'This order is being printed manually. If it did not print, choose “Print failed / stop” first, then cancel.';
  }
  if (order.status === 'awaiting_confirmation') return CANCEL_SENT_TO_PRINTER;
  if (order.status === 'needs_review') return 'The print outcome is uncertain. Check the printer, then confirm the output or choose “Print failed / stop” before cancelling.';
  if (order.status === 'completed') return 'This order was printed and completed, so it cannot be cancelled. Record a refund instead if needed.';
  return 'This order cannot be cancelled in its current state.';
}
export async function sweepLeases(db) {
  await db.transaction(async tx => {
    const claimedExpired = await tx.query("SELECT * FROM print_leases WHERE expires<$1 AND state='claimed'", [now()]);
    for (const lease of claimedExpired) {
      // Lock the order row before the lease row, the same order used by device events and cancellation.
      await tx.query('UPDATE orders SET status=status WHERE id=$1', [lease.order_id]);
      const removed = await tx.query("DELETE FROM print_leases WHERE order_id=$1 AND state='claimed' RETURNING order_id", [lease.order_id]);
      if (removed.length) {
        const requeued = await tx.query("UPDATE orders SET status=CASE WHEN EXISTS (SELECT id FROM documents WHERE id=orders.document_id) THEN 'queued' ELSE 'expired' END WHERE id=$1 AND status='printing' RETURNING id, status", [lease.order_id]);
        if (requeued.length) {
          await tx.query(
            'INSERT INTO order_history (id,order_id,from_status,to_status,actor,action,detail,created) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
            [randomUUID(), lease.order_id, 'printing', requeued[0].status, 'system', 'lease.requeued', 'claimed_lease_expired_before_submit', now()]
          );
        }
      }
    }
    // A browser tab took this job and opened a print dialog, but nobody confirmed the output. Never leave a paid
    // order "printing" for ever: ask the owner, who can confirm it or print it again.
    const unattended = await tx.query(
      `UPDATE orders SET status='needs_review' WHERE status='printing' AND NOT EXISTS (SELECT 1 FROM print_leases l WHERE l.order_id=orders.id)
         AND EXISTS (SELECT 1 FROM order_history h WHERE h.order_id=orders.id AND h.detail='browser_auto_print' AND h.created<$1)
         AND NOT EXISTS (SELECT 1 FROM order_history h WHERE h.order_id=orders.id AND h.to_status='printing' AND h.created>=$1) RETURNING id`, [new Date(Date.now() - 600000).toISOString()]);
    for (const row of unattended) {
      await tx.query(
        'INSERT INTO order_history (id,order_id,from_status,to_status,actor,action,detail,created) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [randomUUID(), row.id, 'printing', 'needs_review', 'system', 'print.unattended', 'browser_print_not_confirmed', now()]
      );
    }
    const submittedExpired = await tx.query("SELECT * FROM print_leases WHERE expires<$1 AND state='submitted'", [now()]);
    for (const lease of submittedExpired) {
      await tx.query('UPDATE orders SET status=status WHERE id=$1', [lease.order_id]);
      const changed = await tx.query("UPDATE print_leases SET state='uncertain' WHERE order_id=$1 AND state='submitted' RETURNING order_id", [lease.order_id]);
      if (changed.length) {
        const flagged = await tx.query("UPDATE orders SET status='needs_review' WHERE id=$1 AND status='printing' RETURNING id", [lease.order_id]);
        if (flagged.length) {
          await tx.query(
            'INSERT INTO order_history (id,order_id,from_status,to_status,actor,action,detail,created) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
            [randomUUID(), lease.order_id, 'printing', 'needs_review', 'system', 'lease.uncertain', 'submitted_lease_expired', now()]
          );
        }
      }
    }
    const staleAwaiting = await tx.query("SELECT * FROM print_leases WHERE expires<$1 AND state='awaiting_confirmation'", [now()]);
    for (const lease of staleAwaiting) {
      await tx.query('UPDATE orders SET status=status WHERE id=$1', [lease.order_id]);
      await tx.query("UPDATE print_leases SET state='uncertain' WHERE order_id=$1 AND state='awaiting_confirmation'", [lease.order_id]);
      const flagged = await tx.query("UPDATE orders SET status='needs_review' WHERE id=$1 AND status='awaiting_confirmation' RETURNING id", [lease.order_id]);
      if (flagged.length) {
        await tx.query(
          'INSERT INTO order_history (id,order_id,from_status,to_status,actor,action,detail,created) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
          [randomUUID(), lease.order_id, 'awaiting_confirmation', 'needs_review', 'system', 'lease.uncertain', 'confirmation_lease_expired', now()]
        );
      }
    }
  });
}
