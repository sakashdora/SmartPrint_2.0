import { token, digest, limitRate, clientIp } from './security.js';
import { connectorBundlePayload, CONNECTOR_VERSION, CONNECTOR_BUNDLE_HASH } from './connector-bundle.js';
import { cleanPrinterList, setScannedPrinters, clearScannedPrinters } from './windows-printers.js';

const now = () => new Date().toISOString();
const fail = (status, message) => Object.assign(new Error(message), { status });

export function connectorRelayRoutes(app, { db, audit, onProgress = null, autoconnectPrinter = null }) {
  app.post('/api/connector/register', async (req, res) => {
    const connectorId = String(req.body.connectorId || '').trim().slice(0, 100);
    if (!connectorId) throw fail(400, 'Connector identity is required.');
    const pairingToken = req.body.pairingToken ? String(req.body.pairingToken).trim() : null;
    const linkCode = req.body.linkCode ? String(req.body.linkCode).trim() : null;
    if (!pairingToken && !linkCode) throw fail(400, 'Pairing token or 6-digit link code is required.');
    // A 6-digit code can be guessed, and a hit would hand this shop's documents to a stranger's computer.
    // The long pairing token cannot be guessed, so it needs no extra limit.
    if (!pairingToken) await limitRate(db, 'connector-link-code', clientIp(req), 10, 900);
    const machineId = req.body.machineId ? String(req.body.machineId).trim().slice(0, 120) : null;
    const machineName = req.body.machineName ? String(req.body.machineName).trim().slice(0, 100) : null;
    const version = req.body.version ? String(req.body.version).trim().slice(0, 40) : null;

    const connectorSecret = token();
    const secretHash = digest(connectorSecret);
    let shop = null;
    let releasedShopId = null;

    await db.transaction(async tx => {
      const ts = now();
      const [pairing] = pairingToken
        ? await tx.query('SELECT * FROM connector_pairings WHERE token_hash=$1 AND used_at IS NULL AND expires>$2', [digest(pairingToken), ts])
        : await tx.query('SELECT * FROM connector_pairings WHERE link_code=$1 AND used_at IS NULL AND expires>$2 ORDER BY created DESC LIMIT 1', [linkCode, ts]);
      if (!pairing) throw fail(400, 'Pairing token or link code is invalid or expired.');
      const [claimed] = await tx.query('UPDATE connector_pairings SET used_at=$1 WHERE id=$2 AND used_at IS NULL RETURNING shop_id', [ts, pairing.id]);
      if (!claimed) throw fail(409, 'Pairing token was already used.');

      const [shopRow] = await tx.query('SELECT id, name FROM shops WHERE id=$1', [claimed.shop_id]);
      if (!shopRow) throw fail(404, 'Shop not found.');
      shop = shopRow;

      const [existing] = await tx.query('SELECT id, shop_id FROM connectors WHERE id=$1', [connectorId]);
      if (existing && existing.shop_id !== shop.id) {
        releasedShopId = existing.shop_id;
        await tx.query('UPDATE devices SET active=0 WHERE shop_id=$1 AND connector_id=$2 AND active=1', [existing.shop_id, connectorId]);
      }
      if (!existing) {
        await tx.query(
          "INSERT INTO connectors (id, shop_id, machine_id, machine_name, version, status, token_hash, last_heartbeat, created) VALUES ($1,$2,$3,$4,$5,'active',$6,$7,$7)",
          [connectorId, shop.id, machineId, machineName, version, secretHash, ts]
        );
      } else {
        await tx.query(
          "UPDATE connectors SET shop_id=$1, machine_id=COALESCE($2,machine_id), machine_name=COALESCE($3,machine_name), version=COALESCE($4,version), status='active', token_hash=$5, revoked_at=NULL, last_heartbeat=$6 WHERE id=$7",
          [shop.id, machineId, machineName, version, secretHash, ts, connectorId]
        );
      }
      await audit(tx, shop.id, 'connector.cloud_registered', connectorId);
    });
    if (releasedShopId) clearScannedPrinters(releasedShopId, connectorId);
    onProgress?.({ shopId: shop.id, actorId: connectorId, event: 'connector_paired', detail: connectorId });
    res.json({ ok: true, connectorToken: connectorSecret, connectorId, shopId: shop.id, shopName: shop.name });
  });

  app.use('/api/connector', async (req, res, next) => {
    const raw = req.headers.authorization?.replace(/^Bearer /, '') || '';
    if (!raw) throw fail(401, 'Connector credential missing.');
    const [conn] = await db.query(
      "SELECT c.*, s.name AS shop_name FROM connectors c JOIN shops s ON s.id=c.shop_id WHERE c.token_hash=$1 AND c.status='active'",
      [digest(raw)]
    );
    if (!conn) throw fail(401, 'Connector credential is invalid or revoked.');
    req.connector = conn;
    next();
  });

  app.post('/api/connector/heartbeat', async (req, res) => {
    const ts = now();
    const machineName = req.body.machineName ? String(req.body.machineName).trim().slice(0, 100) : req.connector.machine_name;
    const machineId = req.body.machineId ? String(req.body.machineId).trim().slice(0, 120) : req.connector.machine_id;
    const version = req.body.version ? String(req.body.version).trim().slice(0, 40) : req.connector.version;
    const hasPrinters = Array.isArray(req.body.printers);
    const hasDrivers = Array.isArray(req.body.drivers);
    const driversJson = hasDrivers
      ? JSON.stringify(req.body.drivers.slice(0, 200).map(d => ({ name: String(d?.name || '').slice(0, 150), manufacturer: String(d?.manufacturer || 'Other').slice(0, 60) })).filter(d => d.name))
      : null;

    if (hasPrinters) {
      const cleaned = cleanPrinterList(req.body.printers).map(p => ({
        ...p,
        connectorId: req.connector.id,
        machineName: machineName || req.connector.machine_name || 'Windows PC'
      }));
      setScannedPrinters(req.connector.shop_id, req.connector.id, cleaned);
    }

    const commands = await db.transaction(async tx => {
      await tx.query(
        `UPDATE connectors SET last_heartbeat=$1, machine_name=COALESCE($2,machine_name), machine_id=COALESCE($3,machine_id),
         version=COALESCE($4,version)${hasPrinters ? ', last_scan=$1' : ''}${driversJson !== null ? ', drivers_json=$6' : ''} WHERE id=$5`,
        driversJson !== null ? [ts, machineName, machineId, version, req.connector.id, driversJson] : [ts, machineName, machineId, version, req.connector.id]
      );
      const pending = await tx.query(
        "SELECT id, type, payload FROM connector_commands WHERE connector_id=$1 AND shop_id=$2 AND state='pending' AND expires>$3 ORDER BY created ASC LIMIT 5",
        [req.connector.id, req.connector.shop_id, ts]
      );
      const claimed = [];
      for (const cmd of pending) {
        const [updated] = await tx.query("UPDATE connector_commands SET state='claimed', payload='{}' WHERE id=$1 AND state='pending' RETURNING id, type", [cmd.id]);
        if (updated) {
          // A command can carry a printer's device key. It is delivered once and not kept afterwards.
          let payload = {};
          try { payload = JSON.parse(cmd.payload || '{}'); } catch {}
          claimed.push({ id: updated.id, type: updated.type, payload });
        }
      }
      return claimed;
    });

    res.json({
      ok: true,
      shopId: req.connector.shop_id,
      shopName: req.connector.shop_name,
      latestConnectorVersion: CONNECTOR_VERSION,
      connectorBundleHash: CONNECTOR_BUNDLE_HASH,
      commands
    });
  });

  app.get('/api/connector/bundle', async (req, res) => {
    res.json(connectorBundlePayload());
  });

  app.post('/api/connector/printers/autoconnect', async (req, res) => {
    if (!autoconnectPrinter) throw fail(500, 'Printer auto-connect helper unavailable.');
    const rawPrinters = Array.isArray(req.body.printers) ? req.body.printers : [];
    const cleaned = cleanPrinterList(rawPrinters).map(p => ({
      ...p,
      connectorId: req.connector.id,
      machineName: req.connector.machine_name || 'Windows PC'
    }));
    if (cleaned.length) {
      setScannedPrinters(req.connector.shop_id, req.connector.id, cleaned);
      await db.query('UPDATE connectors SET last_scan=$1 WHERE id=$2', [now(), req.connector.id]).catch(() => {});
    }
    const respectManualDisconnect = req.body.respectManualDisconnect !== false;
    const alreadyLinked = new Set(
      (Array.isArray(req.body.alreadyLinked) ? req.body.alreadyLinked : [])
        .map(n => String(n || '').trim().toLowerCase())
        .filter(Boolean)
    );
    const eligible = cleaned.filter(p => (
      !p.isVirtual &&
      !p.windowsBlocking &&
      !/^(?:microsoft print to pdf|microsoft xps|onenote|fax|send to onenote)/i.test(p.name)
    ));
    const connected = [];
    const skipped = [];
    for (const p of eligible) {
      const lowerName = p.name.toLowerCase();
      if (alreadyLinked.has(lowerName)) {
        const resKeep = await autoconnectPrinter({
          shopId: req.connector.shop_id,
          actorId: req.connector.id,
          name: p.name,
          color: Boolean(p.color),
          duplex: Boolean(p.duplex),
          portName: p.portName || null,
          driverName: p.driverName || null,
          connectionType: p.connectionType || null,
          isDefault: Boolean(p.isDefault),
          paperSizes: p.paperSizes,
          resolutionDpi: p.resolutionDpi,
          machineName: req.connector.machine_name || 'Windows PC',
          connectorId: req.connector.id,
          connectorVersion: req.connector.version || null,
          skipIfManuallyDisconnected: respectManualDisconnect,
          skipIfAlreadyLinked: true
        });
        skipped.push({ name: p.name, reason: resKeep.reason || 'already_linked', id: resKeep.id });
        continue;
      }
      const out = await autoconnectPrinter({
        shopId: req.connector.shop_id,
        actorId: req.connector.id,
        name: p.name,
        color: Boolean(p.color),
        duplex: Boolean(p.duplex),
        portName: p.portName || null,
        driverName: p.driverName || null,
        connectionType: p.connectionType || null,
        isDefault: Boolean(p.isDefault),
        paperSizes: p.paperSizes,
        resolutionDpi: p.resolutionDpi,
        machineName: req.connector.machine_name || 'Windows PC',
        connectorId: req.connector.id,
        connectorVersion: req.connector.version || null,
        skipIfManuallyDisconnected: respectManualDisconnect
      });
      if (out.skipped) skipped.push(out);
      else connected.push(out);
    }
    res.json({ ok: true, connected, skipped });
  });

  app.post('/api/connector/commands/:id/complete', async (req, res) => {
    const ok = req.body.ok !== false;
    const error = req.body.error ? String(req.body.error).slice(0, 300) : null;
    const result = req.body.result && typeof req.body.result === 'object' ? req.body.result : null;
    if (result && Array.isArray(result.printers)) {
      const cleaned = cleanPrinterList(result.printers).map(p => ({
        ...p,
        connectorId: req.connector.id,
        machineName: req.connector.machine_name || 'Windows PC'
      }));
      setScannedPrinters(req.connector.shop_id, req.connector.id, cleaned);
    }
    const [updated] = await db.query(
      "UPDATE connector_commands SET state=$1, result=$2, error=$3, completed_at=$4 WHERE id=$5 AND connector_id=$6 AND shop_id=$7 RETURNING id, state",
      [ok ? 'done' : 'failed', result ? JSON.stringify(result) : null, error, now(), req.params.id, req.connector.id, req.connector.shop_id]
    );
    if (!updated) throw fail(404, 'Connector command not found.');
    res.json({ ok: true, id: updated.id, state: updated.state });
  });
}
