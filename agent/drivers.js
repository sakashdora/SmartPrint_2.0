import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getWindowsPrinters, printPdfToWindowsPrinter, listPrintJobs, ensureSumatraPDF, removePrintJob } from '../connector/sumatra-helper.js';
import { probePrinterCapabilities, classifyConnection, guessCapabilities } from '../server/printer-capabilities.js';
import { classifyPrinterHealth } from '../server/printer-health.js';

const execFileAsync = promisify(execFile);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const RECOVERABLE_ERROR_RE = /offline|paused|not found|spooler|busy|intervention|unreachable|disabled|paper|connection/i;

function conciseHealthStatus(health) {
  if (health.state === 'usb_missing') return 'USB missing';
  if (health.state === 'offline') return 'Offline';
  if (health.state === 'ready' || health.state === 'printing' || health.state === 'busy') return 'Ready';
  if (health.state === 'toner_low') return 'Toner low';
  if (health.state === 'paper_jam') return 'Paper jam';
  if (health.state === 'paper_out') return 'Paper out';
  if (health.state === 'paper_problem') return 'Paper problem';
  if (health.state === 'door_open') return 'Door open';
  if (health.state === 'toner_out') return 'No toner';
  if (health.state === 'paused') return 'Paused';
  if (health.state === 'error') return 'Error';
  return health.label || 'Unknown';
}

// Follows a job through the OS print queue and decides how it ended. Pure over `list` so it can be tested without hardware:
//   the job left the queue            -> completed (pages = the most the spooler ever reported)
//   it shows an error/offline state for a long time or the wait ran out -> not completed; the pages seen so far are
//   reported so the server treats it as uncertain/partial instead of guessing.
export async function trackCompletion({ list, fileName, intervalMs = 3000, timeoutMs = 900000, errorLimitMs = 120000, sleepImpl = sleep, onProgress = null, removeJob = null }) {
  const started = Date.now(); let maxPages = 0, errorSince = null, seen = false, lastOwn = null;
  while (Date.now() - started < timeoutMs) {
    let jobs;
    try { jobs = await list(); } catch { await sleepImpl(intervalMs); continue; }
    const own = jobs.find(j => String(j.DocumentName || '').toLowerCase().includes(fileName.toLowerCase()));
    if (!own) return seen ? { outcome: 'completed', pages: maxPages || undefined } : { outcome: 'completed', pages: undefined };
    seen = true;
    lastOwn = own;
    const printed = Number(own.PagesPrinted) || 0;
    if (printed > maxPages) {
      maxPages = printed;
      try { await onProgress?.(maxPages); } catch {}
    }
    if (/Error|Offline|Blocked|Paper|Intervention|Paused/i.test(String(own.JobStatus))) {
      errorSince ??= Date.now();
      if (Date.now() - errorSince > errorLimitMs) {
        if (removeJob && lastOwn?.Id !== undefined) await removeJob(lastOwn.Id).catch(() => {});
        return { outcome: 'failed', pages: maxPages, error: `The printer reported a problem (${own.JobStatus}).`, nothingPrinted: false };
      }
    } else errorSince = null;
    await sleepImpl(intervalMs);
  }
  if (removeJob && lastOwn?.Id !== undefined) await removeJob(lastOwn.Id).catch(() => {});
  return { outcome: 'failed', pages: maxPages, error: 'The job did not finish in time.', nothingPrinted: false };
}

// Windows spooler through SumatraPDF (with native Windows fallback if SumatraPDF is unavailable).
export function windowsDriver({ sumatraPath = null } = {}) {
  return {
    async listPrinters() {
      const raw = await getWindowsPrinters();
      const capabilities = await probePrinterCapabilities(raw.map(p => p.Name));
      const { isPhysicalPrinter } = await import('../connector/sumatra-helper.js');
      return raw.filter(isPhysicalPrinter).map(p => {
        const port = String(p.PortName || ''), { connectionType } = classifyConnection({ name: p.Name, port, driver: p.DriverName });
        const verified = capabilities.get(p.Name), guess = guessCapabilities(p.Name, p.DriverName);
        const health = classifyPrinterHealth(p.PrinterStatus, { usbPresent: p.UsbPresent, workOffline: p.WorkOffline });
        return {
          name: p.Name,
          color: verified ? verified.color : undefined,
          duplex: verified ? verified.duplex : undefined,
          connection: /wifi|network/i.test(connectionType) ? 'network' : 'usb',
          status: conciseHealthStatus(health),
          healthState: health.state,
          blocking: health.blocking,
          guessed: verified ? undefined : guess
        };
      });
    },
    async print({ printerName, pdfPath, options, onProgress = null }) {
      const sumatra = sumatraPath || await ensureSumatraPDF().catch(() => null);
      try { await printPdfToWindowsPrinter({ pdfPath, printerName, options, sumatraPath: sumatra }); }
      catch (error) {
        return { outcome: 'failed', error: error.message, nothingPrinted: true, recoverable: RECOVERABLE_ERROR_RE.test(error.message) };
      }
      const fileName = pdfPath.split(/[\\/]/).pop();
      return trackCompletion({
        list: () => listPrintJobs(printerName),
        fileName,
        onProgress,
        removeJob: id => removePrintJob(printerName, id)
      });
    }
  };
}

// ---- CUPS driver (macOS & Linux) ----------------------------------------------------------------------------------
export function mapCupsStatus(text = '') {
  const lower = String(text).toLowerCase();
  if (/media-jam|paper-jam/.test(lower)) return 'Paper jam';
  if (/media-empty|paper-out|media-needed/.test(lower)) return 'Paper out';
  if (/toner-empty|marker-supply-empty|ink-empty/.test(lower)) return 'No toner';
  if (/cover-open|door-open/.test(lower)) return 'Door open';
  if (/toner-low|marker-supply-low/.test(lower)) return 'Toner low';
  if (/offline|unreachable|not-accepting|stopped/.test(lower)) return 'Offline';
  if (/disabled|paused/.test(lower)) return 'Paused';
  if (/error|fault/.test(lower)) return 'Error';
  if (/printing/.test(lower)) return 'Ready';
  if (/idle/.test(lower)) return 'Ready';
  return 'Unknown';
}

export function parseLpoptions(output = '') {
  let color, duplex;
  for (const rawLine of String(output).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes(':')) continue;
    const [left, valuesRaw] = line.split(':', 2);
    const key = left.split('/')[0].trim().toLowerCase();
    const values = valuesRaw.trim().toLowerCase().split(/\s+/);
    if (['colormodel', 'print-color-mode', 'outputmode', 'color'].includes(key)) {
      if (values.some(v => /rgb|cmyk|color|colour/.test(v.replace(/^\*/, '')))) color = true;
      else if (values.some(v => /gray|grey|mono|black/.test(v.replace(/^\*/, '')))) color ??= false;
    }
    if (['duplex', 'sides', 'efduplex'].includes(key)) {
      if (values.some(v => /duplexnotumble|duplextumble|two-sided/.test(v.replace(/^\*/, '')))) duplex = true;
      else if (values.some(v => /none|one-sided|simplex/.test(v.replace(/^\*/, '')))) duplex ??= false;
    }
  }
  return { color, duplex };
}

export function parseLpstatPrinters(lpstatP = '', lpstatV = '') {
  const uris = new Map();
  for (const line of String(lpstatV).split(/\r?\n/)) {
    const m = /^device for ([^:]+):\s*(.+)$/i.exec(line.trim());
    if (m) uris.set(m[1].trim(), m[2].trim());
  }
  const printers = [];
  let current = null;
  for (const rawLine of String(lpstatP).split(/\r?\n/)) {
    const m = /^printer\s+(\S+)\s+(.+)$/i.exec(rawLine);
    if (m) {
      if (current) printers.push(current);
      current = { name: m[1], lines: [m[2]] };
    } else if (current && /^\s+/.test(rawLine)) {
      current.lines.push(rawLine.trim());
    }
  }
  if (current) printers.push(current);

  return printers.map(p => {
    const uri = uris.get(p.name) || '';
    const statusText = p.lines.join(' ');
    const status = mapCupsStatus(statusText);
    const connection = /^(ipp|ipps|http|https|socket|lpd|dnssd|mdns|smb):/i.test(uri) ? 'network' : 'usb';
    return { name: p.name, uri, connection, status };
  });
}

export function cupsDriver({ execImpl = execFileAsync } = {}) {
  return {
    async listPrinters() {
      let lpP = '', lpV = '';
      try { lpP = (await execImpl('lpstat', ['-p'], { timeout: 10000 })).stdout; } catch { return []; }
      try { lpV = (await execImpl('lpstat', ['-v'], { timeout: 10000 })).stdout; } catch {}
      const parsed = parseLpstatPrinters(lpP, lpV);
      const out = [];
      for (const p of parsed) {
        let caps = {};
        try {
          const { stdout } = await execImpl('lpoptions', ['-p', p.name, '-l'], { timeout: 10000 });
          caps = parseLpoptions(stdout);
        } catch {}
        const guess = guessCapabilities(p.name, p.uri);
        out.push({
          name: p.name,
          color: caps.color,
          duplex: caps.duplex,
          connection: p.connection,
          status: p.status,
          guessed: caps.color === undefined && caps.duplex === undefined ? guess : undefined
        });
      }
      return out;
    },
    async print({ printerName, pdfPath, options = {}, onProgress = null }) {
      const copies = Math.max(1, Number(options.copies) || 1);
      const args = [
        ...(printerName ? ['-d', printerName] : []),
        '-n', String(copies),
        '-o', 'media=A4',
        '-o', options.color === 'color' ? 'print-color-mode=color' : 'print-color-mode=monochrome',
        '-o', options.duplex ? 'sides=two-sided-long-edge' : 'sides=one-sided',
        pdfPath
      ];
      let jobId = null;
      try {
        const { stdout } = await execImpl('lp', args, { timeout: 30000 });
        const m = /request id is\s+(\S+)/i.exec(stdout);
        if (m) jobId = m[1];
      } catch (error) {
        return { outcome: 'failed', error: error.message, nothingPrinted: true, recoverable: RECOVERABLE_ERROR_RE.test(error.message) };
      }
      const fileName = pdfPath.split(/[\\/]/).pop();
      const targetMatch = jobId || fileName;
      return trackCompletion({
        list: async () => {
          const { stdout } = await execImpl('lpstat', ['-W', 'not-completed', ...(printerName ? ['-o', printerName] : ['-o'])], { timeout: 10000 });
          return String(stdout).split(/\r?\n/).filter(Boolean).map(line => {
            const id = line.trim().split(/\s+/)[0];
            return { Id: id, DocumentName: line, PagesPrinted: 0, JobStatus: 'Printing' };
          });
        },
        fileName: targetMatch,
        onProgress,
        removeJob: jobId ? () => execImpl('cancel', [jobId], { timeout: 10000 }) : null
      });
    }
  };
}

export function createDriver({ platform = process.platform, simulate = false, sumatraPath = null } = {}) {
  if (simulate) return simulatedDriver();
  if (platform === 'win32') return windowsDriver({ sumatraPath });
  return cupsDriver();
}

// For tests and dry runs: "prints" by recording the job. Behaviour can be scripted.
export function simulatedDriver({ printers = [{ name: 'Simulated Mono', color: false, duplex: false, status: 'Ready' }], onPrint = null } = {}) {
  const printed = [];
  return {
    printed,
    async listPrinters() { return printers; },
    async print(job) {
      printed.push({ printerName: job.printerName, options: job.options });
      if (onPrint) return onPrint(job, printed.length);
      return { outcome: 'completed', pages: job.jobPages };
    }
  };
}
