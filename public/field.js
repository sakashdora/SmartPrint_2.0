import { icon } from './ui.js';
import { downloadQrPoster } from './qr-poster.js';
import { renderPrinterConnectPage } from './printer-connect.js';
import { swrLoad, invalidatePrefix } from './cache.js';

let activeTab = 'setup';
let showNewShopModal = false;

function stepPill(step) {
  if (step.done) return `<span class="status-pill status-ready"><span class="status-dot"></span> ${step.label}</span>`;
  if (step.status === 'failed') return `<span class="status-pill status-failed">${step.label}: Failed</span>`;
  if (step.status === 'queued' || step.status === 'created') return `<span class="status-pill status-printing">${step.label}: In progress</span>`;
  return `<span class="status-pill status-payment">${step.label}</span>`;
}

function loadRazorpayScript() {
  if (window.Razorpay) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://checkout.razorpay.com/v1/checkout.js';
    s.onload = resolve;
    s.onerror = () => reject(new Error('Could not load Razorpay Checkout script. Check internet connection.'));
    document.head.appendChild(s);
  });
}

export async function fieldPage({ view, shopId, api, workspace, workspacePending, setNavProgress, escape, money, time, notify, busy, route, nav, opts = {} }) {
  const signal = nav?.signal;
  const shopApi = targetShopId => (path, reqOpts = {}) =>
    api(path, { ...reqOpts, signal: reqOpts.signal ?? signal, headers: { ...(reqOpts.headers || {}), 'X-Shop-Id': targetShopId } });

  if (!shopId || view === 'field') {
    const data = await swrLoad('field:shops', () => api('/api/field/shops', { signal }), { maxAgeMs: 20000, force: Boolean(opts?.force), signal });
    if (nav?.isStale?.()) return;
    const shops = data.shops || [];
    const total = shops.length;
    const readyCount = shops.filter(s => s.checklist.readyForApproval).length;
    const liveCount = shops.filter(s => s.status === 'active').length;
    const pendingCount = shops.filter(s => s.status === 'pending').length;

    const modalHtml = `
      <div class="pc-modal-backdrop" id="fw-new-shop-backdrop" ${showNewShopModal ? '' : 'hidden'}>
        <div class="pc-modal" role="dialog" aria-modal="true" aria-labelledby="fw-new-shop-title">
          <div class="pc-modal-head">
            <div>
              <span class="pc-eyebrow">FIELD ONBOARDING</span>
              <h2 id="fw-new-shop-title">Onboard New Print Shop</h2>
            </div>
            <button type="button" class="icon-button" id="fw-close-modal" aria-label="Close">${icon('cross')}</button>
          </div>
          <form id="fw-create-shop-form" class="pc-modal-body">
            <p class="muted small">Creates a new shop owner account and a pending shop. Complete printer, test print, and ₹1 Razorpay checks before submitting for Admin approval.</p>
            <label class="field">Shop Name<input name="shopName" required minlength="2" maxlength="100" placeholder="Campus Copy Center"></label>
            <label class="field">Shop Location<input name="location" required minlength="2" maxlength="200" placeholder="Main Gate, Block B"></label>
            <label class="field">Shop Owner Email<input name="ownerEmail" type="email" required maxlength="254" placeholder="owner@example.com"></label>
            <label class="field">Owner Temporary Password<input name="ownerPassword" type="password" required minlength="12" maxlength="128" placeholder="Minimum 12 characters"></label>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
              <label class="field">B&amp;W Price (₹ / side)<input name="bwRupees" type="number" step="0.5" min="0.5" max="100" value="2"></label>
              <label class="field">Colour Price (₹ / side)<input name="colorRupees" type="number" step="0.5" min="0.5" max="100" value="10"></label>
            </div>
            <label class="field">Field Notes (optional)<input name="notes" maxlength="300" placeholder="Contact person, printer model, UPI status…"></label>
            <div id="fw-create-error" class="inline-error" style="display:none" role="alert"></div>
            <div class="pc-modal-actions">
              <button type="button" class="secondary small" id="fw-cancel-modal">Cancel</button>
              <button type="submit" class="primary small">Create Shop &amp; Start Setup →</button>
            </div>
          </form>
        </div>
      </div>
    `;

    workspace(`
      <div class="workhead">
        <div>
          <h1>Field Operations</h1>
          <p class="muted">Onboard new print shops, set up connectors &amp; printers, verify test prints, and complete ₹1 Razorpay checks.</p>
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;">
          <button type="button" class="secondary" id="fw-refresh">${icon('refresh')} Refresh</button>
          <button type="button" class="primary" id="fw-open-new-shop">+ Onboard New Shop</button>
        </div>
      </div>

      <div class="overview-metrics-grid">
        <div class="metric-card">
          <div class="metric-card-icon-wrap icon-blue">${icon('shop')}</div>
          <span class="metric-card-label">Assigned shops</span>
          <strong class="metric-card-value">${total}</strong>
          <span class="metric-card-sub">${pendingCount} pending · ${liveCount} live</span>
        </div>
        <div class="metric-card">
          <div class="metric-card-icon-wrap icon-green">${icon('check')}</div>
          <span class="metric-card-label">Ready for approval</span>
          <strong class="metric-card-value">${readyCount}</strong>
          <span class="metric-card-sub">All 6 setup steps passed</span>
        </div>
        <div class="metric-card">
          <div class="metric-card-icon-wrap icon-amber">${icon('printer')}</div>
          <span class="metric-card-label">Test prints passed</span>
          <strong class="metric-card-value">${shops.filter(s => s.checklist.testPrintStatus === 'passed').length} / ${total}</strong>
          <span class="metric-card-sub">Verified physical output</span>
        </div>
        <div class="metric-card">
          <div class="metric-card-icon-wrap icon-purple">${icon('wallet')}</div>
          <span class="metric-card-label">Razorpay tested</span>
          <strong class="metric-card-value">${shops.filter(s => s.checklist.razorpayTestStatus === 'passed').length} / ${total}</strong>
          <span class="metric-card-sub">Mode: ${escape((data.paymentMode || 'disabled').toUpperCase())}</span>
        </div>
      </div>

      <section class="panel">
        <div class="panel-heading">
          <div>
            <h2>Your Shops (${total})</h2>
            <p class="muted small">Open any shop to pair its Windows connector, run diagnostic test prints, and run the ₹1 Razorpay test.</p>
          </div>
          <div class="search-input-wrapper">
            ${icon('search')}
            <input type="search" id="fw-shop-search" placeholder="Search shops or location…">
          </div>
        </div>
        ${shops.length ? `
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Shop</th>
                  <th>Status</th>
                  <th>Setup Progress</th>
                  <th>Checklist</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                ${shops.map(s => `
                  <tr class="fw-shop-row">
                    <td>
                      <strong>${escape(s.name)}</strong><br>
                      <small class="muted">${escape(s.location)} · ${escape(s.ownerEmail)}</small>
                    </td>
                    <td>
                      ${s.status === 'active'
                        ? '<span class="status-pill status-ready"><span class="status-dot"></span> Active</span>'
                        : s.status === 'suspended'
                        ? '<span class="status-pill status-failed">Suspended</span>'
                        : `<span class="status-pill status-review">${s.checklist.submittedAt ? 'Submitted' : 'Pending'}</span>`}
                    </td>
                    <td>
                      <strong>${s.checklist.completedSteps} / ${s.checklist.totalSteps}</strong>
                      <small class="muted">(${s.checklist.percent}%)</small>
                      <div style="width:120px;height:6px;background:#e2e8f0;border-radius:99px;overflow:hidden;margin-top:4px;">
                        <div style="width:${s.checklist.percent}%;height:100%;background:${s.checklist.percent === 100 ? '#16a34a' : '#2563eb'};"></div>
                      </div>
                    </td>
                    <td>
                      <div style="display:flex;gap:4px;flex-wrap:wrap;">
                        ${s.checklist.steps.map(st => stepPill(st)).join('')}
                      </div>
                    </td>
                    <td style="text-align:right;">
                      <a href="#field-shop/${escape(s.id)}" class="primary small">Manage Setup →</a>
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        ` : `<div class="empty"><strong>No shops assigned yet.</strong><span class="muted">Click "+ Onboard New Shop" to add your first customer shop.</span></div>`}
      </section>
      ${modalHtml}
    `, 'field', 'field');

    const setModalOpen = open => {
      showNewShopModal = open;
      const bd = document.querySelector('#fw-new-shop-backdrop');
      if (bd) bd.hidden = !open;
    };
    document.querySelector('#fw-refresh')?.addEventListener('click', () => { invalidatePrefix('field:'); route({ force: true }); });
    document.querySelector('#fw-open-new-shop')?.addEventListener('click', () => setModalOpen(true));
    document.querySelector('#fw-close-modal')?.addEventListener('click', () => setModalOpen(false));
    document.querySelector('#fw-cancel-modal')?.addEventListener('click', () => setModalOpen(false));
    document.querySelector('#fw-new-shop-backdrop')?.addEventListener('click', e => {
      if (e.target.id === 'fw-new-shop-backdrop') setModalOpen(false);
    });
    document.querySelector('#fw-shop-search')?.addEventListener('input', e => {
      const q = e.target.value.toLowerCase().trim();
      document.querySelectorAll('.fw-shop-row').forEach(row => {
        row.style.display = !q || row.textContent.toLowerCase().includes(q) ? '' : 'none';
      });
    });

    const createForm = document.querySelector('#fw-create-shop-form');
    if (createForm) {
      createForm.onsubmit = async e => {
        e.preventDefault();
        const errBox = document.querySelector('#fw-create-error');
        errBox.style.display = 'none';
        const fd = new FormData(createForm);
        const btn = createForm.querySelector('button[type=submit]');
        btn.disabled = true;
        try {
          const created = await api('/api/field/shops', {
            method: 'POST',
            body: {
              shopName: fd.get('shopName'),
              location: fd.get('location'),
              ownerEmail: fd.get('ownerEmail'),
              ownerPassword: fd.get('ownerPassword'),
              bw: Math.round(Number(fd.get('bwRupees') || 2) * 100),
              color: Math.round(Number(fd.get('colorRupees') || 10) * 100),
              notes: fd.get('notes') || ''
            }
          });
          showNewShopModal = false;
          notify(`Shop "${created.name}" onboarded! Proceed with printer & Razorpay setup.`);
          invalidatePrefix('field:');
          location.hash = `field-shop/${created.id}`;
          await route();
        } catch (err) {
          errBox.textContent = err.message;
          errBox.style.display = 'block';
          btn.disabled = false;
        }
      };
    }
    return;
  }

  // ---- Single-Shop Setup & Maintenance Console (#field-shop/<shopId>) --------------------------
  const [detail, readiness] = await swrLoad(
    `field:shop:${shopId}`,
    () => Promise.all([
      api(`/api/field/shops/${encodeURIComponent(shopId)}`, { signal }),
      api(`/api/field/shops/${encodeURIComponent(shopId)}/razorpay-readiness`, { signal })
    ]),
    { maxAgeMs: 20000, force: Boolean(opts?.force), signal }
  );
  if (nav?.isStale?.()) return;
  const { shop, checklist, devices, orders, activity } = detail;
  const scopedApi = shopApi(shop.id);

  function buildTabContent(tabName) {
    if (tabName === 'printers') {
      return `<section class="panel"><div id="fw-printers-host"><p class="muted">Loading printer connect console…</p></div></section>`;
    }
    if (tabName === 'activity') {
      return `
      <div class="fw-setup-grid">
        <section class="panel">
          <div class="panel-heading"><h2>Recent Shop Orders (${orders.length})</h2></div>
          ${orders.length ? `<div class="table-wrap"><table><thead><tr><th>Order</th><th>File</th><th>Amount</th><th>Status</th></tr></thead><tbody>
            ${orders.map(o => `<tr>
              <td><strong>#${escape(o.id.slice(0, 8).toUpperCase())}</strong><br><small class="muted">${time(o.created)}</small></td>
              <td>${escape(o.file_name || 'document.pdf')}</td>
              <td>${money(o.amount)} <small class="muted">(${escape(o.method)})</small></td>
              <td>${escape(o.status)} / ${escape(o.payment)}</td>
            </tr>`).join('')}
          </tbody></table></div>` : '<p class="muted">No orders yet for this shop.</p>'}
        </section>
        <section class="panel">
          <div class="panel-heading"><h2>Onboarding &amp; Maintenance Activity</h2></div>
          ${activity.length ? `<div class="recent-activity-feed">${activity.map(a => `
            <div class="activity-feed-row">
              <div class="activity-text-col">
                <strong>${escape(a.action.replaceAll('.', ' '))}</strong>
                <small class="muted">${escape(a.detail || a.step_key)}</small>
              </div>
              <div class="activity-time-col">${time(a.created)}</div>
            </div>
          `).join('')}</div>` : '<p class="muted">No activity recorded yet.</p>'}
        </section>
      </div>
    `;
    }
    return `
      <div class="fw-setup-grid">
        <section class="panel">
          <div class="panel-heading"><h2>1. Pricing &amp; Counter QR</h2></div>
          <form id="fw-prices-form" style="display:flex;flex-direction:column;gap:12px;">
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
              <label class="field">B&amp;W (₹ / side)<input name="bw" type="number" step="0.5" min="0.5" max="100" value="${(shop.bw / 100).toFixed(2)}" required></label>
              <label class="field">Colour (₹ / side)<input name="color" type="number" step="0.5" min="0.5" max="100" value="${(shop.color / 100).toFixed(2)}" required></label>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button type="submit" class="primary small">Save Prices</button>
              <button type="button" class="secondary small" id="fw-download-qr">Download QR Poster</button>
              <button type="button" class="secondary small" id="fw-copy-qr-link">Copy Shop Link</button>
              <button type="button" class="secondary small" id="fw-confirm-basics">Mark Prices &amp; QR Checked</button>
            </div>
          </form>
        </section>

        <section class="panel">
          <div class="panel-heading"><h2>2. Diagnostic Test Print Verification</h2></div>
          <p class="muted small">Queue a diagnostic test page from the <strong>Printers &amp; Test Print</strong> tab, verify physical output on paper, and confirm the result here.</p>
          <p><strong>Current status:</strong> ${escape(checklist.testPrintStatus.toUpperCase())}</p>
          ${devices.length ? `
            <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;">
              <button type="button" class="secondary small" id="fw-quick-test-print">${icon('printer')} Send Diagnostic Test Print</button>
              <button type="button" class="primary small" id="fw-mark-test-passed">${icon('check')} Confirm Output Passed</button>
              <button type="button" class="secondary small" id="fw-mark-test-failed">Mark Failed</button>
            </div>
          ` : '<p class="notice-inline">Connect at least one printer in the Printers &amp; Test Print tab first.</p>'}
        </section>

        <section class="panel">
          <div class="panel-heading"><h2>3. Razorpay ₹1 Checkout &amp; Payout Readiness</h2></div>
          <div style="display:flex;flex-direction:column;gap:8px;font-size:13px;">
            <div><strong>Gateway mode:</strong> ${escape((readiness.mode || 'disabled').toUpperCase())} ${readiness.route ? '(Razorpay Route)' : '(Single Merchant)'}</div>
            <div><strong>Payout destination:</strong> ${readiness.payoutConfigured ? `Configured (${escape(readiness.payoutSummary || readiness.payoutMethod || 'Active')})` : 'Not configured yet (shop owner sets this in Online Payments)'}</div>
            <div><strong>₹1 Test status:</strong> ${escape((readiness.testStatus || 'pending').toUpperCase())} ${readiness.paymentId ? `(${escape(readiness.paymentId)})` : ''}</div>
          </div>
          ${readiness.mode === 'live' ? '<p class="notice-inline" style="margin-top:10px;">Warning: Server is in Razorpay LIVE mode. Running the test charges ₹1 real money.</p>' : ''}
          ${!readiness.paymentsEnabled ? '<p class="notice-inline" style="margin-top:10px;">Razorpay keys are not configured on the server. Configure RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET first.</p>' : ''}
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px;">
            <button type="button" class="primary small" id="fw-run-razorpay-test" ${readiness.paymentsEnabled ? '' : 'disabled'}>Run ₹1 Razorpay Test</button>
            <button type="button" class="secondary small" id="fw-check-payout-ready">Record Payout Readiness</button>
          </div>
          <p id="fw-rzp-status" class="muted small" style="margin-top:8px;"></p>
        </section>

        <section class="panel">
          <div class="panel-heading"><h2>4. Submit for Admin Approval</h2></div>
          <p class="muted small">Completed <strong>${checklist.completedSteps} of ${checklist.totalSteps}</strong> setup steps (${checklist.percent}%). ${shop.status === 'active' ? 'This shop is already active and accepting customer orders.' : 'Once ready, submit this shop so the Platform Admin can review progress and activate it.'}</p>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px;">
            ${shop.status === 'pending' ? `<button type="button" class="primary" id="fw-submit-approval">${checklist.submittedAt ? 'Re-submit Progress to Admin' : 'Submit Shop for Admin Approval →'}</button>` : '<span class="status-pill status-ready"><span class="status-dot"></span> Approved &amp; Live</span>'}
          </div>
        </section>
      </div>
    `;
  }

  workspace(`
    <div class="workhead">
      <div>
        <a href="#field" class="back-link">← All assigned shops</a>
        <h1>${escape(shop.name)}</h1>
        <p class="muted">${escape(shop.location)} · Owner: ${escape(shop.ownerEmail)} · Status: <strong>${escape(shop.status.toUpperCase())}</strong></p>
      </div>
      <div style="display:flex;gap:8px;align-items:center;">
        <button type="button" class="secondary" id="fw-shop-refresh">${icon('refresh')} Refresh</button>
      </div>
    </div>

    <section class="panel" style="margin-bottom:16px;">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:10px;">
        <strong>Onboarding Progress: ${checklist.completedSteps}/${checklist.totalSteps} (${checklist.percent}%)</strong>
        ${checklist.submittedAt ? `<small class="muted">Submitted for review ${time(checklist.submittedAt)}</small>` : ''}
      </div>
      <div class="live-stepper">
        ${checklist.steps.map((s, idx) => `
          <div class="stepper-node ${s.done ? 'is-complete' : ''}">
            <div class="stepper-circle">${s.done ? '✓' : idx + 1}</div>
            <span class="stepper-label">${escape(s.label)}</span>
          </div>
        `).join('')}
      </div>
    </section>

    <div class="filter-tabs-pills" style="margin-bottom:16px;">
      <button type="button" class="tab-pill ${activeTab === 'setup' ? 'is-selected' : ''}" data-fw-tab="setup">Setup &amp; Razorpay Test</button>
      <button type="button" class="tab-pill ${activeTab === 'printers' ? 'is-selected' : ''}" data-fw-tab="printers">Printers &amp; Test Print (${devices.filter(d => d.active).length})</button>
      <button type="button" class="tab-pill ${activeTab === 'activity' ? 'is-selected' : ''}" data-fw-tab="activity">Orders &amp; Activity</button>
    </div>

    <div id="fw-tab-host">${buildTabContent(activeTab)}</div>
  `, 'field', 'field');

  async function renderTab(nextTab) {
    activeTab = nextTab;
    document.querySelectorAll('[data-fw-tab]').forEach(b => {
      b.classList.toggle('is-selected', b.dataset.fwTab === activeTab);
    });
    const hostWrap = document.querySelector('#fw-tab-host');
    if (hostWrap) hostWrap.innerHTML = buildTabContent(activeTab);

    if (activeTab === 'printers') {
      const host = document.querySelector('#fw-printers-host');
      if (host) {
        await renderPrinterConnectPage({
          api: scopedApi,
          workspace,
          escape,
          notify,
          shopId: shop.id,
          container: host,
          nav,
          onStateChange: () => route({ force: true })
        });
      }
      return;
    }

    document.querySelector('#fw-prices-form')?.addEventListener('submit', e => {
      e.preventDefault();
      busy(e.submitter, async () => {
        const fd = new FormData(e.target);
        await scopedApi('/api/owner/prices', {
          method: 'PUT',
          body: { bw: Math.round(Number(fd.get('bw')) * 100), color: Math.round(Number(fd.get('color')) * 100) }
        });
        notify('Shop prices updated.');
        await route({ force: true });
      });
    });

    document.querySelector('#fw-confirm-basics')?.addEventListener('click', e => busy(e.currentTarget, async () => {
      await api(`/api/field/shops/${encodeURIComponent(shop.id)}/confirm-basics`, { method: 'POST' });
      notify('Pricing & QR setup verified.');
      await route({ force: true });
    }));

    document.querySelector('#fw-download-qr')?.addEventListener('click', e => busy(e.currentTarget, async () => {
      const qr = await scopedApi('/api/owner/qr');
      await downloadQrPoster(shop, qr);
      await api(`/api/field/shops/${encodeURIComponent(shop.id)}/confirm-basics`, { method: 'POST' }).catch(() => {});
      notify('Counter QR poster downloaded.');
      await route({ force: true });
    }));

    document.querySelector('#fw-copy-qr-link')?.addEventListener('click', async () => {
      const url = `${location.origin}/?shop=${encodeURIComponent(shop.slug)}`;
      await navigator.clipboard?.writeText(url).catch(() => {});
      notify(`Shop link copied: ${url}`);
    });

    document.querySelector('#fw-quick-test-print')?.addEventListener('click', e => busy(e.currentTarget, async () => {
      const activeDev = devices.find(d => d.active);
      if (!activeDev) throw new Error('Connect a printer first.');
      const res = await scopedApi(`/api/owner/devices/${encodeURIComponent(activeDev.id)}/test-print`, { method: 'POST' });
      notify(res.message || 'Diagnostic test print queued.');
      await route({ force: true });
    }));

    document.querySelector('#fw-mark-test-passed')?.addEventListener('click', e => busy(e.currentTarget, async () => {
      await api(`/api/field/shops/${encodeURIComponent(shop.id)}/test-print/verify`, { method: 'POST', body: { passed: true } });
      notify('Diagnostic test print marked as PASSED.');
      await route({ force: true });
    }));

    document.querySelector('#fw-mark-test-failed')?.addEventListener('click', e => busy(e.currentTarget, async () => {
      const notes = prompt('Optional failure note (paper jam, driver issue, etc.):') || 'Failed output check';
      await api(`/api/field/shops/${encodeURIComponent(shop.id)}/test-print/verify`, { method: 'POST', body: { passed: false, notes } });
      notify('Diagnostic test print marked as FAILED.');
      await route({ force: true });
    }));

    document.querySelector('#fw-check-payout-ready')?.addEventListener('click', e => busy(e.currentTarget, async () => {
      await api(`/api/field/shops/${encodeURIComponent(shop.id)}/payout-check`, { method: 'POST', body: { ready: readiness.payoutConfigured } });
      notify(readiness.payoutConfigured ? 'Payout readiness verified.' : 'Recorded payout check (not configured yet).');
      await route({ force: true });
    }));

    document.querySelector('#fw-run-razorpay-test')?.addEventListener('click', e => busy(e.currentTarget, async () => {
      const confirmLiveCharge = readiness.mode === 'live'
        ? confirm('Server is in Razorpay LIVE mode. Running this test will charge ₹1 real money. Continue?')
        : false;
      if (readiness.mode === 'live' && !confirmLiveCharge) return;

      const statusEl = document.querySelector('#fw-rzp-status');
      statusEl.textContent = 'Creating ₹1 Razorpay test order…';
      const orderData = await api(`/api/field/shops/${encodeURIComponent(shop.id)}/razorpay-test`, {
        method: 'POST',
        body: { confirmLiveCharge }
      });
      await loadRazorpayScript();
      statusEl.textContent = `Opening Razorpay Checkout (${orderData.mode.toUpperCase()})…`;

      const rzp = new window.Razorpay({
        key: orderData.key,
        amount: orderData.amount,
        currency: orderData.currency || 'INR',
        name: `SmartPrint · ${shop.name}`,
        description: 'Field Setup ₹1 Verification',
        order_id: orderData.order_id,
        handler: async response => {
          statusEl.textContent = 'Verifying payment signature with Razorpay…';
          try {
            const verified = await api(`/api/field/shops/${encodeURIComponent(shop.id)}/razorpay-test/verify`, {
              method: 'POST',
              body: {
                internalOrderId: orderData.internalOrderId,
                razorpay_payment_id: response.razorpay_payment_id,
                razorpay_order_id: response.razorpay_order_id,
                razorpay_signature: response.razorpay_signature
              }
            });
            if (verified.verified) {
              notify(`₹1 Razorpay test verified (${verified.paymentId})!`);
              await route({ force: true });
            } else {
              statusEl.textContent = 'Payment authorized; awaiting capture confirmation.';
            }
          } catch (err) {
            statusEl.textContent = err.message;
            notify(err.message);
          }
        },
        modal: {
          ondismiss: () => {
            statusEl.textContent = 'Razorpay Checkout closed before completion.';
          }
        }
      });
      rzp.open();
    }));

    document.querySelector('#fw-submit-approval')?.addEventListener('click', e => busy(e.currentTarget, async () => {
      const note = prompt('Optional setup note for Admin (leave blank if none):') || '';
      await api(`/api/field/shops/${encodeURIComponent(shop.id)}/submit`, { method: 'POST', body: { note } });
      notify('Shop submitted for Admin approval!');
      await route({ force: true });
    }));
  }

  document.querySelector('#fw-shop-refresh')?.addEventListener('click', () => route({ force: true }));
  document.querySelectorAll('[data-fw-tab]').forEach(btn => {
    btn.onclick = () => { if (btn.dataset.fwTab !== activeTab) void renderTab(btn.dataset.fwTab); };
  });
  await renderTab(activeTab);
}
