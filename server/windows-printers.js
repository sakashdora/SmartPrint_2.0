import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { classifyConnection, guessCapabilities } from './printer-capabilities.js';
import { classifyPrinterHealth } from './printer-health.js';

const runExec = promisify(execFile);

export const shopScannedPrinters = new Map();
export const MAX_SCANNED_PRINTERS = 50;

export function getScannedPrinters(shopId) {
  const entry = shopScannedPrinters.get(shopId);
  if (!entry) return [];
  if (Array.isArray(entry)) return entry;
  // Two shop PCs often have a printer with the same Windows name: they are different entries.
  const merged = new Map();
  for (const [source, list] of entry) {
    for (const p of list) {
      const id = `${p?.connectorId || source}\n${p?.name}`;
      if (p && p.name && !merged.has(id)) merged.set(id, p);
    }
  }
  return Array.from(merged.values()).slice(0, MAX_SCANNED_PRINTERS);
}

export function setScannedPrinters(shopId, sourceKey, list) {
  let entry = shopScannedPrinters.get(shopId);
  if (!(entry instanceof Map)) {
    entry = new Map(Array.isArray(entry) && entry.length ? [['default', entry]] : []);
    shopScannedPrinters.set(shopId, entry);
  }
  entry.set(sourceKey || 'default', list);
}

export function clearScannedPrinters(shopId, sourceKey = null) {
  if (!sourceKey) {
    shopScannedPrinters.delete(shopId);
    return;
  }
  const entry = shopScannedPrinters.get(shopId);
  if (entry instanceof Map) {
    entry.delete(sourceKey);
    if (!entry.size) shopScannedPrinters.delete(shopId);
  } else {
    shopScannedPrinters.delete(shopId);
  }
}

// Scanned printer reports are client-supplied and kept in memory, so keep only bounded primitive fields.
export function cleanPrinterList(list) {
  const result = [];
  for (const p of Array.isArray(list) ? list : []) {
    if (!p || typeof p.name !== 'string' || !p.name.trim()) continue;
    const item = {};
    for (const [k, v] of Object.entries(p).slice(0, 40)) {
      if (typeof v === 'string') item[k] = v.slice(0, 200);
      else if (typeof v === 'number' || typeof v === 'boolean') item[k] = v;
      else if (k === 'paperSizes' && Array.isArray(v)) item.paperSizes = v.slice(0, 12).map(s => String(s).slice(0, 40)).filter(Boolean);
    }
    item.name = p.name.trim().slice(0, 200);
    // The printers page renders these flags unescaped inside attributes, so they must be real booleans.
    for (const flag of ['isWifi', 'isWired', 'isDefault', 'color', 'duplex', 'shared', 'verified']) if (flag in item) item[flag] = item[flag] === true;
    result.push(item);
    if (result.length >= MAX_SCANNED_PRINTERS) break;
  }
  return result;
}

export function formatPrinterList(rawList) {
  return rawList
    .filter(p => p && p.Name && !/OneNote|Fax|Microsoft XPS/i.test(p.Name))
    .map(p => {
      const port = String(p.PortName || '').trim();
      const driver = String(p.DriverName || '').trim();
      const name = String(p.Name || '').trim();
      const { kind: connectionKind, connectionType, isWifi, isWired } = classifyConnection({ name, port, driver, shared: Boolean(p.Shared) });
      const guess = guessCapabilities(name, driver);
      const usbPresent = typeof p.UsbPresent === 'boolean' ? p.UsbPresent : null;
      const workOffline = p.WorkOffline === true;
      const health = classifyPrinterHealth(p.PrinterStatus ?? p.status ?? null, { usbPresent, workOffline });
      return {
        name,
        portName: port,
        driverName: driver,
        connectionKind,
        connectionType,
        isWifi,
        isWired,
        isVirtual: connectionKind === 'virtual',
        isDefault: Boolean(p.Default || p.IsDefault),
        status: health.blocking ? 'Offline' : 'Ready',
        windowsState: health.state,
        windowsStateLabel: health.label,
        windowsBlocking: health.blocking,
        usbPresent,
        workOffline,
        color: typeof p.color === 'boolean' ? p.color : guess.color,
        duplex: typeof p.duplex === 'boolean' ? p.duplex : guess.duplex
      };
    });
}

let winPrintersCache = { at: 0, promise: null, value: null };
export async function scanWindowsPrinters({ fresh = false } = {}) {
  if (process.platform !== 'win32') return [];
  if (!fresh && winPrintersCache.value && Date.now() - winPrintersCache.at < 20000) return winPrintersCache.value;
  if (!fresh && winPrintersCache.promise) return winPrintersCache.promise;
  const run = (async () => {
    try {
      const ps = [
        "$ErrorActionPreference = 'SilentlyContinue'",
        '$def = (Get-CimInstance -ClassName Win32_Printer -Filter "Default=TRUE" | Select-Object -First 1).Name',
        '$offline = @{}; foreach ($c in @(Get-CimInstance -ClassName Win32_Printer)) { $offline[$c.Name] = [bool]$c.WorkOffline }',
        '$nodes = $null; try { $nodes = @(Get-PnpDevice -PresentOnly -ErrorAction Stop | Where-Object { $_.InstanceId -like "USBPRINT*" } | ForEach-Object { $_.InstanceId }) } catch { $nodes = $null }',
        '$queues = @(Get-Printer -ErrorAction Stop)',
        '$list = @(foreach ($p in $queues) { $usb = $null; if (($null -ne $nodes) -and ($p.PortName -match "^USB[0-9]+$")) { $usb = [bool](@($nodes | Where-Object { $_ -like ("*&" + $p.PortName) }).Count) }; [pscustomobject]@{ Name = $p.Name; PrinterStatus = $p.PrinterStatus; PortName = $p.PortName; DriverName = $p.DriverName; Default = ($p.Name -eq $def); Shared = [bool]$p.Shared; WorkOffline = [bool]$offline[$p.Name]; UsbPresent = $usb } })',
        'ConvertTo-Json -Compress -InputObject $list'
      ].join('; ');
      let rawList = null;
      try {
        const { stdout } = await runExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 10000, windowsHide: true });
        const parsed = JSON.parse(String(stdout || '').trim() || '[]');
        const arr = (Array.isArray(parsed) ? parsed : [parsed]).filter(p => p && p.Name);
        if (arr.length) rawList = arr;
      } catch {}

      if (!rawList) {
        const readValue = async (path, value, timeout) => {
          try {
            const { stdout } = await runExec('reg.exe', ['query', path, '/v', value], { timeout, windowsHide: true });
            return stdout.match(new RegExp(`${value}\\s+REG_SZ\\s+(.*)`, 'i'))?.[1].trim() || '';
          } catch { return ''; }
        };
        const [defDevice, { stdout }] = await Promise.all([
          readValue('HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Windows', 'Device', 3000),
          runExec('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Devices'], { timeout: 3000, windowsHide: true })
        ]);
        const defPrinter = defDevice.split(',')[0].trim();
        if (!stdout || !stdout.trim()) return [];

        const lines = stdout.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('HKEY_'));
        const entries = [];
        for (const line of lines) {
          const parts = line.split(/\s{2,}REG_SZ\s{2,}/);
          if (!parts || !parts[0]) continue;
          const name = parts[0].trim();
          if (!name || /OneNote|Fax|Microsoft XPS/i.test(name)) continue;
          entries.push({ name, parts });
        }

        rawList = await Promise.all(entries.map(async ({ name, parts }) => {
          const key = `HKLM\\SYSTEM\\CurrentControlSet\\Control\\Print\\Printers\\${name}`;
          let [port, driver] = await Promise.all([readValue(key, 'Port', 1500), readValue(key, 'Printer Driver', 1500)]);
          if (!port && parts[1]) port = (parts[1].split(',')[1] || '').trim();
          return {
            Name: name,
            PortName: port,
            DriverName: driver || name,
            PrinterStatus: 'Ready',
            IsDefault: Boolean(defPrinter && (name.toLowerCase() === defPrinter.toLowerCase()))
          };
        }));
      }

      const list = formatPrinterList(rawList);
      winPrintersCache = { at: Date.now(), promise: null, value: list };
      return list;
    } catch {
      winPrintersCache = { ...winPrintersCache, promise: null };
      return [];
    }
  })();
  winPrintersCache = { ...winPrintersCache, promise: run };
  return run;
}

export function isLocalRequest(req) {
  const address = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  if (!['127.0.0.1', '::1'].includes(address)) return false;
  if (req.headers['x-forwarded-for'] || req.headers['x-forwarded-host'] || req.headers.forwarded || req.headers['x-real-ip']) return false;
  const host = String(req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  return ['localhost', '127.0.0.1', '::1'].includes(host);
}
