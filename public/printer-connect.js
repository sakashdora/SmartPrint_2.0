import { watchUpdates } from './live.js';
import { icon } from './ui.js';
import { swrLoad, invalidatePrefix } from './cache.js';

const CONNECTOR_ORIGINS = [
  'http://127.0.0.1:17650', 'http://localhost:17650',
  'http://127.0.0.1:17651', 'http://localhost:17651',
  'http://127.0.0.1:17652', 'http://localhost:17652'
];
let preferredConnector = { origin: CONNECTOR_ORIGINS[0], useAddressSpace: true };
let lastFetchRef = null;
const BRANDS = ['HP', 'Brother', 'Epson', 'Canon'];
const SUPPORT = {
  HP: 'https://support.hp.com/in-en/drivers/printers',
  Brother: 'https://support.brother.com/',
  Epson: 'https://epson.com/support',
  Canon: 'https://in.canon/en/support'
};

const AUTO_CONNECT_KEY = 'pf_auto_connect_printers';
function getAutoConnectPref() {
  try { return globalThis.localStorage?.getItem?.(AUTO_CONNECT_KEY) !== '0'; } catch { return true; }
}
function setAutoConnectPref(val) {
  try { globalThis.localStorage?.setItem?.(AUTO_CONNECT_KEY, val ? '1' : '0'); } catch { }
}

let uiState = {
  filterTab: 'all',
  search: '',
  autoRefresh: true,
  autoConnect: getAutoConnectPref(),
  autoConnectAfterScan: false,
  freshScan: false,
  scanning: false,
  busy: false,
  replaceConfirmedFor: null,
  lastShopId: null,
  scanError: '',
  showNetworkModal: false,
  configPrinter: null,
  diagDeviceId: null,
  linkDetails: null,
  selectedConnectorId: null,
  discovery: null,
  testPrints: new Map()
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function runRelayCommand(api, connectorId, type, payload = {}, timeoutMs = 18000) {
  const queued = await api(`/api/owner/connectors/${encodeURIComponent(connectorId)}/command`, {
    method: 'POST',
    body: { type, payload }
  });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(700);
    const st = await api(`/api/owner/connector-commands/${encodeURIComponent(queued.id)}`);
    if (st.state === 'done') return st.result || {};
    if (st.state === 'failed') throw new Error(st.error || 'Connector command failed.');
  }
  throw new Error('The Windows Connector did not respond in time. Check that it is running and retry.');
}
const sameName = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
const isOnline = d => Boolean(d?.active && d.heartbeat && Date.now() - Date.parse(d.heartbeat) < 180000);
const fmtTime = iso => {
  if (!iso) return 'Never';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return 'Never';
  const sec = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (sec < 10) return 'Just now';
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  return new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
};

let connectorDeadUntil = 0;

function combineSignals(timeoutMs, externalSignal) {
  const timerSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timerSignal;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([timerSignal, externalSignal]);
  const c = new AbortController();
  const abort = () => c.abort();
  timerSignal.addEventListener('abort', abort, { once: true });
  externalSignal.addEventListener('abort', abort, { once: true });
  return c.signal;
}

async function connectorCall(path, { method = 'GET', body, timeout = method === 'GET' ? 25000 : 40000, signal, skipCooldown = false } = {}) {
  if (lastFetchRef && lastFetchRef !== globalThis.fetch) {
    connectorDeadUntil = 0;
    preferredConnector = { origin: CONNECTOR_ORIGINS[0], useAddressSpace: true };
  }
  lastFetchRef = globalThis.fetch;
  if (!skipCooldown && connectorDeadUntil > Date.now() && timeout <= 1200) {
    throw new Error('Could not reach the Windows Connector.');
  }
  const candidates = [
    preferredConnector,
    ...CONNECTOR_ORIGINS.flatMap(origin => [
      { origin, useAddressSpace: true },
      { origin, useAddressSpace: false }
    ])
  ].filter((c, idx, arr) => arr.findIndex(x => x.origin === c.origin && x.useAddressSpace === c.useAddressSpace) === idx);

  let lastErr;
  for (const candidate of candidates) {
    if (signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
    try {
      const response = await fetch(candidate.origin + path, {
        method,
        ...(candidate.useAddressSpace ? { targetAddressSpace: 'loopback' } : {}),
        headers: body ? { 'Content-Type': 'application/json' } : {},
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: combineSignals(timeout, signal)
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const err = Object.assign(new Error(data.error || `Connector error (${response.status}).`), { status: response.status, data });
        if (path.startsWith('/status') && [403, 404, 502, 503].includes(response.status)) {
          lastErr = err;
          continue;
        }
        throw err;
      }
      if (path.startsWith('/status')) {
        if (data.app !== 'printflow-connector') {
          lastErr = Object.assign(new Error('Ignoring non-PrintFlow connector.'), { status: 404 });
          continue;
        }
        if (data.linked && data.server) {
          let remoteOrigin = '';
          try { remoteOrigin = new URL(data.server).origin; } catch {}
          if (remoteOrigin && remoteOrigin !== location.origin) {
            lastErr = Object.assign(new Error('Connector is registered to a different platform.'), { status: 404 });
            continue;
          }
        }
      }
      preferredConnector = candidate;
      connectorDeadUntil = 0;
      return data;
    } catch (err) {
      if (err?.name === 'AbortError' && signal?.aborted) throw err;
      if (err?.status && !(path.startsWith('/status') && [403, 404, 502, 503].includes(err.status))) throw err;
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') throw err;
      lastErr = err;
    }
  }
  if (timeout <= 1200) connectorDeadUntil = Date.now() + 30000;
  throw lastErr || new Error('Could not reach the Windows Connector.');
}

function resolvePrinterStatus(scanned, device, hasConflict) {
  if (device && !device.active) return { code: 'disconnected', label: 'Disconnected', tone: 'neutral', blocking: true };
  if (device && device.is_paused) return { code: 'paused', label: 'Paused', tone: 'warn', blocking: true };
  if (device) {
    const h = device.health || {};
    if (!h.connector_online) {
      if (!device.heartbeat) return { code: 'awaiting_heartbeat', label: 'Connecting…', tone: 'info', blocking: true };
      if (scanned && scanned.windowsBlocking) return { code: scanned.windowsState || 'offline', label: scanned.windowsStateLabel || 'Windows Offline', tone: 'danger', blocking: true };
      return { code: 'connector_offline', label: 'Connector not running', tone: 'warn', blocking: true };
    }
    if (h.blocking) return { code: h.state || 'error', label: h.label || 'Needs attention', tone: 'danger', blocking: true };
    if (h.state === 'printing' || h.state === 'busy') return { code: h.state, label: h.label, tone: 'info', blocking: false };
    if (h.verified && h.state === 'ready') return { code: 'ready', label: 'Ready', tone: 'ok', blocking: false };
    if (scanned) {
      if (scanned.windowsBlocking) return { code: scanned.windowsState || 'offline', label: scanned.windowsStateLabel || 'Windows Offline', tone: 'danger', blocking: true };
      if (scanned.windowsState === 'ready') return { code: 'ready', label: 'Ready', tone: 'ok', blocking: false };
    }
    return { code: 'unknown', label: 'Connected · status pending', tone: 'neutral', blocking: false };
  }
  if (scanned) {
    if (hasConflict) return { code: 'conflict', label: 'Detected (other shop)', tone: 'neutral', blocking: false };
    if (scanned.windowsState === 'usb_missing') return { code: 'usb_missing', label: 'USB unplugged', tone: 'warn', blocking: true };
    if (scanned.windowsBlocking) return { code: scanned.windowsState || 'offline', label: scanned.windowsState === 'network_unreachable' ? 'Not answering on the network' : scanned.windowsState && scanned.windowsState !== 'offline' ? (scanned.windowsStateLabel || 'Needs attention') : 'Windows offline', tone: 'warn', blocking: true };
    if (scanned.windowsState === 'ready') return { code: 'detected_ready', label: 'Detected · Ready', tone: 'info', blocking: false };
    return { code: 'detected', label: 'Installed in Windows', tone: 'neutral', blocking: false };
  }
  return { code: 'unknown', label: 'Unknown', tone: 'neutral', blocking: false };
}

function buildUnifiedPrinters(pc, devices, reported) {
  const items = new Map();
  const keyOf = n => String(n || '').trim().toLowerCase();
  const matchedDeviceIds = new Set();

  const pickLocalDevice = name => {
    const candidates = (devices || []).filter(d => sameName(d.name, name));
    if (!candidates.length) return null;
    if (pc?.connectorId) {
      const exactConn = candidates
        .filter(d => d.connector_id === pc.connectorId)
        .sort((a, b) => Number(b.active) - Number(a.active))[0];
      if (exactConn) return exactConn;
      const legacy = candidates
        .filter(d => !d.connector_id)
        .sort((a, b) => Number(b.active) - Number(a.active))[0];
      if (legacy) return legacy;
      return null;
    }
    return candidates.sort((a, b) => Number(b.active) - Number(a.active))[0];
  };

  for (const s of (pc?.printers || [])) {
    const k = `local:${keyOf(s.name)}`;
    const matched = pickLocalDevice(s.name);
    if (matched) matchedDeviceIds.add(matched.id);
    const otherPcDevice = (!matched || !matched.active)
      ? (devices || []).find(d => d.active && sameName(d.name, s.name) && (!matched || d.id !== matched.id)) || null
      : null;
    const link = (pc?.linkedPrinters || []).find(l => sameName(l.name, s.name)) || null;
    items.set(k, { key: k, name: s.name, scanned: s, device: matched, otherPcDevice, link, isLocal: true, isRemotePc: false });
  }

  if (!pc) {
    for (const r of (reported || [])) {
      const k = `remote:${keyOf(r.name)}`;
      if (!items.has(k)) {
        const matched = (devices || []).filter(d => sameName(d.name, r.name)).sort((a, b) => Number(b.active) - Number(a.active))[0] || null;
        if (matched) matchedDeviceIds.add(matched.id);
        items.set(k, { key: k, name: r.name, scanned: r, device: matched, otherPcDevice: null, link: null, isLocal: false, isRemotePc: false });
      }
    }
  }

  for (const d of (devices || [])) {
    if (matchedDeviceIds.has(d.id) || !d.active) continue;
    const k = `device:${d.id}`;
    const isRemotePc = Boolean(pc?.connectorId && d.connector_id && d.connector_id !== pc.connectorId);
    const link = !isRemotePc ? ((pc?.linkedPrinters || []).find(l => sameName(l.name, d.name)) || null) : null;
    items.set(k, { key: k, name: d.name, scanned: null, device: d, otherPcDevice: null, link, isLocal: false, isRemotePc });
  }

  return Array.from(items.values()).sort((a, b) => {
    const aLocal = a.isLocal ? 1 : 0, bLocal = b.isLocal ? 1 : 0;
    if (aLocal !== bLocal) return bLocal - aLocal;
    const aConn = a.device?.active ? 1 : 0, bConn = b.device?.active ? 1 : 0;
    if (aConn !== bConn) return bConn - aConn;
    const aDef = (a.device?.is_default || a.scanned?.isDefault) ? 1 : 0;
    const bDef = (b.device?.is_default || b.scanned?.isDefault) ? 1 : 0;
    if (aDef !== bDef) return bDef - aDef;
    return a.name.localeCompare(b.name);
  });
}

function evaluateConnectorPanel(pc, connectorsData, connectedDevices) {
  const shop = connectorsData?.shop || null;
  const shopConnectors = connectorsData?.connectors || [];
  const serverConflict = connectorsData?.conflict || null;
  const differentServer = Boolean(pc && pc.linked && !pc.linkedHere && uiState.replaceConfirmedFor !== (pc.server || 'other'));
  const differentShop = Boolean(pc && (pc.linked || pc.needsRelink) && pc.shopId && shop?.id && pc.shopId !== shop.id) || Boolean(serverConflict);
  const hasConflict = differentServer || differentShop;

  const matchingDbConn = pc?.connectorId ? shopConnectors.find(c => c.id === pc.connectorId) : null;
  const ownDevices = connectedDevices.filter(i => !pc?.connectorId || !i.device?.connector_id || i.device.connector_id === pc.connectorId);
  const latestDeviceBeat = ownDevices.map(i => i.device?.heartbeat).filter(Boolean).sort().pop();
  const latestBeat = matchingDbConn?.last_heartbeat || latestDeviceBeat || (pc && !hasConflict ? pc.lastHeartbeatAt : null);
  const beatAge = latestBeat ? Date.now() - Date.parse(latestBeat) : Infinity;
  const heartbeatFresh = Number.isFinite(beatAge) && beatAge <= 180000;
  const activeShopConnectors = shopConnectors.filter(c => c.status === 'active');
  const otherShopConnectors = activeShopConnectors.filter(c => !pc?.connectorId || c.id !== pc.connectorId);

  let statusLabel = 'Not detected on this PC';
  let statusTone = 'neutral';
  if (pc) {
    if (hasConflict) {
      statusLabel = 'Registered to another shop';
      statusTone = 'warn';
    } else if (pc.needsRelink) {
      statusLabel = 'Authentication expired';
      statusTone = 'danger';
    } else if (pc.isCloudRelay) {
      statusLabel = heartbeatFresh ? (pc.linked ? 'Connected via Cloud Relay' : 'Cloud Relay · ready to link printers') : 'Cloud Relay · heartbeat stale';
      statusTone = heartbeatFresh ? (pc.linked ? 'ok' : 'info') : 'warn';
    } else if (pc.linked && heartbeatFresh) {
      statusLabel = 'Connected & healthy';
      statusTone = 'ok';
    } else if (pc.linked && latestBeat) {
      statusLabel = 'Heartbeat stale';
      statusTone = 'warn';
    } else if (pc.linked) {
      statusLabel = 'Paired · awaiting heartbeat';
      statusTone = 'info';
    } else {
      statusLabel = 'Ready to pair';
      statusTone = 'info';
    }
  }

  return { shop, hasConflict, differentServer, differentShop, serverConflict, statusLabel, statusTone, latestBeat, heartbeatFresh, activeShopConnectors, otherShopConnectors };
}

function renderOverview(items, pc, connEval, escape) {
  const totalDetected = items.filter(i => i.scanned).length;
  const connected = items.filter(i => i.device?.active);
  const readyCount = connected.filter(i => resolvePrinterStatus(i.scanned, i.device, connEval.hasConflict).code === 'ready').length;
  const offlineCount = items.filter(i => ['offline', 'usb_missing', 'connector_offline', 'network_unreachable', 'driver_missing'].includes(resolvePrinterStatus(i.scanned, i.device, connEval.hasConflict).code)).length;
  const attentionCount = connected.filter(i => {
    const st = resolvePrinterStatus(i.scanned, i.device, connEval.hasConflict);
    return (st.blocking && st.code !== 'disconnected' && st.code !== 'awaiting_heartbeat') || i.device?.abilities?.has_mismatch;
  }).length;

  return `
    <section class="pc-overview-grid" aria-label="Printer overview">
      <div class="pc-kpi"><span class="pc-kpi-label">Detected in Windows</span><strong class="pc-kpi-val">${totalDetected}</strong></div>
      <div class="pc-kpi"><span class="pc-kpi-label">Connected</span><strong class="pc-kpi-val">${connected.length}</strong></div>
      <div class="pc-kpi pc-kpi-ok"><span class="pc-kpi-label">Ready</span><strong class="pc-kpi-val">${readyCount}</strong></div>
      <div class="pc-kpi ${offlineCount ? 'pc-kpi-warn' : ''}"><span class="pc-kpi-label">Offline</span><strong class="pc-kpi-val">${offlineCount}</strong></div>
      <div class="pc-kpi ${attentionCount ? 'pc-kpi-danger' : ''}"><span class="pc-kpi-label">Needs attention</span><strong class="pc-kpi-val">${attentionCount}</strong></div>
      <div class="pc-kpi pc-kpi-connector">
        <span class="pc-kpi-label">Windows Connector ${connEval.shop ? `· ${escape(connEval.shop.name)}` : ''}</span>
        <div class="pc-conn-status">
          <span class="pc-dot pc-dot-${connEval.statusTone}"></span>
          <strong>${escape(connEval.statusLabel)}</strong>
        </div>
        <small class="muted pc-truncate" title="${escape(pc?.machineName || '')}">
          ${pc ? `${escape(pc.displayName || pc.machineName || 'Windows PC')}${pc.connectorVersion ? ` · v${escape(pc.connectorVersion)}` : ''}` : 'Run start-connector.bat'}
          · ${connEval.latestBeat ? `Heartbeat ${fmtTime(connEval.latestBeat)}` : 'No authenticated heartbeat yet'}
        </small>
      </div>
    </section>
  `;
}

function renderConnectorBanner(pc, connEval, escape, connectorsData = null) {
  if (!pc) {
    const installerUrl = connectorsData?.installerUrl;
    const ld = uiState.linkDetails;
    const pairUri = ld ? `printflow://pair?url=${encodeURIComponent(location.origin)}&token=${encodeURIComponent(ld.pairingToken)}` : '';
    return `
      <section class="panel pc-setup-guide">
        <div class="pc-setup-head">
          <div>
            <span class="pc-eyebrow">WINDOWS CONNECTOR REQUIRED</span>
            <h2>Connect your shop's Windows PC</h2>
            <p class="muted small">Download and run the pre-configured PrintFlow Connector on the Windows PC connected to your printers (USB, Wi-Fi, LAN, or shared).</p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
            ${installerUrl ? `<a class="primary small" href="${escape(installerUrl)}" target="_blank" rel="noopener noreferrer">Download Installer (.exe)</a>` : ''}
            <a class="${installerUrl ? 'secondary' : 'primary'} small" href="/api/owner/connector/download" download="PrintFlow-Connector.zip" id="pc-download-connector">Download Connector (.zip)</a>
            <button type="button" class="secondary small" id="pc-generate-link-code">Link Installed PC</button>
            <button type="button" class="secondary small" id="pc-check-connector">${icon('refresh')} Retry Connection</button>
          </div>
        </div>
        ${ld ? `<div class="notice-inline" style="margin:12px 0;">
          <strong>Link Code: <code>${escape(ld.linkCode)}</code></strong> (valid 15 min) ·
          <a href="${escape(pairUri)}" class="link-btn">Open PrintFlow Link App</a>
          <p class="small muted" style="margin:4px 0 0;">Right-click the PrintFlow tray icon → <em>Link to Shop with 6-Digit Code</em> and enter <strong>${escape(ld.linkCode)}</strong>, or click <em>Open PrintFlow Link App</em>.</p>
        </div>` : ''}
        <div class="pc-setup-steps">
          <div class="pc-step"><span class="pc-step-num">1</span><div><strong>Download &amp; Run Connector</strong><p class="small muted">Click <strong>Download Connector (.zip)</strong>, extract it, and double-click <code>start-connector.bat</code> (already pre-linked to your shop — works without browser localhost permissions).</p></div></div>
          <div class="pc-step"><span class="pc-step-num">2</span><div><strong>Runs in Background</strong><p class="small muted">Keep-alive &amp; startup are set up automatically, so closing the window leaves printing active.</p></div></div>
          <div class="pc-step"><span class="pc-step-num">3</span><div><strong>Auto-Detect &amp; Connect</strong><p class="small muted">Ready printers connected to your PC connect automatically. Customize Colour, Duplex, or Default anytime per shop requirements.</p></div></div>
        </div>
        <div class="pc-driver-links">
          <span class="small muted">Official drivers:</span>
          ${BRANDS.map(b => `<a class="pc-driver-chip" href="${SUPPORT[b]}" target="_blank" rel="noopener noreferrer">${b}</a>`).join('')}
        </div>
      </section>
    `;
  }
  if (connEval.hasConflict) {
    const ownerLabel = connEval.serverConflict?.ownerShopName || (pc.shopName ? (pc.server ? `${pc.shopName} (${pc.server})` : pc.shopName) : (pc.server || 'another shop'));
    return `
      <div class="pc-banner pc-banner-warn">
        ${icon('alert')}
        <div style="flex:1;min-width:0">
          <strong>Connector ownership conflict</strong>
          <p class="small muted">This PC's connector is currently registered to <strong>${escape(ownerLabel)}</strong>. PrintFlow does not silently move connectors between shops. Release it from the previous shop before connecting printers to <strong>${escape(connEval.shop?.name || 'this shop')}</strong>.</p>
        </div>
        <button type="button" class="primary small" id="pc-release-transfer">Release &amp; Pair to This Shop</button>
      </div>
    `;
  }
  if (pc.needsRelink) {
    return `<div class="pc-banner pc-banner-warn">${icon('alert')}<div><strong>Connector authentication expired</strong><p class="small muted">This PC's device keys were revoked or reset. Click <strong>Reconnect</strong> on your printers to pair again.</p></div></div>`;
  }
  const latestHash = connectorsData?.connectorBundleHash || null;
  const latestVer = connectorsData?.latestConnectorVersion || null;
  const outdated = Boolean((latestHash && pc.bundleHash && pc.bundleHash !== latestHash) || (latestVer && pc.connectorVersion && pc.connectorVersion !== latestVer));
  if (outdated) {
    return `
      <div class="pc-banner" style="display:flex;align-items:center;gap:12px;justify-content:space-between;flex-wrap:wrap;margin-bottom:16px;padding:12px 16px;border:1px solid var(--line,#e2e8f0);border-radius:10px;background:#f8fafc;">
        <div style="flex:1;min-width:200px;">
          <strong>Connector update available${latestVer ? ` (v${escape(latestVer)})` : ''}</strong>
          <p class="small muted" style="margin:2px 0 0;">${pc.linked && pc.bundleHash ? 'Your running connector will download and apply this update automatically on its next heartbeat.' : 'Download the latest connector package and restart start-connector.bat to update this PC.'}</p>
        </div>
        <a class="secondary small" href="/api/owner/connector/download" download="PrintFlow-Connector.zip">Download Update (.zip)</a>
      </div>
    `;
  }
  return '';
}

function renderDiscoveryBar(pc, items, connEval, escape) {
  const usbCount = items.filter(i => i.scanned ? i.scanned.isWired : /usb/i.test(i.device?.connection_type || '')).length;
  const netCount = items.filter(i => i.scanned ? i.scanned.isWifi : /wi-?fi|network|tcp|ethernet|shared/i.test(i.device?.connection_type || '')).length;
  const readyUnlinked = items.filter(i => i.isLocal && !i.device?.active && !i.otherPcDevice && !i.scanned?.isVirtual && !i.scanned?.windowsBlocking);
  const lastScan = pc?.lastScanAt ? fmtTime(pc.lastScanAt) : '—';

  return `
    <section class="pc-discovery-bar panel">
      <div class="pc-discovery-top">
        <div class="pc-tabs" role="tablist" aria-label="Filter printers">
          <button type="button" class="pc-tab ${uiState.filterTab === 'all' ? 'is-active' : ''}" data-pc-tab="all">All <span class="pc-count">${items.length}</span></button>
          <button type="button" class="pc-tab ${uiState.filterTab === 'usb' ? 'is-active' : ''}" data-pc-tab="usb">USB <span class="pc-count">${usbCount}</span></button>
          <button type="button" class="pc-tab ${uiState.filterTab === 'network' ? 'is-active' : ''}" data-pc-tab="network">Wi-Fi / LAN / Shared <span class="pc-count">${netCount}</span></button>
          <button type="button" class="pc-tab ${uiState.filterTab === 'connected' ? 'is-active' : ''}" data-pc-tab="connected">Connected <span class="pc-count">${items.filter(i => i.device?.active).length}</span></button>
        </div>
        <div class="pc-discovery-controls">
          <div class="pc-search-wrap">
            ${icon('search')}
            <input type="search" id="pc-search" placeholder="Search printer, port, driver…" value="${escape(uiState.search)}" autocomplete="off">
          </div>
          <label class="pc-autorefresh-toggle" title="Automatically connect newly detected ready printers when scanning">
            <input type="checkbox" id="pc-autoconnect" ${uiState.autoConnect ? 'checked' : ''}>
            <span>Auto-connect</span>
          </label>
          <label class="pc-autorefresh-toggle" title="Automatically refresh status every 5 seconds">
            <input type="checkbox" id="pc-autorefresh" ${uiState.autoRefresh ? 'checked' : ''}>
            <span>Auto-refresh</span>
          </label>
          ${pc && !connEval.hasConflict && !pc.needsRelink && readyUnlinked.length ? `<button type="button" class="secondary small" id="pc-connect-all">${icon('printer')} Connect Ready (${readyUnlinked.length})</button>` : ''}
          <button type="button" class="secondary small" id="pc-add-network">${icon('printer')} Add Network Printer</button>
          <button type="button" class="primary small" id="pc-scan-btn" ${uiState.scanning ? 'disabled' : ''}>${icon('refresh')} ${uiState.scanning ? 'Scanning…' : 'Scan Printers'}</button>
        </div>
      </div>
      <div class="pc-discovery-meta">
        <span>Last scan: <strong>${escape(lastScan)}</strong></span>
        ${pc?.lastScanError || uiState.scanError ? `<span class="pc-info-inline" role="status" style="color:#475569;">${icon('info')} ${escape(uiState.scanError || pc.lastScanError)} <button type="button" class="link-btn" id="pc-retry-scan">Retry</button> <a href="/api/owner/connector/download" download="PrintFlow-Connector.zip" class="link-btn">Download Connector</a></span>` : ''}
      </div>
    </section>
  `;
}

function renderShopConnectors(pc, connEval, devices, escape) {
  const list = connEval.activeShopConnectors || [];
  if (!list.length) return '';
  const offlineOthers = list.filter(c => !(pc?.connectorId && c.id === pc.connectorId) && !c.online);
  return `
    <section class="panel" style="margin-bottom:18px;padding:14px 18px;" aria-label="Connected shop computers">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:10px;">
        <div>
          <strong style="font-size:14px;">Shop computers (${list.length})</strong>
          <p class="small muted" style="margin:2px 0 0;">Each computer prints on its own. Remove one you no longer use: its access stops at once.</p>
        </div>
        ${offlineOthers.length ? `<button type="button" class="danger small" id="pc-retire-offline-pcs">Remove All Offline PCs (${offlineOthers.length})</button>` : ''}
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:10px;">
        ${list.map(c => {
          const isThisPc = Boolean(pc?.connectorId && c.id === pc.connectorId);
          const count = (devices || []).filter(d => d.active && d.connector_id === c.id).length;
          return `
            <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 12px;border:1px solid var(--line,#e2e8f0);border-radius:10px;background:#f8fafc;">
              <div style="min-width:0;">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                  <strong style="font-size:13px;" class="pc-truncate" title="${escape(c.machine_name || '')}">${escape(c.display_name || c.machine_name || 'Windows PC')}</strong>
                  ${isThisPc ? `<span class="pc-badge pc-badge-info">${pc.isCloudRelay ? 'Managing' : 'This PC'}</span>` : ''}
                  <span class="pc-badge ${c.online ? 'pc-badge-connected' : 'pc-badge-neutral'}">${c.online ? 'Online' : 'Offline'}</span>
                </div>
                <small class="muted">${count} ${count === 1 ? 'printer' : 'printers'} · ${c.last_heartbeat ? `Seen ${escape(fmtTime(c.last_heartbeat))}` : 'No heartbeat yet'}</small>
              </div>
              <div class="pc-computer-actions">
                ${!isThisPc && c.online ? `<button type="button" class="secondary small" data-pc-manage="${escape(c.id)}">Manage</button>` : ''}
                <button type="button" class="secondary small" data-pc-rename-conn="${escape(c.id)}" data-current="${escape(c.display_name || c.machine_name || 'Windows PC')}">Rename</button>
                <button type="button" class="danger small" data-pc-release-conn="${escape(c.id)}" data-machine-name="${escape(c.display_name || c.machine_name || 'Windows PC')}">Remove</button>
              </div>
            </div>
          `;
        }).join('')}
      </div>
    </section>
  `;
}

function renderPrinterCard(item, pc, connEval, escape) {
  const { key, name, scanned, device, otherPcDevice, link, isRemotePc } = item;
  const st = resolvePrinterStatus(scanned, device, connEval.hasConflict);
  const connected = Boolean(device?.active);
  const isDefault = Boolean(connected && Number(device?.is_default));
  const windowsDefault = scanned ? Boolean(scanned.isDefault) : Boolean(Number(device?.os_default));
  const driver = scanned?.driverName || device?.driver_name || 'Windows driver';
  const port = scanned?.portName || device?.port_name || 'Unknown';
  const maker = scanned?.manufacturer || device?.manufacturer || 'Other';
  const connLabel = scanned?.connectionType || device?.connection_type || 'Local';
  const colorCap = device ? Number(device.color) === 1 : Boolean(scanned?.color);
  const duplexCap = device ? Number(device.duplex) === 1 : Boolean(scanned?.duplex);
  const papers = (scanned?.paperSizes?.length ? scanned.paperSizes : device?.paper_sizes) || [];
  const tp = device ? uiState.testPrints.get(device.id) : null;
  const showPcTag = Boolean(connected && (isRemotePc || (connEval.activeShopConnectors?.length > 1 && device?.machine_name)));

  return `
    <article class="pc-card pc-card-${st.tone}" data-printer="${escape(name)}">
      <div class="pc-card-head">
        <div class="pc-card-icon">${icon('printer')}</div>
        <div class="pc-card-title-wrap">
          <h3 class="pc-card-title" title="${escape(name)}">${escape(device?.display_name || name)}</h3>
          ${device?.display_name ? `<small class="muted pc-truncate">${escape(name)}</small>` : ''}
          <div class="pc-card-badges">
            ${isDefault ? '<span class="pc-badge pc-badge-default">Shop default</span>' : ''}
            ${windowsDefault ? '<span class="pc-badge pc-badge-neutral">Windows default</span>' : ''}
            <span class="pc-badge pc-badge-${connected ? 'connected' : 'neutral'}">${connected ? 'Connected' : 'Not connected'}</span>
            ${showPcTag ? `<span class="pc-badge pc-badge-info">${isRemotePc ? escape(device.machine_name || 'Other PC') : pc?.isCloudRelay ? escape(pc.displayName || pc.machineName || 'Shop PC') : 'This PC'}</span>` : ''}
          </div>
        </div>
        <span class="pc-status-pill pc-status-${st.tone}">${escape(st.label)}</span>
      </div>

      <div class="pc-card-specs">
        <div class="pc-spec"><span>Manufacturer</span><strong title="${escape(maker)}">${escape(maker)}</strong></div>
        <div class="pc-spec"><span>Connection</span><strong class="pc-conn-pill" title="${escape(connLabel)}">${escape(connLabel)}</strong></div>
        <div class="pc-spec"><span>Port</span><strong title="${escape(port)}">${escape(port)}</strong></div>
        <div class="pc-spec"><span>Driver</span><strong title="${escape(driver)}">${escape(driver)}</strong></div>
      </div>

      <div class="pc-cap-row">
        <span class="pc-cap-chip">${colorCap ? 'Colour + B&amp;W' : 'Monochrome'}</span>
        <span class="pc-cap-chip">${duplexCap ? 'Duplex' : 'One-sided'}</span>
        ${papers.length ? `<span class="pc-cap-chip" title="${escape(papers.join(', '))}">${escape(papers.slice(0, 2).join(', '))}${papers.length > 2 ? ` +${papers.length - 2}` : ''}</span>` : ''}
      </div>

      ${!connected && otherPcDevice ? `<p class="pc-card-alert pc-alert-warn">${icon('info')} Connected on <strong>${escape(otherPcDevice.machine_name || 'another PC')}</strong>. Switch to move it here, or connect on this PC to run both.</p>` : ''}
      ${device?.abilities?.has_mismatch ? `<p class="pc-card-alert pc-alert-warn">${icon('alert')} Settings differ from driver. <button type="button" class="link-btn" data-use-detected="${device.id}">Sync</button></p>` : ''}
      ${tp ? `<div class="pc-test-status pc-test-${tp.stage === 'failed' ? 'err' : tp.stage === 'spooler_accepted' || tp.stage === 'completed' ? 'ok' : 'info'}">
        <span>${escape(tp.label)}</span>${tp.detail ? `<small>${escape(tp.detail)}</small>` : ''}
      </div>` : ''}

      <div class="pc-card-actions">
        ${!connected ? (otherPcDevice ? `
          <button type="button" class="primary small" data-pc-connect="${escape(name)}" data-pc-key="${escape(key)}" data-replace-device="${escape(otherPcDevice.id)}" ${!pc || connEval.hasConflict ? `disabled title="${connEval.hasConflict ? 'Release connector from other shop first' : 'Start Windows Connector first'}"` : ''}>Switch to This PC</button>
          <button type="button" class="secondary small" data-pc-connect="${escape(name)}" data-pc-key="${escape(key)}" ${!pc || connEval.hasConflict ? `disabled title="${connEval.hasConflict ? 'Release connector from other shop first' : 'Start Windows Connector first'}"` : ''}>Connect on This PC</button>
          <button type="button" class="secondary small" data-pc-config="${escape(key)}">${icon('sliders')} Details</button>
        ` : `
          <button type="button" class="primary small" data-pc-connect="${escape(name)}" data-pc-key="${escape(key)}" ${!pc || connEval.hasConflict ? `disabled title="${connEval.hasConflict ? 'Release connector from other shop first' : 'Start Windows Connector first'}"` : ''}>${link?.authFailed ? 'Reconnect' : 'Connect'}</button>
          <button type="button" class="secondary small" data-pc-config="${escape(key)}">${icon('sliders')} Details</button>
        `) : `
          ${pc && !isRemotePc && !connEval.hasConflict && (link?.authFailed || (item.scanned && !link && (!isOnline(device) || !device.connector_id || device.connector_id === pc.connectorId))) ? `<button type="button" class="primary small" data-pc-connect="${escape(name)}" data-pc-key="${escape(key)}">Reconnect</button>` : ''}
          <button type="button" class="secondary small" data-pc-test="${device.id}" ${isOnline(device) && !st.blocking ? '' : 'disabled title="Printer must be online and ready"'}>${icon('printer')} Test Print</button>
          <button type="button" class="secondary small" data-pc-config="${escape(key)}">${icon('sliders')} Details</button>
          <button type="button" class="secondary small" data-pc-diag="${device.id}" title="Diagnostics">${icon('info')}</button>
          <button type="button" class="danger small" data-pc-disconnect="${device.id}" data-printer-name="${escape(name)}">Disconnect</button>
        `}
      </div>
    </article>
  `;
}

function renderConfigModal(allItems, escape) {
  if (!uiState.configPrinter) return '';
  const item = allItems.find(i => i.key === uiState.configPrinter || sameName(i.name, uiState.configPrinter));
  if (!item) return '';
  const { name, scanned, device } = item;
  const driverColor = scanned?.verified ? Boolean(scanned.color) : (device?.abilities?.detected ? Boolean(device.abilities.detected.colour) : null);
  const driverDuplex = scanned?.verified ? Boolean(scanned.duplex) : (device?.abilities?.detected ? Boolean(device.abilities.detected.two_sided) : null);
  const currentColor = device ? Number(device.color) === 1 : Boolean(scanned?.color);
  const currentDuplex = device ? Number(device.duplex) === 1 : Boolean(scanned?.duplex);
  const papers = (scanned?.paperSizes?.length ? scanned.paperSizes : device?.paper_sizes) || [];
  const dpi = scanned?.resolutionDpi || device?.resolution_dpi;
  const isDefault = Boolean(Number(device?.is_default));
  const windowsDefault = scanned ? Boolean(scanned.isDefault) : Boolean(Number(device?.os_default));

  return `
    <div class="pc-modal-backdrop" id="pc-config-backdrop">
      <div class="pc-modal" role="dialog" aria-modal="true" aria-labelledby="pc-config-title">
        <div class="pc-modal-head">
          <div style="min-width:0">
            <span class="pc-eyebrow">PRINTER DETAILS &amp; CONFIGURATION</span>
            <h2 id="pc-config-title" style="word-break:break-word">${escape(name)}</h2>
          </div>
          <button type="button" class="icon-button" id="pc-close-config" aria-label="Close">${icon('cross')}</button>
        </div>
        <div class="pc-modal-body">
          <div class="pc-detail-grid">
            <div><span>Windows Queue</span><strong>${escape(name)}</strong></div>
            <div><span>Driver</span><strong>${escape(scanned?.driverName || device?.driver_name || 'Unknown')}</strong></div>
            <div><span>Connection Type</span><strong>${escape(scanned?.connectionType || device?.connection_type || 'Unknown')}</strong></div>
            <div><span>Port</span><strong>${escape(scanned?.portName || device?.port_name || 'Unknown')}</strong></div>
            <div><span>Paper Sizes</span><strong>${papers.length ? escape(papers.join(', ')) : 'Standard (A4)'}</strong></div>
            <div><span>Max Resolution</span><strong>${dpi ? `${dpi} DPI` : 'Driver default'}</strong></div>
          </div>
          <hr class="pc-divider">
          <form id="pc-config-form">
            ${device?.active ? `<label class="field">Name in PrintFlow<input name="displayName" maxlength="60" value="${escape(device.display_name || '')}" placeholder="${escape(name)}"></label>` : ''}
            <div class="pc-form-row">
              <label class="field">Colour Capability
                <select name="color" ${!device?.active ? 'disabled' : ''}>
                  <option value="false" ${!currentColor ? 'selected' : ''}>Monochrome (Black &amp; White only)</option>
                  <option value="true" ${currentColor ? 'selected' : ''} ${driverColor === false ? 'disabled' : ''}>Colour + Black &amp; White${driverColor === false ? ' (Unsupported by driver)' : ''}</option>
                </select>
              </label>
              <label class="field">Duplex Capability
                <select name="duplex" ${!device?.active ? 'disabled' : ''}>
                  <option value="false" ${!currentDuplex ? 'selected' : ''}>One-sided (Simplex only)</option>
                  <option value="true" ${currentDuplex ? 'selected' : ''} ${driverDuplex === false ? 'disabled' : ''}>Automatic Two-sided (Duplex)${driverDuplex === false ? ' (Unsupported by driver)' : ''}</option>
                </select>
              </label>
            </div>
            ${device?.active ? `
              <div class="pc-form-toggles">
                <label class="pc-checkbox"><input type="checkbox" name="paused" ${device.is_paused ? 'checked' : ''}> Pause this printer in PrintFlow shop queue</label>
              </div>
              <div class="pc-modal-actions">
                ${!isDefault ? `<button type="button" class="secondary small" id="pc-cfg-default" data-id="${device.id}" data-name="${escape(name)}">Set as shop default</button>` : ''}
                ${!windowsDefault && item.isLocal ? `<button type="button" class="secondary small" id="pc-cfg-os-default" data-name="${escape(name)}">Set as Windows default</button>` : ''}
                ${device.abilities?.source === 'owner' ? `<button type="button" class="secondary small" id="pc-cfg-sync">Reset to Driver</button>` : ''}
                <button type="submit" class="primary small">Save Configuration</button>
              </div>
            ` : `<p class="muted small">Connect this printer to configure PrintFlow settings.</p>`}
          </form>
        </div>
      </div>
    </div>
  `;
}

function renderDiscovery(found, escape) {
  if (!found) return '';
  if (!found.printers.length) return `<p class="muted small">${found.checked ? `No printer answered (${found.checked} addresses checked on ${escape(found.networks.join(', '))}). Check that the printer is on and on the same network.` : 'This computer is not on a private shop network.'}</p>`;
  return `<ul>${found.printers.map(p => `<li><button type="button" class="link-btn" data-found-ip="${escape(p.ip)}" data-found-model="${escape(p.model || '')}">${escape(p.ip)}</button> <span class="muted small">${escape(p.model || 'Model not given')} · ${escape(p.ports.join(', '))}</span></li>`).join('')}</ul>`;
}

function renderNetworkModal(pc, escape) {
  if (!uiState.showNetworkModal || !pc) return '';
  const drivers = (pc.drivers || []).filter(d => d && typeof d.name === 'string');
  const groups = [...new Set(drivers.map(d => d.manufacturer || 'Other'))].sort((a, b) => (a === 'Other') - (b === 'Other') || a.localeCompare(b));
  return `
    <div class="pc-modal-backdrop" id="pc-net-backdrop">
      <div class="pc-modal" role="dialog" aria-modal="true" aria-labelledby="pc-net-title">
        <div class="pc-modal-head">
          <div>
            <span class="pc-eyebrow">TCP/IP &amp; WI-FI SETUP</span>
            <h2 id="pc-net-title">Add Network Printer by IP</h2>
          </div>
          <button type="button" class="icon-button" id="pc-close-net" aria-label="Close">${icon('cross')}</button>
        </div>
        <form id="add-network-printer" class="pc-modal-body" autocomplete="off" novalidate>
          <p class="muted small">Find printers on the network of <strong>${escape(pc.displayName || pc.machineName || 'the shop PC')}</strong>, or type the address from the printer's network menu. Its driver must already be installed in Windows.</p>
          <button type="button" class="secondary small" id="pc-discover">${icon('search')} Find printers</button>
          <div id="pc-discover-result" class="pc-discover-result" role="status" aria-live="polite">${renderDiscovery(uiState.discovery, escape)}</div>
          <label class="field">Printer IP Address<input name="ip" required placeholder="192.168.1.50" inputmode="decimal" maxlength="15"></label>
          <label class="field">Installed Windows Driver
            <select name="driver" required ${drivers.length ? '' : 'disabled'}>
              <option value="">${drivers.length ? 'Select installed driver…' : 'No printer driver found'}</option>
              ${groups.map(g => `<optgroup label="${escape(g)}">${drivers.filter(d => (d.manufacturer || 'Other') === g).map(d => `<option value="${escape(d.name)}">${escape(d.name)}</option>`).join('')}</optgroup>`).join('')}
            </select>
          </label>
          <label class="field">Queue Name (optional)<input name="name" maxlength="100" placeholder="Front Desk LaserJet"></label>
          <div id="network-result" class="network-result" role="status" aria-live="polite"></div>
          <div class="pc-modal-actions">
            <button type="button" class="secondary small" id="probe-printer">Test IP Connection</button>
            <button type="submit" class="primary small" ${drivers.length ? '' : 'disabled'}>Add to Windows</button>
          </div>
        </form>
      </div>
    </div>
  `;
}

function renderDiagnosticsModal(diag, escape) {
  if (!uiState.diagDeviceId || !diag) return '';
  return `
    <div class="pc-modal-backdrop" id="pc-diag-backdrop">
      <div class="pc-modal" role="dialog" aria-modal="true" aria-labelledby="pc-diag-title">
        <div class="pc-modal-head">
          <div style="min-width:0">
            <span class="pc-eyebrow">PRINTER DIAGNOSTICS</span>
            <h2 id="pc-diag-title" style="word-break:break-word">${escape(diag.name)}</h2>
          </div>
          <button type="button" class="icon-button" id="pc-close-diag" aria-label="Close">${icon('cross')}</button>
        </div>
        <div class="pc-modal-body">
          <div class="pc-detail-grid">
            <div><span>Overall</span><strong>${escape(diag.health?.label || 'Unknown')}</strong></div>
            <div><span>1. Connector on the PC</span><strong>${diag.health?.connector_online ? 'Running' : 'Not running'}</strong></div>
            <div><span>2. Printer in Windows</span><strong>${!diag.health?.checked_at ? 'Not reported yet' : diag.health.state === 'driver_missing' ? 'Not installed' : 'Installed'}</strong></div>
            <div><span>3. Network connection</span><strong>${diag.health?.state === 'network_unreachable' ? 'Not answering' : /network|wi-?fi|tcp|ethernet/i.test(diag.connection_type || '') ? 'No fault reported' : 'Not a network printer'}</strong></div>
            <div><span>4. Paper output</span><strong>Confirmed by you for each job</strong></div>
            <div><span>Windows details</span><strong>${escape(diag.health?.detail || 'None')}</strong></div>
            <div><span>Connector ID</span><strong>${escape(diag.connector_id || '—')}</strong></div>
            <div><span>Machine / Version</span><strong>${escape(diag.machine_name || '—')} (${escape(diag.connector_version || '—')})</strong></div>
            <div><span>Last Heartbeat</span><strong>${escape(fmtTime(diag.heartbeat))}</strong></div>
            <div><span>Last Windows Check</span><strong>${escape(fmtTime(diag.health?.checked_at))}</strong></div>
          </div>
          <h4 style="margin:16px 0 8px">Recent Print Attempts</h4>
          ${diag.recent_jobs?.length ? `<div class="pc-diag-jobs">${diag.recent_jobs.map(j => `
            <div class="pc-diag-job">
              <span>${escape(j.file_name || j.order_id.slice(0, 8))}</span>
              <span class="pc-badge pc-badge-${j.state === 'failed' ? 'danger' : 'neutral'}">${escape(j.state)} (${escape(j.order_status)})</span>
              ${j.detail ? `<small class="muted">${escape(j.detail)}</small>` : ''}
            </div>
          `).join('')}</div>` : '<p class="muted small">No recent print jobs recorded for this printer.</p>'}
        </div>
      </div>
    </div>
  `;
}

function filterPrinterItems(allItems) {
  const needle = uiState.search.trim().toLowerCase();
  return allItems.filter(item => {
    if (uiState.filterTab === 'usb' && !(item.scanned ? item.scanned.isWired : /usb/i.test(item.device?.connection_type || ''))) return false;
    if (uiState.filterTab === 'network' && !(item.scanned ? item.scanned.isWifi : /wi-?fi|network|tcp|ethernet|shared/i.test(item.device?.connection_type || ''))) return false;
    if (uiState.filterTab === 'connected' && !item.device?.active) return false;
    if (needle) {
      const hay = [item.name, item.scanned?.portName, item.device?.port_name, item.scanned?.driverName, item.device?.driver_name, item.scanned?.manufacturer, item.device?.manufacturer].join(' ').toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
}

export function prefetchPrinters(api, shopId = null, userId = '') {
  const bundleKey = `printers:${globalThis.location?.origin || ''}:${userId}:${shopId || 'self'}`;
  swrLoad(bundleKey, () => api('/api/owner/printers/bundle'), { maxAgeMs: 20000 }).catch(() => {});
}

export async function renderPrinterConnectPage({ api, workspace, escape, notify, shopId = null, userId = '', container = null, onStateChange = null, nav = null, forceRefresh = false }) {
  const freshScan = uiState.freshScan;
  const autoConnectOnThisScan = uiState.autoConnectAfterScan;
  uiState.freshScan = false;
  uiState.autoConnectAfterScan = false;
  let devices = [], reported = [], connectorsData = null, pc = null, diagData = null, station = null;
  uiState.scanError = '';
  const signal = nav?.signal;
  if (freshScan) {
    connectorDeadUntil = 0;
  }
  const useCache = Boolean(nav);
  const bundleKey = `printers:${globalThis.location?.origin || ''}:${userId}:${shopId || 'self'}`;
  const invalidateAll = () => {
    invalidatePrefix('printers:');
    invalidatePrefix('workspace:');
  };
  try {
    const bundleUrl = freshScan ? '/api/owner/printers/bundle?fresh=1' : '/api/owner/printers/bundle';
    // Managing another computer goes through the cloud, even when this PC runs a connector of its own.
    const pcPromise = uiState.selectedConnectorId ? Promise.resolve(null) : connectorCall(freshScan ? '/status?fresh=1&drivers=1' : '/status?drivers=1', {
      timeout: freshScan ? 45000 : 500,
      signal,
      skipCooldown: freshScan
    }).catch(async err => {
      if (err?.name === 'AbortError' && signal?.aborted) return null;
      if (freshScan) {
        if (err.name === 'TimeoutError') {
          uiState.scanError = 'The connector did not finish scanning Windows printers. Check Print Spooler and try again.';
        } else {
          let denied = false;
          try {
            const perm = await globalThis.navigator?.permissions?.query?.({ name: 'local-network-access' });
            denied = perm?.state === 'denied';
          } catch { }
          uiState.scanError = denied
            ? 'Your browser blocked local access. Allow Local network access in site settings, or download PrintFlow-Connector.zip (works automatically via Cloud Relay without browser permissions).'
            : 'PrintFlow Connector is not running on this PC yet. Download PrintFlow-Connector.zip and run start-connector.bat, or use Browser Print Station below.';
        }
      }
      return null;
    });
    const fetchBundle = () => api(bundleUrl, { signal });
    let bundle;
    [bundle, pc] = await Promise.all([
      useCache
        ? swrLoad(bundleKey, fetchBundle, { maxAgeMs: 20000, force: freshScan || forceRefresh, signal })
        : fetchBundle(),
      pcPromise
    ]);
    devices = bundle?.devices || [];
    reported = bundle?.reported || [];
    connectorsData = bundle?.connectorsData || null;
    station = bundle?.station || null;
    if (nav?.isStale?.()) return;
    const onlineConns = (connectorsData?.connectors || []).filter(c => c.status === 'active' && c.online);
    const relayConn = onlineConns.find(c => c.id === uiState.selectedConnectorId) || onlineConns[0] || null;
    if (uiState.selectedConnectorId && relayConn?.id !== uiState.selectedConnectorId) uiState.selectedConnectorId = null;
    if (!pc && relayConn) {
      if (freshScan) {
        const scanOut = await runRelayCommand(api, relayConn.id, 'scan', { fresh: true, autoConnect: autoConnectOnThisScan && uiState.autoConnect }).catch(() => ({}));
        if (Array.isArray(scanOut?.autoConnected) && scanOut.autoConnected.length) {
          devices = await api('/api/owner/devices', { signal }).catch(() => devices);
          invalidateAll();
          onStateChange?.();
          notify(`Auto-connected ${scanOut.autoConnected.length} ready printer${scanOut.autoConnected.length === 1 ? '' : 's'}: ${scanOut.autoConnected.join(', ')}.`);
        }
        reported = await api('/api/owner/printers/scan', { signal }).catch(() => reported);
        if (nav?.isStale?.()) return;
      }
      pc = {
        isCloudRelay: true,
        connectorId: relayConn.id,
        connectorVersion: relayConn.version,
        machineId: relayConn.machine_id,
        machineName: relayConn.machine_name,
        displayName: relayConn.display_name,
        shopId: connectorsData?.shop?.id || null,
        shopName: connectorsData?.shop?.name || null,
        lastHeartbeatAt: relayConn.last_heartbeat,
        lastScanAt: relayConn.last_scan,
        lastScanError: null,
        linked: devices.some(d => d.active && d.connector_id === relayConn.id),
        needsRelink: false,
        linkedHere: true,
        server: location.origin,
        // Unattributed entries are only a fallback: they may belong to another computer.
        printers: (own => own.length ? own : (reported || []).filter(p => !p.connectorId))((reported || []).filter(p => p.connectorId === relayConn.id)),
        drivers: relayConn.drivers || [],
        linkedPrinters: devices.filter(d => d.active && d.connector_id === relayConn.id).map(d => ({ name: d.name, authFailed: false }))
      };
      uiState.scanError = '';
    }
    const currentShopId = connectorsData?.shop?.id || null;
    if (uiState.lastShopId && currentShopId && uiState.lastShopId !== currentShopId) {
      uiState.replaceConfirmedFor = null;
    }
    uiState.lastShopId = currentShopId;
    if (pc?.connectorId && connectorsData && !connectorsData.connectors?.some(c => c.id === pc.connectorId && c.status === 'active')) {
      const checked = await api(`/api/owner/connectors?connectorId=${encodeURIComponent(pc.connectorId)}`, { signal }).catch(() => null);
      if (nav?.isStale?.()) return;
      if (checked) connectorsData = checked;
    }
  } catch (err) {
    if (err?.name === 'AbortError' && signal?.aborted) return;
    uiState.scanError = err.message || 'Failed to load printer data.';
  } finally {
    if (freshScan) uiState.scanning = false;
  }

  if (uiState.diagDeviceId) {
    diagData = await api(`/api/owner/devices/${uiState.diagDeviceId}/diagnostics`, { signal }).catch(() => null);
    if (nav?.isStale?.()) return;
  }

  let allItems = buildUnifiedPrinters(pc, devices, reported);
  let connected = allItems.filter(i => i.device?.active);
  let connEval = evaluateConnectorPanel(pc, connectorsData, connected);

  async function connectSinglePrinter(item, { nameOverride = null, replaceDeviceId = null, waitHeartbeat = true, promptConflict = true } = {}) {
    const name = nameOverride || item?.name;
    if (!name) throw new Error('Choose a printer.');
    const s = item?.scanned;
    const wasActive = Boolean(item?.device?.active);
    let transferConfirmed = Boolean(uiState.replaceConfirmedFor);
    if (pc?.connectorId && !pc.isCloudRelay) {
      const pairConnector = async (transfer = false) => {
        const pt = await api('/api/owner/connectors/pairing-token', { method: 'POST' });
        return api('/api/owner/connectors/pair', {
          method: 'POST',
          body: {
            connectorId: pc.connectorId,
            machineId: pc.machineId,
            machineName: pc.machineName,
            version: pc.connectorVersion,
            pairingToken: pt.pairingToken,
            ...(transfer ? { transfer: true } : {})
          }
        });
      };
      try {
        await pairConnector(false);
      } catch (pairErr) {
        const isOwnershipConflict = pairErr.status === 409 && (
          pairErr.details?.code === 'connector.ownership_conflict' ||
          pairErr.details?.code === 'ownership_conflict' ||
          /already registered to/i.test(pairErr.message || '')
        );
        if (isOwnershipConflict) {
          if (!promptConflict) throw Object.assign(new Error('Connector registered to another shop.'), { cancelled: true });
          const prevShop = pairErr.details?.ownerShopName || 'another shop';
          if (!confirm(`This PC's connector is currently registered to "${prevShop}". Release it from "${prevShop}" and connect "${name}" to ${connEval.shop?.name || 'this shop'}?`)) {
            throw Object.assign(new Error('Connection cancelled.'), { cancelled: true });
          }
          await pairConnector(true);
          await connectorCall('/release', { method: 'POST' }).catch(() => { });
          transferConfirmed = true;
        } else {
          throw pairErr;
        }
      }
    }
    const linked = await api('/api/owner/printers/autoconnect', {
      method: 'POST',
      body: {
        name,
        color: Boolean(s?.color),
        duplex: Boolean(s?.duplex),
        manual: false,
        portName: s?.portName,
        driverName: s?.driverName,
        connectionType: s?.connectionType,
        isDefault: Boolean(s?.isDefault),
        paperSizes: s?.paperSizes,
        resolutionDpi: s?.resolutionDpi,
        machineName: pc?.machineName,
        connectorId: pc?.connectorId,
        connectorVersion: pc?.connectorVersion,
        ...(replaceDeviceId ? { replaceDeviceId } : {})
      }
    });
    try {
      if (pc?.isCloudRelay) {
        await runRelayCommand(api, pc.connectorId, 'connect-printer', {
          url: location.origin,
          token: linked.token,
          printer: name,
          shopId: connEval.shop?.id,
          shopName: connEval.shop?.name,
          ...(transferConfirmed ? { replace: true } : {})
        });
      } else {
        try {
          await connectorCall('/pair', {
            method: 'POST',
            body: {
              url: location.origin,
              token: linked.token,
              printer: name,
              shopId: connEval.shop?.id,
              shopName: connEval.shop?.name,
              ...(transferConfirmed ? { replace: true } : {})
            }
          });
        } catch (bridgeErr) {
          if (bridgeErr.status === 409 && bridgeErr.data?.error === 'linked-elsewhere') {
            if (!promptConflict) throw Object.assign(new Error('Connector linked elsewhere.'), { cancelled: true });
            const prevOwner = bridgeErr.data.shopName || bridgeErr.data.server || 'another shop';
            if (!confirm(`This PC's connector is currently linked to ${prevOwner}. Move it to ${connEval.shop?.name || 'this shop'} and connect "${name}"?`)) {
              throw Object.assign(new Error('Connection cancelled.'), { cancelled: true });
            }
            await connectorCall('/pair', {
              method: 'POST',
              body: {
                url: location.origin,
                token: linked.token,
                printer: name,
                shopId: connEval.shop?.id,
                shopName: connEval.shop?.name,
                replace: true
              }
            });
          } else {
            throw bridgeErr;
          }
        }
      }
    } catch (bridgeErr) {
      if (!wasActive && linked?.id) {
        await api(`/api/owner/devices/${linked.id}`, { method: 'DELETE' }).catch(() => { });
      }
      throw bridgeErr;
    }
    uiState.replaceConfirmedFor = null;
    let verified = false;
    if (waitHeartbeat) {
      for (let i = 0; i < 10; i++) {
        await sleep(800);
        const latest = (await api('/api/owner/devices').catch(() => [])).find(d => d.id === linked.id);
        if (isOnline(latest)) { verified = true; break; }
      }
    }
    return { linked, verified, name };
  }

  if (autoConnectOnThisScan && uiState.autoConnect && pc && !pc.isCloudRelay && !connEval.hasConflict && !pc.needsRelink && !uiState.busy) {
    const newReady = allItems.filter(i => i.isLocal && !i.device && !i.otherPcDevice && !i.scanned?.isVirtual && !i.scanned?.windowsBlocking);
    if (newReady.length) {
      uiState.busy = true;
      const linkedNames = [];
      try {
        for (const item of newReady) {
          try {
            await connectSinglePrinter(item, { waitHeartbeat: false, promptConflict: false });
            linkedNames.push(item.name);
          } catch (autoErr) {
            if (autoErr?.cancelled) break;
          }
        }
        if (linkedNames.length) {
          invalidateAll();
          devices = await api('/api/owner/devices', { signal }).catch(() => devices);
          const freshStatus = await connectorCall('/status?printers=0', { timeout: 1500, signal }).catch(() => null);
          if (freshStatus) {
            pc.linked = freshStatus.linked;
            pc.linkedPrinters = freshStatus.linkedPrinters;
            pc.shopId = freshStatus.shopId;
            pc.shopName = freshStatus.shopName;
            pc.linkedHere = freshStatus.linkedHere;
          }
          allItems = buildUnifiedPrinters(pc, devices, reported);
          connected = allItems.filter(i => i.device?.active);
          connEval = evaluateConnectorPanel(pc, connectorsData, connected);
          onStateChange?.();
          notify(`Auto-connected ${linkedNames.length} ready printer${linkedNames.length === 1 ? '' : 's'}: ${linkedNames.join(', ')}.`);
        }
      } finally {
        uiState.busy = false;
      }
    }
  }

  const filtered = filterPrinterItems(allItems);

  const downloadHref = shopId ? `/api/owner/connector/download?shopId=${encodeURIComponent(shopId)}` : '/api/owner/connector/download';
  const stationExpanded = Boolean(station?.browserOnline || station?.emailReady);
  const stationCard = `
    <section id="pc-zero-install" style="margin-top:14px;">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-bottom:12px;">
        <div>
          <span class="pc-eyebrow">ZERO-INSTALL PRINTING · NO .ZIP REQUIRED</span>
          <h2 style="margin:4px 0 2px;">Browser Auto-Print Station &amp; Cloud Email-to-Print</h2>
          <p class="muted small" style="margin:0;">Accept Razorpay online payments and print paid orders from your browser or cloud printer email without running the Windows Connector.</p>
        </div>
        <span class="status-pill ${station?.ready ? 'status-ready' : 'status-payment'}">
          <span class="status-dot"></span> ${station?.emailReady ? 'Email-to-Print Ready' : station?.browserOnline ? 'Browser Station Live' : 'Ready when dashboard is open'}
        </span>
      </div>
      <form id="pc-station-form" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:14px;align-items:end;">
        <label class="field">Print Mode
          <select name="mode">
            <option value="auto" ${(station?.mode || 'auto') === 'auto' ? 'selected' : ''}>Auto (Browser Station / Email / Connector)</option>
            <option value="browser" ${station?.mode === 'browser' ? 'selected' : ''}>Browser Auto-Print Station only</option>
            <option value="email" ${station?.mode === 'email' ? 'selected' : ''}>Cloud Email-to-Print only</option>
            <option value="connector" ${station?.mode === 'connector' ? 'selected' : ''}>Windows Connector only</option>
          </select>
        </label>
        <label class="field">Cloud Printer Email (optional — HP ePrint / Epson Connect)
          <input name="printerEmail" type="email" value="${escape(station?.printerEmail || '')}" placeholder="printer@hpeprint.com" maxlength="254">
        </label>
        <div style="display:flex;gap:14px;align-items:center;flex-wrap:wrap;padding-bottom:6px;">
          <label><input type="checkbox" name="stationColor" ${station?.stationColor ? 'checked' : ''}> Colour printer</label>
          <label><input type="checkbox" name="stationDuplex" ${station?.stationDuplex ? 'checked' : ''}> Two-sided (Duplex)</label>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="submit" class="primary small">Save Print Setup</button>
          <button type="button" class="secondary small" id="pc-station-ping">Activate Browser Station Now</button>
          ${station?.printerEmail ? '<button type="button" class="secondary small" id="pc-station-test-email">Send Test Email</button>' : ''}
        </div>
      </form>
      <details style="margin-top:12px;">
        <summary style="cursor:pointer;font-size:13px;font-weight:600;">Optional: 1-Click Silent Browser Printing (Chrome / Edge kiosk flag)</summary>
        <p class="muted small" style="margin:6px 0 0;">Standard browsers open the print dialog once per order. For zero-click silent printing without any <code>.zip</code> file, create a Chrome desktop shortcut with Target:<br><code>chrome.exe --kiosk-printing ${escape(location.origin)}/#owner</code></p>
      </details>
    </section>
  `;
  const bodyHtml = `
    ${container ? `<div style="display:flex;justify-content:flex-end;margin-bottom:12px;"><a class="secondary small" href="${downloadHref}" download="PrintFlow-Connector.zip">Download Connector (.zip)</a></div>` : `
    <div class="workhead">
      <div>
        <h1>Printers &amp; Connections</h1>
        <p class="muted">Connected Windows printers are detected automatically. Scan, auto-connect, or configure B&amp;W, Colour, Duplex, and Default options to match your shop's requirements.</p>
      </div>
      <div class="workhead-actions" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
        <a class="secondary small" id="pc-top-download" href="${downloadHref}" download="PrintFlow-Connector.zip">Download Connector (.zip)</a>
      </div>
    </div>`}
    ${renderOverview(allItems, pc, connEval, escape)}
    ${renderConnectorBanner(pc, connEval, escape, connectorsData)}
    ${renderShopConnectors(pc, connEval, devices, escape)}
    ${renderDiscoveryBar(pc, allItems, connEval, escape)}
    <section class="pc-cards-section">
      ${filtered.length
      ? `<div class="pc-cards-grid">${filtered.map(item => renderPrinterCard(item, pc, connEval, escape)).join('')}</div>`
      : `<div class="panel pc-empty-state">${icon('printer')}<strong>No printers match this view</strong><p class="muted small">${allItems.length ? 'Try clearing your search or switching tabs.' : 'Connect a USB or network printer in Windows, then click Scan Printers.'}</p></div>`}
    </section>
    <details class="panel" id="pc-zero-install-details" style="margin-top:18px;" ${stationExpanded ? 'open' : ''}>
      <summary style="cursor:pointer;font-weight:600;display:flex;justify-content:space-between;align-items:center;gap:12px;">
        <span>Optional: Browser Auto-Print Station &amp; Cloud Email-to-Print (Zero-install fallback)</span>
        <span class="status-pill ${station?.ready ? 'status-ready' : 'status-payment'}" style="font-size:12px;">
          ${station?.emailReady ? 'Email Ready' : station?.browserOnline ? 'Browser Active' : 'Standby'}
        </span>
      </summary>
      ${stationCard}
    </details>
    ${renderConfigModal(allItems, escape)}
    ${renderNetworkModal(pc, escape)}
    ${renderDiagnosticsModal(diagData, escape)}
  `;
  if (nav?.isStale?.()) return;
  if (container) container.innerHTML = bodyHtml;
  else workspace(bodyHtml, 'printers');

  const rerender = ({ refresh = false } = {}) => {
    if (nav?.isStale?.()) return;
    if (container && !container.isConnected) return;
    if (refresh) invalidateAll();
    return renderPrinterConnectPage({ api, workspace, escape, notify, shopId, userId, container, onStateChange, nav, forceRefresh: refresh });
  };

  function updateFilteredCardsInPlace() {
    const section = document.querySelector('.pc-cards-section');
    if (!section) return;
    const nextFiltered = filterPrinterItems(allItems);
    section.innerHTML = nextFiltered.length
      ? `<div class="pc-cards-grid">${nextFiltered.map(item => renderPrinterCard(item, pc, connEval, escape)).join('')}</div>`
      : `<div class="panel pc-empty-state">${icon('printer')}<strong>No printers match this view</strong><p class="muted small">${allItems.length ? 'Try clearing your search or switching tabs.' : 'Connect a USB or network printer in Windows, then click Scan Printers.'}</p></div>`;
    document.querySelectorAll('[data-pc-tab]').forEach(b => {
      b.classList.toggle('is-active', b.dataset.pcTab === uiState.filterTab);
    });
    bindDynamicPrinterHandlers();
  }

  document.querySelector('#pc-station-form')?.addEventListener('submit', async e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const btn = e.submitter;
    if (btn) btn.disabled = true;
    try {
      await api('/api/owner/print-station', {
        method: 'PUT',
        body: {
          mode: fd.get('mode'),
          printerEmail: fd.get('printerEmail') || null,
          stationColor: fd.get('stationColor') === 'on',
          stationDuplex: fd.get('stationDuplex') === 'on',
          active: true
        }
      });
      notify('Print Station settings saved.');
      onStateChange?.();
      await rerender({ refresh: true });
    } catch (err) {
      notify(err.message);
      if (btn) btn.disabled = false;
    }
  });
  document.querySelector('#pc-station-ping')?.addEventListener('click', async e => {
    e.currentTarget.disabled = true;
    try {
      await api('/api/owner/print-station/heartbeat', { method: 'POST', body: { active: true } });
      notify('Browser Auto-Print Station activated.');
      await rerender({ refresh: true });
    } catch (err) {
      notify(err.message);
      e.currentTarget.disabled = false;
    }
  });
  document.querySelector('#pc-station-test-email')?.addEventListener('click', async e => {
    e.currentTarget.disabled = true;
    try {
      const res = await api('/api/owner/print-station/test-email', { method: 'POST', body: {} });
      notify(res.sent ? 'Test PDF emailed to printer!' : `Test email queued (${res.error || 'configure RESEND_API_KEY'}).`);
    } catch (err) {
      notify(err.message);
    } finally {
      e.currentTarget.disabled = false;
    }
  });

  document.querySelectorAll('[data-pc-tab]').forEach(btn => {
    btn.onclick = () => { uiState.filterTab = btn.dataset.pcTab; updateFilteredCardsInPlace(); };
  });
  const searchInput = document.querySelector('#pc-search');
  if (searchInput) searchInput.oninput = e => { uiState.search = e.target.value; updateFilteredCardsInPlace(); };
  const autoConnectChk = document.querySelector('#pc-autoconnect');
  if (autoConnectChk) autoConnectChk.onchange = e => {
    uiState.autoConnect = e.target.checked;
    setAutoConnectPref(uiState.autoConnect);
  };
  const autoChk = document.querySelector('#pc-autorefresh');
  if (autoChk) autoChk.onchange = e => { uiState.autoRefresh = e.target.checked; };

  const scan = () => {
    if (uiState.scanning) return;
    uiState.scanning = true;
    uiState.freshScan = true;
    uiState.autoConnectAfterScan = uiState.autoConnect;
    const button = document.querySelector('#pc-scan-btn');
    if (button) {
      button.disabled = true;
      button.textContent = 'Scanning…';
    }
    return rerender();
  };
  for (const id of ['pc-scan-btn', 'pc-retry-scan', 'pc-check-connector']) {
    document.getElementById(id)?.addEventListener('click', scan);
  }
  const connectAllBtn = document.querySelector('#pc-connect-all');
  if (connectAllBtn) connectAllBtn.onclick = async () => {
    if (!pc || connEval.hasConflict || pc.needsRelink) return;
    const readyUnlinked = allItems.filter(i => i.isLocal && !i.device?.active && !i.otherPcDevice && !i.scanned?.isVirtual && !i.scanned?.windowsBlocking);
    if (!readyUnlinked.length) return;
    connectAllBtn.disabled = true;
    connectAllBtn.textContent = 'Connecting…';
    uiState.busy = true;
    const connectedNames = [];
    try {
      for (const item of readyUnlinked) {
        try {
          await connectSinglePrinter(item, { waitHeartbeat: false });
          connectedNames.push(item.name);
        } catch (err) {
          if (err?.cancelled) break;
          notify(`${item.name}: ${err.message}`);
        }
      }
      if (connectedNames.length) {
        onStateChange?.();
        notify(`Connected ${connectedNames.length} printer${connectedNames.length === 1 ? '' : 's'}: ${connectedNames.join(', ')}.`);
      }
    } finally {
      uiState.busy = false;
    }
    await rerender({ refresh: true });
  };
  document.getElementById('pc-generate-link-code')?.addEventListener('click', async e => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      uiState.linkDetails = await api('/api/owner/connectors/pairing-token', { method: 'POST' });
    } catch (err) {
      notify(err.message);
    }
    rerender();
  });
  document.querySelector('#pc-add-network')?.addEventListener('click', () => {
    if (!pc) return notify('Start the Windows Connector on this PC first.');
    uiState.showNetworkModal = true; rerender();
  });

  // Release & transfer ownership
  document.querySelector('#pc-release-transfer')?.addEventListener('click', async e => {
    const btn = e.currentTarget;
    const conflictTarget = connEval.serverConflict?.ownerShopName || pc.shopName || pc.server || 'the previous shop';
    if (!confirm(`Release this PC's connector from ${conflictTarget} and pair it to ${connEval.shop?.name || 'this shop'}?`)) return;
    btn.disabled = true; btn.textContent = 'Releasing…';
    uiState.busy = true;
    try {
      if (pc.connectorId) {
        const pt = await api('/api/owner/connectors/pairing-token', { method: 'POST' });
        await api('/api/owner/connectors/pair', {
          method: 'POST',
          body: {
            connectorId: pc.connectorId,
            machineId: pc.machineId,
            machineName: pc.machineName,
            version: pc.connectorVersion,
            pairingToken: pt.pairingToken,
            transfer: true
          }
        });
      }
      await connectorCall('/release', { method: 'POST' }).catch(err => {
        if (err.status !== 404) throw err;
        uiState.replaceConfirmedFor = pc.server || 'other';
      });
      notify(`Connector paired to ${connEval.shop?.name || 'this shop'}. You can now connect printers.`);
    } catch (err) {
      notify(err.message);
    } finally {
      uiState.busy = false;
    }
    await rerender({ refresh: true });
  });

  // Remove / release an old or remote PC connector from this shop
  const retireOfflineBtn = document.querySelector('#pc-retire-offline-pcs');
  if (retireOfflineBtn) retireOfflineBtn.onclick = async () => {
    const offlineOthers = (connEval.activeShopConnectors || []).filter(c => !(pc?.connectorId && c.id === pc.connectorId) && !c.online);
    if (!offlineOthers.length) return;
    if (!confirm(`Disconnect ${offlineOthers.length} offline PC${offlineOthers.length === 1 ? '' : 's'} and its stale printers from ${connEval.shop?.name || 'this shop'}?`)) return;
    retireOfflineBtn.disabled = true; retireOfflineBtn.textContent = 'Removing…';
    uiState.busy = true;
    try {
      for (const c of offlineOthers) {
        await api('/api/owner/connectors/release', { method: 'POST', body: { connectorId: c.id } });
      }
      notify(`Removed ${offlineOthers.length} offline PC${offlineOthers.length === 1 ? '' : 's'} from ${connEval.shop?.name || 'this shop'}.`);
    } catch (err) {
      notify(err.message);
    } finally {
      uiState.busy = false;
    }
    await rerender({ refresh: true });
  };

  document.querySelectorAll('[data-pc-manage]').forEach(btn => btn.onclick = () => {
    btn.disabled = true;
    btn.textContent = 'Opening…';
    uiState.selectedConnectorId = btn.dataset.pcManage;
    uiState.discovery = null;
    return rerender({ refresh: true });
  });
  document.querySelectorAll('[data-pc-rename-conn]').forEach(btn => btn.onclick = async () => {
    const next = prompt('Name for this computer (for example: Front counter). Leave empty to use its Windows name.', btn.dataset.current || '');
    if (next === null) return;
    btn.disabled = true;
    try {
      await api(`/api/owner/connectors/${encodeURIComponent(btn.dataset.pcRenameConn)}`, { method: 'PATCH', body: { displayName: next } });
      notify('Computer renamed.');
    } catch (err) { notify(err.message); }
    await rerender({ refresh: true });
  });

  document.querySelectorAll('[data-pc-release-conn]').forEach(btn => btn.onclick = async () => {
    const connId = btn.dataset.pcReleaseConn;
    const machine = btn.dataset.machineName || 'that PC';
    if (!confirm(`Remove "${machine}" and its printers from ${connEval.shop?.name || 'this shop'}? It stops printing at once and must be linked again to come back.`)) return;
    btn.disabled = true; btn.textContent = 'Removing…';
    uiState.busy = true;
    try {
      await api('/api/owner/connectors/release', { method: 'POST', body: { connectorId: connId } });
      notify(`Removed ${machine} from ${connEval.shop?.name || 'this shop'}.`);
    } catch (err) {
      notify(err.message);
    } finally {
      uiState.busy = false;
    }
    await rerender({ refresh: true });
  });

  // 1-Click Connect Printer & Card Actions (re-bound on local filter/search updates)
  function bindDynamicPrinterHandlers() {
    document.querySelectorAll('[data-pc-connect]').forEach(btn => btn.onclick = async () => {
    const name = btn.dataset.pcConnect;
    const itemKey = btn.dataset.pcKey;
    const replaceDeviceId = btn.dataset.replaceDevice || null;
    const item = allItems.find(i => (itemKey ? i.key === itemKey : sameName(i.name, name)));
    btn.disabled = true; btn.textContent = 'Connecting…';
    uiState.busy = true;
    try {
      const { verified } = await connectSinglePrinter(item, { nameOverride: name, replaceDeviceId, waitHeartbeat: true });
      notify(verified ? `${name} connected and verified.` : `${name} connected. Waiting for first connector heartbeat…`);
    } catch (err) {
      if (!err?.cancelled) notify(err.message);
    } finally {
      uiState.busy = false;
    }
    await rerender({ refresh: true });
  });

  // Disconnect Printer
  document.querySelectorAll('[data-pc-disconnect]').forEach(btn => btn.onclick = async () => {
    const id = btn.dataset.pcDisconnect, name = btn.dataset.printerName;
    if (!confirm(`Disconnect "${name}" from PrintFlow? Its Windows driver and historical print records are preserved.`)) return;
    btn.disabled = true;
    try {
      await api(`/api/owner/devices/${id}`, { method: 'DELETE' });
      if (pc?.isCloudRelay) await runRelayCommand(api, pc.connectorId, 'disconnect-printer', { printer: name }).catch(() => { });
      else if (pc) await connectorCall('/unpair', { method: 'POST', body: { printer: name } }).catch(() => { });
      notify(`${name} disconnected.`);
    } catch (err) { notify(err.message); }
    await rerender({ refresh: true });
  });

  // Genuine Test Print with live stage polling
  document.querySelectorAll('[data-pc-test]').forEach(btn => btn.onclick = async () => {
    const id = btn.dataset.pcTest;
    btn.disabled = true;
    uiState.testPrints.set(id, { orderId: null, stage: 'queued', label: 'Submitting test page…', detail: '' });
    rerender();
    try {
      const res = await api(`/api/owner/devices/${id}/test-print`, { method: 'POST' });
      uiState.testPrints.set(id, { orderId: res.orderId, stage: 'queued', label: 'Queued for connector…', detail: '' });
      rerender();
      for (let i = 0; i < 20; i++) {
        await sleep(1500);
        const st = await api(`/api/owner/devices/${id}/test-print/${res.orderId}`).catch(() => null);
        if (!st) break;
        const labels = {
          queued: 'Queued for connector…',
          claimed_by_connector: 'Claimed by Windows connector…',
          spooler_submitting: 'Submitting to Windows spooler…',
          spooler_accepted: 'Accepted by Windows spooler — check physical paper output.',
          completed: 'Test print completed.',
          failed: 'Test print failed.'
        };
        uiState.testPrints.set(id, { orderId: res.orderId, stage: st.stage, label: labels[st.stage] || st.status, detail: st.detail || '' });
        if (['spooler_accepted', 'completed', 'failed', 'cancelled'].includes(st.stage)) {
          notify(st.stage === 'failed' ? `Test print failed: ${st.detail || 'Check printer'}` : labels[st.stage]);
          onStateChange?.();
          break;
        }
      }
    } catch (err) {
      uiState.testPrints.set(id, { orderId: null, stage: 'failed', label: 'Test print rejected', detail: err.message });
      notify(err.message);
    }
    rerender();
  });

  document.querySelectorAll('[data-use-detected]').forEach(btn => btn.onclick = async () => {
    try {
      await api(`/api/owner/devices/${btn.dataset.useDetected}`, { method: 'PATCH', body: { useDetected: true } });
      notify('Synced with Windows driver capabilities.');
      rerender({ refresh: true });
    } catch (err) { notify(err.message); }
  });

  // Modals
  document.querySelectorAll('[data-pc-config]').forEach(btn => btn.onclick = () => { uiState.configPrinter = btn.dataset.pcConfig; rerender(); });
  document.querySelector('#pc-close-config')?.addEventListener('click', () => { uiState.configPrinter = null; rerender(); });
  document.querySelector('#pc-config-backdrop')?.addEventListener('click', e => { if (e.target.id === 'pc-config-backdrop') { uiState.configPrinter = null; rerender(); } });

  const cfgForm = document.querySelector('#pc-config-form');
  if (cfgForm) {
    const item = allItems.find(i => i.key === uiState.configPrinter || sameName(i.name, uiState.configPrinter));
    const dev = item?.device;
    document.querySelector('#pc-cfg-default')?.addEventListener('click', async e => {
      const { id, name } = e.currentTarget.dataset;
      try {
        await api(`/api/owner/devices/${id}/default`, { method: 'POST' });
        notify(`${name} is now the shop default. It takes jobs first when it is ready.`);
        uiState.configPrinter = null; rerender({ refresh: true });
      } catch (err) { notify(err.message); }
    });
    document.querySelector('#pc-cfg-os-default')?.addEventListener('click', async e => {
      const { name } = e.currentTarget.dataset;
      try {
        if (pc?.isCloudRelay) await runRelayCommand(api, pc.connectorId, 'set-default', { printer: name });
        else await connectorCall('/set-default', { method: 'POST', body: { printer: name } });
        notify(`${name} is now the Windows default on this computer.`);
        uiState.configPrinter = null; rerender({ refresh: true });
      } catch (err) { notify(err.message); }
    });
    document.querySelector('#pc-cfg-sync')?.addEventListener('click', async () => {
      try {
        await api(`/api/owner/devices/${dev.id}`, { method: 'PATCH', body: { useDetected: true } });
        notify('Capabilities synced with Windows driver.');
        uiState.configPrinter = null; rerender({ refresh: true });
      } catch (err) { notify(err.message); }
    });
    cfgForm.onsubmit = async e => {
      e.preventDefault();
      if (!dev) return;
      const fd = new FormData(cfgForm);
      try {
        await api(`/api/owner/devices/${dev.id}`, {
          method: 'PATCH',
          body: { color: fd.get('color') === 'true', duplex: fd.get('duplex') === 'true' }
        });
        const label = String(fd.get('displayName') ?? '').trim();
        if (label !== (dev.display_name || '')) await api(`/api/owner/devices/${dev.id}`, { method: 'PATCH', body: { displayName: label } });
        const wantPaused = fd.get('paused') === 'on';
        if (wantPaused !== Boolean(dev.is_paused)) {
          await api(`/api/owner/devices/${dev.id}/pause`, { method: 'POST' });
        }
        notify('Printer configuration saved.');
        uiState.configPrinter = null; rerender({ refresh: true });
      } catch (err) { notify(err.message); }
    };
  }

  document.querySelectorAll('[data-pc-diag]').forEach(btn => btn.onclick = () => { uiState.diagDeviceId = btn.dataset.pcDiag; rerender(); });
  document.querySelector('#pc-close-diag')?.addEventListener('click', () => { uiState.diagDeviceId = null; rerender(); });
  document.querySelector('#pc-diag-backdrop')?.addEventListener('click', e => { if (e.target.id === 'pc-diag-backdrop') { uiState.diagDeviceId = null; rerender(); } });
  }
  bindDynamicPrinterHandlers();

  document.querySelector('#pc-close-net')?.addEventListener('click', () => { uiState.showNetworkModal = false; rerender(); });
  document.querySelector('#pc-net-backdrop')?.addEventListener('click', e => { if (e.target.id === 'pc-net-backdrop') { uiState.showNetworkModal = false; rerender(); } });

  const netForm = document.querySelector('#add-network-printer');
  if (netForm) {
    const resBox = netForm.querySelector('#network-result');
    const showNet = (msg, ok = false) => {
      resBox.innerHTML = `<p class="${ok ? 'network-ok' : 'network-error'}">${escape(msg)}</p>`;
    };
    const foundBox = netForm.querySelector('#pc-discover-result');
    const bindFound = () => foundBox.querySelectorAll('[data-found-ip]').forEach(b => b.onclick = () => {
      netForm.elements.ip.value = b.dataset.foundIp;
      // Suggest the installed driver that names this model; the owner still confirms it.
      const model = b.dataset.foundModel.toLowerCase().split(/[^a-z0-9]+/).filter(t => /\d/.test(t));
      const driver = model.length ? [...netForm.elements.driver.options].find(o => o.value && model.every(t => o.value.toLowerCase().includes(t))) : null;
      if (driver) netForm.elements.driver.value = driver.value;
      netForm.elements.driver.focus();
    });
    bindFound();
    netForm.querySelector('#pc-discover').onclick = async e => {
      const btn = e.currentTarget;
      btn.disabled = true;
      foundBox.innerHTML = '<p class="muted small">Searching the shop network. This takes up to 30 seconds…</p>';
      uiState.busy = true;
      try {
        const out = pc.isCloudRelay ? (await runRelayCommand(api, pc.connectorId, 'scan', { discover: true }, 60000)).discovered : await connectorCall('/discover', { method: 'POST', timeout: 60000 });
        if (!out?.printers) throw new Error('Update the connector on this computer to search the network.');
        uiState.discovery = out;
        foundBox.innerHTML = renderDiscovery(out, escape);
        bindFound();
      } catch (err) {
        foundBox.innerHTML = `<p class="network-error">${escape(err.status === 404 ? 'Update the connector on this computer to search the network.' : err.message)}</p>`;
      } finally {
        uiState.busy = false;
        btn.disabled = false;
      }
    };
    netForm.querySelector('#probe-printer').onclick = async () => {
      if (pc?.isCloudRelay) { showNet('This test only works on the shop PC itself. Use Find printers, or add the printer directly.'); return; }
      const ip = new FormData(netForm).get('ip');
      showNet('Testing connection…', true);
      try {
        const found = await connectorCall('/probe', { method: 'POST', body: { ip } });
        showNet(found.reachable ? `Printer reachable at ${found.ip} (${found.ports.map(p => p.label).join(', ')}).` : `No response from ${found.ip}.`, found.reachable);
      } catch (err) { showNet(err.message, false); }
    };
    netForm.onsubmit = async e => {
      e.preventDefault();
      const { ip, driver, name } = Object.fromEntries(new FormData(netForm));
      try {
        const added = pc?.isCloudRelay
          ? await runRelayCommand(api, pc.connectorId, 'add-network-printer', { ip, driver, name }, 30000)
          : await connectorCall('/network-printer', { method: 'POST', body: { ip, driver, name } });
        uiState.showNetworkModal = false; uiState.freshScan = true;
        notify(`Added ${added.printer || added.name} in Windows. Click Connect on its card.`);
        rerender();
      } catch (err) { showNet(err.message, false); }
    };
  }

  if (uiState.autoRefresh) {
    const pcSnapshot = pc ? { linked: pc.linked, needsRelink: pc.needsRelink, linkedHere: pc.linkedHere, shopId: pc.shopId, printer: pc.printer } : null;
    watchUpdates(
      pollSignal => Promise.all([
        api('/api/owner/devices', { signal: pollSignal }),
        api('/api/owner/printers/scan', { signal: pollSignal }).catch(() => []),
        connectorDeadUntil > Date.now()
          ? Promise.resolve(null)
          : connectorCall('/status?printers=0', { timeout: 1200, signal: pollSignal }).then(s => ({ linked: s.linked, needsRelink: s.needsRelink, linkedHere: s.linkedHere, shopId: s.shopId, printer: s.printer })).catch(() => null)
      ]),
      [devices, reported, pcSnapshot],
      () => {
        if (nav?.isStale?.()) return;
        if (container && !container.isConnected) return;
        if (!uiState.autoRefresh || uiState.scanning || uiState.busy || uiState.configPrinter || uiState.diagDeviceId || uiState.showNetworkModal) return;
        if (document.activeElement?.id === 'pc-search') return;
        rerender({ refresh: true });
      },
      7000
    );
  }
}
