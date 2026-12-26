import { existsSync } from 'node:fs';
import { mkdir, writeFile, unlink, stat } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isVirtualPrinter } from '../server/printer-capabilities.js';

const run = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));

export async function ensureSumatraPDF() {
  if (process.platform !== 'win32') return null;
  const localApp = process.env.LOCALAPPDATA || '.';
  const candidatePaths = [
    process.env.SUMATRA_PATH,
    join(localApp, 'PrintFlowConnector', 'SumatraPDF.exe'),
    join(__dirname, 'bin', 'SumatraPDF.exe'),
    join(__dirname, 'SumatraPDF.exe'),
    'C:\\Program Files\\SumatraPDF\\SumatraPDF.exe',
    'C:\\Program Files (x86)\\SumatraPDF\\SumatraPDF.exe'
  ].filter(Boolean);

  for (const p of candidatePaths) {
    if (existsSync(p)) {
      try {
        const info = await stat(p);
        if (info.isFile() && info.size > 100000) {
          return resolve(p);
        }
      } catch {}
    }
  }

  // Auto-download or copy portable SumatraPDF to %LOCALAPPDATA%\PrintFlowConnector\SumatraPDF.exe
  const targetDir = resolve(localApp, 'PrintFlowConnector');
  await mkdir(targetDir, { recursive: true });
  const targetExe = join(targetDir, 'SumatraPDF.exe');
  const legacyCached = join(localApp, 'SmartPrintConnector', 'SumatraPDF.exe');
  if (existsSync(legacyCached)) {
    try {
      const info = await stat(legacyCached);
      if (info.isFile() && info.size > 100000) {
        const { copyFileSync } = await import('node:fs');
        copyFileSync(legacyCached, targetExe);
        console.log(`[SumatraPDF] Reused local verified binary into ${targetExe}`);
        return targetExe;
      }
    } catch {}
  }
  const tempZip = join(targetDir, 'sumatra_portable.zip');

  const downloadUrls = [
    'https://files.sumatrapdfreader.org/software/sumatrapdf/rel/3.5.2/SumatraPDF-3.5.2-64.zip',
    'https://www.sumatrapdfreader.org/dl/rel/3.5.2/SumatraPDF-3.5.2-64.zip'
  ];

  for (const url of downloadUrls) {
    try {
      console.log(`[SumatraPDF] Downloading portable helper from ${url}...`);
      const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
      if (!response.ok) continue;
      const arrayBuffer = await response.arrayBuffer();
      await writeFile(tempZip, Buffer.from(arrayBuffer));

      // Extract using native Windows tar.exe (no PowerShell needed)
      await run('tar.exe', ['-xf', tempZip, '-C', targetDir], { timeout: 45000, windowsHide: true });

      await unlink(tempZip).catch(() => {});

      if (!existsSync(targetExe)) {
        const { readdirSync, copyFileSync } = await import('node:fs');
        const files = readdirSync(targetDir);
        const match = files.find(f => /^SumatraPDF.*\.exe$/i.test(f));
        if (match) {
          copyFileSync(join(targetDir, match), targetExe);
        }
      }

      if (existsSync(targetExe)) {
        console.log(`[SumatraPDF] Portable SumatraPDF verified at ${targetExe}`);
        return targetExe;
      }
    } catch (err) {
      console.warn(`[SumatraPDF] Download attempt failed: ${err.message}`);
      await unlink(tempZip).catch(() => {});
    }
  }

  return null;
}

// Get-Printer's PrinterStatus is the Windows spooler bitmask (PRINTER_STATUS_*). Only the OFFLINE bit
// means jobs cannot reach the printer; busy, printing, warming up, power save or toner low still print.
// Matching the whole value against 0 used to treat an idle HP LaserJet in power save as unusable.
const STATUS_BITS = [
  [0x80, 'Offline'], [0x1, 'Paused'], [0x2, 'Error'], [0x8, 'Paper jam'], [0x10, 'Paper out'],
  [0x40, 'Paper problem'], [0x400000, 'Door open'], [0x100000, 'Needs attention'], [0x40000, 'No toner'],
  [0x20000, 'Toner low'], [0x400, 'Printing'], [0x4000, 'Processing'], [0x200, 'Busy'],
  [0x10000, 'Warming up'], [0x8000, 'Initializing'], [0x1000000, 'Power save'], [0x2000, 'Waiting']
];
export function checkPrinterStatus(codeOrStr) {
  if (codeOrStr == null || codeOrStr === '') return { status: 'Unknown', isOffline: false };
  if (typeof codeOrStr === 'string' && !/^\d+$/.test(codeOrStr)) {
    if (/offline/i.test(codeOrStr)) return { status: 'Offline', isOffline: true };
    if (/^(normal|ready|idle)$/i.test(codeOrStr)) return { status: 'Ready', isOffline: false };
    return { status: codeOrStr, isOffline: false };
  }
  const code = Number(codeOrStr);
  if (!Number.isInteger(code) || code === 0) return { status: 'Ready', isOffline: false };
  if (code & 0x80) return { status: 'Offline', isOffline: true };
  const label = STATUS_BITS.find(([bit]) => code & bit)?.[1];
  // Activity bits are a working printer; problem bits are reported but the spooler still queues.
  if (!label || /Printing|Processing|Busy|Warming|Initializing|Power save|Waiting|Toner low/.test(label)) return { status: 'Ready', isOffline: false, detail: label };
  return { status: label, isOffline: false };
}

const GENERIC_WORDS = new Set(['printer', 'printers', 'series', 'usb', 'wifi', 'wireless', 'network', 'copy', 'redirected', 'class', 'driver', 'pcl', 'pcl5', 'pcl6', 'ps', 'xl', 'gdi', 'universal', 'upd', 'the', 'and', 'on']);
function modelTokens(name) {
  return String(name || '').toLowerCase()
    .replace(/hewlett[\s-]*packard/g, 'hp')
    .replace(/\((copy|redirected)\s*\d+\)/g, ' ')
    .split(/[^a-z0-9]+/)
    .filter(t => t && !GENERIC_WORDS.has(t) && !/^\d$/.test(t));
}

// Ranks installed printers against the configured name. Model numbers (tokens with a digit, such as
// "1020" or "t820dw") must all match; a brand-only name ("HP Printer") matches any printer of that brand.
function similarPrinters(targetName, list) {
  const target = modelTokens(targetName);
  if (!target.length) return [];
  const models = target.filter(t => /\d/.test(t));
  const words = models.length ? models : target;
  return list.filter(p => {
    const have = new Set([...modelTokens(p.Name), ...modelTokens(p.DriverName)]);
    return words.every(t => have.has(t) || [...have].some(h => h.length > 3 && t.length > 3 && (h.includes(t) || t.includes(h))));
  });
}

export function isPhysicalPrinter(p) {
  return Boolean(p?.Name) && !isVirtualPrinter({ name: p.Name, port: p.PortName, driver: p.DriverName });
}

// Prefers a printer that is online, then a USB cable, then the Windows default.
function bestOf(list) {
  const score = p => (checkPrinterStatus(p.PrinterStatus).isOffline ? 0 : 4) + (/^(USB|DOT4)/i.test(String(p.PortName || '')) ? 2 : 0) + (p.Default ? 1 : 0);
  return [...list].sort((a, b) => score(b) - score(a))[0];
}

// Picks the Windows printer to print to. An exact name wins (switching to an online copy if it is
// offline). Otherwise a printer of the same model or brand, then the Windows default, then any real
// printer. Software printers (PDF, OneNote, PaperPort, AnyDesk, ...) are never picked as a fallback:
// a job sent there "succeeds" while no paper comes out.
export function pickPrinter(targetName, printerList = []) {
  const list = printerList.filter(p => p && p.Name);
  const exact = targetName && list.find(p => p.Name.toLowerCase() === String(targetName).toLowerCase());
  if (exact) {
    const res = resolveActivePrinter(exact.Name, list);
    return { name: res.name, switched: res.switched, reason: res.reason, status: res.status };
  }
  const physical = list.filter(isPhysicalPrinter);
  const similar = targetName ? similarPrinters(targetName, physical) : [];
  if (similar.length) {
    const chosen = bestOf(similar);
    return { name: chosen.Name, switched: true, status: checkPrinterStatus(chosen.PrinterStatus).status, reason: `Printer "${targetName}" is not installed under that exact name. Using matching Windows printer "${chosen.Name}".` };
  }
  const def = physical.find(p => p.Default);
  const chosen = def && !checkPrinterStatus(def.PrinterStatus).isOffline ? def : bestOf(physical);
  if (chosen) {
    return { name: chosen.Name, switched: true, status: checkPrinterStatus(chosen.PrinterStatus).status, reason: `${targetName ? `Printer "${targetName}" was not found.` : 'No printer configured.'} Using ${chosen === def ? 'the Windows default printer' : 'the connected printer'} "${chosen.Name}".` };
  }
  return { name: '', switched: false, status: 'Unknown', reason: 'No physical printer is installed in Windows.' };
}

export function resolveActivePrinter(targetName, printerList = []) {
  if (!targetName) return { name: '', status: 'Unknown', switched: false };
  const exact = printerList.find(p => p.Name && p.Name.toLowerCase() === targetName.toLowerCase());
  
  if (!exact) {
    return { name: targetName, status: 'Unknown', switched: false };
  }

  const { status, isOffline } = checkPrinterStatus(exact.PrinterStatus);
  if (!isOffline) {
    return { name: exact.Name, status: 'Ready', switched: false, port: exact.PortName };
  }

  // Exact configured printer is OFFLINE! Look for active counterpart (e.g. same driver or model)
  const baseModel = exact.Name.replace(/\s*\(copy\s*\d+\)|\s*USB|\s*WiFi|\s*Network|\s*\(.*?\)/gi, '').trim().toLowerCase();
  const onlineCounterpart = printerList.find(p => {
    if (p.Name === exact.Name) return false;
    const { isOffline: counterOffline } = checkPrinterStatus(p.PrinterStatus);
    if (counterOffline) return false;
    const pModel = (p.Name || '').replace(/\s*\(copy\s*\d+\)|\s*USB|\s*WiFi|\s*Network|\s*\(.*?\)/gi, '').trim().toLowerCase();
    const sameDriver = exact.DriverName && p.DriverName && exact.DriverName.toLowerCase() === p.DriverName.toLowerCase();
    return sameDriver || (baseModel && pModel && (baseModel === pModel || pModel.includes(baseModel) || baseModel.includes(pModel)));
  });

  if (onlineCounterpart) {
    return {
      name: onlineCounterpart.Name,
      status: 'Ready',
      switched: true,
      reason: `Configured printer "${exact.Name}" is Offline. Switched to online counterpart "${onlineCounterpart.Name}".`,
      port: onlineCounterpart.PortName
    };
  }

  return { name: exact.Name, status: 'Offline', switched: false, port: exact.PortName };
}

export async function setDefaultWindowsPrinter(printerName) {
  if (process.platform !== 'win32') return false;
  const target = String(printerName || '').trim();
  if (!target) throw new Error('Printer name is required.');
  await run('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    '$ErrorActionPreference = "Stop"; $p = Get-CimInstance -ClassName Win32_Printer | Where-Object { $_.Name -eq $env:SMARTPRINT_TARGET } | Select-Object -First 1; if (-not $p) { throw "Printer not found in Windows." }; $r = Invoke-CimMethod -InputObject $p -MethodName SetDefaultPrinter; if ($r.ReturnValue -ne 0) { throw "Windows refused default printer change ($($r.ReturnValue))." }'
  ], { timeout: 15000, windowsHide: true, env: { ...process.env, SMARTPRINT_TARGET: target } });
  return true;
}

export async function getWindowsPrinters({ throwOnError = false } = {}) {
  if (process.platform !== 'win32') return [];
  // Get-Printer has no Default property, so the Windows default printer comes from Win32_Printer.
  // PowerShell can take several seconds to start on a busy shop PC, so allow a generous timeout.
  //
  // PrinterStatus alone cannot tell whether a USB printer is plugged in: Windows keeps reporting an unplugged USB printer
  // as normal. So two more facts are read: WorkOffline ("Use Printer Offline", which Windows also sets itself when it
  // cannot reach the printer) and UsbPresent, whether the USB device behind a USB00x port is currently attached
  // (true / false; null when the port is not a USB port or Windows could not enumerate devices).
  const ps = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    '$def = (Get-CimInstance -ClassName Win32_Printer -Filter "Default=TRUE" | Select-Object -First 1).Name',
    '$offline = @{}; foreach ($c in @(Get-CimInstance -ClassName Win32_Printer)) { $offline[$c.Name] = [bool]$c.WorkOffline }',
    '$ports = @{}; foreach ($pt in @(Get-PrinterPort)) { $ports[$pt.Name] = [pscustomobject]@{ Monitor = $pt.PortMonitor; Host = $pt.PrinterHostAddress } }',
    '$nodes = $null; try { $nodes = @(Get-PnpDevice -PresentOnly -ErrorAction Stop | Where-Object { $_.InstanceId -like "USBPRINT*" } | ForEach-Object { $_.InstanceId }) } catch { $nodes = $null }',
    'try { $queues = @(Get-Printer -ErrorAction Stop) } catch { Write-Error -ErrorRecord $_ -ErrorAction Continue; exit 1 }',
    '$list = @(foreach ($p in $queues) { $usb = $null; if (($null -ne $nodes) -and ($p.PortName -match "^USB[0-9]+$")) { $usb = [bool](@($nodes | Where-Object { $_ -like ("*&" + $p.PortName) }).Count) }; $ptInfo = $ports[$p.PortName]; [pscustomobject]@{ Name = $p.Name; PrinterStatus = $p.PrinterStatus; PortName = $p.PortName; PortMonitor = $ptInfo.Monitor; PrinterHostAddress = $ptInfo.Host; DriverName = $p.DriverName; Default = ($p.Name -eq $def); Shared = [bool]$p.Shared; ShareName = $p.ShareName; Location = $p.Location; JobCount = [int]$p.JobCount; Type = [string]$p.Type; WorkOffline = [bool]$offline[$p.Name]; UsbPresent = $usb } })',
    'ConvertTo-Json -Compress -InputObject $list'
  ].join('; ');
  try {
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 25000, windowsHide: true });
    const parsed = JSON.parse(stdout);
    return (Array.isArray(parsed) ? parsed : [parsed]).filter(p => p && p.Name);
  } catch (err) {
    if (throwOnError) throw new Error('Windows could not read the printer queues. Check the Print Spooler service and try scanning again.', { cause: err });
    return [];
  }
}

// Which Windows printer a job goes to. Normally a missing or offline printer is replaced by a similar one (a USB printer
// moved to another socket comes back as "... (Copy 1)"). With several printers on one PC that would send a colour job
// meant for one printer to another, so `strict` uses exactly the named printer or fails with a clear message.
export function selectPrintTarget(printerName, installed, { strict = false } = {}) {
  if (strict) {
    const exact = installed.find(p => p?.Name && p.Name.toLowerCase() === String(printerName ?? '').toLowerCase());
    if (!exact) throw new Error(`Printer "${printerName}" is not installed in Windows on this PC. Install its driver, print a Windows test page, then reconnect it in SmartPrint.`);
    if (checkPrinterStatus(exact.PrinterStatus).isOffline) throw new Error(`Printer "${exact.Name}" is Offline in Windows (Port: ${exact.PortName || 'Unknown'}). Check its power and cable or WiFi connection.`);
    return { name: exact.Name, status: 'Ready', switched: false };
  }
  const resolution = pickPrinter(printerName, installed);
  if (!resolution.name) throw new Error(`${resolution.reason} Install the printer driver and print a Windows test page first.`);
  if (resolution.status === 'Offline') {
    const port = installed.find(p => p.Name === resolution.name)?.PortName;
    throw new Error(`Printer "${resolution.name}" is Offline in Windows (Port: ${port || 'Unknown'}). Check the USB cable and power. If the cable was moved to another USB socket, open Printer properties > Ports and tick the active USB00x port.`);
  }
  return resolution;
}

// Hands the PDF to the first print engine that accepts it, always with the customer's settings. An engine that
// cannot apply settings is used only when leaving them out changes nothing the customer paid for.
export async function submitPdf({ pdfPath, targetPrinter, options = {}, sumatraPath = null, exec = run, findHelper = ensureSumatraPDF, windows = process.platform === 'win32', exists = existsSync }) {
  const copies = Math.max(1, Number(options.copies) || 1);
  const plain = copies === 1 && !options.duplex;
  const settings = [options.color === 'color' ? 'color' : 'monochrome', options.duplex ? 'duplex' : 'simplex', `${copies}x`, 'paper=A4', 'fit'].join(',');
  let lastError = null;
  const attempt = async (method, file, args, opts) => {
    try {
      await exec(file, args, { windowsHide: true, maxBuffer: 65536, ...opts });
      return method;
    } catch (error) {
      // Stopped by the time limit: the job may already be in the Windows queue. Sending it again could print it twice.
      if (error.killed || error.signal || error.code === 'ETIMEDOUT') throw new Error(`Printing to "${targetPrinter}" took too long, so it is not known whether it printed. Check the printer before printing it again.`);
      console.warn(`[Print Helper] ${method} failed: ${error.message}`);
      lastError = error;
      return null;
    }
  };
  const sumatra = (method, exe, withSettings) => attempt(method, exe, ['-print-to', targetPrinter, ...(withSettings ? ['-print-settings', settings] : []), '-silent', pdfPath], { timeout: 180000 });

  if (sumatraPath && exists(sumatraPath)) {
    const done = await sumatra('sumatrapdf-settings', sumatraPath, true) || (plain && await sumatra('sumatrapdf-simple', sumatraPath, false));
    if (done) return done;
  }
  const helper = await findHelper();
  if (helper && exists(helper) && helper !== sumatraPath) {
    const done = await sumatra('sumatrapdf-portable', helper, true) || (plain && await sumatra('sumatrapdf-portable', helper, false));
    if (done) return done;
  }
  if (windows && plain) {
    console.log(`[Print Helper] Falling back to Windows native spooler for "${targetPrinter}"...`);
    // Paths and printer names travel in environment variables, never inside the command text.
    const psCommand = 'Start-Process -FilePath $env:SMARTPRINT_PDF -Verb PrintTo -ArgumentList (\'"\' + $env:SMARTPRINT_TARGET + \'"\') -Wait -PassThru -WindowStyle Hidden';
    const done = await attempt('powershell-spooler', 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCommand], { timeout: 60000, env: { ...process.env, SMARTPRINT_PDF: pdfPath, SMARTPRINT_TARGET: targetPrinter } });
    if (done) return done;
  }
  const wanted = [copies > 1 && `${copies} copies`, options.duplex && 'two-sided'].filter(Boolean).join(', ');
  throw new Error(`Could not print to "${targetPrinter}"${wanted ? ` with these settings (${wanted})` : ''}. ${lastError ? lastError.message.split(/\r?\n/)[0].slice(0, 150) : 'No working print engine is available.'}`);
}

export async function printPdfToWindowsPrinter({ pdfPath, printerName, options = {}, sumatraPath = null, strict = false }) {
  if (!existsSync(pdfPath)) {
    throw new Error(`Print file not found at ${pdfPath}`);
  }
  let targetPrinter = printerName || '';
  if (process.platform === 'win32') {
    const installed = await getWindowsPrinters();
    if (installed.length) {
      // Re-resolved for every job: a USB printer moved to another socket (common with the HP LaserJet
      // 1020/P1108) is reinstalled by Windows as "... (Copy 1)" on a new USB port.
      const resolution = selectPrintTarget(printerName, installed, { strict });
      if (resolution.switched) console.log(`[Print Helper] ${resolution.reason}`);
      targetPrinter = resolution.name;
    }
  }

  if (!targetPrinter) throw new Error('No printer is installed in Windows. Install the printer driver and print a Windows test page first.');

  const printMethod = await submitPdf({ pdfPath, targetPrinter, options, sumatraPath });

  // Windows accepts a job even when the printer is unplugged or off, and would print it whenever the
  // cable is connected again, long after the owner gave up on it. Wait until the printer takes the job;
  // if it does not, take the job back out of the Windows queue and report the failure.
  if (process.platform === 'win32') await waitForPrinterToTakeJob(targetPrinter, pdfPath);

  return { method: printMethod, printer: targetPrinter };
}

const LIST_JOBS = 'ConvertTo-Json -Compress -InputObject @(Get-PrintJob -PrinterName $env:SMARTPRINT_TARGET -ErrorAction Stop | Select-Object Id, DocumentName, PagesPrinted, @{ n = "JobStatus"; e = { [string]$_.JobStatus } }, @{ n = "Submitted"; e = { $_.SubmittedTime.ToUniversalTime().ToString("o") } })';
export { listJobs as listPrintJobs }; // used by the v3 agent to follow a job to the end
async function listJobs(printerName) {
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', LIST_JOBS], { timeout: 15000, windowsHide: true, env: { ...process.env, SMARTPRINT_TARGET: printerName } });
  const parsed = JSON.parse(stdout.trim() || '[]');
  return (Array.isArray(parsed) ? parsed : [parsed]).filter(Boolean);
}
export { removeJob as removePrintJob };
async function removeJob(printerName, id) {
  await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Remove-PrintJob -PrinterName $env:SMARTPRINT_TARGET -ID ([int]$env:SMARTPRINT_JOB) -Confirm:$false -ErrorAction Stop'], { timeout: 15000, windowsHide: true, env: { ...process.env, SMARTPRINT_TARGET: printerName, SMARTPRINT_JOB: String(id) } });
}

// Pure decision for one poll of the Windows queue, so it can be tested without a printer.
// Returns 'taken' (left the queue or started printing), 'wait', 'cancel' (the printer never started it).
export function spoolerVerdict(jobs, fileName, { idleMs, idleLimit }) {
  const own = jobs.find(j => String(j.DocumentName || '').toLowerCase().includes(fileName.toLowerCase()));
  if (!own) return { verdict: 'taken' };
  // An unplugged USB printer shows "Error, Printing": the spooler tried the port and nothing was printed.
  const problem = status => /Error|Offline|Blocked|Paper|Intervention|Paused/i.test(String(status));
  const progressing = j => Number(j.PagesPrinted) > 0 || (/Printing|Printed|Complete/i.test(String(j.JobStatus)) && !problem(j.JobStatus));
  if (progressing(own)) return { verdict: 'taken' };
  // Another job is printing ahead of ours: the printer is working, keep waiting.
  const busy = jobs.some(j => j !== own && progressing(j));
  if (busy) return { verdict: 'wait', busy: true, own };
  if (idleMs >= idleLimit) return { verdict: 'cancel', own };
  return { verdict: 'wait', own };
}

export async function waitForPrinterToTakeJob(printerName, pdfPath, { idleLimit = 90000, maxWait = 900000, interval = 3000 } = {}) {
  const fileName = pdfPath.split(/[\\/]/).pop();
  const started = Date.now();
  let idleSince = Date.now(), failures = 0, last;
  while (Date.now() - started < maxWait) {
    let jobs;
    try { jobs = await listJobs(printerName); failures = 0; }
    catch { if (++failures >= 5) return { verdict: 'unknown' }; await new Promise(r => setTimeout(r, interval)); continue; }
    last = spoolerVerdict(jobs, fileName, { idleMs: Date.now() - idleSince, idleLimit });
    if (last.verdict === 'taken') return last;
    if (last.busy) idleSince = Date.now();
    if (last.verdict === 'cancel') break;
    await new Promise(r => setTimeout(r, interval));
  }
  const id = last?.own?.Id;
  let removed = false;
  if (id != null) { try { await removeJob(printerName, id); removed = true; } catch {} }
  throw new Error(`Printer "${printerName}" did not start this job (${last?.own?.JobStatus || 'waiting'}): it may be unplugged, switched off or out of paper. ${removed ? 'The job was removed from the Windows queue so it cannot print later by surprise.' : 'Remove it from the Windows print queue before reconnecting the printer.'} Fix the printer, then retry the order.`);
}

// Jobs this connector submitted earlier that are still waiting in a Windows queue (for example sent
// while the printer was unplugged, by an older connector version or before a crash). Left there they
// all print the moment the printer is connected again.
export async function clearStaleConnectorJobs(connectorRoot, { olderThanMs = 15 * 60000, log = console.log } = {}) {
  if (process.platform !== 'win32') return 0;
  const marker = String(connectorRoot).toLowerCase().replace(/\//g, '\\');
  let removed = 0;
  for (const p of await getWindowsPrinters()) {
    let jobs = [];
    try { jobs = await listJobs(p.Name); } catch { continue; }
    for (const j of jobs) {
      const doc = String(j.DocumentName || '').toLowerCase();
      const age = Date.now() - Date.parse(j.Submitted || 0);
      if (!doc.startsWith(marker) || !(age > olderThanMs) || /Printing/i.test(String(j.JobStatus))) continue;
      try { await removeJob(p.Name, j.Id); removed++; log(`[Queue] Removed a stale SmartPrint job from the Windows queue of "${p.Name}" (submitted ${Math.round(age / 60000)} min ago).`); } catch {}
    }
  }
  return removed;
}
