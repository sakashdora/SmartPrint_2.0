import { writeFile, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';

// Asks Windows not to go to sleep by itself while printers are linked, so paid jobs print with every browser tab
// closed. The screen may still turn off, and closing a laptop lid or choosing Sleep still works. Windows drops the
// request when the helper ends, and the helper ends with the connector.
// (It lives in this file because installed connectors refuse an update that contains a file they do not know.)
export const KEEP_AWAKE_SCRIPT = "$k = Add-Type -PassThru -Name Power -Namespace Connector -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint flags);'; while (Get-Process -Id $env:CONNECTOR_PID -ErrorAction SilentlyContinue) { [void]$k::SetThreadExecutionState([uint32]2147483649); Start-Sleep -Seconds 20 }";
export function createKeepAwake({ spawnImpl = spawn, windows = process.platform === 'win32' && process.env.PRINTFLOW_ALLOW_SLEEP !== '1', log = () => {} } = {}) {
  let child = null;
  return {
    // Call it as often as you like: it starts the helper once, and again if the helper died.
    set(on) {
      if (!windows || Boolean(child) === Boolean(on)) return;
      if (!on) { const old = child; child = null; old.kill(); return; }
      const started = child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', KEEP_AWAKE_SCRIPT], { windowsHide: true, stdio: 'ignore', env: { ...process.env, CONNECTOR_PID: String(process.pid) } });
      const gone = () => { if (child === started) child = null; };
      started.on('error', error => { log(`[Power] Could not keep this PC awake: ${error.message}`); gone(); });
      started.on('exit', gone);
      started.unref?.();
    }
  };
}

// One worker serves ONE printer: its own device key, heartbeat and claim loop. A PC with several printers runs several
// workers side by side, so jobs for different printers print at the same time and one printer's fault or offline state
// never holds back another. The actual printing is injected (`print`), which keeps this testable without a printer.
//
//   createWorker({ name, token, getBase, root, print, getHealth, refreshToken, log })
//     print({ pdfPath, printerName, options }) -> { method }     sends the file to the Windows queue
//     getHealth() -> { blocking, label, at } | null              what Windows last said about this printer
//     refreshToken() -> string | null                            the current key for this printer from settings.json
export function createWorker({ name, token, getBase, root, print, getHealth = () => null, refreshToken = () => null, onHeartbeat = () => {}, log = () => {}, fetchImpl = fetch, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const worker = { name, token, authFailed: false, running: false, stopping: false, lastJobAt: 0, lastHeartbeatAt: 0 };

  async function request(path, { method = 'GET', body, lease, binary, range } = {}) {
    const response = await fetchImpl(new URL(path, getBase()), {
      method,
      headers: {
        Authorization: `Bearer ${worker.token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(lease ? { 'X-Lease-Token': lease } : {}),
        ...(range ? { Range: range } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30000)
    });
    if (!response.ok) {
      if (response.status === 401) {
        const refreshed = refreshToken();
        if (refreshed && refreshed !== worker.token) {
          worker.token = refreshed; worker.authFailed = false;
          log(`[${name}] Detected a new device key in settings.json. Reconnected.`);
        } else if (!worker.authFailed) {
          // Logged once, not on every poll.
          worker.authFailed = true;
          log(`[${name}] The server rejected this printer's device key (401): it was disconnected or linked again elsewhere. Open the Printers page on this PC and click Connect to link it again.`);
        }
      }
      const error = new Error(`Server request failed (${response.status} on ${path}).`);
      error.status = response.status;
      throw error;
    }
    if (worker.authFailed) { worker.authFailed = false; log(`[${name}] Device key accepted again.`); }
    return binary ? { bytes: Buffer.from(await response.arrayBuffer()), range: response.headers.get('Content-Range') } : response.json();
  }

  // Repeats a call over a dropped connection or a restarting server. A real refusal (4xx) is final at once.
  async function persist(call, { tries = 4, maxMs = Infinity } = {}) {
    const started = Date.now();
    for (let attempt = 1; ; attempt++) {
      try { return await call(); }
      catch (error) {
        const temporary = !error.status || error.status >= 500 || error.status === 408 || error.status === 429;
        if (!temporary || attempt >= tries || worker.stopping || Date.now() - started >= maxMs) throw error;
        await sleep(Math.min(15000, 500 * 2 ** attempt));
      }
    }
  }

  async function printJob(job) {
    if (!/^[a-f0-9-]{36}$/.test(job.id)) throw new Error('Invalid job identifier.');
    const path = join(root, `${job.id}.pdf`), journal = join(root, `${job.id}.submitted`);
    const short = job.id.slice(0, 8).toUpperCase();

    let previous = null;
    try { previous = JSON.parse(await readFile(journal, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }

    // Submitted moments ago in this same attempt: the owner confirms the physical output, we never print it twice.
    if (previous && (!job.attempt || job.attempt <= (previous.attempt || 1))) {
      const ageMs = Date.now() - new Date(previous.submitted || 0).getTime();
      if (ageMs < 180000) { log(`[${name}] Job #${short} was submitted ${Math.round(ageMs / 1000)}s ago. Waiting for owner confirmation.`); return 'duplicate'; }
    }
    if (previous) { log(`[${name}] Re-processing job #${short} (attempt ${job.attempt || 2}).`); await unlink(journal).catch(() => {}); }

    try {
      log(`>>> [${name}] Incoming job #${short} (attempt ${job.attempt || 1}): ${job.options.color === 'color' ? 'Colour' : 'Black & White'}, ${job.options.copies || 1} copies, ${job.options.duplex ? 'double-sided' : 'single-sided'}`);
      const chunks = [];
      let start = 0, total;
      do {
        const range = `bytes=${start}-${start + 1048575}`;
        const result = await persist(() => request(`/api/device/jobs/${job.id}/document`, { binary: true, lease: job.token, range }));
        chunks.push(result.bytes);
        total = Number(result.range?.split('/')[1] || result.bytes.length);
        start += result.bytes.length;
        if (total > 40 * 1048576 || !result.bytes.length) throw new Error('Invalid print file size.');
      } while (start < total);
      const bytes = Buffer.concat(chunks);
      if (bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error('Downloaded document is not a valid PDF file.');
      await writeFile(path, bytes, { mode: 0o600 });
      // Durable record before the printer is touched: a crash after this point can never reprint the job.
      await writeFile(journal, JSON.stringify({ id: job.id, attempt: job.attempt || 1, printer: name, sha256: createHash('sha256').update(bytes).digest('hex'), submitted: new Date().toISOString() }), { flag: 'w', mode: 0o600 });
      await persist(() => request(`/api/device/jobs/${job.id}/events`, { method: 'POST', lease: job.token, body: { event: 'submitted' } }));
      log(`    [${name}] Sending to the printer...`);
      const result = await print({ pdfPath: path, printerName: name, options: job.options });
      worker.lastJobAt = Date.now();
      // The printer has the job. Whatever happens to the network now, this must never be reported as a failed print:
      // the owner would print it a second time. If the server stays away, its own time limit asks the owner to check.
      try {
        await persist(() => request(`/api/device/jobs/${job.id}/events`, { method: 'POST', lease: job.token, body: { event: 'awaiting_confirmation' } }), { tries: Infinity, maxMs: 8 * 60000 });
        log(`✓ [${name}] Job #${short} sent to the printer (${result?.method ?? 'spooler'}). Confirm the physical output on the Orders page.`);
      } catch (error) {
        log(`! [${name}] Job #${short} went to the printer, but the server could not be told (${error.message}). Check the output before printing it again.`);
      }
      return 'printed';
    } catch (error) {
      log(`! [${name}] Failed to submit job #${short}: ${error.message}`);
      await unlink(journal).catch(() => {});
      await persist(() => request(`/api/device/jobs/${job.id}/events`, { method: 'POST', lease: job.token, body: { event: 'failed', error: error.message } })).catch(() => {});
      return 'failed';
    } finally {
      await unlink(path).catch(() => {});
    }
  }

  // One look at the queue for this printer. 'blocked' = Windows reports a fault, so nothing was taken from the queue.
  async function claimOnce({ waitMs = 0 } = {}) {
    const health = getHealth();
    if (health?.blocking && Date.now() - health.at < 120000) return 'blocked';
    const path = waitMs >= 1000 ? `/api/device/claim?wait=${Math.min(20000, Math.round(waitMs))}` : '/api/device/claim';
    const job = await request(path, { method: 'POST' });
    if (!job) return 'idle';
    await printJob(job);
    return 'job';
  }

  const idleDelay = (streak, base, max) => Math.min(max, base + Math.floor(streak / 10) * 500);
  async function loop() {
    let retryDelay = 1000, idleStreak = 0, lastNotice = 0;
    while (worker.running) {
      if (worker.authFailed) { await sleep(3000); try { await request('/api/device/heartbeat', { method: 'POST' }); } catch {} continue; }
      try {
        const outcome = await claimOnce({ waitMs: 15000 });
        if (outcome === 'job') { idleStreak = 0; retryDelay = 500; continue; }
        if (outcome === 'blocked') {
          if (Date.now() - lastNotice > 60000) { log(`[${name}] Not taking jobs: Windows reports "${getHealth()?.label}". Fix it and jobs will resume.`); lastNotice = Date.now(); }
          await sleep(5000); continue;
        }
        idleStreak++; retryDelay = idleDelay(idleStreak, 400, 1200);
      } catch (error) {
        if (Date.now() - lastNotice > 30000) { log(`[${name}] Claim check notice (${error.status || error.message}). Will retry...`); lastNotice = Date.now(); }
        retryDelay = Math.min(10000, retryDelay * 1.5);
      }
      if (worker.running) await sleep(retryDelay);
    }
  }

  let beat = null;
  Object.assign(worker, {
    request, printJob, claimOnce,
    heartbeat: async () => {
      const res = await request('/api/device/heartbeat', { method: 'POST' });
      worker.lastHeartbeatAt = Date.now();
      onHeartbeat(res);
      return res;
    },
    start() {
      if (worker.running) return worker.done;
      worker.running = true; worker.stopping = false;
      beat = setInterval(() => { worker.heartbeat().catch(error => { if (error.status !== 401) log(`[${name}] Heartbeat warning: ${error.message}`); }); }, 25000);
      beat.unref?.();
      worker.done = loop();
      return worker.done;
    },
    async stop() { worker.running = false; worker.stopping = true; clearInterval(beat); await worker.done?.catch(() => {}); }
  });
  return worker;
}
