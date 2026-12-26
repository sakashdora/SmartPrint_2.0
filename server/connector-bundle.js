import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

export const CONNECTOR_FILES = [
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
];

export const CONNECTOR_VERSION = (() => {
  try {
    const src = readFileSync(join(repoRoot, 'connector/index.js'), 'utf8');
    const match = src.match(/CONNECTOR_VERSION\s*=\s*['"]([^'"]+)['"]/);
    return match ? match[1] : '3.1.2';
  } catch {
    return '3.1.2';
  }
})();

const normalizeHash = buf => createHash('sha256').update(Buffer.from(buf).toString('utf8').replace(/\r\n/g, '\n'), 'utf8').digest('hex');

function readSourceFiles() {
  const items = [];
  for (const rel of CONNECTOR_FILES) {
    const content = readFileSync(join(repoRoot, rel));
    items.push({ path: rel, content, sha256: normalizeHash(content) });
  }
  return items;
}

const sourceCache = readSourceFiles();
export const CONNECTOR_BUNDLE_HASH = createHash('sha256')
  .update(sourceCache.map(f => `${f.path}:${f.sha256}`).join('\n'))
  .digest('hex')
  .slice(0, 24);

export function connectorManifest() {
  return {
    version: CONNECTOR_VERSION,
    bundleHash: CONNECTOR_BUNDLE_HASH,
    files: sourceCache.map(f => ({ path: f.path, sha256: f.sha256 }))
  };
}

export function connectorBundlePayload() {
  return {
    version: CONNECTOR_VERSION,
    bundleHash: CONNECTOR_BUNDLE_HASH,
    files: sourceCache.map(f => ({
      path: f.path,
      sha256: f.sha256,
      content: f.content.toString('utf8')
    }))
  };
}

// Pure-Node standard ZIP archive builder (Deflate + CRC32, UTF-8 names, compatible with Windows Explorer & Expand-Archive).
export function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const nameBuf = Buffer.from(name.replace(/\\/g, '/'), 'utf8');
    const compressed = deflateRawSync(raw);
    const sum = crc32(raw) >>> 0;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x5421, 12);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x5421, 14);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, compressed);
    centralParts.push(central);
    offset += local.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

export function buildConnectorZip({ origin, pairingToken = null }) {
  const safeOrigin = String(origin || '').replace(/[\r\n]/g, '').replace(/\/+$/, '');
  const safeToken = pairingToken ? String(pairingToken).replace(/[^A-Za-z0-9_-]/g, '') : '';
  const pkgJson = JSON.stringify({
    name: 'printflow-connector',
    version: CONNECTOR_VERSION,
    private: true,
    type: 'module',
    scripts: { start: 'node connector/index.js' }
  }, null, 2) + '\n';

  const envLines = [
    '# Pre-configured by PrintFlow for your shop PC',
    'PRINTFLOW_BRIDGE_PORT=17650',
    ...(safeOrigin ? [
      `PRINTFLOW_URL=${safeOrigin}`,
      `PRINTFLOW_TRUSTED_ORIGINS=${safeOrigin}`,
      `SMARTPRINT_URL=${safeOrigin}`,
      `SMARTPRINT_TRUSTED_ORIGINS=${safeOrigin}`
    ] : []),
    ...(safeToken ? [
      `PRINTFLOW_PAIRING_TOKEN=${safeToken}`,
      `SMARTPRINT_PAIRING_TOKEN=${safeToken}`
    ] : []),
    ''
  ].join('\r\n');

  const readmeTxt = [
    `PrintFlow Windows Shop Connector v${CONNECTOR_VERSION}`,
    '====================================================',
    '',
    'Quick Setup:',
    '1. Extract this entire ZIP folder to your PC (for example C:\\PrintFlowConnector).',
    '2. Double-click start-connector.bat.',
    '   (Runs in the background & auto-starts with Windows; safe to close the setup window!)',
    '   (Pre-linked to your shop: no browser localhost permissions required!)',
    '   (Requires Node.js from https://nodejs.org if not already installed.)',
    '3. Ready printers connect automatically. Open Printers in your browser to customize B&W/Colour, Duplex, or Default settings.',
    ''
  ].join('\r\n');

  const entries = [
    { name: 'package.json', data: pkgJson },
    ...((safeOrigin || safeToken) ? [{ name: '.env', data: envLines }] : []),
    { name: 'README-SETUP.txt', data: readmeTxt },
    ...sourceCache.map(f => ({ name: f.path, data: f.content }))
  ];

  return buildZip(entries);
}
