import { watchUpdates, stopUpdates } from './live.js';
import { icon, brand } from './ui.js';
import { playChime, sendRealNotification, initServiceWorker } from './notifications.js';
import { swrLoad, getCached, setCached, invalidatePrefix, clearCache, readBootSnapshot, writeBootSnapshot, clearBootSnapshots } from './cache.js';

let _viewerPromise = null;
const loadDownloadPdf = () => (_viewerPromise ??= import('./viewer.js')).then(m => m.downloadPdf);
const loadDownloadQrPoster = () => import('./qr-poster.js').then(m => m.downloadQrPoster);

// Enable deferred Google Fonts stylesheet cleanly without inline HTML onload attributes (CSP compliant).
document.querySelector('#sp-fonts')?.setAttribute('media', 'all');
const app = document.querySelector('#app');
const escape = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const money = n => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 }).format(n / 100);
const time = value => new Date(value).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const statusLabels = { awaiting_payment: 'Awaiting payment', queued: 'Ready', awaiting_confirmation: 'Check output', needs_review: 'Needs review', payment_review: 'Payment review', bw: 'B&W', upi: 'UPI', cash: 'Cash', pending: 'Pending Approval', active: 'Approved & Active', suspended: 'Suspended' };
const badge = value => `<span class="badge ${escape(value)}">${escape(statusLabels[value] || value.replaceAll('_', ' '))}</span>`;
let health, me, receipt, transactionOffset = 0, queueFilter = 'all', shopFilter = 'all';
let checkoutOrderId;
let pendingCheckoutOrder = null;
let pendingPaymentData = null;
let navSeq = 0;
let navController = null;
const swrCache = {
  get(key) {
    const res = getCached(key, { maxAgeMs: 120000, staleWhileRevalidateMs: 120000 });
    return res.hit ? { data: res.data, at: Date.now() - (res.age || 0) } : null;
  },
  set(key, entry) {
    setCached(key, entry?.data !== undefined ? entry.data : entry);
  }
};
function isAbortError(err) { return err?.name === 'AbortError' || err?.code === 'ABORT_ERR'; }
function beginNavigation() {
  navController?.abort();
  navController = new AbortController();
  const seq = ++navSeq;
  const signal = navController.signal;
  return { seq, signal, isStale: () => seq !== navSeq || signal.aborted };
}
function activeNavContext() {
  if (!navController) navController = new AbortController();
  const seq = navSeq;
  const signal = navController.signal;
  return { seq, signal, isStale: () => seq !== navSeq || signal.aborted };
}
function invalidateSwr(prefix = '') {
  if (!prefix) { clearCache(); return; }
  invalidatePrefix(prefix);
}
document.addEventListener('click', () => {
  document.querySelectorAll('.action-dropdown-menu:not([hidden])').forEach(m => { m.hidden = true; });
}, { passive: true });
try { receipt = JSON.parse(sessionStorage.getItem('receipt') || 'null'); } catch { sessionStorage.removeItem('receipt'); }
let noticeTimer;
function notify(message) { document.querySelector('#notice').textContent = message; clearTimeout(noticeTimer); noticeTimer = setTimeout(() => document.querySelector('#notice').textContent = '', 6500); }
async function api(path, { method = 'GET', body, token, binary, snapshot, signal, headers = {} } = {}) {
  const isBinaryBody = body instanceof Blob || body instanceof ArrayBuffer || ArrayBuffer.isView(body);
  const response = await fetch(path, {
    method,
    ...(signal ? { signal } : {}),
    headers: {
      ...(body !== undefined ? { 'Content-Type': isBinaryBody ? 'application/octet-stream' : 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers
    },
    ...(body !== undefined ? { body: isBinaryBody ? body : JSON.stringify(body) } : {})
  });
  if (!response.ok) {
    let errorMsg = 'Request failed.';
    let errorDetails = {};
    try {
      errorDetails = await response.json();
      errorMsg = errorDetails.error || errorDetails.message || errorMsg;
    } catch {}
    if (response.status === 401 && !path.startsWith('/api/me') && !path.startsWith('/api/auth/login')) {
      me = null;
      if (!location.hash.includes('login') && !location.hash.includes('print')) {
        location.hash = 'login';
      }
    }
    throw Object.assign(new Error(errorMsg), { status: response.status, details: errorDetails });
  }
  if (response.ok && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(method).toUpperCase())) {
    cachedOwnerTimestamp = 0;
    invalidatePrefix('owner:');
    invalidatePrefix('printers:');
    invalidatePrefix('finance:');
    invalidatePrefix('admin:');
    invalidatePrefix('field:');
    invalidatePrefix('account:');
    if (path.startsWith('/api/auth/')) clearBootSnapshots();
  }
  return snapshot ? { rows: await response.json(), until: response.headers.get('X-Snapshot-At') } : binary ? response.blob() : response.json();
}

function environmentLabel() {
  return '';
}

const roleLanding = role => role === 'admin' ? 'admin' : role === 'field_worker' ? 'field' : role === 'customer' ? 'edu' : role === 'owner' ? 'owner' : 'login';
let suppressNextHashChange = false;
function setHashQuiet(nextHash) {
  const target = nextHash.startsWith('#') ? nextHash : `#${nextHash}`;
  if (location.hash === target) return false;
  suppressNextHashChange = true;
  location.hash = target;
  setTimeout(() => { suppressNextHashChange = false; }, 0);
  return true;
}
async function redirectRoute(targetHash, opts = {}) {
  const depth = (opts._depth || 0) + 1;
  if (depth >= 3) {
    me = null;
    clearBootSnapshots();
    auth(false);
    return;
  }
  setHashQuiet(targetHash);
  return await route({ ...opts, _depth: depth });
}
function header() {
  const isWorkspace = me ? `#${roleLanding(me.role)}` : '#workspace';
  return `<header class="home-floating-header-wrapper">
    <div class="home-floating-nav">
      <div class="nav-brand-slot">${brand()}</div>
      
      <nav class="nav-center-links" aria-label="Main navigation">
        <a href="#how-it-works" class="nav-center-link">How it works</a>
        <a href="#for-shop-owners" class="nav-center-link">For shop owners</a>
        <a href="#support" class="nav-center-link">Support</a>
      </nav>

      <div class="nav-right-actions">
        <a href="${isWorkspace}" class="nav-workspace-btn">
          ${icon('user')}
          <span>${me ? (me.role === 'customer' ? 'My institution' : 'Open workspace') : 'Sign in'}</span>
        </a>
        <button id="home-mobile-toggle" class="home-mobile-menu-btn" aria-label="Toggle navigation">
          ${icon('menu')}
        </button>
      </div>
    </div>
    
    <!-- Mobile dropdown drawer -->
    <div class="home-mobile-drawer" id="home-mobile-drawer" hidden>
      <nav class="home-mobile-nav-links">
        <a href="#how-it-works" class="mobile-nav-link">${icon('file')} How it works</a>
        <a href="#for-shop-owners" class="mobile-nav-link">${icon('shop')} For shop owners</a>
        <a href="#support" class="mobile-nav-link">${icon('support')} Support</a>
        <a href="${isWorkspace}" class="mobile-nav-link highlight">${icon('user')} ${me ? (me.role === 'customer' ? 'My institution' : 'Workspace') : 'Sign in'}</a>
      </nav>
    </div>
  </header>${environmentLabel()}`;
}
function mount(content, { workspacePage = false } = {}) {
  stopUpdates();
  app.innerHTML = (workspacePage ? '' : header()) + content;
  
  const mobileToggle = document.querySelector('#home-mobile-toggle');
  const mobileDrawer = document.querySelector('#home-mobile-drawer');
  if (mobileToggle && mobileDrawer) {
    mobileToggle.onclick = () => {
      mobileDrawer.hidden = !mobileDrawer.hidden;
    };
    mobileDrawer.querySelectorAll('a').forEach(link => {
      link.addEventListener('click', () => {
        mobileDrawer.hidden = true;
      });
    });
  }

  document.querySelector('#logout')?.addEventListener('click', event => busy(event.currentTarget, async () => {
    await api('/api/auth/logout', { method: 'POST' });
    me = null;
    cachedOwnerSnapshot = null;
    cachedOwnerTimestamp = 0;
    cachedQrData = null;
    invalidateSwr();
    clearBootSnapshots();
    notificationSource?.close?.();
    notificationSource = null;
    clearInterval(stationHeartbeatTimer);
    stationHeartbeatTimer = null;
    setHashQuiet('login');
    await route();
  }));
}
async function busy(button, action) {
  if (button) button.disabled = true;
  try { await action(); } catch (error) { notify(error.message); } finally { if (button) button.disabled = false; }
}
async function customer() {
  const { renderCustomer } = await import('./customer.js?v=2.8.0');
  return renderCustomer({ api, mount, money, escape, health, notify, onOrder: (result, method) => {
    receipt = { id: result.id, token: result.token };
    checkoutOrderId = method === 'online' ? result.id : undefined;
    pendingCheckoutOrder = result.order || null;
    pendingPaymentData = method === 'online' ? (result.payment || null) : null;
    sessionStorage.setItem('receipt', JSON.stringify(receipt));
    location.hash = 'track';
  } });
}
async function tracking() {
  const { trackingPage } = await import('./workspaces.js?v=2.8.0');
  const openCheckout = Boolean(receipt && checkoutOrderId === receipt.id);
  const initialOrder = pendingCheckoutOrder?.id === receipt?.id ? pendingCheckoutOrder : null;
  const initialPaymentData = openCheckout ? pendingPaymentData : null;
  checkoutOrderId = undefined;
  pendingCheckoutOrder = null;
  pendingPaymentData = null;
  return trackingPage({ api, mount, money, escape, receipt, notify, refresh: route, paymentMode: health?.paymentMode, openCheckout, initialOrder, initialPaymentData });
}
// Preserve page scroll plus scrollable tables/lists and open <details> without walking every DOM node.
function keepPosition(slot) {
  const scrollables = [];
  slot.querySelectorAll('.table-wrap, .desktop-queue-table-wrap, .desktop-admin-table-wrap, [data-scroll-keep]').forEach((el, i) => {
    if (el.scrollTop || el.scrollLeft) scrollables.push([i, el.scrollTop, el.scrollLeft]);
  });
  const openDetails = [];
  slot.querySelectorAll('details').forEach((el, i) => {
    if (el.open) openDetails.push(i);
  });
  return { x: window.scrollX, y: window.scrollY, scrollables, openDetails };
}
function restorePosition(slot, kept) {
  const details = slot.querySelectorAll('details');
  for (const i of kept.openDetails) if (details[i]) details[i].open = true;
  const containers = slot.querySelectorAll('.table-wrap, .desktop-queue-table-wrap, .desktop-admin-table-wrap, [data-scroll-keep]');
  for (const [i, top, left] of kept.scrollables) if (containers[i]) { containers[i].scrollTop = top; containers[i].scrollLeft = left; }
  window.scrollTo(kept.x, kept.y);
}

function closeSidebarDrawer() {
  const toggle = document.querySelector('#nav-toggle');
  const backdrop = document.querySelector('#sidebar-backdrop');
  const sidebar = document.querySelector('.sidebar');
  toggle?.setAttribute('aria-expanded', 'false');
  sidebar?.classList.remove('is-open');
  backdrop?.classList.remove('is-open');
}

function setNavProgress(active) {
  const bar = document.querySelector('#sp-nav-progress');
  if (bar) bar.classList.toggle('is-loading', Boolean(active));
  const contentSlot = document.querySelector('.workspace-content');
  if (contentSlot) {
    if (active) contentSlot.setAttribute('aria-busy', 'true');
    else contentSlot.removeAttribute('aria-busy');
  }
}

function getWorkspaceMeta(active, mode = false) {
  const targetRole = mode === true || mode === 'admin' ? 'admin' : mode === 'field' ? 'field' : 'owner';
  const admin = targetRole === 'admin';
  const isField = targetRole === 'field';
  const links = admin ? [
    ['admin', 'Overview', 'home'],
    ['shops', 'Shops', 'shop'],
    ['registrations', 'Registrations', 'list'],
    ['field-workers', 'Field Workers', 'users'],
    ['audit', 'Audit log', 'clock'],
    ['reports', 'Reports', 'chart'],
    ['admin-finance', 'Online payments', 'wallet'],
    ['settings-admin', 'Settings', 'gear'],
    ['account', 'Account', 'user']
  ] : isField ? [
    ['field', 'Field Shops', 'shop'],
    ['account', 'Account', 'user']
  ] : [
    ['owner', 'Overview', 'home'],
    ['queue', 'Print queue', 'file'],
    ['transactions', 'Transactions', 'list'],
    ['shop-finance', 'Online payments', 'wallet'],
    ['printers', 'Printers', 'printer'],
    ['settings', 'Prices & QR', 'tag'],
    ['account', 'Account', 'user']
  ];
  const title = links.find(link => link[0] === active)?.[1] || 'Overview';
  return { targetRole, admin, isField, links, title };
}

function syncWorkspaceChrome(active, mode = false) {
  const { targetRole, title } = getWorkspaceMeta(active, mode);
  const existingShell = document.querySelector('.workspace');
  if (!existingShell || existingShell.dataset.role !== targetRole) return false;
  closeSidebarDrawer();
  document.querySelectorAll('.action-dropdown-menu:not([hidden])').forEach(m => { m.hidden = true; });
  document.querySelectorAll('.workspace-nav .nav-link').forEach(link => {
    const isCurrent = link.getAttribute('href') === `#${active}`;
    link.classList.toggle('active', isCurrent);
    if (isCurrent) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  document.querySelectorAll('.mobile-bottom-nav .mobile-nav-item').forEach(item => {
    item.classList.toggle('is-active', item.getAttribute('href') === `#${active}`);
  });
  const bc = document.querySelector('.admin-breadcrumbs strong, .workspace-toolbar strong');
  if (bc) bc.textContent = title;
  return true;
}

function workspaceSkeleton(title = 'Loading') {
  return `<div class="workspace-skeleton" aria-label="Loading ${escape(title)}">
    <div class="sk-bar sk-title"></div>
    <div class="sk-grid">
      <div class="sk-card"></div>
      <div class="sk-card"></div>
      <div class="sk-card"></div>
      <div class="sk-card"></div>
    </div>
    <div class="sk-panel"></div>
  </div>`;
}

function workspacePending(active, mode = false, { showSkeleton = true } = {}) {
  if (!syncWorkspaceChrome(active, mode)) return;
  setNavProgress(true);
  if (!showSkeleton) return;
  const contentSlot = document.querySelector('.workspace-content');
  if (contentSlot && contentSlot.dataset.view !== active) {
    const { title } = getWorkspaceMeta(active, mode);
    contentSlot.innerHTML = workspaceSkeleton(title);
    window.scrollTo(0, 0);
  }
}

function workspace(content, active, mode = false) {
  const { targetRole, admin, isField, links, title } = getWorkspaceMeta(active, mode);
  const todayStr = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  setNavProgress(false);

  // Fast In-Place Update if Workspace Shell already exists for same role
  if (syncWorkspaceChrome(active, mode)) {
    const contentSlot = document.querySelector('.workspace-content');
    if (contentSlot) {
      stopUpdates();
      const kept = contentSlot.dataset.view === active ? keepPosition(contentSlot) : null;
      contentSlot.innerHTML = content;
      contentSlot.dataset.view = active;
      if (kept) restorePosition(contentSlot, kept);
      else window.scrollTo(0, 0);
      return;
    }
  }

  mount(`<div class="workspace" data-role="${targetRole}">
    <div id="sp-nav-progress" class="workspace-progress-bar" aria-hidden="true"></div>
    <div class="mobile-topbar">
      <button id="mobile-nav-toggle" class="icon-button mobile-menu-btn" aria-label="Toggle navigation">${icon('menu')}</button>
      <div class="mobile-brand">${brand()}</div>
      <button class="icon-button mobile-notif-btn" aria-label="Notifications" title="Notifications">${icon('bell')}</button>
    </div>
    <div class="sidebar-backdrop" id="sidebar-backdrop"></div>
    <aside class="sidebar"><div class="sidebar-brand">${brand()}<button id="nav-toggle" class="icon-button" aria-label="Toggle workspace navigation" aria-controls="workspace-nav" aria-expanded="false">${icon('menu')}</button></div><div class="workspace-nav" id="workspace-nav"><small class="nav-caption">${admin ? 'PLATFORM ADMIN' : isField ? 'FIELD OPERATIONS' : 'SHOP WORKSPACE'}</small><nav aria-label="Workspace navigation">${links.map(([route, label, glyph]) => `<a href="#${route}" class="nav-link ${active === route ? 'active' : ''}" ${active === route ? 'aria-current="page"' : ''}>${icon(glyph)}<span>${label}</span></a>`).join('')}</nav><div class="sidebar-account"><span class="avatar">${admin ? 'AD' : isField ? 'FW' : 'SO'}</span><div><strong>${admin ? 'Administrator' : isField ? 'Field Worker' : 'Shop owner'}</strong><small class="muted" style="display:block;font-size:11px;">${admin ? 'Platform Admin' : isField ? 'Field Setup & Support' : 'Shop Manager'}</small></div><button class="icon-button" id="logout" aria-label="Sign out" title="Sign out">${icon('logout')}</button></div>${environmentLabel()}</div></aside><main class="workmain">
      ${admin ? `
      <div class="admin-topbar-wrapper">
        <div class="admin-breadcrumbs">Platform <span class="breadcrumb-slash">/</span> <strong>${escape(title)}</strong></div>
        <div class="admin-topbar-center">
          <div class="admin-search-box">
            ${icon('search')}
            <input type="search" id="global-admin-search" placeholder="Search shops, owners, or orders..." autocomplete="off">
          </div>
        </div>
        <div class="admin-topbar-right">
          <span class="admin-date-pill">${icon('calendar')} ${todayStr}</span>
          <button class="admin-icon-btn admin-notif-btn" aria-label="Notifications" title="Notifications">
            ${icon('bell')}
            <span class="notif-badge-dot"></span>
          </button>
          <div class="admin-user-pill">
            <span class="admin-avatar-sm">AD</span>
            <div class="admin-user-info">
              <strong class="admin-user-name">Administrator</strong>
              <span class="admin-user-role">Platform Admin</span>
            </div>
          </div>
        </div>
      </div>
      ` : `
      <div class="workspace-toolbar">
        <span>${admin ? 'Platform' : 'Workspace'} <span class="breadcrumb-divider">/</span> <strong>${title}</strong></span>
        <div style="display:flex;align-items:center;gap:10px;">
          <button class="icon-button owner-notif-btn" id="owner-notif-btn" aria-label="Notifications" title="Notifications" style="position:relative;background:none;border:none;cursor:pointer;display:grid;place-items:center;">
            ${icon('bell')}
            <span class="notif-badge-dot" style="display:none;"></span>
          </button>
          <span class="toolbar-date">${icon('calendar')} ${todayStr}</span>
        </div>
      </div>
      `}
      <div class="workspace-content" data-view="${active}">${content}</div></main>
    ${!admin && !isField ? `
    <nav class="mobile-bottom-nav" aria-label="Mobile Navigation">
      <a href="#owner" class="mobile-nav-item ${active === 'owner' ? 'is-active' : ''}">
        ${icon('home')}
        <span>Overview</span>
      </a>
      <a href="#queue" class="mobile-nav-item ${active === 'queue' ? 'is-active' : ''}">
        ${icon('file')}
        <span>Queue</span>
      </a>
      <a href="#settings" class="mobile-nav-item mobile-nav-qr-btn ${active === 'settings' ? 'is-active' : ''}" aria-label="Shop QR">
        <span class="qr-btn-circle">${icon('qr')}</span>
      </a>
      <a href="#shop-finance" class="mobile-nav-item ${active === 'shop-finance' ? 'is-active' : ''}">
        ${icon('wallet')}
        <span>Payments</span>
      </a>
      <button type="button" class="mobile-nav-item mobile-nav-more" id="mobile-more-btn" aria-label="More menu">
        ${icon('dots')}
        <span>More</span>
      </button>
    </nav>` : ''}
  </div>`, { workspacePage: true });
  const toggle = document.querySelector('#nav-toggle');
  const mobileToggle = document.querySelector('#mobile-nav-toggle');
  const moreBtn = document.querySelector('#mobile-more-btn');
  const backdrop = document.querySelector('#sidebar-backdrop');
  const sidebar = document.querySelector('.sidebar');
  const setSidebarOpen = (open) => {
    toggle?.setAttribute('aria-expanded', String(open));
    sidebar?.classList.toggle('is-open', open);
    backdrop?.classList.toggle('is-open', open);
  };
  if (toggle) toggle.onclick = () => setSidebarOpen(!sidebar.classList.contains('is-open'));
  if (mobileToggle) mobileToggle.onclick = () => setSidebarOpen(true);
  if (moreBtn) moreBtn.onclick = () => setSidebarOpen(true);
  if (backdrop) backdrop.onclick = () => setSidebarOpen(false);
  if (sidebar) sidebar.onkeydown = event => { if (event.key === 'Escape') { setSidebarOpen(false); toggle?.focus(); } };
  document.querySelector('.workspace-nav')?.addEventListener('click', event => {
    if (event.target.closest('a.nav-link')) closeSidebarDrawer();
  });
  const warmNavTarget = event => {
    const link = event.target.closest('a.nav-link[href^="#"], a.mobile-nav-item[href^="#"]');
    if (!link) return;
    prefetchView(link.getAttribute('href').slice(1));
  };
  document.querySelector('.workspace-nav')?.addEventListener('pointerenter', warmNavTarget, { capture: true, passive: true });
  document.querySelector('.workspace-nav')?.addEventListener('focusin', warmNavTarget, { passive: true });
  document.querySelector('.mobile-bottom-nav')?.addEventListener('pointerenter', warmNavTarget, { capture: true, passive: true });

  document.querySelectorAll('.admin-notif-btn, .mobile-notif-btn, .owner-notif-btn').forEach(btn => {
    btn.onclick = () => openNotificationsDialog();
  });
}

let notificationSource = null;
let stationHeartbeatTimer = null;
let sseRefreshTimer = null;
function startStationHeartbeat() {
  if (stationHeartbeatTimer || !me || me.role !== 'owner') return;
  const ping = () => {
    if (!me || me.role !== 'owner') return;
    const autoPrintActive = typeof localStorage === 'undefined' || localStorage.getItem('smartprint_autoprint') !== 'false';
    api('/api/owner/print-station/heartbeat', { method: 'POST', body: { active: autoPrintActive } }).catch(() => {});
  };
  ping();
  stationHeartbeatTimer = setInterval(ping, 40000);
}
function startNotificationStream() {
  if (notificationSource || !me || me.role !== 'owner') return;
  startStationHeartbeat();
  try {
    notificationSource = new EventSource('/api/owner/notifications/stream');
    const refreshSoon = () => {
      if (!['owner', 'queue', 'transactions'].includes(location.hash.slice(1))) return;
      cachedOwnerTimestamp = 0;
      invalidateSwr('owner:');
      clearTimeout(sseRefreshTimer);
      sseRefreshTimer = setTimeout(() => {
        const busyUi = document.querySelector('dialog[open], .pc-modal-backdrop, .action-dropdown-menu:not([hidden])') || document.activeElement?.matches('input,select,textarea');
        if (!busyUi && ['owner', 'queue', 'transactions'].includes(location.hash.slice(1))) {
          route({ force: true, background: true });
        }
      }, 250);
    };
    const handleEvent = event => {
      try {
        const data = JSON.parse(event.data);
        if (data.type === 'connected' || data.unread !== undefined && !data.event_type && !data.eventType) return;
        const evtType = data.event_type || data.eventType || '';
        const chimeType = evtType.includes('payment') ? 'payment' : evtType.includes('error') ? 'error' : 'order';
        playChime(chimeType);
        sendRealNotification(data.title || 'PrintFlow Alert', { body: data.body || '', tag: data.id });
        document.querySelectorAll('.notif-badge-dot').forEach(dot => dot.style.display = 'block');
        const autoPrint = typeof localStorage === 'undefined' || localStorage.getItem('smartprint_autoprint') !== 'false';
        if (autoPrint && evtType === 'payment.confirmed' && data.data?.autoPrint && data.data?.orderId) {
          triggerDirectPrint(data.data.orderId, { claimBrowser: true });
        }
        refreshSoon();
      } catch {}
    };
    notificationSource.addEventListener('notification', handleEvent);
    // An order or printer changed state: refresh the open page now, without a sound or a pop-up.
    notificationSource.addEventListener('change', refreshSoon);
    notificationSource.onmessage = handleEvent;
    notificationSource.onerror = () => {};
  } catch {}
}

async function openNotificationsDialog() {
  const dialog = document.createElement('dialog');
  dialog.className = 'crop-dialog notifications-modal';
  dialog.setAttribute('aria-labelledby', 'notif-modal-title');
  dialog.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
      <h2 id="notif-modal-title" style="margin:0;font-size:18px;font-weight:700;display:flex;align-items:center;gap:8px;">
        ${icon('bell')} Notifications
      </h2>
      <button type="button" class="modal-close-btn" style="border:none;background:none;font-size:22px;cursor:pointer;line-height:1;color:#64748b;">&times;</button>
    </div>
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;padding-bottom:8px;border-bottom:1px solid #e2e8f0;">
      <span style="font-size:12px;color:#64748b;">Live alerts and order updates</span>
      <button type="button" class="secondary small" id="mark-all-notifs-read" style="font-size:11px;padding:3px 8px;">Mark all read</button>
    </div>
    <div id="notif-list" style="max-height:50vh;overflow-y:auto;display:flex;flex-direction:column;gap:8px;">
      <p style="font-size:13px;color:#64748b;">Loading notifications...</p>
    </div>
  `;
  document.body.append(dialog);
  const close = () => { dialog.close(); dialog.remove(); };
  dialog.querySelector('.modal-close-btn').onclick = close;
  dialog.oncancel = close;

  const isAdmin = me?.role === 'admin';
  const markAllBtn = dialog.querySelector('#mark-all-notifs-read');
  if (isAdmin && markAllBtn) markAllBtn.hidden = true;

  async function renderNotifs() {
    try {
      const res = await api(isAdmin ? '/api/admin/notifications' : '/api/owner/notifications');
      const items = Array.isArray(res) ? res : (res.items || res.notifications || []);
      const listEl = dialog.querySelector('#notif-list');
      if (!items || !items.length) {
        listEl.innerHTML = `<div style="text-align:center;padding:24px 0;color:#64748b;font-size:13px;">${isAdmin ? 'All clear — no pending payouts, payment reviews, or shop approvals.' : 'No notifications yet. New orders and print events will appear here.'}</div>`;
        return;
      }
      listEl.innerHTML = items.map(n => `
        <div class="notif-item" data-id="${escape(n.id)}" ${n.target ? `data-target="${escape(n.target)}"` : ''} style="padding:10px 12px;border-radius:10px;background:${n.is_read ? '#F8FAFC' : '#FFF7ED'};border:1px solid ${n.is_read ? '#E2E8F0' : '#FED7AA'};cursor:pointer;">
          <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:4px;gap:8px;">
            <strong style="font-size:13px;color:#2A2F3A;">${escape(n.title)}</strong>
            ${n.created ? `<span style="font-size:11px;color:#64748B;white-space:nowrap;">${time(n.created)}</span>` : ''}
          </div>
          <p style="margin:0;font-size:12.5px;color:#475569;">${escape(n.body)}</p>
        </div>
      `).join('');

      listEl.querySelectorAll('.notif-item').forEach(el => {
        el.onclick = async () => {
          if (isAdmin && el.dataset.target) {
            close();
            location.hash = el.dataset.target;
            return;
          }
          const id = el.dataset.id;
          try {
            await api('/api/owner/notifications/' + id + '/read', { method: 'POST' });
            el.style.background = '#F8FAFC';
            el.style.borderColor = '#E2E8F0';
          } catch {}
        };
      });
    } catch (err) {
      dialog.querySelector('#notif-list').innerHTML = `<p style="color:#dc2626;font-size:13px;">Failed to load: ${escape(err.message)}</p>`;
    }
  }

  dialog.querySelector('#mark-all-notifs-read').onclick = async () => {
    try {
      await api('/api/owner/notifications/mark-all-read', { method: 'POST' });
      document.querySelectorAll('.notif-badge-dot').forEach(dot => dot.style.display = 'none');
      await renderNotifs();
      notify('All notifications marked as read.');
    } catch (err) {
      notify(err.message);
    }
  };

  await renderNotifs();
  dialog.showModal();
}

// Device heartbeats are strictly reported by the Windows Print Agent, not the web browser.

const directPrintedOrders = new Set();
async function triggerDirectPrint(id, { claimBrowser = false } = {}) {
  // Remembered only to stop automatic printing twice. A person pressing Print Now is always asked of the server.
  if (claimBrowser && directPrintedOrders.has(id)) return;
  directPrintedOrders.add(id);
  try {
    if (claimBrowser) {
      const claimRes = await api(`/api/owner/orders/${id}/browser-claim`, { method: 'POST' }).catch(err => { if (err.status === 409) return { conflict: true }; throw err; });
      if (claimRes?.conflict) return;
    } else {
      // A refusal means another tab or a printer already has this job. Printing anyway would print it twice.
      await api(`/api/owner/orders/${id}/start`, { method: 'POST' });
    }
    const downloadPdf = await loadDownloadPdf();
    const blob = await downloadPdf(`/api/owner/orders/${id}/document`);
    const url = URL.createObjectURL(blob);
    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    iframe.src = url;
    document.body.appendChild(iframe);
    iframe.onload = () => {
      try {
        iframe.contentWindow.focus();
        iframe.contentWindow.print();
      } catch {
        window.open(url, '_blank');
      }
      setTimeout(() => { iframe.remove(); URL.revokeObjectURL(url); }, 60000);
    };
    notify('🖨️ Opening print dialog... Please confirm output.');
  } catch (err) {
    directPrintedOrders.delete(id);
    notify(err.message);
  }
}

let cachedSetup = null, setupLoadedAt = 0;
// The checklist loads on its own so a slow or failed check never holds up the queue.
async function refreshSetup(isStale) {
  if (cachedSetup?.finished || Date.now() - setupLoadedAt < 10000) return;
  setupLoadedAt = Date.now();
  try {
    const [setup, { renderSetup }] = await Promise.all([api('/api/owner/setup'), import('./print-actions.js?v=2.8.0')]);
    cachedSetup = setup;
    const slot = document.querySelector('#setup-checklist');
    if (slot && !isStale()) {
      slot.innerHTML = renderSetup(setup, escape);
      // The checklist already carries the bank step.
      if (!setup.finished) document.querySelector('#payout-reminder')?.remove();
    }
  } catch { }
}

let cachedOwnerSnapshot = null;
let cachedOwnerTimestamp = 0;
let cachedQrData = null;

async function owner(view, nav = activeNavContext(), opts = {}) {
  if (!me) return redirectRoute('login', opts);
  if (me.role === 'admin') return redirectRoute('admin', opts);
  if (me.role === 'field_worker') return redirectRoute('field', opts);
  if (me.role === 'customer') return redirectRoute('edu', opts);
  if (me.role !== 'owner') return redirectRoute('login', opts);
  startNotificationStream();
  if (view === 'shop-finance') {
    workspacePending('shop-finance', false);
    const { financePage } = await import('./shop-finance.js?v=2.8.0');
    if (nav.isStale()) return;
    return financePage({ api, workspace, workspacePending, setNavProgress, money, time, escape, notify, busy, admin: false, nav });
  }

  if (view === 'payments') { location.hash = 'shop-finance'; return; }
  if (view === 'printers') {
    workspacePending('printers', false);
    const { printersPage } = await import('./workspaces.js?v=2.8.0');
    if (nav.isStale()) return;
    return printersPage({ api, workspace, workspacePending, setNavProgress, escape, notify, nav, userId: me?.id || '' });
  }

  const [{ ownerDashboard }] = await Promise.all([
    import('./dashboards.js?v=1.2.0')
  ]);
  if (nav.isStale()) return;

  let store, orders, transactions = [], summary, devices = [], qr, printStation = null, bankStatus = null;

  const load = (signal = nav.signal) => {
    if (view === 'settings') {
      return Promise.all([
        api('/api/owner/shop', { signal }),
        cachedQrData ? Promise.resolve(cachedQrData) : api('/api/owner/qr', { signal }).catch(() => null)
      ]);
    }
    if (view === 'transactions') {
      return Promise.all([
        api('/api/owner/shop', { signal }),
        api(`/api/owner/transactions?limit=100&offset=${transactionOffset}`, { signal }),
        api('/api/owner/summary', { signal })
      ]);
    }
    return api('/api/owner/workspace', { signal }).then(w => {
      writeBootSnapshot('owner_ws', w);
      return [
        w.store,
        w.orders,
        [],
        w.summary,
        w.devices,
        cachedQrData,
        w.printStation,
        { payoutDestination: w.payoutConfigured ? { enabled: true } : null }
      ];
    });
  };

  let snapshot;
  const force = Boolean(opts.force);
  const background = Boolean(opts.background);
  if (view === 'settings') {
    if (!cachedOwnerSnapshot && !force) workspacePending('settings', false);
    store = (!force && cachedOwnerSnapshot) ? cachedOwnerSnapshot[0] : await api('/api/owner/shop', { signal: nav.signal });
    if (nav.isStale()) return;
    qr = cachedQrData || (cachedQrData = await api('/api/owner/qr', { signal: nav.signal }));
    if (nav.isStale()) return;
    snapshot = [store, qr];
  } else if (view === 'transactions') {
    const txKey = `owner:tx:${transactionOffset}`;
    const cachedTx = !force ? swrCache.get(txKey) : null;
    if (cachedTx && (Date.now() - cachedTx.at < 12000)) {
      snapshot = cachedTx.data;
      [store, transactions, summary] = snapshot;
    } else {
      if (!background) workspacePending('transactions', false);
      snapshot = await load(nav.signal);
      if (nav.isStale()) return;
      [store, transactions, summary] = snapshot;
      swrCache.set(txKey, { data: snapshot, at: Date.now() });
    }
  } else {
    // Overview or Queue
    if (!force && !cachedOwnerSnapshot) {
      const bootWs = readBootSnapshot('owner_ws', 180000);
      if (bootWs?.store?.owner_id === me?.id) {
        cachedOwnerSnapshot = [
          bootWs.store,
          bootWs.orders,
          [],
          bootWs.summary,
          bootWs.devices,
          cachedQrData,
          bootWs.printStation,
          { payoutDestination: bootWs.payoutConfigured ? { enabled: true } : null }
        ];
        cachedOwnerTimestamp = 0; // force quiet SWR refresh below
      }
    }
    if (!force && cachedOwnerSnapshot && (Date.now() - cachedOwnerTimestamp < 15000)) {
      snapshot = cachedOwnerSnapshot;
      [store, orders, transactions, summary, devices, qr, printStation, bankStatus] = snapshot;
    } else {
      if (!background && !cachedOwnerSnapshot) workspacePending(view, false);
      else if (!background) workspacePending(view, false, { showSkeleton: false });
      snapshot = await load(nav.signal);
      if (nav.isStale()) return;
      [store, orders, transactions, summary, devices, qr, printStation, bankStatus] = snapshot;
      cachedOwnerSnapshot = snapshot;
      cachedOwnerTimestamp = Date.now();
      if (qr) cachedQrData = qr;
    }
  }

  const head = title => `<div class="workhead"><div><div class="heading-context">${escape(store.name)} ${badge(store.status)}</div><h1>${title}</h1><p class="muted">${view === 'owner' ? 'Keep the queue moving and every payment accounted for.' : view === 'queue' ? 'Review payments, follow progress and confirm printed pages.' : 'Manage your shop with clear, up-to-date records.'}</p></div><div class="actions"><button class="icon-button" id="reload" aria-label="Refresh workspace">${icon('refresh')}</button><button type="button" class="secondary" id="remote-print-btn">📤 Remote Print</button>${view !== 'settings' ? `<a class="primary" href="#settings">${icon('qr')} View shop QR</a>` : ''}</div></div>`;

  function buildOwnerHtml() {
    if (view === 'settings') {
      const shopQr = qr || cachedQrData;
      return `${head('Prices and shop QR')}<div class="grid"><section class="panel"><h2>Your print prices</h2><p class="muted">Per printed side. Two-up reduces sides; duplex reduces paper. Existing orders keep their quoted price.</p><form id="prices"><div class="fields"><label class="field">Black & white (₹)<input name="bw" type="number" min="0.01" max="1000" step="0.01" value="${store.bw / 100}" required></label><label class="field">Full colour (₹)<input name="color" type="number" min="0.01" max="1000" step="0.01" value="${store.color / 100}" required></label></div><button class="primary">Save prices</button><span class="muted"> Version ${store.version}</span></form><h2 class="spaced">Printer connection</h2><div class="notice-inline">Printers are managed from the Printers tab. Browser Direct printing and background spoolers print automatically.</div></section><section class="panel shop-qr-standee-card"><div class="qr-standee-header"><div class="qr-standee-badge">${icon('qr')} OFFICIAL COUNTER QR</div><h2 class="qr-standee-title">${escape(store.name)}</h2><p class="qr-standee-sub">Scan to print documents directly from your phone</p></div><div class="qr-code-frame"><div class="qr-corner top-left"></div><div class="qr-corner top-right"></div><div class="qr-corner bottom-left"></div><div class="qr-corner bottom-right"></div><img class="shop-counter-qr-img" data-url="${escape(shopQr.url)}" src="${shopQr.image}" alt="QR code for ${escape(store.name)}"></div><div class="qr-standee-steps"><div class="qr-step"><b>1</b> Scan QR</div><div class="qr-step"><b>2</b> Upload & Options</div><div class="qr-step"><b>3</b> Collect Print</div></div><div class="qr-standee-actions"><button type="button" class="primary" id="print-standee">${icon('printer')} Print Counter Standee</button><button type="button" class="secondary" id="download-qr-poster">${icon('download')} Download QR poster</button><button type="button" class="secondary" id="copy-shop-url">${icon('copy')} Copy Link</button><a class="secondary" href="/?shop=${encodeURIComponent(store.slug)}" target="_blank" rel="noopener">${icon('arrow')} Customer View ↗</a></div></section></div>`;
    }
    if (view === 'transactions') {
      return `${head('Transactions')}<p class="muted">Collected ${money(summary.collected)} · Refunded ${money(summary.refunded)} · Net ${money(summary.net)}. Updates live.</p><section class="panel"><div class="row"><h2>Collections · ${summary.transactions} total</h2><button id="export" class="secondary">Export CSV ↓</button></div>${transactions.length ? `<div class="table-wrap"><table><thead><tr><th>Transaction</th><th>Order</th><th>Method</th><th>Collected</th><th>Refunded</th><th>Time</th></tr></thead><tbody>${transactions.map(t => `<tr><td>${escape(t.id.slice(0, 8))}</td><td>#${escape(t.order_id.slice(0, 8))}</td><td>${badge(t.method)}</td><td>${money(t.amount)}</td><td>${money(t.refund_amount || 0)}</td><td>${time(t.created)}</td></tr>`).join('')}</tbody></table></div>` : empty('No payments yet.', 'Cash and verified UPI payments will appear here.')}</section><div class="row spaced"><button class="secondary" id="previous-transactions" ${transactionOffset === 0 ? 'disabled' : ''}>Previous</button><span>Page ${Math.floor(transactionOffset / 100) + 1}</span><button class="secondary" id="next-transactions" ${transactionOffset + 100 >= summary.transactions ? 'disabled' : ''}>Next</button></div>`;
    }
    const payoutConfigured = Boolean(bankStatus?.payoutDestination || bankStatus?.destination?.enabled);
    return ownerDashboard({ view, head, store, orders, summary, devices, qr, printStation, payoutConfigured, setup: cachedSetup, filter: queueFilter, escape, money, time, badge, empty });
  }

  function renderAndBindOwner({ startPoll = true } = {}) {
    if (nav.isStale()) return;
    workspace(buildOwnerHtml(), view);
    if (view === 'owner') refreshSetup(() => nav.isStale());
    document.querySelector('#reload').onclick = () => { setupLoadedAt = 0; return route({ force: true }); };
    document.querySelector('#remote-print-btn')?.addEventListener('click', async () => {
      const { printerOptions } = await import('./print-actions.js?v=2.8.0');
      const dialog = document.createElement('dialog');
      dialog.className = 'crop-dialog remote-print-dialog';
      dialog.innerHTML = `
      <form id="remote-print-form" method="dialog">
        <h2>${icon('printer')} Remote Print to Shop</h2>
        <p class="muted">Print a document on one of your shop printers from here.</p>
        <label class="field" style="margin: 14px 0;">
          Select PDF or Image:
          <input type="file" id="remote-file" accept=".pdf,.png,.jpg,.jpeg" required>
        </label>
        <label class="field" style="margin-bottom: 14px;">
          Printer
          <select name="deviceId"><option value="">Best ready printer</option>${printerOptions(devices, {}, escape)}</select>
        </label>
        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 14px;">
          <label class="field">
            Colour Mode
            <select name="color">
              <option value="bw">Black & White</option>
              <option value="color">Full Colour</option>
            </select>
          </label>
          <label class="field">
            Sides
            <select name="duplex">
              <option value="false">One-sided (Simplex)</option>
              <option value="true">Both sides (Duplex)</option>
            </select>
          </label>
        </div>
        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 14px;">
          <label class="field">
            Copies
            <input type="number" name="copies" min="1" max="100" value="1" required>
          </label>
          <label class="field">
            Page Range
            <input name="range" placeholder="All pages (e.g. 1-3)">
          </label>
        </div>
        <p class="inline-error" id="remote-error" role="alert"></p>
        <div class="actions" style="display: flex; gap: 10px; justify-content: flex-end; margin-top: 18px;">
          <button type="button" class="secondary" id="remote-cancel">Cancel</button>
          <button type="submit" class="primary" id="remote-submit">${icon('printer')} Send to Printer</button>
        </div>
      </form>
    `;
      document.body.appendChild(dialog);
      dialog.showModal();
      dialog.querySelector('#remote-cancel').onclick = () => { dialog.close(); dialog.remove(); };
      dialog.querySelector('#remote-print-form').onsubmit = async (e) => {
        e.preventDefault();
        const fileInput = dialog.querySelector('#remote-file');
        if (!fileInput.files.length) return;
        const file = fileInput.files[0];
        const submitBtn = dialog.querySelector('#remote-submit');
        const errEl = dialog.querySelector('#remote-error');
        errEl.textContent = '';
        submitBtn.disabled = true;
        submitBtn.textContent = 'Preparing & Sending...';
        try {
          const formData = new FormData(e.target);
          const base64Data = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => {
              const res = reader.result;
              resolve(res.slice(res.indexOf(',') + 1));
            };
            reader.onerror = reject;
            reader.readAsDataURL(file);
          });
          const result = await api('/api/owner/print-job', {
            method: 'POST',
            body: {
              file: { data: base64Data, name: file.name },
              fileName: file.name,
              deviceId: formData.get('deviceId') || null,
              options: {
                color: formData.get('color'),
                duplex: formData.get('duplex') === 'true',
                copies: Number(formData.get('copies')) || 1,
                range: formData.get('range') || ''
              }
            }
          });
          notify(result.message || 'Remote print job submitted successfully!');
          dialog.close();
          dialog.remove();
          cachedOwnerTimestamp = 0;
          await owner(view, activeNavContext(), { force: true });
        } catch (err) {
          errEl.textContent = err.message || 'Failed to submit remote print job.';
          submitBtn.disabled = false;
          submitBtn.textContent = 'Send to Printer';
        }
      };
    });
    document.querySelectorAll('[data-queue-filter]').forEach(button => button.onclick = () => {
      queueFilter = button.dataset.queueFilter;
      renderAndBindOwner({ startPoll: true });
      document.querySelector(`[data-queue-filter="${queueFilter}"]`)?.focus({ preventScroll: true });
    });
    document.querySelector('#review-payments')?.addEventListener('click', () => {
      queueFilter = 'attention';
      if (view === 'queue') renderAndBindOwner({ startPoll: true });
    });
    const autoPrintInput = document.querySelector('#autoprint-mode');
    if (autoPrintInput) {
      autoPrintInput.onchange = (e) => {
        const enabled = e.target.checked;
        localStorage.setItem('smartprint_autoprint', enabled ? 'true' : 'false');
        notify(enabled ? '🖨️ Auto-Print activated: queued jobs print automatically.' : '⏸️ Auto-Print paused.');
        renderAndBindOwner({ startPoll: true });
      };
    }
    document.querySelector('#prices')?.addEventListener('submit', event => { event.preventDefault(); busy(event.submitter, async () => { const form = new FormData(event.target); await api('/api/owner/prices', { method: 'PUT', body: { bw: Math.round(Number(form.get('bw')) * 100), color: Math.round(Number(form.get('color')) * 100) } }); cachedOwnerTimestamp = 0; notify('Prices updated for new quotes.'); await owner(view, activeNavContext(), { force: true }); }); });
    document.querySelector('#print-standee')?.addEventListener('click', () => { window.print(); });
    const handleDownloadQrPoster = event => busy(event.currentTarget, async () => {
      let currentStore = store;
      if (!currentStore) {
        currentStore = await api('/api/owner/shop');
        store = currentStore;
      }
      let shopQr = qr || cachedQrData;
      if (!shopQr || !shopQr.image) {
        shopQr = await api('/api/owner/qr');
        cachedQrData = shopQr;
      }
      if (!shopQr || !shopQr.image) {
        throw new Error('QR code could not be loaded. Please try again.');
      }
      const downloadQrPoster = await loadDownloadQrPoster();
      await downloadQrPoster(currentStore, shopQr);
      notify('Counter QR poster downloaded.');
    });
    document.querySelector('#download-qr-poster')?.addEventListener('click', handleDownloadQrPoster);
    document.querySelector('#dash-download-qr-poster')?.addEventListener('click', handleDownloadQrPoster);

    const handleCopyShopUrl = () => {
      const img = document.querySelector('.shop-counter-qr-img') || document.querySelector('.utility-qr-img');
      const shopUrl = img?.dataset?.url || (window.location.origin + '/?shop=' + encodeURIComponent(store?.slug || ''));
      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(shopUrl).then(() => notify('Shop QR link copied to clipboard!')).catch(() => notify('Link: ' + shopUrl));
      } else {
        notify('Link: ' + shopUrl);
      }
    };
    document.querySelector('#copy-shop-url')?.addEventListener('click', handleCopyShopUrl);
    document.querySelector('#previous-transactions')?.addEventListener('click', () => { transactionOffset = Math.max(0, transactionOffset - 100); owner(view, activeNavContext(), { force: true }).then(() => window.scrollTo(0, 0)); });
    document.querySelector('#next-transactions')?.addEventListener('click', () => { transactionOffset += 100; owner(view, activeNavContext(), { force: true }).then(() => window.scrollTo(0, 0)); });

    document.querySelector('#export')?.addEventListener('click', event => busy(event.currentTarget, async () => {
      const all = []; let until; for (let offset = 0; ; offset += 200) { const page = await api(`/api/owner/transactions?limit=200&offset=${offset}${until ? '&until=' + encodeURIComponent(until) : ''}`, { snapshot: true }); until = page.until; all.push(...page.rows); if (page.rows.length < 200) break; } const rows = [['Transaction', 'Order', 'Method', 'Amount INR', 'Refund INR', 'Created'], ...all.map(t => [t.id, t.order_id, t.method, (t.amount / 100).toFixed(2), ((t.refund_amount || 0) / 100).toFixed(2), t.created])]; const url = URL.createObjectURL(new Blob([rows.map(row => row.map(v => `"${String(v).replaceAll('"', '""')}"`).join(',')).join('\r\n')], { type: 'text/csv' })); const a = document.createElement('a'); a.href = url; a.download = 'smartprint-transactions.csv'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    }));
    document.querySelectorAll('[data-action]').forEach(button => button.onclick = () => busy(button, async () => {
      const { action, id } = button.dataset;
      if (action === 'reroute' || action === 'retry-on') {
        const order = orders.find(o => o.id === id);
        if (!order) return;
        const { choosePrinter } = await import('./print-actions.js?v=2.8.0');
        const choice = await choosePrinter({ order, devices, escape, title: action === 'reroute' ? 'Send to another printer' : 'Retry on another printer', submit: action === 'reroute' ? 'Send job' : 'Retry print' });
        if (!choice) return;
        const result = await api(`/api/owner/orders/${id}/${action === 'reroute' ? 'reroute' : 'retry'}`, { method: 'POST', body: choice });
        notify(result.message || 'Job sent.');
        cachedOwnerTimestamp = 0;
        await owner(view, activeNavContext(), { force: true });
        return;
      }
      if (action === 'print-direct') {
        await triggerDirectPrint(id);
        cachedOwnerTimestamp = 0;
        await owner(view, activeNavContext(), { force: true });
        return;
      }
      if (action === 'document') { const downloadPdf = await loadDownloadPdf(); const blob = await downloadPdf(`/api/owner/orders/${id}/document`); const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = `smartprint-${id.slice(0,8)}.pdf`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 300000); return; }
      if (action === 'complete' && !confirm('Have you checked that all pages printed successfully? This permanently deletes the live file.')) return;
      if (action === 'resolve-failed' && !confirm('Check the printed pages and cancel any remaining job in the Windows print queue first. Confirm this order was not fulfilled and printing has stopped.')) return;
      let reference;
      if (action === 'upi-confirm') { reference = prompt('Check the credit in your OWN UPI or bank app, then enter its 12-digit reference:'); if (!reference) return; }
      if (action === 'refund') { reference = prompt('Return the money first. Enter the refund reference (or cash receipt reference):'); if (!reference) return; }
      if (action === 'refund-online') {
        const reason = prompt('Why does this order need a full refund?');
        if (!reason) return;
        await api(`/api/owner/online-payments/${id}/refund`, { method: 'POST', body: { reason } });
        notify('Refund request sent for admin review.');
        location.hash = 'shop-finance';
        return;
      }
      if (action === 'cancel' && !confirm('Cancel this order and delete its file? Any collected payment still needs a refund.')) return;
      await api(`/api/owner/orders/${id}/${action}`, { method: 'POST', body: { confirmed: true, reference } });
      const actionMessages = {
        complete: 'Print confirmed. Live file securely deleted.',
        priority: '⚡ Job marked as Rush & moved to front of queue!',
        retry: '🔄 Job re-queued for printer.',
        start: 'Print started. File ready for printing.',
        cash: 'Cash payment collected. Order moved to print queue.',
        'upi-confirm': 'UPI payment confirmed. Order moved to print queue.',
        'resolve-failed': 'Print marked as stopped/failed. File retained for refund/retry.',
        cancel: 'Order cancelled and file deleted.',
        refund: 'Refund recorded.'
      };
      notify(actionMessages[action] || 'Order updated.');
      cachedOwnerTimestamp = 0;
      invalidateSwr('owner:');
      await owner(view, activeNavContext(), { force: true });
    }));
    document.querySelectorAll('[data-toggle-menu]').forEach(btn => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const menuId = btn.dataset.toggleMenu;
        const targetMenu = document.getElementById(`menu-${menuId}`);
        const isCurrentlyOpen = targetMenu && !targetMenu.hidden;
        document.querySelectorAll('.action-dropdown-menu').forEach(m => m.hidden = true);
        if (targetMenu && !isCurrentlyOpen) {
          targetMenu.hidden = false;
        }
      };
    });

    if (startPoll && ['owner', 'queue', 'transactions'].includes(view)) {
      const pollInterval = notificationSource?.readyState === 1 ? 15000 : 5000;
      watchUpdates(
        pollSignal => load(pollSignal),
        snapshot,
        (nextSnapshot) => {
          if (nav.isStale()) return;
          if (nextSnapshot && Array.isArray(nextSnapshot[1])) {
            const nextOrders = nextSnapshot[1];
            const prevQueued = (orders || []).filter(o => o.status === 'queued').length;
            const nextQueued = nextOrders.filter(o => o.status === 'queued').length;
            if (nextQueued > prevQueued) {
              playChime('order');
              notify('🔔 New print order received in queue!');
              const autoPrint = typeof localStorage !== 'undefined' && localStorage.getItem('smartprint_autoprint') !== 'false';
              if (autoPrint) {
                const newlyQueued = nextOrders.filter(o => o.status === 'queued' && !directPrintedOrders.has(o.id));
                const onlineDevs = (nextSnapshot[4] || []).filter(d => d.active && d.heartbeat && (Date.now() - Date.parse(d.heartbeat) < 180000));
                if (onlineDevs.length === 0 && newlyQueued.length > 0) {
                  for (const o of newlyQueued) triggerDirectPrint(o.id, { claimBrowser: true });
                }
              }
            }
          }
          snapshot = nextSnapshot;
          if (view === 'transactions') {
            [store, transactions, summary] = snapshot;
            swrCache.set(`owner:tx:${transactionOffset}`, { data: snapshot, at: Date.now() });
          } else {
            [store, orders, transactions, summary, devices, qr, printStation, bankStatus] = snapshot;
            cachedOwnerSnapshot = snapshot;
            cachedOwnerTimestamp = Date.now();
            if (qr) cachedQrData = qr;
          }
          renderAndBindOwner({ startPoll: true });
        },
        pollInterval
      );
    }
  }

  renderAndBindOwner({ startPoll: true });

  // Quiet background SWR catch-up when returning to a slightly aged warm cache
  if (!force && ['owner', 'queue'].includes(view) && cachedOwnerSnapshot && Date.now() - cachedOwnerTimestamp > 4000) {
    load(nav.signal).then(fresh => {
      if (nav.isStale()) return;
      if (JSON.stringify(fresh) === JSON.stringify(snapshot)) {
        cachedOwnerTimestamp = Date.now();
        return;
      }
      snapshot = fresh;
      [store, orders, transactions, summary, devices, qr, printStation, bankStatus] = snapshot;
      cachedOwnerSnapshot = snapshot;
      cachedOwnerTimestamp = Date.now();
      if (qr) cachedQrData = qr;
      if (!document.querySelector('dialog[open], .action-dropdown-menu:not([hidden])')) {
        renderAndBindOwner({ startPoll: true });
      }
    }).catch(() => {});
  }
}
function empty(title, body) { return `<div class="empty"><strong>${title}</strong><span class="muted">${body}</span></div>`; }
async function field(view, shopId = null, nav = activeNavContext(), opts = {}) {
  if (!me) return redirectRoute('login', opts);
  if (me.role !== 'field_worker') return redirectRoute(roleLanding(me.role), opts);
  if (me.mfaRequired) return redirectRoute('security', opts);
  workspacePending('field', 'field');
  const { fieldPage } = await import('./field.js');
  if (nav.isStale()) return;
  return fieldPage({ view, shopId, api, workspace, workspacePending, setNavProgress, escape, money, time, notify, busy, route, nav, opts });
}
async function admin(view, nav = activeNavContext(), opts = {}) {
  if (!me) return redirectRoute('login', opts);
  if (me.role === 'owner') return redirectRoute('owner', opts);
  if (me.role === 'field_worker') return redirectRoute('field', opts);
  if (me.role === 'customer') return redirectRoute('edu', opts);
  if (me.role !== 'admin') return redirectRoute('login', opts);
  if (me.mfaRequired) return redirectRoute('security', opts);
  if (view === 'admin-printers') { setHashQuiet('admin'); view = 'admin'; }
  if (view === 'admin-finance') {
    workspacePending('admin-finance', true);
    const { financePage } = await import('./shop-finance.js?v=2.8.0');
    if (nav.isStale()) return;
    return financePage({ api, workspace, workspacePending, setNavProgress, money, time, escape, notify, busy, admin: true, nav });
  }

  const force = Boolean(opts.force);
  const background = Boolean(opts.background);
  const { adminDashboard } = await import('./dashboards.js?v=1.2.0');
  if (nav.isStale()) return;

  const cacheGroup = view === 'audit' ? 'admin:audit' : view === 'reports' ? 'admin:reports' : ['admin', 'shops'].includes(view) ? 'admin:dashboard' : null;
  const cached = cacheGroup && !force ? swrCache.get(cacheGroup) : null;
  if (!background && !cached && view !== 'settings-admin') {
    workspacePending(view, true);
  }

  let content, afterRender, snapshot = null, load = null;
  let shops = [], events = [], stats = null, fieldWorkers = [];

  if (view === 'registrations') {
    const platformView = await import('./platform.js');
    if (nav.isStale()) return;
    ({ html: content, bind: afterRender } = await platformView.registrationsView({ api, escape, time, notify, refresh: () => route({ force: true }), signal: nav.signal }));
  } else if (view === 'field-workers') {
    const fwView = await import('./admin-field-workers.js');
    if (nav.isStale()) return;
    ({ html: content, bind: afterRender } = await fwView.adminFieldWorkersView({ api, escape, time, notify, busy, refresh: () => route({ force: true }), signal: nav.signal, isStale: nav.isStale }));
  } else if (view === 'settings-admin') {
    content = `<div class="workhead"><div><h1>Platform settings</h1><p class="muted">Global configuration, security policies, and administrator controls.</p></div><button class="secondary" id="admin-refresh">${icon('refresh')} Refresh</button></div><section class="panel"><h2>Security & Compliance</h2><p class="muted">MFA enforcement and role-based policies are active.</p><div class="notice-inline">Administrator accounts are protected with mandatory WebAuthn passkey or TOTP MFA. Public registration for administrators is disabled.</div><div style="margin-top: 16px;"><a href="#account" class="primary">Manage Account Security →</a></div></section>`;
  } else {
    load = (signal = nav.signal) => {
      if (view === 'audit') return Promise.all([api('/api/admin/audit', { signal })]);
      if (view === 'reports') return Promise.all([api('/api/admin/shops', { signal }), api('/api/admin/audit', { signal })]);
      return Promise.all([
        api('/api/admin/shops', { signal }),
        api('/api/admin/audit', { signal }),
        api('/api/admin/stats', { signal }).catch(() => null),
        api('/api/admin/field-workers', { signal }).catch(() => [])
      ]);
    };

    if (cached && Date.now() - cached.at < 12000) {
      snapshot = cached.data;
    } else {
      snapshot = await load(nav.signal);
      if (nav.isStale()) return;
      if (cacheGroup) swrCache.set(cacheGroup, { data: snapshot, at: Date.now() });
    }

    if (view === 'audit') {
      [events] = snapshot;
      content = `<div class="workhead"><div><h1>Audit log</h1><p class="muted">A record of shop access, payments and print fulfilment.</p></div><button class="secondary" id="admin-refresh">${icon('refresh')} Refresh</button></div><section class="panel"><div class="panel-heading"><h2>Recent events</h2><span class="muted">Latest 100</span></div>${events.length ? `<div class="table-wrap"><table><thead><tr><th>Action</th><th>Actor</th><th>Target</th><th>Time</th></tr></thead><tbody>${events.map(e => `<tr><td>${escape(e.action)}</td><td>${escape(e.actor.slice(0, 12))}</td><td>${escape(e.target.slice(0, 12))}</td><td>${time(e.created)}</td></tr>`).join('')}</tbody></table></div>` : empty('No events yet.', 'Administrative and fulfilment actions appear here.')}</section>`;
    } else if (view === 'reports') {
      [shops, events] = snapshot;
      content = `<div class="workhead"><div><h1>Platform reports</h1><p class="muted">Aggregated usage, print volume, and shop performance metrics.</p></div><button class="secondary" id="admin-refresh">${icon('refresh')} Refresh</button></div><section class="panel"><div class="panel-heading"><h2>Platform Summary</h2></div><div class="kpi-grid"><div class="admin-kpi-card"><div class="admin-kpi-meta"><span class="kpi-icon-pill green">${icon('shop')}</span><span class="admin-kpi-title">Total Shops</span></div><div class="admin-kpi-stat">${shops.length}</div><p class="admin-kpi-sub">Registered across platform</p></div><div class="admin-kpi-card"><div class="admin-kpi-meta"><span class="kpi-icon-pill blue">${icon('users')}</span><span class="admin-kpi-title">Active Outlets</span></div><div class="admin-kpi-stat">${shops.filter(s => s.status === 'active').length}</div><p class="admin-kpi-sub">Accepting live prints</p></div><div class="admin-kpi-card"><div class="admin-kpi-meta"><span class="kpi-icon-pill amber">${icon('clock')}</span><span class="admin-kpi-title">Recorded Events</span></div><div class="admin-kpi-stat">${events.length}</div><p class="admin-kpi-sub">Audit trail records</p></div></div></section>`;
    } else {
      [shops, events, stats, fieldWorkers] = snapshot;
      content = adminDashboard({ view, shops, events, stats, fieldWorkers, filter: shopFilter, escape, badge, time, empty, money });
    }
  }
  if (nav.isStale()) return;

  const renderAdminPage = () => {
    if (nav.isStale()) return;
    if (!['registrations', 'field-workers', 'settings-admin', 'audit', 'reports'].includes(view)) {
      [shops, events, stats, fieldWorkers] = snapshot;
      content = adminDashboard({ view, shops, events, stats, fieldWorkers, filter: shopFilter, escape, badge, time, empty, money });
    }
    workspace(content, view, true);
    afterRender?.();

    const refreshBtn = document.querySelector('#admin-refresh');
    if (refreshBtn) refreshBtn.onclick = () => { invalidateSwr('admin:'); route({ force: true }); };

    const searchInput = document.querySelector('#shop-search-input');
    const globalSearch = document.querySelector('#global-admin-search');
    const statusSelect = document.querySelector('#shop-status-select');

    const applyTableFilter = () => {
      const q = (searchInput?.value || globalSearch?.value || '').toLowerCase().trim();
      const st = statusSelect ? statusSelect.value : shopFilter;
      document.querySelectorAll('.shop-app-row').forEach(row => {
        const statusMatch = st === 'all' || row.dataset.status === st;
        const queryMatch = !q || row.textContent.toLowerCase().includes(q);
        row.style.display = (statusMatch && queryMatch) ? '' : 'none';
      });
      document.querySelectorAll('.mobile-app-card').forEach(card => {
        const statusMatch = st === 'all' || card.dataset.status === st;
        const queryMatch = !q || card.textContent.toLowerCase().includes(q);
        card.style.display = (statusMatch && queryMatch) ? '' : 'none';
      });
    };

    if (searchInput) searchInput.oninput = applyTableFilter;
    if (globalSearch) globalSearch.oninput = () => {
      if (searchInput) searchInput.value = globalSearch.value;
      applyTableFilter();
    };
    if (statusSelect) {
      statusSelect.onchange = () => {
        shopFilter = statusSelect.value;
        applyTableFilter();
      };
    }

    document.querySelectorAll('[data-shop-filter]').forEach(button => button.onclick = () => {
      shopFilter = button.dataset.shopFilter;
      if (statusSelect) statusSelect.value = shopFilter;
      document.querySelectorAll('[data-shop-filter]').forEach(b => b.classList.toggle('is-selected', b.dataset.shopFilter === shopFilter));
      applyTableFilter();
    });

    document.querySelector('#review-shops')?.addEventListener('click', () => {
      shopFilter = 'pending';
      if (statusSelect) statusSelect.value = 'pending';
      applyTableFilter();
    });

    document.querySelector('#qa-review-apps')?.addEventListener('click', (e) => {
      e.preventDefault();
      shopFilter = 'pending';
      if (statusSelect) statusSelect.value = 'pending';
      applyTableFilter();
      document.querySelector('.admin-applications-section')?.scrollIntoView({ behavior: 'smooth' });
    });

    document.querySelectorAll('[data-shop]').forEach(button => button.onclick = () => busy(button, async () => {
      if (button.dataset.status === 'suspended' && !confirm('Suspend this shop? It will no longer accept new orders.')) return;
      await api(`/api/admin/shops/${button.dataset.shop}/status`, { method: 'POST', body: { status: button.dataset.status } });
      notify('Shop status updated.');
      invalidateSwr('admin:');
      await admin(view, activeNavContext(), { force: true });
    }));

    const selectAll = document.querySelector('#select-all-shops');
    if (selectAll) {
      selectAll.onchange = () => {
        document.querySelectorAll('.shop-row-select').forEach(cb => { cb.checked = selectAll.checked; });
      };
    }

    document.querySelectorAll('[data-toggle-shop-menu]').forEach(btn => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const shopId = btn.dataset.toggleShopMenu;
        const menu = document.querySelector(`#shop-menu-${shopId}`);
        if (!menu) return;
        const willOpen = menu.hidden;
        document.querySelectorAll('.action-dropdown-menu').forEach(m => m.hidden = true);
        menu.hidden = !willOpen;
      };
    });
    document.querySelectorAll('[data-action="copy-shop-link"]').forEach(btn => {
      btn.onclick = async () => {
        const url = `${location.origin}/?shop=${encodeURIComponent(btn.dataset.slug)}`;
        await navigator.clipboard.writeText(url).catch(() => {});
        notify('Shop customer link copied to clipboard.');
        document.querySelectorAll('.action-dropdown-menu').forEach(m => m.hidden = true);
      };
    });

    if (load && ['admin', 'shops', 'audit'].includes(view)) {
      watchUpdates(
        pollSignal => load(pollSignal),
        snapshot,
        next => {
          if (nav.isStale()) return;
          snapshot = next;
          if (cacheGroup) swrCache.set(cacheGroup, { data: snapshot, at: Date.now() });
          if (view === 'audit') {
            [events] = snapshot;
            content = `<div class="workhead"><div><h1>Audit log</h1><p class="muted">A record of shop access, payments and print fulfilment.</p></div><button class="secondary" id="admin-refresh">${icon('refresh')} Refresh</button></div><section class="panel"><div class="panel-heading"><h2>Recent events</h2><span class="muted">Latest 100</span></div>${events.length ? `<div class="table-wrap"><table><thead><tr><th>Action</th><th>Actor</th><th>Target</th><th>Time</th></tr></thead><tbody>${events.map(e => `<tr><td>${escape(e.action)}</td><td>${escape(e.actor.slice(0, 12))}</td><td>${escape(e.target.slice(0, 12))}</td><td>${time(e.created)}</td></tr>`).join('')}</tbody></table></div>` : empty('No events yet.', 'Administrative and fulfilment actions appear here.')}</section>`;
          }
          renderAdminPage();
        },
        10000
      );
    }
  };

  renderAdminPage();

  if (load && !force && cached && Date.now() - cached.at > 4000) {
    load(nav.signal).then(fresh => {
      if (nav.isStale() || JSON.stringify(fresh) === JSON.stringify(snapshot)) return;
      snapshot = fresh;
      if (cacheGroup) swrCache.set(cacheGroup, { data: snapshot, at: Date.now() });
      if (!document.querySelector('dialog[open], .action-dropdown-menu:not([hidden])')) {
        renderAdminPage();
      }
    }).catch(() => {});
  }
}

function auth(register = false) {
  mount(`<main class="auth panel">
    ${register ? '' : `<nav class="audience-switch" aria-label="Who is signing in"><a href="#login" class="is-active" aria-current="page">Shop owner</a><a href="#college-login">College student or staff</a></nav>`}
    <span class="eyebrow">${register ? 'JOIN PRINTFLOW' : 'WELCOME BACK'}</span>
    <h1>${register ? 'Register your shop' : 'Sign in'}</h1>
    <p class="muted">${register ? 'Register your shop. Set your prices. Start printing after admin approval.' : 'Sign in to manage your shop, printers and orders.'}</p>
    <form id="auth-form">
      ${register ? '<label class="field">Shop name<input name="name" required maxlength="100" autocomplete="organization"></label><label class="field">Shop location<input name="location" required maxlength="200" autocomplete="street-address"></label>' : ''}
      <label class="field">Email<input name="email" type="email" required autocomplete="username"></label>
      <label class="field">Password
        <div class="password-input-wrapper">
          <input name="password" id="auth-password-input" type="password" required minlength="${register ? 12 : 1}" maxlength="128" autocomplete="${register ? 'new-password' : 'current-password'}">
          <button type="button" class="btn-toggle-password" id="auth-toggle-pass" aria-label="Show password" title="Show password">${icon('eye')}</button>
        </div>
        ${register ? '<small class="muted" style="display:block;margin-top:4px;font-size:12px;">Minimum 12 characters</small>' : ''}
      </label>
      ${!register ? '<div id="auth-totp-field" hidden><label class="field">6-digit Authenticator code<input name="code" inputmode="numeric" maxlength="19" placeholder="Enter 6-digit code or recovery code" autocomplete="one-time-code"></label></div>' : ''}
      ${register ? `<label class="field" style="display:flex;align-items:flex-start;gap:10px;cursor:pointer;margin-top:4px;">
        <input type="checkbox" name="acceptTerms" id="auth-accept-terms" required style="width:auto;margin-top:3px;flex-shrink:0;">
        <span style="font-size:0.9rem;line-height:1.45;">I accept PrintFlow’s <a href="/terms" target="_blank" rel="noopener">Terms &amp; Conditions</a> (including T+2 settlement &amp; 5% platform payout charge) and <a href="/privacy" target="_blank" rel="noopener">Privacy Policy</a>.</span>
      </label>` : ''}
      <div id="auth-error-banner" class="inline-error auth-error" style="display:none"  role="alert"></div>
      <button class="primary wide" id="auth-submit-btn">${register ? 'Register shop →' : 'Sign in →'}</button>
      ${!register ? '<button type="button" class="secondary wide" id="passkey-login" style="margin-top: 10px;">🔑 Sign in with Passkey</button>' : ''}
    </form>
    ${!register && health?.demo ? '<div class="notice-inline">Local demo environment active. Sign in with your registered account credentials.</div>' : ''}
    <p class="foot"><a href="${register ? '#login' : '#register'}">${register ? 'Already registered? Sign in' : 'New here? Register your shop'}</a></p>
    <p class="foot">${register ? '<a href="#register-org">College, university or detailed application →</a>' : '<a href="#forgot-password">Forgot your password?</a> · <a href="#college-login">Student or staff? Sign in with College ID</a> · <a href="#register-org">Register a college or university</a>'}</p>
  </main>`);

  const togglePassBtn = document.querySelector('#auth-toggle-pass');
  const passInput = document.querySelector('#auth-password-input');
  if (togglePassBtn && passInput) {
    togglePassBtn.onclick = () => {
      const isPass = passInput.type === 'password';
      passInput.type = isPass ? 'text' : 'password';
      togglePassBtn.innerHTML = icon(isPass ? 'eye-off' : 'eye');
      togglePassBtn.setAttribute('title', isPass ? 'Hide password' : 'Show password');
      togglePassBtn.setAttribute('aria-label', isPass ? 'Hide password' : 'Show password');
    };
  }

  document.querySelector('#auth-form').onsubmit = event => {
    event.preventDefault();
    const errBanner = document.querySelector('#auth-error-banner');
    if (errBanner) {
      errBanner.style.display = 'none';
      errBanner.textContent = '';
    }
    busy(event.submitter, async () => {
      try {
        const data = Object.fromEntries(new FormData(event.target));
        if (register) {
          data.acceptTerms = Boolean(document.querySelector('#auth-accept-terms')?.checked);
          if (!data.acceptTerms) {
            if (errBanner) {
              errBanner.textContent = 'Please accept the Terms & Conditions and Privacy Policy to register.';
              errBanner.style.display = 'block';
            }
            return;
          }
          const result = await api('/api/auth/register', { method: 'POST', body: data });
          notify(result.message);
          setHashQuiet('login');
          await route();
        } else {
          try {
            const user = await api('/api/auth/login', {
              method: 'POST',
              body: { email: data.email, password: data.password, code: data.code || undefined }
            });
            me = user;
            const target = me.mfaRequired ? 'security' : roleLanding(me.role);
            setHashQuiet(target);
            await route();
          } catch (err) {
            if (err.details?.mfaRequired) {
              if (err.details.hasPasskeys && !err.details.hasTotp) {
                const passkeyNotice = 'Passkey verification required. Click "Sign in with Passkey" below.';
                notify(passkeyNotice);
                if (errBanner) {
                  errBanner.textContent = passkeyNotice;
                  errBanner.style.display = 'block';
                }
                const passkeyBtn = document.querySelector('#passkey-login');
                if (passkeyBtn) {
                  passkeyBtn.scrollIntoView({ behavior: 'smooth' });
                  passkeyBtn.focus();
                  passkeyBtn.classList.add('primary');
                  passkeyBtn.classList.remove('secondary');
                }
                return;
              }
              const totpField = document.querySelector('#auth-totp-field');
              if (totpField) {
                totpField.hidden = false;
                const input = totpField.querySelector('input');
                input.required = true;
                input.focus();
                const mfaNotice = err.details.hasPasskeys ? 'Enter 6-digit code, or sign in with Passkey below.' : 'Enter the 6-digit code from your authenticator app to complete sign-in.';
                notify(mfaNotice);
                if (errBanner) {
                  errBanner.textContent = mfaNotice;
                  errBanner.style.display = 'block';
                }
                return;
              }
            }
            throw err;
          }
        }
      } catch (err) {
        if (errBanner) {
          errBanner.textContent = err.message || 'An error occurred during authentication.';
          errBanner.style.display = 'block';
        }
        throw err;
      }
    });
  };

  const passkeyBtn = document.querySelector('#passkey-login');
  if (passkeyBtn) {
    passkeyBtn.onclick = () => busy(passkeyBtn, async () => {
      const errBanner = document.querySelector('#auth-error-banner');
      if (errBanner) {
        errBanner.style.display = 'none';
        errBanner.textContent = '';
      }
      if (location.hostname === '127.0.0.1') {
        location.href = location.href.replace('//127.0.0.1', '//localhost');
        return;
      }
      const email = document.querySelector('[name=email]').value.trim();
      if (!window.SimpleWebAuthnBrowser) {
        await new Promise((resolve, reject) => {
          const s = document.createElement('script');
          s.src = '/simplewebauthn-browser.min.js';
          s.onload = () => resolve(window.SimpleWebAuthnBrowser);
          s.onerror = () => reject(new Error('Passkey module could not be loaded.'));
          document.head.appendChild(s);
        });
      }
      const browser = window.SimpleWebAuthnBrowser;
      if (!browser || !browser.browserSupportsWebAuthn()) {
        throw new Error('Passkeys/WebAuthn is not supported in this browser.');
      }
      try {
        const options = await api('/api/auth/webauthn/auth-options', { method: 'POST', body: { email: email || undefined } });
        const assertion = await browser.startAuthentication({ optionsJSON: options });
        const user = await api('/api/auth/webauthn/auth-verify', {
          method: 'POST',
          body: { response: assertion, challengeKey: options.challengeKey }
        });
        me = user;
        notify('Signed in with Passkey!');
        const target = me.mfaRequired ? 'security' : roleLanding(me.role);
        setHashQuiet(target);
        await route();
      } catch (err) {
        if (err.name === 'NotAllowedError' || err.name === 'AbortError') {
          notify('Passkey prompt cancelled.');
          return;
        }
        if (errBanner) {
          errBanner.textContent = err.message || 'Passkey verification failed.';
          errBanner.style.display = 'block';
        }
        throw err;
      }
    });
  }
}

let idlePreloaded = false;
const prefetchedTargets = new Map();
function prefetchView(rawTarget) {
  if (!me || !rawTarget) return;
  const target = String(rawTarget).split('/')[0];
  const lastAt = prefetchedTargets.get(target) || 0;
  if (Date.now() - lastAt < 10000) return;
  prefetchedTargets.set(target, Date.now());
  if (target === 'shop-finance') {
    import('./shop-finance.js').then(m => m.prefetchFinance(api, { admin: false })).catch(() => {});
  } else if (target === 'admin-finance') {
    import('./shop-finance.js').then(m => m.prefetchFinance(api, { admin: true })).catch(() => {});
  } else if (target === 'printers') {
    import('./printer-connect.js?v=2.8.0').then(m => m.prefetchPrinters(api, null, me?.id || '')).catch(() => {});
  } else if (target === 'account') {
    import('./workspaces.js').catch(() => {});
    swrLoad('account:mfa-status', () => api('/api/auth/mfa/status'), { maxAgeMs: 25000 }).catch(() => {});
  } else if (target === 'settings') {
    import('./dashboards.js?v=1.2.0').catch(() => {});
    if (!cachedQrData) api('/api/owner/qr').then(d => { cachedQrData = d; }).catch(() => {});
  } else if (target === 'registrations') {
    import('./platform.js').catch(() => {});
    swrLoad('admin:registrations', () => Promise.all([api('/api/v2/platform/registrations'), api('/api/v2/platform/outbox').catch(() => [])]), { maxAgeMs: 20000 }).catch(() => {});
  } else if (target === 'field-workers') {
    import('./admin-field-workers.js').catch(() => {});
    swrLoad('admin:field-workers:list', () => Promise.all([api('/api/admin/field-workers'), api('/api/admin/shops')]), { maxAgeMs: 20000 }).catch(() => {});
  } else if (target === 'field') {
    import('./field.js').catch(() => {});
    swrLoad('field:shops', () => api('/api/field/shops'), { maxAgeMs: 20000 }).catch(() => {});
  } else if (target === 'owner' || target === 'queue') {
    import('./dashboards.js?v=1.2.0').catch(() => {});
  }
}
function scheduleIdlePreload() {
  if (idlePreloaded || !me) return;
  idlePreloaded = true;
  const run = () => {
    if (!me) return;
    if (me.role === 'owner') {
      import('./dashboards.js?v=1.2.0').catch(() => {});
      import('./workspaces.js').catch(() => {});
      import('./shop-finance.js').catch(() => {});
      if (!cachedQrData) api('/api/owner/qr').then(d => { cachedQrData = d; }).catch(() => {});
    } else if (me.role === 'admin') {
      import('./dashboards.js?v=1.2.0').catch(() => {});
      import('./platform.js').catch(() => {});
      import('./admin-field-workers.js').catch(() => {});
      import('./shop-finance.js').catch(() => {});
    } else if (me.role === 'field_worker') {
      import('./field.js').catch(() => {});
      import('./printer-connect.js?v=2.8.0').catch(() => {});
    }
  };
  if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 1500 });
  else setTimeout(run, 400);
}

async function route(opts = {}) {
  if ((opts._depth || 0) >= 3) {
    me = null;
    clearBootSnapshots();
    auth(false);
    return;
  }
  const nav = beginNavigation();
  try {
    const path = location.pathname;
    const hash = location.hash.slice(1);
    let view = hash;
    if (!view) {
      if (path === '/workspace' || path === '/login') {
        if (me) {
          view = me.mfaRequired ? 'security' : roleLanding(me.role);
          setHashQuiet(view);
        } else {
          view = 'login';
        }
      } else if (['/privacy', '/terms', '/refund-policy', '/contact'].includes(path)) {
        view = path.slice(1);
      } else {
        view = 'print';
      }
    }
    const [viewName, viewArg] = view.split('/');
    if (['register-org', 'verify-email', 'application', 'invite', 'forgot-password', 'reset-password', 'edu', 'college-login'].includes(viewName)) {
      const platformPages = await import('./platform.js');
      if (nav.isStale()) return;
      return await platformPages.orgPage(viewName, viewArg, { api, mount, escape, notify, me, route, nav, setMe: user => { me = user; } });
    }
    if (view === 'workspace' || view === 'login' || view === 'admin-login') {
      if (me && !me.mfaRequired) {
        const target = roleLanding(me.role);
        if (['owner', 'admin', 'field', 'edu'].includes(target)) {
          startNotificationStream();
          return await redirectRoute(target, opts);
        }
      }
      auth(false);
      return;
    }
    if (view === 'register') {
      auth(true);
      return;
    }
    if (view === 'security') {
      if (!me) return await redirectRoute('login', opts);
      const { securityPage } = await import('./workspaces.js');
      if (nav.isStale()) return;
      return await securityPage({
        api,
        mount,
        escape,
        notify,
        onVerified: async user => {
          me = user;
          const target = roleLanding(user.role);
          await redirectRoute(target, opts);
        },
        onSignedOut: async () => {
          me = null;
          clearBootSnapshots();
          await redirectRoute('login', opts);
        }
      });
    }
    if (me?.mfaRequired) {
      if (!['print', 'how-it-works', 'for-shop-owners', 'support', 'login', 'register'].includes(view)) {
        return await redirectRoute('security', opts);
      }
    }
    if (view === 'account') {
      if (!me) return await redirectRoute('login', opts);
      const adminFlag = me.role === 'admin' ? true : me.role === 'field_worker' ? 'field' : false;
      workspacePending('account', adminFlag);
      const { accountPage } = await import('./workspaces.js');
      if (nav.isStale()) return;
      return await accountPage({
        api,
        workspace,
        notify,
        escape,
        nav,
        admin: adminFlag,
        onSignedOut: async () => { me = null; clearBootSnapshots(); await redirectRoute('login', opts); }
      });
    }
    if (['privacy', 'terms', 'refund-policy', 'contact'].includes(view)) {
      const { renderLegalPage } = await import('./legal.js');
      if (nav.isStale()) return;
      return renderLegalPage(view, { mount, escape });
    }
    if (view === 'print' || ['how-it-works', 'for-shop-owners', 'support', 'services-pricing'].includes(view)) {
      await customer();
      if (nav.isStale()) return;
      if (['how-it-works', 'for-shop-owners', 'support', 'services-pricing'].includes(view)) {
        setTimeout(() => {
          const el = document.getElementById(view);
          if (el) el.scrollIntoView({ behavior: 'smooth' });
        }, 80);
      }
    }
    else if (view === 'track') await tracking();
    else if (viewName === 'field' || viewName === 'field-shop') await field(viewName, viewArg, nav, opts);
    else if (['owner', 'queue', 'settings', 'transactions', 'payments', 'printers', 'shop-finance'].includes(view)) await owner(view, nav, opts);
    else if (['admin', 'shops', 'admin-printers', 'registrations', 'field-workers', 'audit', 'reports', 'settings-admin', 'admin-finance'].includes(view)) await admin(view, nav, opts);
    else auth(false);
    scheduleIdlePreload();
  } catch (error) {
    if (isAbortError(error) || nav.isStale()) return;
    setNavProgress(false);
    mount(`<main class="container"><section class="panel"><h1>We couldn’t open this page.</h1><p class="error">${escape(error.message)}</p><a href="#login">Sign in</a> · <a href="#print">Try your shop again</a></section></main>`);
  }
}
window.addEventListener('hashchange', async () => {
  if (suppressNextHashChange) {
    suppressNextHashChange = false;
    return;
  }
  stopUpdates();
  closeSidebarDrawer();
  await route();
});
async function bootApp() {
  const snap = readBootSnapshot('boot', 180000);
  let renderedFromSnap = false;
  const validSnap = snap?.health && (!snap.user || (snap.user.id && ['owner', 'admin', 'field_worker', 'customer'].includes(snap.user.role)));
  if (validSnap) {
    health = snap.health;
    me = snap.user ?? null;
    renderedFromSnap = true;
    await route();
  } else if (snap) {
    clearBootSnapshots();
  }
  const boot = await api('/api/boot').catch(() => null);
  if (boot?.health) {
    health = boot.health;
    const prevUserKey = JSON.stringify(me ?? null);
    me = boot.user ?? null;
    writeBootSnapshot('boot', boot);
    if (!renderedFromSnap || JSON.stringify(me ?? null) !== prevUserKey) {
      await route({ force: true });
    }
  } else if (!renderedFromSnap) {
    [health, me] = await Promise.all([api('/api/health'), api('/api/me')]);
    await route();
  }
  if (me?.mfaGraceEnds && !sessionStorage.getItem('mfa-reminded')) {
    sessionStorage.setItem('mfa-reminded', '1');
    notify(`Set up two-factor sign-in (Account > Security) before ${new Date(me.mfaGraceEnds).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}; it will be required after that date.`);
  }
  const registerSw = () => initServiceWorker();
  if ('requestIdleCallback' in window) requestIdleCallback(registerSw, { timeout: 2500 });
  else setTimeout(registerSw, 1200);
}
bootApp().catch(error => { app.textContent = `Unable to connect: ${error.message}`; });


