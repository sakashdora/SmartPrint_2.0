import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const rawArg = process.argv[2] || '';
let url = '';
let pairingToken = '';

if (rawArg.startsWith('smartprint://')) {
  try {
    const parsed = new URL(rawArg);
    if (parsed.hostname === 'pair' || parsed.pathname === '//pair') {
      url = (parsed.searchParams.get('url') || '').replace(/\/+$/, '');
      pairingToken = (parsed.searchParams.get('token') || '').trim();
    }
  } catch { }
} else {
  const urlIdx = process.argv.indexOf('--url');
  const tokIdx = process.argv.indexOf('--token');
  if (urlIdx >= 0) url = String(process.argv[urlIdx + 1] || '').replace(/\/+$/, '');
  if (tokIdx >= 0) pairingToken = String(process.argv[tokIdx + 1] || '').trim();
}

let validUrl = false;
try {
  const u = new URL(url);
  validUrl = u.protocol === 'https:' || (u.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/i.test(u.hostname));
} catch { }

if (!validUrl || !/^[A-Za-z0-9_-]{16,200}$/.test(pairingToken)) {
  console.error('[SmartPrint Link] Invalid smartprint://pair link.');
  process.exit(1);
}

const root = resolve(process.env.LOCALAPPDATA || '.', 'SmartPrintConnector');
if (!existsSync(root)) mkdirSync(root, { recursive: true });
writeFileSync(join(root, 'pair-request.json'), JSON.stringify({
  url,
  pairingToken,
  requestedAt: new Date().toISOString()
}, null, 2), 'utf8');

const scriptDir = resolve(fileURLToPath(new URL('.', import.meta.url)));
const vbs = join(scriptDir, 'silent-launcher.vbs');
if (process.platform === 'win32' && existsSync(vbs)) {
  try {
    const child = spawn('wscript.exe', [vbs], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
  } catch { }
}
