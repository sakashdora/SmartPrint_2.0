// Which printer may take a job, and why a paid job is still waiting.
//
// Claiming itself is decided by one conditional UPDATE in devices.js. This module only answers questions
// about it: can a printer be chosen for a job, who should go first, and what is a waiting job waiting for.
import { evaluateDevice, printerSupports, stationReadiness } from './printer-health.js';
import { createNotification } from './notifications.js';

const fail = (status, message, code) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });

// How long other printers leave an untargeted job to the owner's default printer.
export const DEFAULT_HEAD_START_MS = 15000;
// A job is reported to the owner only when it has waited this long with no printer able to take it.
export const WAITING_ALERT_MS = 2 * 60000;
export const TEST_PAGE_NAME = 'SmartPrint_Diagnostic_Test.pdf';

export const deviceLabel = device => device?.display_name || device?.name || 'the printer';

export function parseOptions(order) {
  try { return typeof order.options === 'string' ? JSON.parse(order.options) : (order.options || {}); } catch { return {}; }
}

const needsText = options => [options.color === 'color' && 'colour', options.duplex && 'two-sided'].filter(Boolean).join(' and ');

// Why a queued, paid job cannot be taken by any printer right now, or null when one can (or when the shop
// has no printers and prints by hand). `devices` are raw rows, including disconnected ones.
export function waitingReason(order, devices, nowMs = Date.now()) {
  if (order.status !== 'queued' || order.payment !== 'paid') return null;
  const options = parseOptions(order);
  if (order.target_device_id) {
    const target = devices.find(d => d.id === order.target_device_id);
    if (!target || !Number(target.active)) return { code: 'target_disconnected', message: `${target ? deviceLabel(target) : 'The chosen printer'} is no longer connected.` };
    if (!printerSupports(target, options)) return { code: 'incompatible', message: `${deviceLabel(target)} does not support ${needsText(options)} printing.` };
    const health = evaluateDevice(target, nowMs);
    return health.claimable ? null : { code: 'target_unavailable', message: `Waiting for ${deviceLabel(target)}: ${health.label}.` };
  }
  const active = devices.filter(d => Number(d.active));
  if (!active.length) return null;
  const capable = active.filter(d => printerSupports(d, options));
  if (!capable.length) return { code: 'incompatible', message: `No connected printer supports ${needsText(options)} printing.` };
  const states = capable.map(d => ({ device: d, health: evaluateDevice(d, nowMs) }));
  if (states.some(s => s.health.claimable)) return null;
  // Name the printer that is closest to working: its connector is running, so the fault is at the printer.
  const nearest = states.find(s => s.health.connector_online) ?? states[0];
  return { code: 'no_ready_printer', message: `No ready printer. ${deviceLabel(nearest.device)}: ${nearest.health.label}.` };
}

// Loads and checks a printer the owner picked for a job. Throws a readable refusal.
export async function requirePrinterFor(q, shopId, deviceId, options, { mustBeReady = true } = {}) {
  const [device] = await q.query('SELECT * FROM devices WHERE id=$1 AND shop_id=$2 AND active=1', [String(deviceId), shopId]);
  if (!device) throw fail(404, 'That printer is not connected to this shop.', 'printer.not_found');
  if (!printerSupports(device, options)) throw fail(409, `${deviceLabel(device)} does not support ${needsText(options)} printing. Choose another printer.`, 'printer.incompatible');
  const health = evaluateDevice(device);
  if (mustBeReady && !health.claimable) throw fail(409, `${deviceLabel(device)} is not ready: ${health.label}.`, 'printer.not_ready');
  return device;
}

// The owner's default printer goes first for jobs that are not aimed at a printer. Returns the default
// printer another printer should leave work to, or null. Several defaults (one per computer, from older
// versions) count as none for each other.
export async function preferredPrinter(tx, device) {
  if (Number(device.is_default)) return null;
  const rows = await tx.query('SELECT * FROM devices WHERE shop_id=$1 AND active=1 AND is_default=1 AND id<>$2', [device.shop_id, device.id]);
  for (const row of rows) {
    if (!evaluateDevice(row).claimable) continue;
    const [busy] = await tx.query("SELECT order_id FROM print_leases WHERE device_id=$1 AND state IN ('claimed','submitted') AND expires>$2 LIMIT 1", [row.id, new Date().toISOString()]);
    if (!busy) return row;
  }
  return null;
}

// Time left (ms) before `device` may take this job, 0 when it may take it now.
export async function headStartLeft(tx, order, options, preferred, nowMs = Date.now()) {
  if (!preferred || order.target_device_id || !printerSupports(preferred, options)) return 0;
  // A counter payment can be collected long after the order was placed, so count from when it was queued.
  const [entry] = await tx.query("SELECT created FROM order_history WHERE order_id=$1 AND to_status='queued' ORDER BY created DESC LIMIT 1", [order.id]);
  const queuedMs = Date.parse(entry?.created ?? order.created);
  return Number.isFinite(queuedMs) ? Math.max(0, DEFAULT_HEAD_START_MS - (nowMs - queuedMs)) : 0;
}

// Tells each owner once about a paid job that no printer can take. The notification row is the memory, so a
// server restart does not send it again.
export async function alertWaitingJobs(db, nowMs = Date.now()) {
  const waiting = await db.query(
    `SELECT o.id, o.shop_id, o.status, o.payment, o.options, o.target_device_id, o.file_name FROM orders o
     WHERE o.status='queued' AND o.payment='paid' AND o.created<$1
       AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.order_id=o.id AND n.event_type IN ('print.waiting_for_printer','print.no_compatible_printer'))
     ORDER BY o.created ASC LIMIT 200`,
    [new Date(nowMs - WAITING_ALERT_MS).toISOString()]
  );
  const shops = new Map();
  let sent = 0;
  for (const order of waiting) {
    const options = parseOptions(order);
    if ((options.file_name || order.file_name) === TEST_PAGE_NAME) continue;
    if (!shops.has(order.shop_id)) {
      const [devices, station] = await Promise.all([
        db.query('SELECT * FROM devices WHERE shop_id=$1', [order.shop_id]),
        stationReadiness(db, order.shop_id, nowMs)
      ]);
      shops.set(order.shop_id, { devices, station });
    }
    const { devices, station } = shops.get(order.shop_id);
    if (station.ready && !order.target_device_id) continue; // the browser or email station takes it
    const reason = waitingReason(order, devices, nowMs);
    if (!reason) continue;
    await createNotification(db, {
      shopId: order.shop_id,
      orderId: order.id,
      eventType: 'print.waiting_for_printer',
      title: 'A paid job is waiting for a printer',
      body: `Order #${order.id.slice(0, 8).toUpperCase()}: ${reason.message} The job is saved. Fix the printer, or send the job to another one from the queue.`,
      data: { orderId: order.id, reason: reason.code }
    });
    sent++;
  }
  return sent;
}
