import { existsSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONNECTOR_FILES, CONNECTOR_VERSION } from '../server/connector-bundle.js';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = new Set(process.argv.slice(2));
const bundleRuntime = args.has('--bundle-runtime');
const compileExe = args.has('--compile');
const outIndex = process.argv.indexOf('--out');
const stageDir = resolve(outIndex >= 0 && process.argv[outIndex + 1] ? process.argv[outIndex + 1] : join(root, 'dist', 'connector-stage'));
const distDir = dirname(stageDir);

const NODE_WIN_VERSION = process.env.SMARTPRINT_NODE_WIN_VERSION || 'v24.11.1';
const SUMATRA_ZIP_URL = 'https://files.sumatrapdfreader.org/software/sumatrapdf/rel/3.5.2/SumatraPDF-3.5.2-64.zip';

async function downloadVerifiedNode(targetRuntimeDir) {
  const zipName = `node-${NODE_WIN_VERSION}-win-x64.zip`;
  const folderName = `node-${NODE_WIN_VERSION}-win-x64`;
  const baseUrl = `https://nodejs.org/dist/${NODE_WIN_VERSION}`;
  const sumsRes = await fetch(`${baseUrl}/SHASUMS256.txt`, { signal: AbortSignal.timeout(30000) });
  if (!sumsRes.ok) throw new Error(`Failed to fetch Node SHASUMS256 (${sumsRes.status})`);
  const sumsText = await sumsRes.text();
  const sumLine = sumsText.split(/\r?\n/).find(l => l.trim().endsWith(` ${zipName}`));
  if (!sumLine) throw new Error(`Checksum for ${zipName} not found in SHASUMS256.txt`);
  const expectedSha = sumLine.trim().split(/\s+/)[0].toLowerCase();

  console.log(`[Setup Build] Downloading ${zipName}...`);
  const zipRes = await fetch(`${baseUrl}/${zipName}`, { signal: AbortSignal.timeout(120000) });
  if (!zipRes.ok) throw new Error(`Failed to download ${zipName} (${zipRes.status})`);
  const buf = Buffer.from(await zipRes.arrayBuffer());
  const actualSha = createHash('sha256').update(buf).digest('hex').toLowerCase();
  if (actualSha !== expectedSha) throw new Error(`SHA-256 mismatch for ${zipName}: ${actualSha} !== ${expectedSha}`);

  const tmpZip = join(distDir, zipName);
  const tmpExtract = join(distDir, 'tmp-node');
  rmSync(tmpExtract, { recursive: true, force: true });
  mkdirSync(tmpExtract, { recursive: true });
  writeFileSync(tmpZip, buf);
  execFileSync('tar.exe', ['-xf', tmpZip, '-C', tmpExtract], { stdio: 'inherit' });
  mkdirSync(targetRuntimeDir, { recursive: true });
  copyFileSync(join(tmpExtract, folderName, 'node.exe'), join(targetRuntimeDir, 'node.exe'));
  rmSync(tmpZip, { force: true });
  rmSync(tmpExtract, { recursive: true, force: true });
  console.log(`[Setup Build] Bundled verified Node.js ${NODE_WIN_VERSION} runtime.`);
}

async function downloadSumatra(targetBinDir) {
  console.log('[Setup Build] Downloading portable SumatraPDF 3.5.2...');
  const res = await fetch(SUMATRA_ZIP_URL, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`Failed to download SumatraPDF (${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  const tmpZip = join(distDir, 'sumatra-tmp.zip');
  const tmpExtract = join(distDir, 'tmp-sumatra');
  rmSync(tmpExtract, { recursive: true, force: true });
  mkdirSync(tmpExtract, { recursive: true });
  writeFileSync(tmpZip, buf);
  execFileSync('tar.exe', ['-xf', tmpZip, '-C', tmpExtract], { stdio: 'inherit' });
  const found = readdirSync(tmpExtract).find(f => /^SumatraPDF.*\.exe$/i.test(f));
  if (!found) throw new Error('SumatraPDF executable not found inside archive.');
  mkdirSync(targetBinDir, { recursive: true });
  copyFileSync(join(tmpExtract, found), join(targetBinDir, 'SumatraPDF.exe'));
  rmSync(tmpZip, { force: true });
  rmSync(tmpExtract, { recursive: true, force: true });
  console.log('[Setup Build] Bundled SumatraPDF.exe.');
}

rmSync(stageDir, { recursive: true, force: true });
mkdirSync(stageDir, { recursive: true });

for (const rel of CONNECTOR_FILES) {
  const dest = join(stageDir, rel);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(join(root, rel), dest);
}

writeFileSync(join(stageDir, 'package.json'), JSON.stringify({
  name: 'smartprint-connector',
  version: CONNECTOR_VERSION,
  private: true,
  type: 'module',
  scripts: { start: 'node connector/index.js' }
}, null, 2) + '\n', 'utf8');

writeFileSync(join(stageDir, 'smartprint-link.cmd'), [
  '@echo off',
  'setlocal',
  'set "APP=%~dp0"',
  'if exist "%APP%runtime\\node.exe" (',
  '  "%APP%runtime\\node.exe" "%APP%connector\\link-uri.mjs" "%~1"',
  ') else (',
  '  node "%APP%connector\\link-uri.mjs" "%~1"',
  ')',
  ''
].join('\r\n'), 'utf8');

if (bundleRuntime) {
  await downloadVerifiedNode(join(stageDir, 'runtime'));
  await downloadSumatra(join(stageDir, 'connector', 'bin'));
}

console.log(`[Setup Build] Staged connector v${CONNECTOR_VERSION} into ${stageDir}`);

if (compileExe) {
  const isccCandidates = [
    process.env.ISCC_PATH,
    'iscc.exe',
    'C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe',
    'C:\\Program Files\\Inno Setup 6\\ISCC.exe'
  ].filter(Boolean);
  const iscc = isccCandidates.find(p => p === 'iscc.exe' || existsSync(p));
  if (!iscc) throw new Error('Inno Setup compiler (ISCC.exe) not found. Install Inno Setup 6 or set ISCC_PATH.');
  execFileSync(iscc, [
    `/DAppVersion=${CONNECTOR_VERSION}`,
    `/DStageDir=${stageDir}`,
    `/DOutputDir=${distDir}`,
    join(root, 'installer', 'smartprint-setup.iss')
  ], { stdio: 'inherit' });
  const exePath = join(distDir, 'SmartPrint-Setup.exe');
  if (!existsSync(exePath)) throw new Error('SmartPrint-Setup.exe was not generated.');
  const exeSha = createHash('sha256').update(readFileSync(exePath)).digest('hex');
  writeFileSync(join(distDir, 'SHA256SUMS.txt'), `${exeSha}  SmartPrint-Setup.exe\n`, 'utf8');
  console.log(`[Setup Build] Built ${exePath} (sha256: ${exeSha})`);
}
