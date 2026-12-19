import { mkdirSync, existsSync, readFileSync, writeFileSync, unlinkSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash, randomBytes, randomUUID, createCipheriv, createDecipheriv, scryptSync, timingSafeEqual } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { hostname } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { stageRelease, activate, confirm as confirmUpdate, isNewer } from './updater.js';

// SmartPrint agent v3 core: talks to /api/agent/v2, keeps a durable local journal, and never prints a job twice.
//
// The order of events for every job is fixed:
//   claim -> download (SHA-256 checked, stored encrypted) -> journal "about_to_submit" -> report `submitted` to the
//   server -> only after the server accepted that, hand the file to the printer -> report the outcome.
// If the agent dies at any point, the journal says what is safe:
//   claimed                      : died before download completed; nothing reached the printer -> fail cleanly & retry
//   downloaded / about_to_submit : nothing has reached the printer -> ask the server; if it still owns the lease go on,
//                                  if the attempt was fenced, drop the job (the server already gave it elsewhere)
//   submitted                    : the printer may have received it -> NEVER print again; report it as uncertain
// Outcomes that cannot be delivered (no internet) wait in a durable outbox and are replayed in order.
const sha256 = data => createHash('sha256').update(data).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
export const AGENT_VERSION = '3.0.0';
const DEFAULT_PRINT_RETRIES_MS = [1000, 2000, 5000, 10000];

// ---- secrets at rest ---------------------------------------------------------------------------------------------
// On Windows the key is protected with DPAPI (CurrentUser); on macOS we prefer Keychain (`security`);
// on Linux we prefer Secret Service (`secret-tool`); headless containers/tests fall back to 0o600 key files.
function dpapi(mode, buffer) {
  const script = `Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String($env:SP_IN); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${mode}($b,$null,'CurrentUser'))`;
  return Buffer.from(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, SP_IN: buffer.toString('base64') }, windowsHide: true, timeout: 20000 }).toString().trim(), 'base64');
}

function defaultVaultMode(platform = process.platform) {
  if (platform === 'win32') return 'dpapi';
  if (platform === 'darwin') return 'keychain';
  if (platform === 'linux') return 'libsecret';
  return 'file';
}

function osSecretGet(mode, account) {
  if (mode === 'keychain') {
    const out = execFileSync('/usr/bin/security', ['find-generic-password', '-s', 'SmartPrintAgent', '-a', account, '-w'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).toString().trim();
    return Buffer.from(out, 'hex');
  }
  if (mode === 'libsecret') {
    const out = execFileSync('secret-tool', ['lookup', 'service', 'smartprint-agent', 'account', account], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).toString().trim();
    return out ? Buffer.from(out, 'hex') : null;
  }
  return null;
}

function osSecretSet(mode, account, rawKey) {
  const hex = rawKey.toString('hex');
  if (mode === 'keychain') {
    execFileSync('/usr/bin/security', ['add-generic-password', '-U', '-s', 'SmartPrintAgent', '-a', account, '-w', hex], { stdio: 'ignore', timeout: 5000 });
    return true;
  }
  if (mode === 'libsecret') {
    execFileSync('secret-tool', ['store', '--label=SmartPrint Agent Key', 'service', 'smartprint-agent', 'account', account], { input: hex, stdio: ['pipe', 'ignore', 'ignore'], timeout: 5000 });
    return true;
  }
  return false;
}

export class Vault {
  constructor(dir, { mode = defaultVaultMode() } = {}) {
    this.dir = dir;
    this.mode = mode;
    this.keyPath = join(dir, 'vault.key');
    this.account = `vault-${sha256(resolve(dir)).slice(0, 16)}`;
  }
  #wrap(buffer) { return this.mode === 'dpapi' ? dpapi('Protect', buffer) : buffer; }
  #unwrap(buffer) { return this.mode === 'dpapi' ? dpapi('Unprotect', buffer) : buffer; }
  get key() {
    if (!this._key) {
      if (this.mode === 'keychain' || this.mode === 'libsecret') {
        try {
          const stored = osSecretGet(this.mode, this.account);
          if (stored?.length === 32) { this._key = stored; return this._key; }
        } catch {}
        if (!existsSync(this.keyPath)) {
          const fresh = randomBytes(32);
          try {
            if (osSecretSet(this.mode, this.account, fresh)) {
              writeFileSync(this.keyPath, JSON.stringify({ store: this.mode, account: this.account }), { mode: 0o600 });
              this._key = fresh;
              return this._key;
            }
          } catch {}
          writeFileSync(this.keyPath, fresh, { mode: 0o600 });
          this._key = fresh;
          return this._key;
        }
        const raw = readFileSync(this.keyPath);
        try {
          const meta = JSON.parse(raw.toString('utf8'));
          if (meta?.store && meta?.account) {
            const loaded = osSecretGet(meta.store, meta.account);
            if (loaded?.length === 32) { this._key = loaded; return this._key; }
          }
        } catch {}
        this._key = raw;
        return this._key;
      }
      if (!existsSync(this.keyPath)) writeFileSync(this.keyPath, this.#wrap(randomBytes(32)), { mode: 0o600 });
      this._key = this.#unwrap(readFileSync(this.keyPath));
    }
    return this._key;
  }
  seal(bytes) { const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', this.key, iv); const body = Buffer.concat([c.update(bytes), c.final()]); return Buffer.concat([iv, c.getAuthTag(), body]); }
  open(blob) { const d = createDecipheriv('aes-256-gcm', this.key, blob.subarray(0, 12)); d.setAuthTag(blob.subarray(12, 28)); return Buffer.concat([d.update(blob.subarray(28)), d.final()]); }
  sealText(text) { return this.seal(Buffer.from(text)).toString('base64'); }
  openText(text) { return this.open(Buffer.from(text, 'base64')).toString(); }
}

export class AgentCore {
  constructor({ dir, driver, url = null, fetchImpl = fetch, version = AGENT_VERSION, log = () => {}, instanceId = null, vaultMode, rotateAfterDays = 30, heartbeatMs = 15000, reportMs = 60000, hooks = {}, updatePublicKey, updateCheckMs = 6 * 3600000, extract, printRetryDelaysMs = DEFAULT_PRINT_RETRIES_MS }) {
    this.extract = extract; this.updateCheckMs = updateCheckMs; this.lastUpdateCheck = 0; this.updateReady = null;
    this.printRetryDelaysMs = Array.isArray(printRetryDelaysMs) ? printRetryDelaysMs : [];
    const keyFile = new URL('./update-public-key.pem', import.meta.url);
    this.updatePublicKey = updatePublicKey ?? (existsSync(keyFile) ? readFileSync(keyFile, 'utf8') : null); // no shipped key = updates are off
    this.hooks = hooks; this.dir = dir; this.driver = driver; this.fetch = fetchImpl; this.version = version; this.log = log; this.rotateAfterDays = rotateAfterDays;
    this.heartbeatMs = heartbeatMs; this.reportMs = reportMs;
    mkdirSync(join(dir, 'cache'), { recursive: true });
    this.vault = new Vault(dir, vaultMode ? { mode: vaultMode } : {});
    this.settingsPath = join(dir, 'settings.json');
    this.settings = existsSync(this.settingsPath) ? JSON.parse(readFileSync(this.settingsPath, 'utf8')) : {};
    if (url) this.settings.url = url.replace(/\/+$/, '');
    this.instanceId = instanceId || this.settings.instanceId || randomUUID();
    this.db = new DatabaseSync(join(dir, 'agent.db'));
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    this.db.exec(`CREATE TABLE IF NOT EXISTS journal (attempt_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, printer_id TEXT NOT NULL, lease_token TEXT NOT NULL, state TEXT NOT NULL, sha256 TEXT, options TEXT, pages INTEGER, created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, attempt_id TEXT NOT NULL, lease_token TEXT NOT NULL, body TEXT NOT NULL, created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS grants (id TEXT PRIMARY KEY, college_id TEXT NOT NULL, limit_minor INTEGER NOT NULL, server_spent_minor INTEGER NOT NULL, state TEXT NOT NULL, expires TEXT NOT NULL, pin_salt TEXT NOT NULL, pin_hash TEXT NOT NULL, failures INTEGER NOT NULL DEFAULT 0, ack_pending INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS staff_pins (college_id TEXT PRIMARY KEY, pin_salt TEXT NOT NULL, pin_hash TEXT NOT NULL, failures INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS spend_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, reservation_id TEXT NOT NULL, job_ref TEXT, pages INTEGER NOT NULL, amount_minor INTEGER NOT NULL, at TEXT NOT NULL, synced INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS offline_jobs (seq INTEGER PRIMARY KEY AUTOINCREMENT, college_id TEXT NOT NULL, pages INTEGER NOT NULL, file_name TEXT, at TEXT NOT NULL, synced INTEGER NOT NULL DEFAULT 0);`);
    this.status = 'idle'; this.lastContact = 0; this.offlineAfterMs = 120000; this.lastHeartbeat = 0; this.lastReport = 0; this.printerIds = this.settings.printerIds || {};
  }
  close() { if (!this.closed) { this.closed = true; this.db.close(); } }
  #save() { writeFileSync(this.settingsPath, JSON.stringify({ ...this.settings, instanceId: this.instanceId, printerIds: this.printerIds }, null, 2)); }
  get credential() { return this.settings.credential ? this.vault.openText(this.settings.credential) : null; }
  set credential(value) { this.settings.credential = this.vault.sealText(value); this.settings.credentialCreated = new Date().toISOString(); this.#save(); }

  // ---- HTTP -------------------------------------------------------------------------------------------------------
  async #request(path, { method = 'GET', body, lease, range, binary = false, anonymous = false } = {}) {
    const response = await this.fetch(new URL(path, this.settings.url), {
      method, signal: AbortSignal.timeout(40000),
      headers: { ...(anonymous ? {} : { Authorization: `Bearer ${this.credential}` }), 'X-Agent-Instance': this.instanceId, ...(body ? { 'Content-Type': 'application/json' } : {}), ...(lease ? { 'X-Lease-Token': lease } : {}), ...(range ? { Range: range } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    if (response.status === 401) { this.status = 'unauthorized'; throw Object.assign(new Error('The server rejected this agent\'s credential (revoked?).'), { status: 401, halt: true }); }
    if (response.status === 409) {
      const info = await response.json().catch(() => ({}));
      if (info.code === 'agent.instance_conflict') this.status = 'conflict';
      throw Object.assign(new Error(info.error || 'Conflict'), { status: 409, code: info.code, halt: info.code === 'agent.instance_conflict' });
    }
    if (!response.ok) throw Object.assign(new Error(`Server answered ${response.status}`), { status: response.status });
    this.lastContact = Date.now();
    return binary ? { bytes: Buffer.from(await response.arrayBuffer()), headers: response.headers } : response.json();
  }
  // Only genuine network trouble (no connection, timeout) or a server error is worth retrying; anything else is a bug and must surface.
  static transient = error => error.status ? error.status >= 500 : ['TypeError', 'TimeoutError', 'AbortError'].includes(error.name);

  // ---- enrolment, credentials ----------------------------------------------------------------------------------------
  async enroll(code) {
    const host = (() => { try { return hostname(); } catch { return process.env.COMPUTERNAME || 'agent'; } })();
    const result = await this.#request('/api/agent/v2/enroll', { method: 'POST', anonymous: true, body: { code, hostname: host, os: process.platform, version: this.version, instanceId: this.instanceId } });
    this.settings.agentId = result.agentId; this.credential = result.credential; this.#save();
    return result.agentId;
  }
  async rotateIfDue(now = Date.now()) {
    const created = Date.parse(this.settings.credentialCreated || 0);
    if (!created || now - created < this.rotateAfterDays * 86400000) return false;
    const result = await this.#request('/api/agent/v2/credentials/rotate', { method: 'POST' });
    this.credential = result.credential; // the old one still works for 24 hours
    return true;
  }

  // ---- printers and health ------------------------------------------------------------------------------------------
  async reportPrinters(force = false) {
    if (!force && Date.now() - this.lastReport < this.reportMs) return;
    const printers = await this.driver.listPrinters();
    const result = await this.#request('/api/agent/v2/printers/report', { method: 'POST', body: { printers } });
    this.printerIds = Object.fromEntries(result.printers.map(p => [p.name, p.id]));
    this.printerStatus = Object.fromEntries(printers.map(p => [p.name, p.status]));
    this.lastReport = Date.now(); this.#save();
    await this.fetchGrants().catch(() => {}); // offline reservations bound to this agent
  }
  async heartbeat(force = false) {
    if (!force && Date.now() - this.lastHeartbeat < this.heartbeatMs) return;
    const result = await this.#request('/api/agent/v2/heartbeat', { method: 'POST', body: { version: this.version, printers: Object.entries(this.printerIds).map(([name, id]) => ({ id, status: this.printerStatus?.[name] ?? 'Unknown' })) } });
    this.lastHeartbeat = Date.now();
    confirmUpdate(this.dir, this.version); // a freshly installed version proves itself by reaching the server
    if (result.updateRequired) { this.updateRequired = true; this.log(`[Agent] This version (${this.version}) is below the minimum; update to ${result.latestVersion}.`); }
  }

  // ---- updates ------------------------------------------------------------------------------------------------------
  // Looks for a signed release when nothing is in flight. A release is installed only if its manifest verifies against the
  // public key shipped with this agent and its package matches the signed checksum; it never downgrades.
  async checkForUpdate({ force = false } = {}) {
    if (!this.updatePublicKey || this.updateReady) return this.updateReady;
    if (!force && Date.now() - this.lastUpdateCheck < this.updateCheckMs) return null;
    if (this.liveJournal().length || this.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n) return null; // never in the middle of a job
    this.lastUpdateCheck = Date.now();
    const config = await this.#request('/api/agent/v2/config');
    if (!config.release || !isNewer(config.release.manifest?.version ?? '0.0.0', this.version)) return null;
    try {
      const version = await stageRelease({ dir: this.dir, release: config.release, publicKeyPem: this.updatePublicKey, currentVersion: this.version, fetchImpl: this.fetch, ...(this.extract ? { extract: this.extract } : {}) });
      activate(this.dir, version);
      this.updateReady = version;
      this.log(`[Agent] Version ${version} installed; restarting into it.`);
    } catch (error) { this.log(`[Agent] ${error.message}`); }
    return this.updateReady;
  }

  // ---- journal ----------------------------------------------------------------------------------------------------
  #journal(attemptId, fields) {
    const keys = Object.keys(fields);
    this.db.prepare(`UPDATE journal SET ${keys.map(k => `${k}=?`).join(', ')} WHERE attempt_id=?`).run(...keys.map(k => fields[k]), attemptId);
  }
  #cachePath = id => join(this.dir, 'cache', `${id}.enc`);
  #drop(attemptId) { try { unlinkSync(this.#cachePath(attemptId)); } catch {} this.db.prepare('DELETE FROM journal WHERE attempt_id=?').run(attemptId); }
  liveJournal() { return this.db.prepare('SELECT * FROM journal ORDER BY created').all(); }

  // Outcomes are queued first and delivered after, so a lost connection cannot lose a result.
  #queueOutcome(attemptId, lease, body) { this.db.prepare('INSERT INTO outbox (attempt_id,lease_token,body,created) VALUES (?,?,?,?)').run(attemptId, lease, JSON.stringify(body), new Date().toISOString()); }
  async drainOutbox() {
    for (const item of this.db.prepare('SELECT * FROM outbox ORDER BY seq').all()) {
      try {
        await this.#request(`/api/agent/v2/attempts/${item.attempt_id}/events`, { method: 'POST', lease: item.lease_token, body: JSON.parse(item.body) });
      } catch (error) {
        if (AgentCore.transient(error) || error.halt) return false; // try again later, keep order
        // 409 "fenced" and other refusals: the server no longer wants this report; discard it.
        this.log(`[Agent] Discarded a report the server refused (${error.code || error.status}).`);
      }
      this.db.prepare('DELETE FROM outbox WHERE seq=?').run(item.seq);
    }
    return true;
  }

  // ---- offline spending -----------------------------------------------------------------------------------------------
  static PIN_ATTEMPTS = 5;
  #wall() { // a clock set backwards must never extend a reservation
    const last = this.settings.lastWall || 0, now = Date.now();
    if (now < last - 5 * 60000) return { rollback: true, now: last };
    this.settings.lastWall = Math.max(last, now); this.#save();
    return { rollback: false, now: this.settings.lastWall };
  }
  async fetchGrants() {
    const { grants, staff = [], rates, limits } = await this.#request('/api/agent/v2/offline/grants');
    this.settings.offline = { rates, limits }; this.#save();
    this.db.prepare('DELETE FROM staff_pins WHERE college_id NOT IN (' + (staff.map(() => '?').join(',') || "''") + ')').run(...staff.map(m => m.collegeId));
    for (const m of staff) this.db.prepare('INSERT INTO staff_pins (college_id,pin_salt,pin_hash,failures) VALUES (?,?,?,0) ON CONFLICT(college_id) DO UPDATE SET pin_salt=excluded.pin_salt, pin_hash=excluded.pin_hash, failures=0').run(m.collegeId, m.pin.salt, m.pin.hash);
    const keep = new Set(grants.map(g => g.id));
    const upsert = this.db.prepare("INSERT INTO grants (id,college_id,limit_minor,server_spent_minor,state,expires,pin_salt,pin_hash,failures) VALUES (?,?,?,?,?,?,?,?,0) ON CONFLICT(id) DO UPDATE SET server_spent_minor=excluded.server_spent_minor, state=excluded.state, expires=excluded.expires, failures=0");
    for (const g of grants) upsert.run(g.id, g.collegeId, g.limitMinor, g.spentMinor, g.state, g.expires, g.pin.salt, g.pin.hash);
    for (const row of this.db.prepare("SELECT id FROM grants WHERE state IN ('active','closing')").all()) if (!keep.has(row.id)) this.db.prepare("UPDATE grants SET state='closed' WHERE id=?").run(row.id);
    for (const g of grants) if (g.state === 'closing') this.db.prepare('UPDATE grants SET ack_pending=1 WHERE id=?').run(g.id);
    return grants.length;
  }
  remainingMinor(grant) {
    const local = this.db.prepare('SELECT COALESCE(SUM(amount_minor),0) AS n FROM spend_log WHERE reservation_id=? AND synced=0').get(grant.id).n;
    return grant.limit_minor - grant.server_spent_minor - local;
  }
  localSpend({ collegeId, pin, pages, amountMinor, jobRef = null }) {
    const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
    if (!Number.isInteger(pages) || pages < 1 || !Number.isInteger(amountMinor) || amountMinor < 1) refuse('offline.invalid', 'Invalid job.');
    const grant = this.db.prepare("SELECT * FROM grants WHERE LOWER(college_id)=LOWER(?) AND state='active' ORDER BY expires DESC LIMIT 1").get(String(collegeId));
    if (!grant) refuse('offline.no_reservation', 'There is no offline reservation for this ID at this print point.');
    if (grant.failures >= AgentCore.PIN_ATTEMPTS) refuse('offline.locked', 'Too many wrong PINs. This reservation is locked until the print point is back online.');
    const clock = this.#wall();
    if (clock.rollback) refuse('offline.clock', 'The PC clock was set backwards; offline printing is paused until the internet is back.');
    if (clock.now > Date.parse(grant.expires)) refuse('offline.expired', 'This reservation has expired.');
    const candidate = scryptSync(String(pin ?? ''), grant.pin_salt, 32, { N: 16384 }), expected = Buffer.from(grant.pin_hash, 'hex');
    if (!(candidate.length === expected.length && timingSafeEqual(candidate, expected))) {
      this.db.prepare('UPDATE grants SET failures=failures+1 WHERE id=?').run(grant.id);
      refuse('offline.wrong_pin', 'Wrong PIN.');
    }
    const remaining = this.remainingMinor(grant);
    if (amountMinor > remaining) refuse('offline.insufficient', `Only ₹${(remaining / 100).toFixed(2)} is left on this reservation.`);
    const logged = this.db.prepare('INSERT INTO spend_log (reservation_id,job_ref,pages,amount_minor,at) VALUES (?,?,?,?,?)').run(grant.id, jobRef, pages, amountMinor, new Date(clock.now).toISOString());
    return { ok: true, remainingMinor: remaining - amountMinor, seq: Number(logged.lastInsertRowid) };
  }
  isOffline() { return Date.now() - this.lastContact > this.offlineAfterMs; }
  adjustSpend(seq, amountMinor) {
    if (amountMinor <= 0) this.db.prepare('DELETE FROM spend_log WHERE seq=? AND synced=0').run(seq);
    else this.db.prepare('UPDATE spend_log SET amount_minor=? WHERE seq=? AND synced=0').run(amountMinor, seq);
  }
  staffPagesToday() {
    const since = new Date(Date.now() - 86400000).toISOString();
    return this.db.prepare('SELECT COALESCE(SUM(pages),0) AS n FROM offline_jobs WHERE at>=?').get(since).n;
  }
  localStaffAuth(collegeId, pin) {
    const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
    const row = this.db.prepare('SELECT * FROM staff_pins WHERE LOWER(college_id)=LOWER(?)').get(String(collegeId));
    if (!row) return null;
    if (row.failures >= AgentCore.PIN_ATTEMPTS) refuse('offline.locked', 'Too many wrong PINs. Try again when the print point is back online.');
    const candidate = scryptSync(String(pin ?? ''), row.pin_salt, 32, { N: 16384 }), expected = Buffer.from(row.pin_hash, 'hex');
    if (!(candidate.length === expected.length && timingSafeEqual(candidate, expected))) {
      this.db.prepare('UPDATE staff_pins SET failures=failures+1 WHERE college_id=?').run(row.college_id);
      refuse('offline.wrong_pin', 'Wrong PIN.');
    }
    return { collegeId: row.college_id };
  }
  recordOfflineStaffJob({ collegeId, pages, fileName = null }) {
    this.db.prepare('INSERT INTO offline_jobs (college_id,pages,file_name,at) VALUES (?,?,?,?)').run(String(collegeId), pages, fileName, new Date(this.#wall().now).toISOString());
  }
  async syncOffline() {
    const spends = this.db.prepare('SELECT seq, reservation_id AS reservationId, job_ref AS jobRef, pages, amount_minor AS amountMinor, at FROM spend_log WHERE synced=0 ORDER BY seq LIMIT 500').all();
    const jobs = this.db.prepare('SELECT seq, college_id AS collegeId, pages, file_name AS fileName, at FROM offline_jobs WHERE synced=0 ORDER BY seq LIMIT 500').all();
    const closed = this.db.prepare('SELECT id FROM grants WHERE ack_pending=1').all().map(r => r.id);
    if (!spends.length && !jobs.length && !closed.length) return null;
    const result = await this.#request('/api/agent/v2/sync', { method: 'POST', body: { spends, jobs, closed } });
    this.db.prepare('UPDATE spend_log SET synced=1 WHERE seq<=?').run(spends.at(-1)?.seq ?? 0);
    this.db.prepare('UPDATE offline_jobs SET synced=1 WHERE seq<=?').run(jobs.at(-1)?.seq ?? 0);
    for (const id of closed) this.db.prepare("UPDATE grants SET state='closed', ack_pending=0 WHERE id=?").run(id);
    await this.fetchGrants().catch(() => {});
    return result;
  }

  // ---- the print path -----------------------------------------------------------------------------------------------
  async #download(claim) {
    const chunks = []; let start = 0, total, sha;
    do {
      const { bytes, headers } = await this.#request(`/api/agent/v2/attempts/${claim.attemptId}/document`, { lease: claim.leaseToken, binary: true, range: `bytes=${start}-${start + 1048575}` });
      chunks.push(bytes); sha = headers.get('x-content-sha256') || sha;
      total = Number(headers.get('content-range')?.split('/')[1] || bytes.length); start += bytes.length;
      if (!bytes.length || total > 60 * 1048576) throw Object.assign(new Error('Invalid document size.'), { status: 400 });
    } while (start < total);
    const bytes = Buffer.concat(chunks);
    if (bytes.subarray(0, 5).toString() !== '%PDF-') throw Object.assign(new Error('The downloaded document is not a PDF.'), { status: 400 });
    if (sha && sha256(bytes) !== sha) throw Object.assign(new Error('The downloaded document does not match its checksum.'), { status: 400 });
    return { bytes, sha: sha256(bytes) };
  }

  async #runPrint(entry, { signal } = {}) {
    const printerName = Object.entries(this.printerIds).find(([, id]) => id === entry.printer_id)?.[0];
    const file = this.#cachePath(entry.attempt_id);
    const pdfPath = join(this.dir, 'cache', `${entry.attempt_id}.pdf`);
    const leaseKeepalive = this.heartbeatMs > 0 && this.settings.agentId
      ? setInterval(() => { this.heartbeat(true).catch(() => {}); }, Math.min(this.heartbeatMs, 30000))
      : null;
    leaseKeepalive?.unref?.();
    let outcome;
    try {
      writeFileSync(pdfPath, this.vault.open(readFileSync(file)), { mode: 0o600 }); // plain text only while printing
      const onProgress = pages => {
        if (!Number.isInteger(pages) || pages < 1) return;
        this.#request(`/api/agent/v2/attempts/${entry.attempt_id}/events`, { method: 'POST', lease: entry.lease_token, body: { event: 'progress', pages } }).catch(() => {});
      };
      const options = JSON.parse(entry.options || '{}');
      outcome = await this.driver.print({ printerName, pdfPath, options, jobPages: entry.pages, onProgress });
      for (const delayMs of this.printRetryDelaysMs) {
        if (!(outcome?.outcome === 'failed' && outcome?.nothingPrinted === true && outcome?.recoverable === true)) break;
        if (signal?.aborted) break;
        await sleep(delayMs);
        if (signal?.aborted) break;
        await this.heartbeat(true).catch(() => {});
        outcome = await this.driver.print({ printerName, pdfPath, options, jobPages: entry.pages, onProgress });
      }
    } catch (error) {
      outcome = { outcome: 'failed', error: error.message, nothingPrinted: false };
    } finally {
      if (leaseKeepalive) clearInterval(leaseKeepalive);
      try { unlinkSync(pdfPath); } catch {}
    }
    const body = outcome.outcome === 'completed'
      ? { event: 'completed', pages: outcome.pages ?? undefined }
      : { event: 'failed', error: String(outcome.error || 'The printer did not finish the job.').slice(0, 280), pages: outcome.pages ?? undefined, nothingPrinted: outcome.nothingPrinted === true };
    this.#queueOutcome(entry.attempt_id, entry.lease_token, body);
    this.#drop(entry.attempt_id);
    await this.drainOutbox().catch(() => {});
  }

  // Tells the server the file is about to be sent. The server may refuse (the lease was lost): then it must not print.
  async #submit(entry) {
    try {
      await this.#request(`/api/agent/v2/attempts/${entry.attempt_id}/events`, { method: 'POST', lease: entry.lease_token, body: { event: 'submitted' } });
      return 'accepted';
    } catch (error) {
      if (error.code === 'agent.fenced') return 'fenced';
      if (AgentCore.transient(error)) return 'unreachable';
      throw error;
    }
  }

  async #advance(entry, { signal } = {}) {
    if (entry.state === 'claimed') {
      // Agent restarted before the download finished: nothing reached the printer, so fail cleanly and free the job for retry.
      this.#queueOutcome(entry.attempt_id, entry.lease_token, { event: 'failed', error: 'Agent restarted before document download finished.', nothingPrinted: true });
      this.#drop(entry.attempt_id);
      return;
    }
    if (entry.state === 'submitted') {
      // We do not know whether the printer got the file. Reprinting could waste paper twice: report it as uncertain.
      this.#queueOutcome(entry.attempt_id, entry.lease_token, { event: 'failed', error: 'The agent restarted while this job was being printed.', nothingPrinted: false });
      this.#drop(entry.attempt_id);
      return;
    }
    if (entry.state === 'downloaded') { this.#journal(entry.attempt_id, { state: 'about_to_submit' }); entry.state = 'about_to_submit'; }
    const result = await this.#submit(entry);
    if (result === 'unreachable') return; // keep "about_to_submit"; try again on the next cycle
    if (result === 'fenced') { this.log(`[Agent] Job ${entry.job_id.slice(0, 8)} was taken away from this agent; not printing it.`); this.#drop(entry.attempt_id); return; }
    this.#journal(entry.attempt_id, { state: 'submitted' });
    await this.hooks.afterSubmitAck?.(entry); // test hook: simulates the process dying at this exact point
    await this.#runPrint({ ...entry, state: 'submitted' }, { signal });
  }

  // One pass: finish interrupted work, deliver pending reports, keep the server informed, then take at most one new job
  // per idle printer. `wait` is the long-poll time in seconds (0 in tests).
  async cycle({ wait = 0, signal } = {}) {
    if (!this.settings.agentId || this.status === 'unauthorized' || this.status === 'conflict') return { halted: this.status };
    try {
      await this.rotateIfDue().catch(() => {});
      await this.reportPrinters(); await this.heartbeat();
      await this.drainOutbox();
      await this.syncOffline();
      for (const entry of this.liveJournal()) await this.#advance(entry, { signal });
      if (await this.checkForUpdate()) return { update: this.updateReady };
      const busy = new Set(this.liveJournal().map(e => e.printer_id));
      const idle = Object.entries(this.printerIds).filter(([name, id]) => !busy.has(id) && !/offline|paused|error|jam|paper out|no toner|door open|usb missing/i.test(String(this.printerStatus?.[name] ?? ''))).map(([, id]) => id);
      if (!idle.length) return { jobs: 0 };
      const { jobs } = await this.#request('/api/agent/v2/jobs/claim', { method: 'POST', body: { printerIds: idle, waitSeconds: wait } });
      for (const claim of jobs) {
        this.db.prepare('INSERT INTO journal (attempt_id,job_id,printer_id,lease_token,state,options,pages,created) VALUES (?,?,?,?,?,?,?,?)').run(claim.attemptId, claim.jobId, claim.printerId, claim.leaseToken, 'claimed', JSON.stringify(claim.options), claim.pages, new Date().toISOString());
        try {
          const { bytes, sha } = await this.#download(claim);
          writeFileSync(this.#cachePath(claim.attemptId), this.vault.seal(bytes), { mode: 0o600 });
          this.#journal(claim.attemptId, { state: 'downloaded', sha256: sha });
        } catch (error) {
          if (error.code === 'agent.fenced') { this.#drop(claim.attemptId); continue; }
          // Nothing reached the printer: report a clean failure so the job can be retried.
          this.#queueOutcome(claim.attemptId, claim.leaseToken, { event: 'failed', error: error.message, nothingPrinted: true });
          this.#drop(claim.attemptId);
          continue;
        }
        await this.hooks.afterDownload?.(claim); // test hook: simulates the process dying with the file cached
        await this.#advance(this.db.prepare('SELECT * FROM journal WHERE attempt_id=?').get(claim.attemptId), { signal });
      }
      await this.drainOutbox();
      return { jobs: jobs.length };
    } catch (error) {
      if (error.halt) return { halted: this.status };
      if (AgentCore.transient(error)) { this.log(`[Agent] Server not reachable (${error.message}); will retry.`); return { offline: true }; }
      throw error;
    }
  }

  // Long-running loop with back-off; stops when told to or when the credential is revoked.
  async run({ signal } = {}) {
    let delay = 1000;
    while (!signal?.aborted) {
      const result = await this.cycle({ wait: 20, signal }).catch(error => { this.log(`[Agent] ${error.message}`); return { offline: true }; });
      if (result.halted) { this.log(`[Agent] Stopped: ${result.halted}. Work in progress is kept in the journal.`); return result; }
      if (result.update) return result; // the launcher starts the new version
      delay = result.offline ? Math.min(30000, delay * 2) : 1000;
      if (result.offline || !result.jobs) await sleep(result.offline ? delay : 500);
    }
  }
}

// Removes cached files that belong to no journal entry (left by a crash between steps).
export function sweepCache(dir, keep = new Set()) {
  const cache = join(dir, 'cache');
  if (!existsSync(cache)) return 0;
  let removed = 0;
  for (const name of readdirSync(cache)) {
    const id = name.replace(/\.(enc|pdf)$/, '');
    if (keep.has(id) || Date.now() - statSync(join(cache, name)).mtimeMs < 60000) continue;
    try { unlinkSync(join(cache, name)); removed++; } catch {}
  }
  return removed;
}
