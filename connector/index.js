import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID, createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { mkdir, writeFile, unlink, readdir, stat } from 'node:fs/promises';
import { existsSync, readFileSync, appendFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureSumatraPDF, printPdfToWindowsPrinter, getWindowsPrinters, pickPrinter, checkPrinterStatus, clearStaleConnectorJobs, setDefaultWindowsPrinter } from './sumatra-helper.js';
import { probePrinterCapabilities, classifyConnection, guessCapabilities, detectManufacturer } from '../server/printer-capabilities.js';
import { startBridge, BRIDGE_PORT } from './local-bridge.js';
import { classifyPrinterHealth } from '../server/printer-health.js';
import { normalizeConfig, upsertPrinter, removePrinter, renamePrinter } from './config.js';
import { createWorker, createKeepAwake } from './worker.js';
import { listInstalledDrivers, addNetworkPrinter, probePrinterAddress, discoverNetworkPrinters, tcpOpen } from './network-printer.js';
import { createAutoUpdater } from './updater.js';

const run = promisify(execFile);
const root = resolve(process.env.LOCALAPPDATA || '.', 'PrintFlowConnector');
await mkdir(root, { recursive: true });

const logFile = join(root, 'connector.log');
export function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try { appendFileSync(logFile, line + '\n', 'utf8'); } catch { }
}

process.on('uncaughtException', err => { log(`[UncaughtException] ${err.stack || err.message}`); });
process.on('unhandledRejection', reason => { log(`[UnhandledRejection] ${reason?.stack || reason?.message || reason}`); });

// Load .env file if present alongside connector, in working directory, or in AppData connector folder
const appDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
for (const envDir of [appDir, process.cwd(), resolve(process.cwd(), '..'), root]) {
  const envCandidate = join(envDir, '.env');
  if (existsSync(envCandidate)) {
    try {
      const content = readFileSync(envCandidate, 'utf8');
      for (const line of content.split(/\r?\n/)) {
        const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)?\s*$/);
        if (match && !process.env[match[1]]) process.env[match[1]] = (match[2] || '').trim().replace(/^['"](.*)['"]$/, '$1');
      }
    } catch { }
    break;
  }
}

// Persisted settings with BOM stripping. One PC can print for several printers: settings.json lists them
// (see config.js); a file from the single-printer connector is read as one printer and nothing is lost.
const settingsPath = join(root, 'settings.json');
export function loadConfig() {
  if (existsSync(settingsPath)) {
    try {
      const raw = readFileSync(settingsPath, 'utf8').replace(/^﻿/, '').trim();
      if (raw) return JSON.parse(raw);
    } catch (err) { console.warn('[Warning] Could not parse settings.json:', err.message); }
  }
  return {};
}
const saveConfig = cfg => writeFile(settingsPath, JSON.stringify(cfg, null, 2), 'utf8');

let config = normalizeConfig(loadConfig());
const CONNECTOR_VERSION = '3.4.0';
const machineName = hostname();
const machineId = createHash('sha256').update(`${machineName}|${process.platform}|${process.arch}`).digest('hex').slice(0, 24);
if (config.MachineId && config.MachineId !== machineId) {
  // settings.json was copied from another PC (e.g. a backup/OneDrive sync after a dead PC): start clean on this machine.
  config = normalizeConfig({ ...config, MachineId: machineId, ConnectorId: randomUUID(), ConnectorToken: null, UsedPairingToken: null, Printers: [], ShopId: null, ShopName: null, Token: '', Printer: '', LastUpdated: new Date().toISOString() });
  await saveConfig(config).catch(() => { });
} else if (!config.ConnectorId || !config.MachineId) {
  config = { ...config, ConnectorId: config.ConnectorId || randomUUID(), MachineId: machineId };
  await saveConfig(config).catch(() => { });
}
const connectorId = config.ConnectorId;
let connectorToken = config.ConnectorToken || null;
let shopId = config.ShopId || null;
let shopName = config.ShopName || null;
let base = (process.env.PRINTFLOW_URL || process.env.SMARTPRINT_URL || config.Url || 'http://localhost:3000').replace(/\/+$/, '');
const processorSecret = process.env.PROCESSOR_SECRET || config.ProcessorSecret;

// A PC set up from the dashboard's one-time key starts with environment variables only. Save them on first run so a
// restart or the Windows startup task reconnects without the key. Existing printers are never overwritten here.
const envDeviceTok = process.env.PRINTFLOW_DEVICE_TOKEN || process.env.SMARTPRINT_DEVICE_TOKEN;
const envPrinterName = process.env.PRINTFLOW_PRINTER || process.env.SMARTPRINT_PRINTER || '';
if (envDeviceTok && !config.Printers.length) {
  try {
    config = normalizeConfig({ ...config, Url: base, Token: envDeviceTok, Printer: envPrinterName, LastUpdated: new Date().toISOString() });
    await saveConfig({ ...config, Token: config.Printers[0].Token, Printer: config.Printers[0].Name });
    log(`[Connector] Saved connection settings to ${settingsPath}.`);
  } catch (err) { log(`[Connector] Could not save settings: ${err.message}`); }
}

// Record process PID for single-instance connector management
const pidPath = join(root, 'connector.pid');
try { await writeFile(pidPath, String(process.pid), 'utf8'); } catch { }
const cleanupPid = () => { try { unlink(pidPath).catch(() => { }); } catch { } };

async function checkPrinterExists(name) {
  if (process.platform !== 'win32' || !name) return false;
  try {
    const { stdout } = await run('reg.exe', ['query', `HKLM\\SYSTEM\\CurrentControlSet\\Control\\Print\\Printers\\${name}`], { timeout: 1500, windowsHide: true });
    if (stdout) return true;
  } catch { }
  try {
    const { stdout } = await run('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Devices', '/v', name], { timeout: 1500, windowsHide: true });
    if (stdout) return true;
  } catch { }
  return false;
}

// Resolve SumatraPDF asynchronously after the local HTTP bridge is already listening so a fresh PC never hangs for 2 minutes.
let sumatra = process.env.SUMATRA_PATH || config.Sumatra || null;
if (sumatra && !existsSync(sumatra)) sumatra = null;

// ---- one worker per linked printer -------------------------------------------------------------------------------
const workers = new Map(); // lower-case printer name -> worker
const skippedAutoConnect = new Set(); // lower-case printer names explicitly disconnected by shop owner
let bridgeServer = null;
const updater = createAutoUpdater({
  log,
  onBeforeRestart: async () => {
    cleanupPid();
    await Promise.all([...workers.values()].map(w => w.stop().catch(() => { })));
    if (bridgeServer) await new Promise(resolve => bridgeServer.close(resolve));
    await new Promise(resolve => setTimeout(resolve, 350));
  }
});
const keyOf = name => String(name).trim().toLowerCase();
const tokenFromSettings = name => normalizeConfig(loadConfig()).Printers.find(p => keyOf(p.Name) === keyOf(name))?.Token ?? null;

function makeWorker(name, token) {
  const worker = createWorker({
    name, token, getBase: () => base, root, log,
    // With several printers on this PC a job must print on exactly the printer it was queued for.
    print: args => printPdfToWindowsPrinter({ ...args, sumatraPath: sumatra, strict: workers.size > 1 }),
    getHealth: () => worker.health ?? null,
    refreshToken: () => tokenFromSettings(name),
    onHeartbeat: res => {
      if (workers.get(keyOf(name)) !== worker) return;
      if (res?.shopId && (res.shopId !== shopId || res.shopName !== shopName)) {
        shopId = res.shopId;
        shopName = res.shopName || shopName;
        const cur = normalizeConfig(loadConfig());
        saveConfig({ ...cur, MachineId: machineId, ShopId: shopId, ShopName: shopName }).catch(() => { });
      }
      if (res?.connectorBundleHash) {
        updater.check({
          serverHash: res.connectorBundleHash,
          fetchBundle: () => worker.request('/api/device/connector/bundle')
        }).catch(() => { });
      }
    }
  });
  return worker;
}

// Resolve each configured name to the installed Windows printer. One printer keeps the old behaviour (a similar or
// online copy is accepted). With several, only an exact name is used, so one printer's job can never fall back onto
// another printer.
async function resolveConfiguredPrinters() {
  const entries = config.Printers.slice();
  if (!entries.length) return;
  const installed = process.platform === 'win32' ? await getWindowsPrinters() : [];
  const multiple = entries.length > 1;
  for (const entry of entries) {
    let name = entry.Name;
    if (installed.length) {
      const exact = installed.find(p => keyOf(p.Name) === keyOf(name));
      if (exact) name = exact.Name;
      else if (!multiple) {
        const res = pickPrinter(name, installed);
        if (res.name) { log(`[Printer] ${res.reason}`); name = res.name; }
      } else log(`[Printer] WARNING: "${name}" is not installed in Windows on this PC. Its jobs wait until the printer is back; they are never sent to another printer.`);
      const status = installed.find(p => keyOf(p.Name) === keyOf(name));
      if (status && checkPrinterStatus(status.PrinterStatus).isOffline) log(`[Printer] WARNING: "${name}" is currently OFFLINE in Windows. Check its power and cable or WiFi connection.`);
    } else if (name && !(await checkPrinterExists(name))) log(`[Printer] WARNING: Could not list Windows printers and "${name}" was not found in the registry.`);
    if (!name) { log('[Printer] WARNING: No Windows printer detected. Install the printer driver and print a Windows test page.'); continue; }
    if (workers.has(keyOf(name))) { log(`[Printer] "${name}" is linked twice; the duplicate is ignored.`); continue; }
    if (name !== entry.Name) { config = renamePrinter(config, entry.Name, name); await saveConfig(config).catch(() => { }); }
    workers.set(keyOf(name), makeWorker(name, entry.Token));
  }
}

// ---- this PC's printers, for the Printers page ---------------------------------------------------------------------
// Real printers with driver-verified capabilities. Software printers (PDF, OneNote, PaperPort ...) are left out.
// Cached briefly because the page polls it.
let lastScan = { at: 0, list: [], raw: [], error: null };
let scanInFlight = null;
async function collectLocalPrinters({ maxAge = 15000, includeVirtual = false } = {}) {
  if (process.platform !== 'win32') return [];
  if (Date.now() - lastScan.at < maxAge && !includeVirtual) return lastScan.list;
  if (!includeVirtual && scanInFlight) return scanInFlight;
  const runScan = async () => {
    let rawWindows = [];
    let scanErr = null;
    try {
      rawWindows = await getWindowsPrinters({ throwOnError: true });
      lastScan.error = null;
    } catch (err) {
      scanErr = err.message || 'Windows printer scan failed.';
      lastScan.error = scanErr;
    }
    const printers = [];
    const driverCounts = new Map();
    for (const p of rawWindows) {
      if (!p || !p.Name) continue;
      const port = String(p.PortName || '').trim(), name = String(p.Name).trim(), driver = String(p.DriverName || name).trim();
      const { kind: connectionKind, connectionType: connType, isWifi, isWired } = classifyConnection({ name, port, driver, shared: Boolean(p.Shared) });
      const isVirtual = connectionKind === 'virtual';
      if (isVirtual && !includeVirtual) continue;
      if (!isVirtual) driverCounts.set(driver.toLowerCase(), (driverCounts.get(driver.toLowerCase()) || 0) + 1);
      const usbPresent = typeof p.UsbPresent === 'boolean' ? p.UsbPresent : null;
      const workOffline = p.WorkOffline === true;
      const health = classifyPrinterHealth(p.PrinterStatus ?? null, { usbPresent, workOffline });
      printers.push({
        name,
        portName: port,
        portMonitor: String(p.PortMonitor || '').trim() || null,
        printerHostAddress: String(p.PrinterHostAddress || '').trim() || null,
        driverName: driver,
        manufacturer: detectManufacturer(name, driver),
        connectionKind,
        connectionType: connType,
        isWifi,
        isWired,
        isVirtual,
        shared: Boolean(p.Shared),
        shareName: String(p.ShareName || '').trim() || null,
        jobCount: Number(p.JobCount) || 0,
        isDefault: Boolean(p.Default),
        printerStatusCode: p.PrinterStatus ?? null,
        status: health.blocking ? 'Offline' : checkPrinterStatus(p.PrinterStatus).status,
        windowsState: health.state,
        windowsStateLabel: health.label,
        windowsBlocking: health.blocking,
        usbPresent,
        workOffline,
        ...guessCapabilities(name, driver),
        paperSizes: [],
        resolutionDpi: null,
        verified: false
      });
    }
    if (!printers.length) {
      try {
        const regList = await registryPrinters();
        if (regList.length) {
          printers.push(...regList);
          lastScan.error = null;
        } else if (scanErr) {
          return lastScan.list;
        }
      } catch {
        if (scanErr) return lastScan.list;
      }
    }
    for (const p of printers) {
      p.duplicateDriverCount = p.isVirtual ? 1 : (driverCounts.get(p.driverName.toLowerCase()) || 1);
    }
    const fastTcpOpen = (host, portNum) => tcpOpen(host, portNum, 700);
    const lanProbes = Promise.all(printers.map(async p => {
      if (p.isVirtual || p.windowsBlocking) return;
      const hostMatch = p.printerHostAddress || p.portName?.match(/^(?:IP_|TCP_)?(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?$/i)?.[1] || null;
      if (!hostMatch) return;
      let res = await probePrinterAddress(hostMatch, { open: fastTcpOpen }).catch(() => null);
      // A sleeping printer can miss the first quick try, so it gets a slower second one before it is called unreachable.
      if (res?.reachable === false) res = await probePrinterAddress(hostMatch, { open: (host, portNum) => tcpOpen(host, portNum, 2500) }).catch(() => null);
      if (res) p.networkReachable = res.reachable;
      if (res && res.reachable === false) {
        const unreachable = classifyPrinterHealth(0, { networkReachable: false });
        p.status = 'Offline';
        p.windowsState = unreachable.state;
        p.windowsStateLabel = unreachable.label;
        p.windowsBlocking = true;
      }
    }));
    const [capabilities] = await Promise.all([
      probePrinterCapabilities(printers.filter(p => !p.isVirtual).map(p => p.name)),
      lanProbes
    ]);
    for (const p of printers) if (capabilities.has(p.name)) Object.assign(p, capabilities.get(p.name), { verified: true });
    if (!includeVirtual) lastScan = { at: Date.now(), list: printers, raw: rawWindows, error: null };
    return printers;
  };
  if (includeVirtual) return runScan();
  scanInFlight = runScan().finally(() => { scanInFlight = null; });
  return scanInFlight;
}

// Used only when Get-Printer returns nothing: read the printer list from the registry.
async function registryPrinters() {
  const printers = [];
  let defPrinter = '';
  try {
    const { stdout: defOut } = await run('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Windows', '/v', 'Device'], { timeout: 3000, windowsHide: true });
    const defMatch = defOut.match(/Device\s+REG_SZ\s+([^,]+)/i);
    if (defMatch) defPrinter = defMatch[1].trim();
  } catch { }
  const { stdout } = await run('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Devices'], { timeout: 3000, windowsHide: true });
  if (stdout && stdout.trim()) {
    for (const line of stdout.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('HKEY_'))) {
      const parts = line.split(/\s{2,}REG_SZ\s{2,}/);
      if (!parts || !parts[0]) continue;
      const name = parts[0].trim();
      if (!name || /OneNote|Fax|Microsoft XPS/i.test(name)) continue;
      let port = '';
      try {
        const { stdout: portOut } = await run('reg.exe', ['query', `HKLM\\SYSTEM\\CurrentControlSet\\Control\\Print\\Printers\\${name}`, '/v', 'Port'], { timeout: 1500, windowsHide: true });
        const portMatch = portOut.match(/Port\s+REG_SZ\s+(.*)/i);
        if (portMatch) port = portMatch[1].trim();
      } catch { }
      if (!port && parts[1]) port = (parts[1].split(',')[1] || '').trim();
      const { connectionType: connType, isWifi, isWired } = classifyConnection({ name, port });
      printers.push({ name, portName: port, driverName: name, manufacturer: detectManufacturer(name), connectionType: connType, isWifi, isWired, isDefault: Boolean(defPrinter && keyOf(name) === keyOf(defPrinter)), status: 'Ready', ...guessCapabilities(name) });
    }
  }
  return printers;
}

// Every minute: tell the server what each linked printer is doing. Windows's status and the driver's capabilities for a
// printer are sent with THAT printer's own key; only the first worker also shares the PC's printer list.
async function scanAndReportLocalPrinters({ maxAge = 20000 } = {}) {
  if (process.platform !== 'win32' || !workers.size) return;
  try {
    const printers = await collectLocalPrinters({ maxAge });
    const linked = [...workers.values()];
    let first = true;
    for (const worker of linked) {
      if (!worker.running || worker.authFailed || workers.get(keyOf(worker.name)) !== worker) continue;
      let own = printers.find(p => p?.name && keyOf(p.name) === keyOf(worker.name));
      // With one linked printer, jobs follow a reinstalled queue such as "HP LaserJet 1020 (Copy 1)", so report on that one.
      if (!own && workers.size === 1 && lastScan.raw?.length) {
        const follow = pickPrinter(worker.name, lastScan.raw).name;
        own = follow ? printers.find(p => p?.name && keyOf(p.name) === keyOf(follow)) : undefined;
      }
      // "Not installed" is claimed only when Windows was actually read just now.
      const installed = own ? true : lastScan.error ? null : false;
      const networkReachable = typeof own?.networkReachable === 'boolean' ? own.networkReachable : null;
      const code = own ? (own.printerStatusCode ?? own.status ?? null) : null;
      const usbPresent = typeof own?.usbPresent === 'boolean' ? own.usbPresent : null;
      const workOffline = own?.workOffline === true;
      const verdict = classifyPrinterHealth(code, { usbPresent, workOffline, networkReachable, installed });
      worker.health = { blocking: verdict.blocking, label: verdict.label, state: verdict.state, at: Date.now() };
      const caps = own?.verified ? { color: own.color, duplex: own.duplex, paperSizes: own.paperSizes, resolutionDpi: own.resolutionDpi } : null;
      const printerInfo = own ? {
        portName: own.portName || '',
        driverName: own.driverName || '',
        connectionType: own.connectionType || 'Local Spooler',
        isDefault: Boolean(own.isDefault),
        jobCount: Number(own.jobCount) || 0
      } : null;
      await worker.request('/api/device/printers/scanned', {
        method: 'POST',
        body: {
          printers: first ? printers : [],
          health: { code, usbPresent, workOffline, networkReachable, installed },
          connector: { id: connectorId, version: CONNECTOR_VERSION, machineName },
          ...(printerInfo ? { printerInfo } : {}),
          ...(caps ? { capabilities: caps } : {})
        }
      }).catch(() => { });
      first = false;
    }
  } catch { }
}

let driverCache = { at: 0, list: [] };

// ---- dashboard link (this PC only) ---------------------------------------------------------------------------------
// Links ONE printer to the server. The key is checked with the server before anything is saved; printers that are
// already linked keep working. Linking to a different server replaces them, because they belonged to the old one.
async function pair({ url, token, printer: chosen, shopId: reqShopId = null, shopName: reqShopName = null, replace = false }) {
  const target = url.replace(/\/+$/, '');
  const check = await fetch(new URL('/api/device/heartbeat', target), {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ connectorId, machineName, version: CONNECTOR_VERSION }),
    signal: AbortSignal.timeout(35000)
  }).catch(err => ({ ok: false, status: err.message }));
  if (!check.ok) throw Object.assign(new Error(`The PrintFlow server did not accept this device key (${check.status}).`), { status: 400 });
  const beatData = await check.json().catch(() => ({}));
  const resolvedShopId = beatData.shopId || reqShopId || null;
  const resolvedShopName = beatData.shopName || reqShopName || null;
  let name = String(chosen || '').trim();
  if (!name) throw Object.assign(new Error('Choose a printer to connect.'), { status: 400 });
  if (process.platform === 'win32') {
    const installed = await getWindowsPrinters();
    const list = installed.length ? installed : (await registryPrinters().catch(() => [])).map(p => ({ Name: p.name }));
    const exact = list.find(p => keyOf(p.Name) === keyOf(name));
    if (exact) name = exact.Name;
    else if (list.length) throw Object.assign(new Error(`"${name}" is not installed in Windows on this PC. Install its driver, then click Scan again.`), { status: 400 });
  }
  const prevConfig = loadConfig();
  const prevShopId = prevConfig.ShopId || shopId;
  config = { ...upsertPrinter(prevConfig, { url: target, name, token, shopId: resolvedShopId, shopName: resolvedShopName, replace }), ConnectorId: connectorId, MachineId: machineId };
  await saveConfig(config);
  const keepKeys = new Set(config.Printers.map(p => keyOf(p.Name)));
  if (replace || target !== base || (prevShopId && resolvedShopId && prevShopId !== resolvedShopId)) {
    const oldWorkers = [...workers.values()];
    workers.clear();
    for (const w of oldWorkers) await w.stop();
  } else {
    for (const [k, w] of [...workers.entries()]) {
      if (!keepKeys.has(k)) {
        workers.delete(k);
        await w.stop();
      }
    }
  }
  base = target;
  shopId = resolvedShopId;
  shopName = resolvedShopName;
  const previous = workers.get(keyOf(name));
  if (previous) await previous.stop();
  skippedAutoConnect.delete(keyOf(name));
  const worker = makeWorker(name, token);
  worker.lastHeartbeatAt = Date.now();
  workers.set(keyOf(name), worker);
  worker.start();
  lastScan.at = 0;
  log(`[Connector] Linked "${name}" from the dashboard to ${target}${shopName ? ` (${shopName})` : ''}. Printers on this PC: ${workers.size}.`);
  scanAndReportLocalPrinters().catch(() => { });
  return { printer: name, shopId, shopName };
}

async function unpair({ printer: name }) {
  skippedAutoConnect.add(keyOf(name));
  const worker = workers.get(keyOf(name));
  if (worker) { workers.delete(keyOf(name)); await worker.stop(); }
  config = removePrinter(loadConfig(), name);
  if (!config.Printers.length) {
    shopId = null;
    shopName = null;
  }
  await saveConfig(config);
  log(`[Connector] Disconnected "${name}" from this PC's connector. Printers left: ${workers.size}.`);
  return { printer: name, remaining: workers.size };
}

async function release() {
  const prevWorkers = [...workers.values()];
  workers.clear();
  skippedAutoConnect.clear();
  const activeWorker = prevWorkers.find(w => !w.authFailed);
  if (activeWorker) {
    await activeWorker.request('/api/device/release', { method: 'POST', body: { connectorId } }).catch(() => { });
  }
  for (const w of prevWorkers) await w.stop();
  const prevShop = shopName || base;
  shopId = null;
  shopName = null;
  config = normalizeConfig({ ...loadConfig(), ConnectorId: connectorId, ConnectorToken: connectorToken, MachineId: machineId, Printers: [], ShopId: null, ShopName: null, Token: '', Printer: '', LastUpdated: new Date().toISOString() });
  connectorToken = null;
  await saveConfig({ ...config, ConnectorToken: null });
  log(`[Connector] Released connector ownership from ${prevShop}. Ready for pairing.`);
  return { released: true };
}

const pairRequestPath = join(root, 'pair-request.json');
let lastRelayScanAt = 0;
let lastRelayDriversAt = 0;

async function registerCloudRelay({ url, pairingToken = null, linkCode = null }) {
  const target = String(url || base).replace(/\/+$/, '');
  const res = await fetch(new URL('/api/connector/register', target), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      connectorId, machineId, machineName, version: CONNECTOR_VERSION,
      ...(pairingToken ? { pairingToken } : {}),
      ...(linkCode ? { linkCode } : {})
    }),
    signal: AbortSignal.timeout(30000)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Registration failed (${res.status})`);

  if ((shopId && data.shopId && shopId !== data.shopId) || (base && target !== base)) {
    const oldWorkers = [...workers.values()];
    workers.clear();
    for (const w of oldWorkers) await w.stop().catch(() => { });
    config = normalizeConfig({ ...loadConfig(), Printers: [] });
  }
  base = target;
  connectorToken = data.connectorToken;
  shopId = data.shopId;
  shopName = data.shopName || null;
  lastRelayScanAt = 0;
  lastRelayDriversAt = 0;
  skippedAutoConnect.clear();
  config = normalizeConfig({
    ...loadConfig(),
    Url: base,
    ConnectorId: connectorId,
    ConnectorToken: connectorToken,
    MachineId: machineId,
    ShopId: shopId,
    ShopName: shopName,
    ...(pairingToken ? { UsedPairingToken: pairingToken } : {}),
    LastUpdated: new Date().toISOString()
  });
  await saveConfig(config);
  log(`[Connector] Cloud-Relay connected to ${shopName || shopId} (${base}).`);
  await syncAutoConnectPrinters({ force: true }).catch(err => {
    log(`[Connector] Auto-connect notice: ${err.message}`);
  });
  return data;
}

async function syncAutoConnectPrinters({ force = false, respectManualDisconnect = true } = {}) {
  const autoFlag = String(process.env.PRINTFLOW_AUTO_CONNECT ?? process.env.SMARTPRINT_AUTO_CONNECT ?? '1').trim().toLowerCase();
  if (['0', 'false', 'off', 'no'].includes(autoFlag)) return { connected: [], skipped: [] };
  if (!connectorToken) return { connected: [], skipped: [] };
  const printers = await collectLocalPrinters({ maxAge: force ? 0 : 15000 });
  if (!printers.length) return { connected: [], skipped: [] };
  const eligible = printers.filter(p => (
    p && p.name &&
    !p.isVirtual &&
    !p.windowsBlocking &&
    !/^(?:microsoft print to pdf|microsoft xps|onenote|fax|send to onenote)/i.test(p.name)
  ));
  const activeWorkerKeys = new Set([...workers.entries()].filter(([, w]) => !w.authFailed).map(([k]) => k));
  const needLink = eligible.filter(p => {
    const k = keyOf(p.name);
    if (activeWorkerKeys.has(k)) return false;
    if (respectManualDisconnect && skippedAutoConnect.has(k)) return false;
    return true;
  });
  if (!needLink.length) return { connected: [], skipped: [] };
  const res = await fetch(new URL('/api/connector/printers/autoconnect', base), {
    method: 'POST',
    headers: { Authorization: `Bearer ${connectorToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      printers: needLink,
      respectManualDisconnect,
      alreadyLinked: [...workers.values()].filter(w => !w.authFailed).map(w => w.name)
    }),
    signal: AbortSignal.timeout(25000)
  });
  if (!res.ok) return { connected: [], skipped: [] };
  const data = await res.json().catch(() => ({}));
  const connected = Array.isArray(data.connected) ? data.connected : [];
  const skipped = Array.isArray(data.skipped) ? data.skipped : [];
  for (const s of skipped) {
    if (s?.reason === 'manually_disconnected' && s.name) skippedAutoConnect.add(keyOf(s.name));
  }
  if (connected.length) {
    for (const item of connected) {
      if (!item?.name || !item?.token) continue;
      skippedAutoConnect.delete(keyOf(item.name));
      config = upsertPrinter(loadConfig(), { url: base, name: item.name, token: item.token, shopId, shopName });
      const prev = workers.get(keyOf(item.name));
      if (prev) await prev.stop().catch(() => { });
      const worker = makeWorker(item.name, item.token);
      worker.lastHeartbeatAt = Date.now();
      workers.set(keyOf(item.name), worker);
      worker.start();
      log(`[Connector] Auto-connected printer "${item.name}" (${item.color ? 'Colour' : 'B&W'}, ${item.duplex ? 'Duplex' : 'Simplex'}).`);
    }
    await saveConfig(config).catch(() => { });
    scanAndReportLocalPrinters().catch(() => { });
  }
  return { connected, skipped };
}

async function processPendingPairFile() {
  if (!existsSync(pairRequestPath)) return;
  try {
    const raw = readFileSync(pairRequestPath, 'utf8').trim();
    await unlink(pairRequestPath).catch(() => { });
    if (!raw) return;
    const req = JSON.parse(raw);
    if (req.pairingToken || req.linkCode) {
      await registerCloudRelay({ url: req.url || base, pairingToken: req.pairingToken || null, linkCode: req.linkCode || null });
    }
  } catch (err) {
    log(`[Connector] Link request could not complete: ${err.message}`);
  }
}

async function handleRelayCommand(cmd) {
  const report = async (ok, extra = {}) => {
    if (!connectorToken) return;
    await fetch(new URL(`/api/connector/commands/${encodeURIComponent(cmd.id)}/complete`, base), {
      method: 'POST',
      headers: { Authorization: `Bearer ${connectorToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ok, ...extra }),
      signal: AbortSignal.timeout(20000)
    }).catch(() => { });
  };
  try {
    if (cmd.type === 'scan' && cmd.payload?.discover === true) {
      await report(true, { result: { discovered: await discoverNetworkPrinters() } });
    } else if (cmd.type === 'scan') {
      lastScan.at = 0;
      const list = await collectLocalPrinters({ maxAge: 0 });
      lastRelayScanAt = Date.now();
      const auto = cmd.payload?.autoConnect === true
        ? await syncAutoConnectPrinters({ force: false }).catch(() => ({ connected: [] }))
        : { connected: [] };
      await report(true, { result: { printers: list, autoConnected: auto.connected.map(c => c.name) } });
    } else if (cmd.type === 'connect-printer') {
      const p = cmd.payload || {};
      const out = await pair({ url: p.url || base, token: p.token, printer: p.printer, shopId: p.shopId || shopId, shopName: p.shopName || shopName, replace: Boolean(p.replace) });
      await report(true, { result: out });
    } else if (cmd.type === 'disconnect-printer') {
      const out = await unpair({ printer: cmd.payload?.printer });
      await report(true, { result: out });
    } else if (cmd.type === 'add-network-printer') {
      const added = await addNetworkPrinter(cmd.payload || {}, { existingNames: (await getWindowsPrinters()).map(p => p.Name) });
      lastScan.at = 0; driverCache.at = 0; lastRelayScanAt = 0;
      await report(true, { result: added });
    } else if (cmd.type === 'set-default') {
      await setDefaultWindowsPrinter(cmd.payload?.printer);
      lastScan.at = 0; lastRelayScanAt = 0;
      await report(true, { result: { printer: cmd.payload?.printer } });
    } else {
      await report(false, { error: `Unknown command: ${cmd.type}` });
    }
  } catch (err) {
    await report(false, { error: err.message || 'Command failed.' });
  }
}

async function cloudRelayTick() {
  await processPendingPairFile();
  if (!connectorToken) return false;
  let payload = { connectorId, machineId, machineName, version: CONNECTOR_VERSION };
  const nowMs = Date.now();
  let didScan = false;
  if (nowMs - lastRelayScanAt >= 60_000) {
    try {
      payload.printers = await collectLocalPrinters({ maxAge: lastRelayScanAt ? 15000 : 0 });
      lastRelayScanAt = nowMs;
      didScan = true;
    } catch { }
  }
  if (nowMs - lastRelayDriversAt >= 300_000) {
    try {
      if (nowMs - driverCache.at > 60000) driverCache = { at: nowMs, list: await listInstalledDrivers() };
      payload.drivers = driverCache.list.map(name => ({ name, manufacturer: detectManufacturer('', name) }));
      lastRelayDriversAt = nowMs;
    } catch { }
  }
  const res = await fetch(new URL('/api/connector/heartbeat', base), {
    method: 'POST',
    headers: { Authorization: `Bearer ${connectorToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(25000)
  });
  if (res.status === 401) {
    connectorToken = null;
    const oldWorkers = [...workers.values()];
    workers.clear();
    for (const w of oldWorkers) await w.stop().catch(() => { });
    config = normalizeConfig({ ...loadConfig(), ConnectorToken: null, Printers: [], ShopId: null, ShopName: null, Token: '', Printer: '' });
    await saveConfig({ ...config, ConnectorToken: null }).catch(() => { });
    log('[Connector] Cloud-Relay credential revoked from server. Ready for new pairing.');
    return false;
  }
  if (!res.ok) return false;
  const data = await res.json().catch(() => ({}));
  if (data.connectorBundleHash) {
    updater.check({
      serverHash: data.connectorBundleHash,
      fetchBundle: async () => {
        const b = await fetch(new URL('/api/connector/bundle', base), {
          headers: { Authorization: `Bearer ${connectorToken}` },
          signal: AbortSignal.timeout(30000)
        });
        if (!b.ok) throw new Error(`Bundle fetch failed (${b.status})`);
        return b.json();
      }
    }).catch(() => { });
  }
  const cmds = Array.isArray(data.commands) ? data.commands : [];
  for (const cmd of cmds) await handleRelayCommand(cmd);
  if (didScan) {
    await syncAutoConnectPrinters({ force: false }).catch(() => { });
  }
  return cmds.length > 0;
}

log('============================================================');
log(`       PrintFlow Windows Shop Connector · v${CONNECTOR_VERSION}          `);
log('============================================================');
log(`  Server URL  : ${base}`);
log(`  Printers    : ${config.Printers.length ? config.Printers.map(p => p.Name).join(', ') : '(none linked yet)'}`);
log(`  Print Engine: ${sumatra ? 'SumatraPDF Portable (' + sumatra + ')' : 'Native Windows Print Spooler (SumatraPDF checking in background)'}`);
const bridgeTarget = {
  state: () => {
    const list = [...workers.values()];
    const latestBeat = list.reduce((max, w) => Math.max(max, w.lastHeartbeatAt || 0), 0);
    return {
      base,
      connectorId,
      connectorVersion: CONNECTOR_VERSION,
      bundleHash: updater.getLocalHash(),
      machineId,
      machineName,
      shopId,
      shopName,
      lastHeartbeatAt: latestBeat ? new Date(latestBeat).toISOString() : null,
      lastScanAt: lastScan.at ? new Date(lastScan.at).toISOString() : null,
      lastScanError: lastScan.error,
      linked: list.some(w => !w.authFailed),
      needsRelink: list.length > 0 && list.every(w => w.authFailed),
      printer: list[0]?.name ?? '',
      linkedPrinters: list.map(w => ({ name: w.name, authFailed: w.authFailed }))
    };
  },
  printers: ({ fresh, includeVirtual } = {}) => collectLocalPrinters({ maxAge: fresh ? 0 : 15000, includeVirtual }),
  pair, unpair, release,
  setDefault: async ({ printer }) => {
    await setDefaultWindowsPrinter(printer);
    lastScan.at = 0;
    await scanAndReportLocalPrinters().catch(() => { });
  },
  refresh: async () => {
    lastScan.at = 0;
    const list = await collectLocalPrinters({ maxAge: 0 });
    await scanAndReportLocalPrinters().catch(() => { });
    return { printers: list, lastScanAt: lastScan.at ? new Date(lastScan.at).toISOString() : null };
  },
  // Installed drivers with their maker, cached for a minute (listing them takes a second or two).
  drivers: async () => {
    if (Date.now() - driverCache.at > 60000) driverCache = { at: Date.now(), list: await listInstalledDrivers() };
    return driverCache.list.map(name => ({ name, manufacturer: detectManufacturer('', name) }));
  },
  probe: ({ ip }) => probePrinterAddress(ip),
  discover: () => discoverNetworkPrinters(),
  addNetworkPrinter: async input => {
    const added = await addNetworkPrinter(input, { existingNames: (await getWindowsPrinters()).map(p => p.Name) });
    lastScan.at = 0; driverCache.at = 0;
    log(`[Connector] Added network printer "${added.name}" (${added.ip}) using the installed driver "${added.driver}".`);
    return added;
  },
  shutdown: async () => {
    log('[Connector] Replacing running instance for updated PrintFlow package...');
    running = false;
    cleanupPid();
    await Promise.all([...workers.values()].map(w => w.stop().catch(() => { })));
    if (bridgeServer) await new Promise(resolve => bridgeServer.close(resolve));
    setTimeout(() => process.exit(0), 100);
  }
};
const envPairTok = (process.env.PRINTFLOW_PAIRING_TOKEN || process.env.SMARTPRINT_PAIRING_TOKEN || '').trim();
const hasFreshPairingEnv = Boolean(envPairTok && config.UsedPairingToken !== envPairTok);
const extraOrigins = String(process.env.PRINTFLOW_TRUSTED_ORIGINS || process.env.SMARTPRINT_TRUSTED_ORIGINS || '').split(',').filter(Boolean);
const preferredBridgePort = Number(process.env.PRINTFLOW_BRIDGE_PORT || process.env.SMARTPRINT_BRIDGE_PORT) || BRIDGE_PORT;
for (const candidatePort of [preferredBridgePort, preferredBridgePort + 1, preferredBridgePort + 2]) {
  try {
    bridgeServer = await startBridge(bridgeTarget, { port: candidatePort, extraOrigins, log });
    break;
  } catch (err) {
    if (err.code === 'EADDRINUSE') {
      let sameApp = false;
      try {
        const res = await fetch(`http://127.0.0.1:${candidatePort}/status?printers=0`, {
          headers: { Origin: 'http://127.0.0.1' },
          signal: AbortSignal.timeout(1200)
        });
        const info = await res.json().catch(() => ({}));
        sameApp = info?.app === 'printflow-connector';
      } catch { }
      if (sameApp && hasFreshPairingEnv) {
        log(`[Connector] Handing over local bridge port ${candidatePort} from older PrintFlow connector for new pairing...`);
        await fetch(`http://127.0.0.1:${candidatePort}/shutdown`, {
          method: 'POST',
          headers: { Origin: 'http://127.0.0.1', 'X-PrintFlow-Takeover': '1' },
          signal: AbortSignal.timeout(1500)
        }).catch(() => { });
        for (let w = 0; w < 8; w++) {
          await new Promise(resolve => setTimeout(resolve, 300));
          try {
            bridgeServer = await startBridge(bridgeTarget, { port: candidatePort, extraOrigins, log });
            break;
          } catch (retryErr) {
            if (retryErr.code !== 'EADDRINUSE') break;
          }
        }
        if (bridgeServer) break;
      }
      if (sameApp) {
        log(`[Connector] Another PrintFlow connector is already running on this PC (port ${candidatePort}). Exiting.`);
        cleanupPid();
        process.exit(0);
      }
      log(`[Connector] Port ${candidatePort} is occupied by another app; trying next port...`);
      continue;
    }
    log(`[Connector] Dashboard link unavailable: ${err.message}`);
    break;
  }
}
if (!bridgeServer) {
  log('[Connector] Local bridge port unavailable; continuing in Cloud-Relay mode.');
}
log('============================================================');

// Clean up stale files older than 10 minutes
for (const name of await readdir(root)) {
  if (!/^[a-f0-9-]{36}\.pdf$/.test(name)) continue;
  const path = join(root, name);
  try {
    const info = await stat(path);
    if (info.isFile() && Date.now() - info.mtimeMs > 600000) await unlink(path);
  } catch { }
}

async function prepareJob(job, worker) {
  if (!processorSecret) { console.log(`[Preview] Skipping local processor for job ${job.id} (processor secret not configured).`); return; }
  const files = [];
  for (const file of job.files) {
    const chunks = [];
    for (let part = 0; part < Math.ceil(file.size / 1048576); part++) chunks.push((await worker.request(`/api/device/preparations/${job.id}/files/${file.id}/${part}`, { binary: true })).bytes);
    files.push({ data: Buffer.concat(chunks).toString('base64'), name: file.name });
  }
  const response = await fetch('http://127.0.0.1:4000/prepare', {
    method: 'POST',
    headers: { Authorization: `Bearer ${processorSecret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ files, options: job.options }),
    signal: AbortSignal.timeout(125000)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Scanner or converter failed.');
  const bytes = Buffer.from(result.data, 'base64');
  await worker.request(`/api/device/preparations/${job.id}/result`, { method: 'POST', body: { size: bytes.length } });
  for (let start = 0, part = 0; start < bytes.length; start += 1048576, part++) {
    await worker.request(`/api/device/preparations/${job.id}/result/${part}`, { method: 'PUT', body: { data: bytes.subarray(start, start + 1048576).toString('base64') } });
  }
  await worker.request(`/api/device/preparations/${job.id}/complete`, { method: 'POST', body: { pages: result.pages } });
  console.log(`[Preview] Preparation complete for job ${job.id}`);
}

let running = true;
process.on('SIGINT', () => { running = false; cleanupPid(); console.log('\nStopping connector...'); });
process.on('SIGTERM', () => { running = false; cleanupPid(); console.log('\nStopping connector...'); });
process.on('exit', cleanupPid);

// Resolve linked printers, SumatraPDF engine, and stale spooler cleanup after the HTTP bridge is live.
await resolveConfiguredPrinters();
if (!workers.size) log('[Connector] Not linked yet. Open the Printers page on this PC and click Connect on each printer you want to use.');
else log(`  Status      : ONLINE · Listening for shop print jobs on ${workers.size} printer${workers.size === 1 ? '' : 's'}...`);
if (!sumatra) {
  ensureSumatraPDF().then(resolved => {
    if (resolved) {
      sumatra = resolved;
      const cur = normalizeConfig(loadConfig());
      saveConfig({ ...cur, Sumatra: resolved }).catch(() => { });
      log(`[Connector] SumatraPDF ready: ${resolved}`);
    }
  }).catch(() => { });
}

// Clean up old print jobs asynchronously after startup so initial pairing/scan stays fast.
const clearStale = () => clearStaleConnectorJobs(root, { log }).catch(() => 0);
setTimeout(clearStale, 3000).unref?.();
const staleCleaner = setInterval(clearStale, 10 * 60000);
if (workers.size) scanAndReportLocalPrinters().catch(() => { });
const printerScanner = setInterval(() => scanAndReportLocalPrinters(), 60000);
// While a printer is held back by a fault, look more often, so jobs resume seconds after paper is added.
const faultScanner = setInterval(() => { if ([...workers.values()].some(w => w.health?.blocking)) scanAndReportLocalPrinters({ maxAge: 8000 }); }, 12000);
const keepAwake = createKeepAwake({ log });
keepAwake.set(workers.size > 0);
const awakeCheck = setInterval(() => keepAwake.set(running && workers.size > 0), 15000);

// Conversion can take minutes, so it has its own loop, outside the paid-print workers. Any linked printer's key may
// claim a preparation (they belong to the shop, not to one printer).
const idleDelay = (streak, base, max) => Math.min(max, base + Math.floor(streak / 10) * 500);
async function preparationLoop() {
  let idleStreak = 0;
  while (running && processorSecret) {
    const worker = [...workers.values()].find(w => !w.authFailed);
    if (!worker) { await new Promise(resolve => setTimeout(resolve, 5000)); continue; }
    try {
      const preparation = await worker.request('/api/device/preparations/claim', { method: 'POST' });
      if (preparation) {
        idleStreak = 0;
        try { await prepareJob(preparation, worker); }
        catch {
          await worker.request(`/api/device/preparations/${preparation.id}/fail`, { method: 'POST', body: { error: 'The shop computer could not convert this file. Please export it as PDF and retry.' } }).catch(() => { });
        }
        continue;
      }
    } catch (prepErr) { log(`[Preview] Preparation loop notice: ${prepErr.message}`); }
    idleStreak++;
    if (running) await new Promise(resolve => setTimeout(resolve, idleDelay(idleStreak, 1500, 3000)));
  }
}
const preparing = preparationLoop();
for (const worker of workers.values()) worker.start();

// Auto-register via baked PRINTFLOW_PAIRING_TOKEN / SMARTPRINT_PAIRING_TOKEN (from downloaded ZIP .env)
// or auto-connect newly detected ready printers for an already-paired connector.
if (hasFreshPairingEnv) {
  await registerCloudRelay({ url: base, pairingToken: envPairTok }).catch(err => {
    log(`[Connector] Auto-pairing notice: ${err.message}`);
  });
} else if (connectorToken) {
  await syncAutoConnectPrinters({ force: true }).catch(err => {
    log(`[Connector] Auto-connect notice: ${err.message}`);
  });
}

async function cloudRelayLoop() {
  while (running) {
    let hadCmd = false;
    try { hadCmd = await cloudRelayTick(); } catch { }
    if (running) await new Promise(resolve => setTimeout(resolve, hadCmd ? 1000 : 5000));
  }
}
const relaying = cloudRelayLoop();
while (running) await new Promise(resolve => setTimeout(resolve, 1000));

await Promise.all([preparing, relaying]);
await Promise.all([...workers.values()].map(w => w.stop()));
clearInterval(printerScanner);
clearInterval(staleCleaner);
