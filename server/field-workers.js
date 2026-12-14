import { randomUUID, createHmac, timingSafeEqual } from 'node:crypto';
import { token, digest, hashPassword, encrypt } from './security.js';
import { createBusinessOrg, auditV2 } from './orgs.js';
import { evaluateDevice, describeAbilities } from './printer-health.js';
import { generateTestPage } from './diagnostic-page.js';
import { saveShopDocument, deleteShopDocument, deleteExternalObjectKeys } from './storage.js';

const now = () => new Date().toISOString();
const fail = (status, message) => Object.assign(new Error(message), { status });
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const text = (value, min, max, label) => {
  const v = String(value ?? '').trim();
  if (v.length < min || v.length > max) throw fail(400, `${label} must be ${min}–${max} characters.`);
  return v;
};

const cleanEmail = (value, label = 'email') => {
  const v = String(value ?? '').trim().toLowerCase();
  if (!EMAIL_RE.test(v) || v.length > 254) throw fail(400, `Enter a valid ${label}.`);
  return v;
};

const slugify = value =>
  String(value).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36) || 'shop';

export async function recordWorkerActivity(q, { workerId, shopId = null, stepKey, action, detail = null }) {
  if (!workerId) return;
  await q.query(
    'INSERT INTO field_worker_activity (id, worker_id, shop_id, step_key, action, detail, created) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [randomUUID(), workerId, shopId, stepKey, action, detail ? String(detail).slice(0, 300) : null, now()]
  );
}

export async function ensureOnboardingRow(q, shopId, workerId = null) {
  const ts = now();
  await q.query(
    `INSERT INTO shop_onboarding_progress (shop_id, worker_id, updated_at)
     VALUES ($1,$2,$3)
     ON CONFLICT(shop_id) DO UPDATE SET worker_id=COALESCE(excluded.worker_id, shop_onboarding_progress.worker_id), updated_at=excluded.updated_at`,
    [shopId, workerId, ts]
  );
}

export function computeShopChecklist({ shop, progress, connectors = [], devices = [], payoutConfigured = false }) {
  const nowMs = Date.now();
  const activeConnectors = connectors.filter(c => c.status === 'active');
  const onlineConnectors = activeConnectors.filter(c => c.last_heartbeat && Number.isFinite(Date.parse(c.last_heartbeat)) && nowMs - Date.parse(c.last_heartbeat) <= 180000);
  const activeDevices = devices.filter(d => Number(d.active) === 1);
  const readyDevices = activeDevices.filter(d => evaluateDevice(d).claimable);

  const connectorDone = Boolean(progress?.connector_paired_at || activeConnectors.length > 0);
  const printerDone = Boolean(progress?.printer_connected_at || activeDevices.length > 0);
  const testPrintDone = progress?.test_print_status === 'passed';
  const razorpayDone = progress?.razorpay_test_status === 'passed';
  const pricingDone = Boolean(progress?.pricing_configured_at);
  const payoutReady = Boolean(progress?.payout_ready || payoutConfigured);

  const steps = [
    { key: 'shop_created', label: 'Shop Added', done: true, at: shop.created },
    { key: 'pricing_qr', label: 'Prices & QR', done: pricingDone, at: progress?.pricing_configured_at || null },
    { key: 'connector_paired', label: 'Connector Paired', done: connectorDone, online: onlineConnectors.length > 0, at: progress?.connector_paired_at || activeConnectors[0]?.created || null },
    { key: 'printer_connected', label: 'Printer Connected', done: printerDone, count: activeDevices.length, readyCount: readyDevices.length, at: progress?.printer_connected_at || null },
    { key: 'test_print', label: 'Test Print', done: testPrintDone, status: progress?.test_print_status || 'pending', orderId: progress?.test_print_order_id || null, deviceId: progress?.test_print_device_id || null, at: progress?.test_print_at || null },
    { key: 'razorpay_test', label: 'Razorpay Test', done: razorpayDone, status: progress?.razorpay_test_status || 'pending', paymentId: progress?.razorpay_payment_id || null, orderId: progress?.razorpay_test_order_id || null, mode: progress?.razorpay_mode || null, payoutReady, at: progress?.razorpay_tested_at || null }
  ];

  const completedSteps = steps.filter(s => s.done).length;
  const totalSteps = steps.length;
  const percent = Math.round((completedSteps / totalSteps) * 100);

  return {
    steps,
    completedSteps,
    totalSteps,
    percent,
    connectorCount: activeConnectors.length,
    connectorOnline: onlineConnectors.length > 0,
    printerCount: activeDevices.length,
    printerReadyCount: readyDevices.length,
    testPrintStatus: progress?.test_print_status || 'pending',
    razorpayTestStatus: progress?.razorpay_test_status || 'pending',
    razorpayPaymentId: progress?.razorpay_payment_id || null,
    payoutReady,
    submittedAt: progress?.submitted_at || null,
    approvedAt: progress?.approved_at || (shop.status === 'active' ? progress?.updated_at || shop.created : null),
    readyForApproval: completedSteps === totalSteps && shop.status === 'pending'
  };
}

export async function syncShopProgressFromEvent(db, { shopId, actorId = null, event, deviceId = null, orderId = null, detail = null }) {
  if (!shopId) return;
  try {
    const [assignment] = await db.query("SELECT worker_id FROM field_worker_shops WHERE shop_id=$1 AND status='active'", [shopId]);
    const workerId = assignment?.worker_id || null;
    if (!workerId) return;
    await ensureOnboardingRow(db, shopId, workerId);
    const ts = now();
    if (event === 'pricing_qr') {
      await db.query('UPDATE shop_onboarding_progress SET pricing_configured_at=COALESCE(pricing_configured_at,$1), updated_at=$1 WHERE shop_id=$2', [ts, shopId]);
      await recordWorkerActivity(db, { workerId, shopId, stepKey: 'pricing_qr', action: 'shop.pricing_or_qr_ready', detail: detail || `Actor ${actorId || 'system'}` });
    } else if (event === 'connector_paired') {
      await db.query('UPDATE shop_onboarding_progress SET connector_paired_at=COALESCE(connector_paired_at,$1), updated_at=$1 WHERE shop_id=$2', [ts, shopId]);
      await recordWorkerActivity(db, { workerId, shopId, stepKey: 'connector_paired', action: 'connector.paired', detail });
    } else if (event === 'printer_connected') {
      await db.query('UPDATE shop_onboarding_progress SET printer_connected_at=COALESCE(printer_connected_at,$1), updated_at=$1 WHERE shop_id=$2', [ts, shopId]);
      await recordWorkerActivity(db, { workerId, shopId, stepKey: 'printer_connected', action: 'device.connected', detail: detail || deviceId });
    } else if (event === 'test_print_queued') {
      await db.query(
        "UPDATE shop_onboarding_progress SET test_print_status=CASE WHEN test_print_status='passed' THEN 'passed' ELSE 'queued' END, test_print_order_id=$1, test_print_device_id=$2, updated_at=$3 WHERE shop_id=$4",
        [orderId, deviceId, ts, shopId]
      );
      await recordWorkerActivity(db, { workerId, shopId, stepKey: 'test_print', action: 'test_print.queued', detail: orderId });
    } else if (event === 'test_print_passed') {
      await db.query(
        "UPDATE shop_onboarding_progress SET test_print_status='passed', test_print_order_id=COALESCE($1,test_print_order_id), test_print_device_id=COALESCE($2,test_print_device_id), test_print_at=$3, updated_at=$3 WHERE shop_id=$4",
        [orderId, deviceId, ts, shopId]
      );
      await recordWorkerActivity(db, { workerId, shopId, stepKey: 'test_print', action: 'test_print.passed', detail: detail || orderId });
    } else if (event === 'test_print_failed') {
      await db.query(
        "UPDATE shop_onboarding_progress SET test_print_status=CASE WHEN test_print_status='passed' THEN 'passed' ELSE 'failed' END, test_print_order_id=COALESCE($1,test_print_order_id), test_print_at=$2, updated_at=$2 WHERE shop_id=$3",
        [orderId, ts, shopId]
      );
      await recordWorkerActivity(db, { workerId, shopId, stepKey: 'test_print', action: 'test_print.failed', detail: detail || orderId });
    } else if (event === 'shop_approved') {
      await db.query('UPDATE shop_onboarding_progress SET approved_at=$1, approved_by=$2, updated_at=$1 WHERE shop_id=$3', [ts, actorId, shopId]);
      await recordWorkerActivity(db, { workerId, shopId, stepKey: 'approved', action: 'shop.approved', detail: 'Shop activated by admin' });
    }
  } catch (err) {
    console.warn('[FieldWorker] Progress sync warning:', err.message);
  }
}

export function fieldWorkerRoutes(app, { db, key, config, requireRole, audit, finance, collect }) {
  const admin = requireRole('admin');
  const field = requireRole('field_worker');

  function buildPayoutSummary(routeAcc, payoutDest, legacyUpi) {
    const configured = config.route
      ? Boolean(routeAcc?.enabled)
      : Boolean(payoutDest || legacyUpi);
    const last4 = payoutDest?.account_number_last4 || String(payoutDest?.account_number || '').slice(-4);
    return {
      mode: config.paymentMode,
      route: config.route,
      paymentsEnabled: config.payments,
      routeConnected: Boolean(routeAcc?.enabled),
      routeAccountId: routeAcc?.account_id || null,
      payoutConfigured: configured,
      payoutMethod: payoutDest?.method || (legacyUpi ? 'upi' : null),
      payoutSummary: payoutDest
        ? (payoutDest.method === 'upi'
          ? payoutDest.upi_id
          : `${payoutDest.bank_name || 'Bank'} ····${last4}`)
        : (legacyUpi?.upi_id || null)
    };
  }

  async function payoutInfo(shopId) {
    const [routeRows, destRows, legacyRows] = await Promise.all([
      config.paymentMode !== 'disabled'
        ? db.query('SELECT account_id, product_id, enabled, fee_bps, verified_at FROM shop_route_accounts WHERE shop_id=$1 AND mode=$2', [shopId, config.paymentMode])
        : Promise.resolve([]),
      db.query('SELECT method, upi_id, account_holder, bank_name, account_number, account_number_last4, ifsc, updated_at FROM shop_payout_destinations WHERE shop_id=$1', [shopId]),
      db.query("SELECT upi_id, payee FROM shop_payments WHERE shop_id=$1 AND COALESCE(upi_id,'')<>''", [shopId])
    ]);
    return buildPayoutSummary(routeRows[0], destRows[0], legacyRows[0]);
  }

  async function loadShopBundlesBatch(shopIds) {
    const uniqueIds = [...new Set((shopIds || []).filter(Boolean))];
    const bundles = new Map();
    if (!uniqueIds.length) return bundles;

    const placeholders = uniqueIds.map((_, idx) => `$${idx + 1}`).join(',');
    const routeSql = config.paymentMode !== 'disabled'
      ? `SELECT shop_id, account_id, product_id, enabled, fee_bps, verified_at FROM shop_route_accounts WHERE shop_id IN (${placeholders}) AND mode=$${uniqueIds.length + 1}`
      : null;

    const [shopRows, progressRows, connectorRows, deviceRows, assignmentRows, routeRows, destRows, legacyRows] = await Promise.all([
      db.query(`SELECT s.*, u.email AS owner_email FROM shops s JOIN users u ON u.id=s.owner_id WHERE s.id IN (${placeholders})`, uniqueIds),
      db.query(`SELECT * FROM shop_onboarding_progress WHERE shop_id IN (${placeholders})`, uniqueIds),
      db.query(`SELECT id, shop_id, machine_name, version, status, last_heartbeat, last_scan, created FROM connectors WHERE shop_id IN (${placeholders}) ORDER BY created DESC`, uniqueIds),
      db.query(`SELECT id, shop_id, name, active, heartbeat, color, duplex, paused, paused_note, cap_source, health, health_detail, health_checked, health_source, det_color, det_duplex, det_at, connector_id, is_default, queue_jobs FROM devices WHERE shop_id IN (${placeholders})`, uniqueIds),
      db.query(`SELECT * FROM field_worker_shops WHERE shop_id IN (${placeholders})`, uniqueIds),
      routeSql ? db.query(routeSql, [...uniqueIds, config.paymentMode]) : Promise.resolve([]),
      db.query(`SELECT shop_id, method, upi_id, account_holder, bank_name, account_number, account_number_last4, ifsc, updated_at FROM shop_payout_destinations WHERE shop_id IN (${placeholders})`, uniqueIds),
      db.query(`SELECT shop_id, upi_id, payee FROM shop_payments WHERE shop_id IN (${placeholders}) AND COALESCE(upi_id,'')<>''`, uniqueIds)
    ]);

    const groupBy = rows => {
      const map = new Map();
      for (const row of rows) {
        if (!map.has(row.shop_id)) map.set(row.shop_id, []);
        map.get(row.shop_id).push(row);
      }
      return map;
    };
    const indexOne = (rows, key = 'shop_id') => new Map(rows.map(row => [row[key], row]));

    const progressByShop = indexOne(progressRows);
    const connectorsByShop = groupBy(connectorRows);
    const devicesByShop = groupBy(deviceRows);
    const assignmentByShop = indexOne(assignmentRows);
    const routeByShop = indexOne(routeRows);
    const destByShop = indexOne(destRows);
    const legacyByShop = indexOne(legacyRows);

    for (const shop of shopRows) {
      const progress = progressByShop.get(shop.id) || null;
      const connectors = connectorsByShop.get(shop.id) || [];
      const devices = devicesByShop.get(shop.id) || [];
      const payout = buildPayoutSummary(routeByShop.get(shop.id), destByShop.get(shop.id), legacyByShop.get(shop.id));
      const checklist = computeShopChecklist({ shop, progress, connectors, devices, payoutConfigured: payout.payoutConfigured });
      bundles.set(shop.id, {
        shop,
        progress,
        connectors,
        devices,
        payout,
        assignment: assignmentByShop.get(shop.id) || null,
        checklist
      });
    }
    return bundles;
  }

  async function loadShopBundle(shopId) {
    const map = await loadShopBundlesBatch([shopId]);
    return map.get(shopId) || null;
  }

  async function requireAssignedShop(req) {
    const shopId = String(req.params.shopId || req.headers['x-shop-id'] || '').trim();
    if (!shopId) throw fail(400, 'Shop identifier is required.');
    const [link] = await db.query("SELECT * FROM field_worker_shops WHERE shop_id=$1 AND worker_id=$2 AND status='active'", [shopId, req.user.id]);
    if (!link) throw fail(403, 'You are not assigned to maintain this shop.');
    const bundle = await loadShopBundle(shopId);
    if (!bundle) throw fail(404, 'Shop not found.');
    return bundle;
  }

  // ---- Admin: Manage Field Workers & Track Progress ------------------------------------------
  app.get('/api/admin/field-workers', admin, async (req, res) => {
    const workers = await db.query(
      `SELECT u.id, u.email, u.status, p.full_name, p.phone, p.region, p.created, p.updated_at
       FROM users u
       LEFT JOIN field_worker_profiles p ON p.user_id=u.id
       WHERE u.role='field_worker'
       ORDER BY COALESCE(p.full_name, u.email) ASC`
    );
    const assignments = await db.query(
      "SELECT a.worker_id, a.shop_id FROM field_worker_shops a WHERE a.status='active'"
    );
    const shopIds = [...new Set(assignments.map(a => a.shop_id))];
    const bundles = await loadShopBundlesBatch(shopIds);
    const lastActivities = await db.query(
      'SELECT worker_id, MAX(created) AS last_at, COUNT(*) AS total_events FROM field_worker_activity GROUP BY worker_id'
    );
    const actByWorker = new Map(lastActivities.map(r => [r.worker_id, r]));

    const result = workers.map(w => {
      const wShops = assignments.filter(a => a.worker_id === w.id).map(a => bundles.get(a.shop_id)).filter(Boolean);
      const assignedCount = wShops.length;
      const activeCount = wShops.filter(b => b.shop.status === 'active').length;
      const pendingCount = wShops.filter(b => b.shop.status === 'pending').length;
      const submittedCount = wShops.filter(b => b.checklist.submittedAt && b.shop.status === 'pending').length;
      const readyForApprovalCount = wShops.filter(b => b.checklist.readyForApproval).length;
      const connectorsPaired = wShops.filter(b => b.checklist.connectorCount > 0).length;
      const connectorsOnline = wShops.filter(b => b.checklist.connectorOnline).length;
      const printersConnected = wShops.reduce((acc, b) => acc + b.checklist.printerCount, 0);
      const testPrintsPassed = wShops.filter(b => b.checklist.testPrintStatus === 'passed').length;
      const razorpayTestsPassed = wShops.filter(b => b.checklist.razorpayTestStatus === 'passed').length;
      const avgCompletionPct = assignedCount
        ? Math.round(wShops.reduce((acc, b) => acc + b.checklist.percent, 0) / assignedCount)
        : 0;
      const act = actByWorker.get(w.id);
      return {
        id: w.id,
        email: w.email,
        status: w.status || 'active',
        fullName: w.full_name || w.email,
        phone: w.phone || '',
        region: w.region || '',
        created: w.created,
        metrics: {
          assignedShops: assignedCount,
          activeShops: activeCount,
          pendingShops: pendingCount,
          submittedForApproval: submittedCount,
          readyForApproval: readyForApprovalCount,
          connectorsPaired,
          connectorsOnline,
          printersConnected,
          testPrintsPassed,
          razorpayTestsPassed,
          avgCompletionPct,
          activityEvents: Number(act?.total_events || 0),
          lastActivityAt: act?.last_at || null
        }
      };
    });
    res.json(result);
  });

  app.post('/api/admin/field-workers', admin, async (req, res) => {
    const fullName = text(req.body.fullName, 2, 100, 'Full name');
    const addr = cleanEmail(req.body.email, 'email');
    const phone = String(req.body.phone ?? '').trim().slice(0, 30);
    const region = String(req.body.region ?? '').trim().slice(0, 100);
    const password = String(req.body.password ?? '');
    if (password.length < 12 || password.length > 128) {
      throw fail(400, 'Use a password of 12–128 characters.');
    }
    const id = randomUUID();
    const ts = now();
    const hashed = await hashPassword(password);
    try {
      await db.transaction(async tx => {
        await tx.query("INSERT INTO users (id,email,password,role,status) VALUES ($1,$2,$3,'field_worker','active')", [id, addr, hashed]);
        await tx.query(
          'INSERT INTO field_worker_profiles (user_id,full_name,phone,region,created_by,created,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)',
          [id, fullName, phone, region, req.user.id, ts]
        );
        await audit(tx, req.user.id, 'field_worker.created', id);
        await auditV2(tx, { actorType: 'user', actorId: req.user.id, action: 'field_worker.created', targetType: 'user', targetId: id, data: { email: addr, region } });
      });
    } catch (error) {
      if (String(error.message).toLowerCase().includes('unique')) {
        throw fail(409, 'An account with this email already exists.');
      }
      throw error;
    }
    res.status(201).json({ id, email: addr, fullName, phone, region, status: 'active', created: ts });
  });

  app.patch('/api/admin/field-workers/:id', admin, async (req, res) => {
    const [worker] = await db.query("SELECT id, email, status FROM users WHERE id=$1 AND role='field_worker'", [req.params.id]);
    if (!worker) throw fail(404, 'Field worker not found.');
    const ts = now();
    await db.transaction(async tx => {
      if (req.body.status !== undefined) {
        if (!['active', 'suspended'].includes(req.body.status)) throw fail(400, 'Status must be active or suspended.');
        await tx.query('UPDATE users SET status=$1 WHERE id=$2', [req.body.status, worker.id]);
        if (req.body.status === 'suspended') {
          await tx.query('DELETE FROM sessions WHERE user_id=$1', [worker.id]);
        }
        await audit(tx, req.user.id, `field_worker.${req.body.status}`, worker.id);
      }
      const updates = [];
      const params = [];
      if (req.body.fullName !== undefined) updates.push(`full_name=$${params.push(text(req.body.fullName, 2, 100, 'Full name'))}`);
      if (req.body.phone !== undefined) updates.push(`phone=$${params.push(String(req.body.phone ?? '').trim().slice(0, 30))}`);
      if (req.body.region !== undefined) updates.push(`region=$${params.push(String(req.body.region ?? '').trim().slice(0, 100))}`);
      if (updates.length) {
        updates.push(`updated_at=$${params.push(ts)}`);
        params.push(worker.id);
        await tx.query(`UPDATE field_worker_profiles SET ${updates.join(', ')} WHERE user_id=$${params.length}`, params);
      }
    });
    res.json({ ok: true });
  });

  app.get('/api/admin/field-workers/:id', admin, async (req, res) => {
    const [worker] = await db.query(
      `SELECT u.id, u.email, u.status, p.full_name, p.phone, p.region, p.created, p.updated_at
       FROM users u LEFT JOIN field_worker_profiles p ON p.user_id=u.id
       WHERE u.id=$1 AND u.role='field_worker'`,
      [req.params.id]
    );
    if (!worker) throw fail(404, 'Field worker not found.');
    const assignments = await db.query("SELECT shop_id, notes, assigned_at FROM field_worker_shops WHERE worker_id=$1 AND status='active' ORDER BY assigned_at DESC", [worker.id]);
    const bundleMap = await loadShopBundlesBatch(assignments.map(a => a.shop_id));
    const shops = assignments.map(a => bundleMap.get(a.shop_id)).filter(Boolean).map(formatFieldShop);
    const activity = await db.query(
      `SELECT a.id, a.shop_id, s.name AS shop_name, a.step_key, a.action, a.detail, a.created
       FROM field_worker_activity a LEFT JOIN shops s ON s.id=a.shop_id
       WHERE a.worker_id=$1 ORDER BY a.created DESC LIMIT 100`,
      [worker.id]
    );
    res.json({
      worker: {
        id: worker.id,
        email: worker.email,
        status: worker.status || 'active',
        fullName: worker.full_name || worker.email,
        phone: worker.phone || '',
        region: worker.region || '',
        created: worker.created
      },
      shops,
      activity
    });
  });

  app.post('/api/admin/shops/:id/assign-worker', admin, async (req, res) => {
    const [shop] = await db.query('SELECT id, name FROM shops WHERE id=$1', [req.params.id]);
    if (!shop) throw fail(404, 'Shop not found.');
    const workerId = req.body.workerId ? String(req.body.workerId).trim() : null;
    const notes = String(req.body.notes ?? '').trim().slice(0, 300);
    const ts = now();
    if (!workerId) {
      await db.transaction(async tx => {
        await tx.query('DELETE FROM field_worker_shops WHERE shop_id=$1', [shop.id]);
        await audit(tx, req.user.id, 'shop.worker_unassigned', shop.id);
      });
      return res.json({ ok: true, assigned: false });
    }
    const [worker] = await db.query("SELECT id FROM users WHERE id=$1 AND role='field_worker'", [workerId]);
    if (!worker) throw fail(404, 'Field worker not found.');
    await db.transaction(async tx => {
      await tx.query(
        `INSERT INTO field_worker_shops (shop_id, worker_id, assigned_by, status, notes, assigned_at, updated_at)
         VALUES ($1,$2,$3,'active',$4,$5,$5)
         ON CONFLICT(shop_id) DO UPDATE SET worker_id=excluded.worker_id, assigned_by=excluded.assigned_by, status='active', notes=excluded.notes, updated_at=excluded.updated_at`,
        [shop.id, workerId, req.user.id, notes, ts]
      );
      await ensureOnboardingRow(tx, shop.id, workerId);
      await tx.query('UPDATE shop_onboarding_progress SET worker_id=$1, updated_at=$2 WHERE shop_id=$3', [workerId, ts, shop.id]);
      await recordWorkerActivity(tx, { workerId, shopId: shop.id, stepKey: 'assigned', action: 'shop.assigned', detail: notes || `Assigned to ${shop.name}` });
      await audit(tx, req.user.id, 'shop.worker_assigned', `${shop.id}:${workerId}`);
    });
    res.json({ ok: true, assigned: true, workerId });
  });

  function formatFieldShop(b) {
    return {
      id: b.shop.id,
      name: b.shop.name,
      slug: b.shop.slug,
      location: b.shop.location,
      status: b.shop.status,
      bw: b.shop.bw,
      color: b.shop.color,
      ownerEmail: b.shop.owner_email,
      notes: b.assignment?.notes || '',
      assignedAt: b.assignment?.assigned_at || b.shop.created,
      checklist: b.checklist,
      payout: b.payout
    };
  }

  // ---- Field Worker: Onboard & Maintain Assigned Shops ---------------------------------------
  app.get('/api/field/shops', field, async (req, res) => {
    const rows = await db.query(
      "SELECT shop_id, notes, assigned_at FROM field_worker_shops WHERE worker_id=$1 AND status='active' ORDER BY assigned_at DESC",
      [req.user.id]
    );
    const bundleMap = await loadShopBundlesBatch(rows.map(r => r.shop_id));
    const bundles = rows.map(r => bundleMap.get(r.shop_id)).filter(Boolean);
    res.json({
      paymentMode: config.paymentMode,
      route: config.route,
      shops: bundles.map(formatFieldShop)
    });
  });

  app.post('/api/field/shops', field, async (req, res) => {
    const shopName = text(req.body.shopName, 2, 100, 'Shop name');
    const location = text(req.body.location, 2, 200, 'Shop location');
    const ownerEmail = cleanEmail(req.body.ownerEmail, 'shop owner email');
    const ownerPassword = String(req.body.ownerPassword ?? '');
    if (ownerPassword.length < 12 || ownerPassword.length > 128) {
      throw fail(400, 'Owner password must be 12–128 characters.');
    }
    const bw = req.body.bw !== undefined ? Number(req.body.bw) : 200;
    const color = req.body.color !== undefined ? Number(req.body.color) : 1000;
    if (!Number.isInteger(bw) || bw < 1 || bw > 100000 || !Number.isInteger(color) || color < 1 || color > 100000) {
      throw fail(400, 'Prices must be ₹0.01–₹1,000 per side.');
    }
    const notes = String(req.body.notes ?? '').trim().slice(0, 300);

    const ownerId = randomUUID();
    const shopId = randomUUID();
    const slug = `${slugify(shopName)}-${shopId.slice(0, 8)}`;
    const ts = now();
    const hashed = await hashPassword(ownerPassword);

    try {
      await db.transaction(async tx => {
        await tx.query("INSERT INTO users (id,email,password,role,status) VALUES ($1,$2,$3,'owner','active')", [ownerId, ownerEmail, hashed]);
        await tx.query(
          "INSERT INTO shops (id,owner_id,slug,name,location,status,bw,color,version) VALUES ($1,$2,$3,$4,$5,'pending',$6,$7,1)",
          [shopId, ownerId, slug, shopName, location, bw, color]
        );
        await createBusinessOrg(tx, { id: shopId, owner_id: ownerId, slug, name: shopName, status: 'pending' });
        await tx.query(
          'INSERT INTO field_worker_shops (shop_id,worker_id,assigned_by,status,notes,assigned_at,updated_at) VALUES ($1,$2,$3,\'active\',$4,$5,$5)',
          [shopId, req.user.id, req.user.id, notes, ts]
        );
        await tx.query(
          'INSERT INTO shop_onboarding_progress (shop_id,worker_id,pricing_configured_at,updated_at) VALUES ($1,$2,$3,$4)',
          [shopId, req.user.id, (req.body.bw !== undefined || req.body.color !== undefined) ? ts : null, ts]
        );
        await recordWorkerActivity(tx, {
          workerId: req.user.id,
          shopId,
          stepKey: 'shop_created',
          action: 'shop.onboarded',
          detail: `${shopName} (${ownerEmail})`
        });
        await audit(tx, req.user.id, 'field.shop_created', shopId);
      });
    } catch (error) {
      if (String(error.message).toLowerCase().includes('unique')) {
        throw fail(409, 'This shop owner email is already registered.');
      }
      throw error;
    }

    const bundle = await loadShopBundle(shopId);
    res.status(201).json({
      id: shopId,
      name: shopName,
      slug,
      location,
      status: 'pending',
      ownerEmail,
      checklist: bundle.checklist
    });
  });

  app.get('/api/field/shops/:shopId', field, async (req, res) => {
    const bundle = await requireAssignedShop(req);
    const activity = await db.query(
      'SELECT id, step_key, action, detail, created FROM field_worker_activity WHERE shop_id=$1 ORDER BY created DESC LIMIT 40',
      [bundle.shop.id]
    );
    const orders = await db.query(
      'SELECT id, status, payment, method, amount, pages, file_name, created FROM orders WHERE shop_id=$1 ORDER BY created DESC LIMIT 20',
      [bundle.shop.id]
    );
    res.json({
      shop: {
        id: bundle.shop.id,
        name: bundle.shop.name,
        slug: bundle.shop.slug,
        location: bundle.shop.location,
        status: bundle.shop.status,
        bw: bundle.shop.bw,
        color: bundle.shop.color,
        ownerEmail: bundle.shop.owner_email
      },
      checklist: bundle.checklist,
      payout: bundle.payout,
      connectors: bundle.connectors,
      devices: bundle.devices.map(d => ({
        id: d.id,
        name: d.name,
        active: Boolean(d.active),
        color: Boolean(d.color),
        duplex: Boolean(d.duplex),
        is_paused: Number(d.paused) ? 1 : 0,
        heartbeat: d.heartbeat,
        health: evaluateDevice(d),
        abilities: describeAbilities(d)
      })),
      orders,
      activity
    });
  });

  app.post('/api/field/shops/:shopId/confirm-basics', field, async (req, res) => {
    const bundle = await requireAssignedShop(req);
    const ts = now();
    await db.transaction(async tx => {
      await ensureOnboardingRow(tx, bundle.shop.id, req.user.id);
      await tx.query('UPDATE shop_onboarding_progress SET pricing_configured_at=COALESCE(pricing_configured_at,$1), updated_at=$1 WHERE shop_id=$2', [ts, bundle.shop.id]);
      await recordWorkerActivity(tx, { workerId: req.user.id, shopId: bundle.shop.id, stepKey: 'pricing_qr', action: 'shop.basics_confirmed', detail: 'Pricing & QR verified' });
    });
    res.json({ ok: true });
  });

  app.post('/api/field/shops/:shopId/test-print/verify', field, async (req, res) => {
    const bundle = await requireAssignedShop(req);
    const passed = req.body.passed !== false;
    const orderId = req.body.orderId ? String(req.body.orderId).trim() : bundle.progress?.test_print_order_id || null;
    const deviceId = req.body.deviceId ? String(req.body.deviceId).trim() : bundle.progress?.test_print_device_id || null;
    const notes = String(req.body.notes ?? '').trim().slice(0, 200);
    const ts = now();
    await db.transaction(async tx => {
      await ensureOnboardingRow(tx, bundle.shop.id, req.user.id);
      await tx.query(
        'UPDATE shop_onboarding_progress SET test_print_status=$1, test_print_order_id=COALESCE($2,test_print_order_id), test_print_device_id=COALESCE($3,test_print_device_id), test_print_at=$4, updated_at=$4 WHERE shop_id=$5',
        [passed ? 'passed' : 'failed', orderId, deviceId, ts, bundle.shop.id]
      );
      await recordWorkerActivity(tx, {
        workerId: req.user.id,
        shopId: bundle.shop.id,
        stepKey: 'test_print',
        action: passed ? 'test_print.verified_passed' : 'test_print.verified_failed',
        detail: notes || orderId || 'Diagnostic test print checked'
      });
      await audit(tx, req.user.id, passed ? 'field.test_print_passed' : 'field.test_print_failed', bundle.shop.id);
    });
    const updated = await loadShopBundle(bundle.shop.id);
    res.json({ ok: true, checklist: updated.checklist });
  });

  app.get('/api/field/shops/:shopId/razorpay-readiness', field, async (req, res) => {
    const bundle = await requireAssignedShop(req);
    res.json({
      ...bundle.payout,
      testStatus: bundle.checklist.razorpayTestStatus,
      paymentId: bundle.checklist.razorpayPaymentId,
      testedAt: bundle.progress?.razorpay_tested_at || null
    });
  });

  app.post('/api/field/shops/:shopId/payout-check', field, async (req, res) => {
    const bundle = await requireAssignedShop(req);
    const ready = Boolean(req.body.ready ?? bundle.payout.payoutConfigured);
    const ts = now();
    await db.transaction(async tx => {
      await ensureOnboardingRow(tx, bundle.shop.id, req.user.id);
      await tx.query('UPDATE shop_onboarding_progress SET payout_ready=$1, payout_checked_at=$2, updated_at=$2 WHERE shop_id=$3', [ready ? 1 : 0, ts, bundle.shop.id]);
      await recordWorkerActivity(tx, {
        workerId: req.user.id,
        shopId: bundle.shop.id,
        stepKey: 'razorpay_test',
        action: 'razorpay.payout_checked',
        detail: ready ? `Payout configured (${bundle.payout.payoutMethod || 'route'})` : 'Payout destination not configured yet'
      });
    });
    const updated = await loadShopBundle(bundle.shop.id);
    res.json({ ok: true, payoutReady: ready, checklist: updated.checklist });
  });

  app.post('/api/field/shops/:shopId/razorpay-test', field, async (req, res) => {
    const bundle = await requireAssignedShop(req);
    const keyId = process.env.RAZORPAY_KEY_ID, secret = process.env.RAZORPAY_KEY_SECRET;
    if (!config.payments || !keyId || !secret) {
      throw fail(503, 'Razorpay is not configured on the server (set RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, and RAZORPAY_WEBHOOK_SECRET if required).');
    }
    if (config.paymentMode === 'live' && req.body.confirmLiveCharge !== true) {
      throw fail(409, 'Server is in Razorpay LIVE mode. Confirm live ₹1 test charge before proceeding.');
    }

    const testBytes = await generateTestPage(bundle.shop.name, 'Razorpay Setup Verification', {
      summary: `INR 1 ${config.paymentMode.toUpperCase()} checkout verification`,
      mode: 'black & white'
    });
    const docId = randomUUID(), orderId = randomUUID(), receiptToken = token();
    const sealed = encrypt(testBytes, key);
    const amount = 100; // ₹1.00 in paise
    const options = {
      color: 'bw',
      duplex: false,
      copies: 1,
      layout: 'single',
      range: '',
      file_name: 'SmartPrint_Razorpay_Setup_Test.pdf',
      is_onboarding_test: true
    };
    const ts = now();

    await db.transaction(async tx => {
      await saveShopDocument(tx, { id: docId, shopId: bundle.shop.id, sealed, expires: new Date(Date.now() + 86400000).toISOString() });
      await tx.query(
        "INSERT INTO orders (id,shop_id,document_id,token,options,pages,sides,sheets,amount,method,payment,status,created,file_name) VALUES ($1,$2,$3,$4,$5,1,1,1,$6,'online','pending','awaiting_payment',$7,$8)",
        [orderId, bundle.shop.id, docId, digest(receiptToken), JSON.stringify(options), amount, ts, 'SmartPrint_Razorpay_Setup_Test.pdf']
      );
      await tx.query(
        'INSERT INTO order_history (id,order_id,from_status,to_status,actor,action,detail,created) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [randomUUID(), orderId, 'created', 'awaiting_payment', req.user.id, 'field.razorpay_test_created', config.paymentMode, ts]
      );
    });

    const routeLinked = config.route && bundle.payout.routeConnected;
    const transfers = routeLinked
      ? await finance.claimCheckout({ id: orderId, shop_id: bundle.shop.id, amount }, `creating:${randomUUID()}`)
      : null;

    const response = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${keyId}:${secret}`).toString('base64')}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ amount, currency: 'INR', receipt: orderId, ...(transfers ? { transfers } : {}) }),
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) {
      await db.query("UPDATE orders SET status='failed' WHERE id=$1", [orderId]).catch(() => {});
      throw fail(502, 'Razorpay could not create the ₹1 test order. Check Razorpay API keys.');
    }
    const provider = await response.json();
    if (typeof provider.id !== 'string' || !/^order_[a-zA-Z0-9_]+$/.test(provider.id) || provider.amount !== amount || provider.currency !== 'INR') {
      throw fail(502, 'Razorpay returned an unexpected test order response.');
    }

    await db.transaction(async tx => {
      await tx.query('UPDATE orders SET provider_order=$1 WHERE id=$2', [provider.id, orderId]);
      await ensureOnboardingRow(tx, bundle.shop.id, req.user.id);
      await tx.query(
        "UPDATE shop_onboarding_progress SET razorpay_test_status=CASE WHEN razorpay_test_status='passed' THEN 'passed' ELSE 'created' END, razorpay_test_order_id=$1, razorpay_mode=$2, updated_at=$3 WHERE shop_id=$4",
        [provider.id, config.paymentMode, ts, bundle.shop.id]
      );
      await recordWorkerActivity(tx, {
        workerId: req.user.id,
        shopId: bundle.shop.id,
        stepKey: 'razorpay_test',
        action: 'razorpay.test_order_created',
        detail: `${provider.id} (${config.paymentMode})`
      });
    });

    res.json({
      key: keyId,
      order_id: provider.id,
      amount,
      currency: 'INR',
      internalOrderId: orderId,
      receiptToken,
      mode: config.paymentMode,
      routeTested: Boolean(transfers)
    });
  });

  app.post('/api/field/shops/:shopId/razorpay-test/verify', field, async (req, res) => {
    const bundle = await requireAssignedShop(req);
    const { internalOrderId, razorpay_payment_id, razorpay_order_id, razorpay_signature, printReceipt } = req.body;
    if (typeof internalOrderId !== 'string' ||
        typeof razorpay_payment_id !== 'string' || !/^pay_[a-zA-Z0-9_]+$/.test(razorpay_payment_id) ||
        typeof razorpay_order_id !== 'string' || !razorpay_order_id.startsWith('order_') ||
        typeof razorpay_signature !== 'string' || !/^[a-f0-9]{64}$/.test(razorpay_signature)) {
      throw fail(400, 'Invalid Razorpay test payment verification payload.');
    }

    const [order] = await db.query('SELECT * FROM orders WHERE id=$1 AND shop_id=$2', [internalOrderId, bundle.shop.id]);
    if (!order) throw fail(404, 'Test order not found.');
    if (order.provider_order !== razorpay_order_id) throw fail(400, 'Razorpay order identifier mismatch.');

    const keyId = process.env.RAZORPAY_KEY_ID, secret = process.env.RAZORPAY_KEY_SECRET;
    if (!config.payments || !keyId || !secret) throw fail(503, 'Online payment verification unavailable.');

    const expected = createHmac('sha256', secret).update(`${order.provider_order}|${razorpay_payment_id}`).digest();
    if (!timingSafeEqual(Buffer.from(razorpay_signature, 'hex'), expected)) {
      throw fail(400, 'Invalid payment signature verification.');
    }

    let payment;
    try {
      const response = await fetch(`https://api.razorpay.com/v1/payments/${razorpay_payment_id}`, {
        headers: { Authorization: `Basic ${Buffer.from(`${keyId}:${secret}`).toString('base64')}` },
        signal: AbortSignal.timeout(10000)
      });
      if (response.ok) payment = await response.json();
    } catch {
      throw fail(503, 'Razorpay could not confirm the test payment. Check again shortly.');
    }
    if (!payment || payment.id !== razorpay_payment_id || payment.order_id !== order.provider_order ||
        payment.amount !== order.amount || payment.currency !== 'INR') {
      throw fail(409, 'Payment does not match the ₹1 test order.');
    }
    if (payment.status === 'authorized') return res.status(202).json({ verified: false, status: 'awaiting_capture' });
    if (payment.status !== 'captured') throw fail(409, 'Razorpay has not captured this test payment.');

    const ts = now();
    const deletedKeys = [];
    await db.transaction(async tx => {
      const inserted = await tx.query('INSERT INTO payment_events (id,created) VALUES ($1,$2) ON CONFLICT(id) DO NOTHING RETURNING id', [razorpay_payment_id, ts]);
      if (inserted.length && order.payment === 'pending') {
        await collect(tx, order, razorpay_payment_id, payment.amount_refunded > 0);
      }
      if (!printReceipt) {
        await tx.query("UPDATE orders SET status='completed', deleted_at=$1 WHERE id=$2", [ts, order.id]);
        await deleteShopDocument(tx, order.document_id, { deferDeleteKeys: deletedKeys });
      }
      await ensureOnboardingRow(tx, bundle.shop.id, req.user.id);
      await tx.query(
        "UPDATE shop_onboarding_progress SET razorpay_test_status='passed', razorpay_test_order_id=$1, razorpay_payment_id=$2, razorpay_mode=$3, razorpay_tested_at=$4, payout_ready=CASE WHEN $5=1 THEN 1 ELSE payout_ready END, updated_at=$4 WHERE shop_id=$6",
        [razorpay_order_id, razorpay_payment_id, config.paymentMode, ts, bundle.payout.payoutConfigured ? 1 : 0, bundle.shop.id]
      );
      await recordWorkerActivity(tx, {
        workerId: req.user.id,
        shopId: bundle.shop.id,
        stepKey: 'razorpay_test',
        action: 'razorpay.test_passed',
        detail: `${razorpay_payment_id} (${config.paymentMode})`
      });
      await audit(tx, req.user.id, 'field.razorpay_test_passed', bundle.shop.id);
    });
    deleteExternalObjectKeys(deletedKeys).catch(() => {});

    const updated = await loadShopBundle(bundle.shop.id);
    res.json({ verified: true, paymentId: razorpay_payment_id, checklist: updated.checklist });
  });

  app.post('/api/field/shops/:shopId/submit', field, async (req, res) => {
    const bundle = await requireAssignedShop(req);
    const ts = now();
    const note = String(req.body.note ?? '').trim().slice(0, 300);
    await db.transaction(async tx => {
      await ensureOnboardingRow(tx, bundle.shop.id, req.user.id);
      await tx.query('UPDATE shop_onboarding_progress SET submitted_at=$1, updated_at=$1 WHERE shop_id=$2', [ts, bundle.shop.id]);
      if (note) await tx.query('UPDATE field_worker_shops SET notes=$1, updated_at=$2 WHERE shop_id=$3', [note, ts, bundle.shop.id]);
      await recordWorkerActivity(tx, {
        workerId: req.user.id,
        shopId: bundle.shop.id,
        stepKey: 'submitted',
        action: 'shop.submitted_for_approval',
        detail: `${bundle.checklist.completedSteps}/${bundle.checklist.totalSteps} steps complete${note ? ` · ${note}` : ''}`
      });
      await audit(tx, req.user.id, 'field.shop_submitted', bundle.shop.id);
    });
    const updated = await loadShopBundle(bundle.shop.id);
    res.json({ ok: true, checklist: updated.checklist });
  });
}
