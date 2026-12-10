import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile, rename } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const defaultAppRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const ALLOWED_FILES = new Set([
  'connector/config.js',
  'connector/index.js',
  'connector/link-uri.mjs',
  'connector/local-bridge.js',
  'connector/network-printer.js',
  'connector/silent-launcher.vbs',
  'connector/sumatra-helper.js',
  'connector/tray.ps1',
  'connector/updater.js',
  'connector/worker.js',
  'server/printer-capabilities.js',
  'server/printer-health.js',
  'start-connector.bat',
  'scripts/install-connector-task.bat',
  'scripts/install-connector-task.ps1',
  'scripts/setup-windows-startup.bat'
]);

const normalizeHash = buf => createHash('sha256').update(Buffer.from(buf).toString('utf8').replace(/\r\n/g, '\n'), 'utf8').digest('hex');

export function computeBundleHash(appRoot = defaultAppRoot) {
  try {
    const lines = [];
    for (const rel of ALLOWED_FILES) {
      const full = join(appRoot, rel);
      if (!existsSync(full)) return null;
      lines.push(`${rel}:${normalizeHash(readFileSync(full))}`);
    }
    return createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 24);
  } catch {
    return null;
  }
}

export async function applyConnectorBundle(bundle, { appRoot = defaultAppRoot } = {}) {
  if (!bundle || typeof bundle !== 'object' || !Array.isArray(bundle.files) || !bundle.bundleHash) {
    throw new Error('Invalid connector update bundle.');
  }
  const staged = [];
  const lines = [];
  for (const file of bundle.files) {
    const rel = String(file?.path || '').replace(/\\/g, '/');
    if (!ALLOWED_FILES.has(rel) || typeof file.content !== 'string') {
      throw new Error(`Unexpected file in connector bundle: ${rel}`);
    }
    const computed = normalizeHash(file.content);
    if (file.sha256 && file.sha256 !== computed) {
      throw new Error(`Checksum mismatch for ${rel}.`);
    }
    lines.push(`${rel}:${computed}`);
    staged.push({ rel, full: join(appRoot, rel), content: file.content });
  }
  if (staged.length !== ALLOWED_FILES.size) {
    throw new Error('Incomplete connector bundle.');
  }
  const computedBundleHash = createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 24);
  if (bundle.bundleHash !== computedBundleHash) {
    throw new Error('Connector bundle hash verification failed.');
  }
  let changed = 0;
  for (const item of staged) {
    const prev = existsSync(item.full) ? readFileSync(item.full, 'utf8') : null;
    if (prev !== null && prev.replace(/\r\n/g, '\n') === item.content.replace(/\r\n/g, '\n')) continue;
    await mkdir(dirname(item.full), { recursive: true });
    const tmp = `${item.full}.tmp-${process.pid}`;
    await writeFile(tmp, item.content, 'utf8');
    await rename(tmp, item.full);
    changed++;
  }
  return { changed, bundleHash: computedBundleHash, version: bundle.version };
}

export function createAutoUpdater({ appRoot = defaultAppRoot, log = () => {}, onBeforeRestart = async () => {} } = {}) {
  let updating = false;
  let lastAttempt = { hash: null, at: 0 };
  let localHash = computeBundleHash(appRoot);

  async function check({ serverHash, fetchBundle }) {
    if (!serverHash || updating) return false;
    if (process.env.SMARTPRINT_NO_AUTO_UPDATE === '1') return false;
    if (existsSync(join(appRoot, '.git')) && process.env.SMARTPRINT_ALLOW_DEV_AUTO_UPDATE !== '1') return false;
    if (localHash && serverHash === localHash) return false;
    if (lastAttempt.hash === serverHash && Date.now() - lastAttempt.at < 10 * 60_000) return false;

    updating = true;
    lastAttempt = { hash: serverHash, at: Date.now() };
    try {
      log(`[Updater] New connector release detected (${serverHash}). Downloading update...`);
      const bundle = await fetchBundle();
      const result = await applyConnectorBundle(bundle, { appRoot });
      localHash = result.bundleHash;
      if (!result.changed) {
        log('[Updater] Local connector files are already up to date.');
        return false;
      }
      log(`[Updater] Applied ${result.changed} updated file(s) for v${result.version || 'latest'}. Restarting connector...`);
      await onBeforeRestart();
      const child = spawn(process.execPath, [join(appRoot, 'connector', 'index.js')], {
        cwd: appRoot,
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      });
      child.unref();
      process.exit(0);
      return true;
    } catch (err) {
      log(`[Updater] Update check skipped: ${err.message}`);
      return false;
    } finally {
      updating = false;
    }
  }

  return { check, getLocalHash: () => localHash };
}
