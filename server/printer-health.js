// Printer health: what we actually know about a printer, and how sure we are.
//
// Two independent facts are kept apart on purpose:
//   1. Is the SmartPrint connector on the shop PC alive?   -> devices.heartbeat (every ~10 s)
//   2. What does Windows say the printer itself is doing?  -> devices.health*   (every ~60 s, from the spooler)
// A live connector says nothing about paper, toner or cables, so a printer is never called "ready" on the
// strength of the heartbeat alone. When Windows has not reported (older connector, scan failed, report too
// old) the state is `unknown` and the owner is told exactly that.
//
// The Windows spooler's PrinterStatus is a bitmask (PRINTER_STATUS_*). It is a best-effort signal: many USB
// printers report "normal" while unplugged, and ink or toner levels are exposed only by some drivers (SNMP is
// not used). Detection capability is therefore reported together with the time of the last check.
// A colour job needs a colour-capable printer and a two-sided job a duplex printer. Black & white and
// one-sided jobs run on any printer. Unknown capability is stored as 0, so it never qualifies.
export function printerSupports(device, options) {
  return (options.color !== 'color' || Number(device?.color) === 1) && (!options.duplex || Number(device?.duplex) === 1);
}

export const CONNECTOR_FRESH_MS = 180000; // same window the rest of the app uses for "online"
export const HEALTH_FRESH_MS = 300000;    // the connector reports every 60 s; allow a few missed scans
export const STATION_FRESH_MS = 90000;    // browser print station heartbeats every ~30-45 s / SSE keepalive

// PRINTER_STATUS_* flags from winspool.h, in the order they are judged when several are set.
const FLAGS = [
  [0x80, 'offline', 'Offline in Windows (cable, power or network)', true],
  [0x2, 'error', 'Printer error', true],
  [0x8, 'paper_jam', 'Paper jam', true],
  [0x10, 'paper_out', 'Out of paper', true],
  [0x40, 'paper_problem', 'Paper problem', true],
  [0x400000, 'door_open', 'Cover or door open', true],
  [0x40000, 'toner_out', 'Out of toner or ink', true],
  [0x100000, 'attention', 'Needs attention at the printer', true],
  [0x200000, 'out_of_memory', 'Printer out of memory', true],
  [0x1, 'paused', 'Windows print queue is paused', true],
  [0x800, 'output_bin_full', 'Output tray full', true],
  [0x1000, 'not_available', 'Not available', true],
  [0x20000, 'toner_low', 'Toner or ink is low', false],
  [0x1000000, 'ready', 'Power save', false],
  [0x400, 'printing', 'Printing', false],
  [0x200, 'busy', 'Busy', false],
  [0x4000, 'busy', 'Processing', false],
  [0x10000, 'busy', 'Warming up', false],
  [0x8000, 'busy', 'Initializing', false],
  [0x2000, 'busy', 'Waiting', false]
];

const BY_NAME = {
  normal: 'ready', ready: 'ready', idle: 'ready', powersave: 'ready',
  offline: 'offline', error: 'error', paperjam: 'paper_jam', paperout: 'paper_out',
  paperproblem: 'paper_problem', dooropen: 'door_open', coveropen: 'door_open',
  notoner: 'toner_out', tonerout: 'toner_out', tonerlow: 'toner_low', paused: 'paused',
  userintervention: 'attention', needsattention: 'attention', outofmemory: 'out_of_memory',
  printing: 'printing', busy: 'busy', processing: 'busy', warmingup: 'busy', initializing: 'busy', waiting: 'busy',
  outputbinfull: 'output_bin_full', notavailable: 'not_available', usbmissing: 'usb_missing'
};

export const HEALTH_STATES = Object.freeze({
  ready: { label: 'Ready', blocking: false },
  printing: { label: 'Printing', blocking: false },
  busy: { label: 'Busy', blocking: false },
  toner_low: { label: 'Toner or ink is low', blocking: false },
  unknown: { label: 'Status not reported', blocking: false },
  offline: { label: 'Offline in Windows (cable, power or network)', blocking: true },
  usb_missing: { label: 'USB cable not detected (unplugged or switched off)', blocking: true },
  error: { label: 'Printer error', blocking: true },
  paper_jam: { label: 'Paper jam', blocking: true },
  paper_out: { label: 'Out of paper', blocking: true },
  paper_problem: { label: 'Paper problem', blocking: true },
  door_open: { label: 'Cover or door open', blocking: true },
  toner_out: { label: 'Out of toner or ink', blocking: true },
  attention: { label: 'Needs attention at the printer', blocking: true },
  out_of_memory: { label: 'Printer out of memory', blocking: true },
  paused: { label: 'Windows print queue is paused', blocking: true },
  output_bin_full: { label: 'Output tray full', blocking: true },
  not_available: { label: 'Not available', blocking: true },
  network_unreachable: { label: 'Not answering on the network (switched off, or on another network)', blocking: true },
  driver_missing: { label: 'Not installed in Windows (driver or printer removed)', blocking: true }
});

// code: the numeric/string PrinterStatus Windows returned (null/undefined/'' when it could not be read).
// Two more facts from the Windows scan sharpen it, because Windows keeps calling an unplugged USB printer "normal":
//   usbPresent  true / false / null: is the USB device behind a USB00x port attached right now? (null = not a USB port or unknown)
//   workOffline Windows' "Use Printer Offline" switch, which Windows also turns on by itself when it cannot reach the printer
//   networkReachable true / false / null: did a network printer answer the connector? (null = not a network printer, or not tested)
//   installed   false only when a successful Windows scan did not list the printer at all (null = unknown, older connectors)
// Returns { state, label, blocking, flags }. `blocking` means a job sent now would very likely not print.
export function classifyPrinterHealth(code, { usbPresent = null, workOffline = false, networkReachable = null, installed = null } = {}) {
  if (installed === false) return { state: 'driver_missing', ...HEALTH_STATES.driver_missing, flags: [] };
  const base = classifyStatusCode(code);
  if (usbPresent === false) return { state: 'usb_missing', ...HEALTH_STATES.usb_missing, flags: ['No USB device is attached to this printer\'s port', ...base.flags] };
  if (networkReachable === false && !base.blocking) return { state: 'network_unreachable', ...HEALTH_STATES.network_unreachable, flags: ['The printer did not answer the shop PC', ...base.flags] };
  if (workOffline === true && !base.blocking) return { state: 'offline', ...HEALTH_STATES.offline, flags: ['Windows is set to "Use Printer Offline"', ...base.flags] };
  return base;
}

function classifyStatusCode(code) {
  if (code === null || code === undefined || code === '') return { state: 'unknown', ...HEALTH_STATES.unknown, flags: [] };
  if (typeof code === 'string' && !/^\d+$/.test(code.trim())) {
    const state = BY_NAME[code.trim().toLowerCase().replace(/[\s_-]/g, '')];
    return state ? { state, ...HEALTH_STATES[state], flags: [] } : { state: 'unknown', ...HEALTH_STATES.unknown, flags: [] };
  }
  const value = Number(code);
  if (!Number.isInteger(value) || value < 0) return { state: 'unknown', ...HEALTH_STATES.unknown, flags: [] };
  if (value === 0) return { state: 'ready', ...HEALTH_STATES.ready, flags: [] };
  const flags = FLAGS.filter(([bit]) => value & bit);
  if (!flags.length) return { state: 'unknown', ...HEALTH_STATES.unknown, flags: [] }; // only bits we do not understand
  const [, state, , blocking] = flags.find(f => f[3]) ?? flags[0];
  return { state, ...HEALTH_STATES[state], flags: flags.map(f => f[2]) };
}

export function isPrinterStatusBlocking(status) {
  return classifyPrinterHealth(status).blocking;
}

// The one place that decides what a device is, from its database row.
export function evaluateDevice(device, nowMs = Date.now()) {
  const beat = device?.heartbeat ? Date.parse(device.heartbeat) : NaN;
  const connectorOnline = Boolean(device?.active) && Number.isFinite(beat) && nowMs - beat <= CONNECTOR_FRESH_MS;
  const checked = device?.health_checked ? Date.parse(device.health_checked) : NaN;
  const reported = Boolean(device?.health) && Number.isFinite(checked);
  const fresh = reported && nowMs - checked <= HEALTH_FRESH_MS;
  const paused = Number(device?.paused) === 1;
  let state, label, blocking = false, verified = false;
  if (!device?.active) { state = 'disconnected'; label = 'Disconnected'; blocking = true; }
  else if (!connectorOnline) { state = 'connector_offline'; label = 'Connector not running on the shop PC'; blocking = true; }
  else if (paused) { state = 'paused_by_owner'; label = device.paused_note || 'Paused by owner'; blocking = true; }
  else if (fresh && HEALTH_STATES[device.health]) { state = device.health; label = HEALTH_STATES[device.health].label; blocking = HEALTH_STATES[device.health].blocking; verified = state !== 'unknown'; }
  else { state = 'unknown'; label = reported ? 'Connector online · printer status is out of date' : 'Connector online · printer status not reported'; }
  return {
    state, label, blocking, verified,
    detail: fresh ? (device.health_detail || null) : null,
    source: reported ? (device.health_source || 'windows-spooler') : null,
    checked_at: reported ? device.health_checked : null,
    connector_online: connectorOnline,
    // May the claim loop offer this printer work? Unknown health does not block (older connectors never report it).
    claimable: connectorOnline && !paused && !blocking
  };
}

// What a printer can do, where that knowledge comes from, and whether the owner's setting disagrees with the driver.
//   source 'driver'     the connector read it from the Windows driver (kept up to date by every scan)
//   source 'owner'      the owner chose it; the driver's own answer is still remembered so a wrong choice is visible
//   source 'unverified' nothing was detected and the owner has not chosen: colour and two-sided stay OFF until known
export function describeAbilities(device) {
  const colour = Number(device?.color) === 1, twoSided = Number(device?.duplex) === 1;
  const detected = device?.det_at ? { colour: Number(device.det_color) === 1, two_sided: Number(device.det_duplex) === 1, checked_at: device.det_at } : null;
  const owner = device?.cap_source === 'manual';
  const mismatch = { colour: Boolean(detected && owner && detected.colour !== colour), two_sided: Boolean(detected && owner && detected.two_sided !== twoSided) };
  return {
    colour, two_sided: twoSided,
    summary: `${colour ? 'Colour + black & white' : 'Black & white only'} · ${twoSided ? 'Two-sided + one-sided' : 'One-sided only'}`,
    source: owner ? 'owner' : detected ? 'driver' : 'unverified',
    detected, mismatch, has_mismatch: mismatch.colour || mismatch.two_sided
  };
}

// A shop printer seen this recently is expected back, so its jobs wait for it.
export const PRINTER_EXPECTED_MS = 24 * 3600000;
export const printerExpected = (device, nowMs = Date.now()) => Boolean(Number(device?.active)) && nowMs - Date.parse(device.heartbeat || 0) <= PRINTER_EXPECTED_MS;

export async function stationReadiness(db, shopId, nowMs = Date.now()) {
  let station = null;
  const [printer] = await db.query('SELECT id FROM devices WHERE shop_id=$1 AND active=1 AND heartbeat>$2 LIMIT 1', [shopId, new Date(nowMs - PRINTER_EXPECTED_MS).toISOString()]);
  try {
    [station] = await db.query('SELECT * FROM shop_print_stations WHERE shop_id=$1', [shopId]);
  } catch {
    station = null;
  }
  const mode = station?.mode || 'auto';
  const beatMs = station?.station_heartbeat ? Date.parse(station.station_heartbeat) : NaN;
  // An open shop tab stands in for a printer only when the shop has none. Otherwise it would take paid jobs
  // from the real printer and leave them behind a print dialog nobody is looking at.
  const browserAllowed = mode === 'browser' || (mode === 'auto' && !printer);
  const browserOnline = browserAllowed && Number.isFinite(beatMs) && nowMs - beatMs <= STATION_FRESH_MS;
  const emailConfigured = Boolean(station?.printer_email) && (Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_FROM) || process.env.NODE_ENV === 'test');
  const emailReady = ['auto', 'email'].includes(mode) && emailConfigured;
  const stationColor = Number(station?.station_color) === 1;
  const stationDuplex = Number(station?.station_duplex) === 1;
  return {
    mode,
    station,
    browserAllowed,
    browserOnline,
    emailReady,
    ready: browserOnline || emailReady,
    stationColor,
    stationDuplex,
    printerEmail: station?.printer_email || null
  };
}

// Can this shop print an order with these options right now? Shops with no registered printer print by hand
// (the owner downloads the file), so there is nothing to check and the answer is "yes, manually" — unless a
// zero-install Browser Print Station or Cloud Email-to-Print station is active for automatic dispatch.
export async function shopPrinterAvailability(db, shopId, options, nowMs = Date.now()) {
  const [devices, station] = await Promise.all([
    db.query('SELECT * FROM devices WHERE shop_id=$1 AND active=1', [shopId]),
    stationReadiness(db, shopId, nowMs)
  ]);
  const evaluated = devices.map(device => ({ device, health: evaluateDevice(device, nowMs) }));
  const claimable = evaluated.filter(e => e.health.claimable);

  if (claimable.length && station.mode !== 'browser' && station.mode !== 'email') {
    if (claimable.some(e => printerSupports(e.device, options))) {
      return { available: true, manual: false, reason: null };
    }
    if (!station.ready && !devices.some(d => printerExpected(d, nowMs) && printerSupports(d, options))) {
      const needs = [options.color === 'color' && 'colour', options.duplex && 'two-sided'].filter(Boolean).join(' and ');
      return { available: false, manual: false, reason: `No ready printer at this shop supports ${needs || 'these'} printing.` };
    }
  }

  if (station.ready) {
    const supportsColor = options.color !== 'color' || station.stationColor;
    const supportsDuplex = !options.duplex || station.stationDuplex;
    if (supportsColor && supportsDuplex) {
      return { available: true, manual: false, reason: null };
    }
    const needs = [!supportsColor && 'colour', !supportsDuplex && 'two-sided'].filter(Boolean).join(' and ');
    return { available: false, manual: false, reason: `This shop's print station does not support ${needs || 'these'} printing.` };
  }

  if (!devices.length) return { available: true, manual: true, reason: null };
  // The printer has a problem but was running today: the order is accepted, kept, and printed when it is back.
  if (devices.some(d => printerExpected(d, nowMs) && printerSupports(d, options))) return { available: true, manual: false, waits: true, reason: null };
  // Customers read this, so it never names a printer, a fault or the shop's software.
  return { available: false, manual: false, reason: 'This shop cannot print right now.' };
}
