import { icon } from './ui.js';
import { swrLoad, invalidatePrefix } from './cache.js';

let selectedWorkerId = null;
let showCreateModal = false;

export async function adminFieldWorkersView({ api, escape, time, notify, busy, refresh, signal, isStale, forceRefresh = false }) {
  const [workers, shops] = await swrLoad(
    'admin:field-workers:list',
    () => Promise.all([api('/api/admin/field-workers', { signal }), api('/api/admin/shops', { signal })]),
    { maxAgeMs: 20000, force: forceRefresh, signal }
  );
  if (isStale?.()) return { html: '', bind: () => {} };

  if (selectedWorkerId && !workers.some(w => w.id === selectedWorkerId)) {
    selectedWorkerId = null;
  }
  if (!selectedWorkerId && workers.length) {
    selectedWorkerId = workers[0].id;
  }

  const detail = selectedWorkerId
    ? await swrLoad(
      `admin:field-workers:detail:${selectedWorkerId}`,
      () => api(`/api/admin/field-workers/${encodeURIComponent(selectedWorkerId)}`, { signal }),
      { maxAgeMs: 20000, force: forceRefresh, signal }
    ).catch(() => null)
    : null;
  if (isStale?.()) return { html: '', bind: () => {} };

  const totalWorkers = workers.length;
  const activeWorkers = workers.filter(w => w.status === 'active').length;
  const totalAssigned = workers.reduce((a, w) => a + w.metrics.assignedShops, 0);
  const totalReady = workers.reduce((a, w) => a + w.metrics.readyForApproval, 0);
  const totalTestPrints = workers.reduce((a, w) => a + w.metrics.testPrintsPassed, 0);
  const totalRzpPassed = workers.reduce((a, w) => a + w.metrics.razorpayTestsPassed, 0);

  const modalHtml = `
    <div class="pc-modal-backdrop" id="afw-modal-backdrop" ${showCreateModal ? '' : 'hidden'}>
      <div class="pc-modal" role="dialog" aria-modal="true" aria-labelledby="afw-modal-title">
        <div class="pc-modal-head">
          <div>
            <span class="pc-eyebrow">FIELD TEAM</span>
            <h2 id="afw-modal-title">Add Field Worker</h2>
          </div>
          <button type="button" class="icon-button" id="afw-close-modal" aria-label="Close">${icon('cross')}</button>
        </div>
        <form id="afw-create-form" class="pc-modal-body">
          <label class="field">Full Name<input name="fullName" required minlength="2" maxlength="100" placeholder="Rohan Sharma"></label>
          <label class="field">Email<input name="email" type="email" required maxlength="254" placeholder="rohan@smartprint.in"></label>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
            <label class="field">Phone<input name="phone" type="tel" maxlength="30" placeholder="+91 98765 43210"></label>
            <label class="field">Region / Zone<input name="region" maxlength="100" placeholder="North Campus"></label>
          </div>
          <label class="field">Initial Password<input name="password" type="password" required minlength="12" maxlength="128" placeholder="Minimum 12 characters"></label>
          <div id="afw-create-error" class="inline-error" style="display:none" role="alert"></div>
          <div class="pc-modal-actions">
            <button type="button" class="secondary small" id="afw-cancel-modal">Cancel</button>
            <button type="submit" class="primary small">Create Field Worker</button>
          </div>
        </form>
      </div>
    </div>
  `;

  function buildDetailMarkup(detailData) {
    if (!detailData) {
      return '<div class="empty"><strong>Select a field worker</strong><span class="muted">Choose a worker from the roster to view their shop progress and activity timeline.</span></div>';
    }
    return `
      <div class="admin-panel-head">
        <div>
          <h2 class="admin-panel-title">${escape(detailData.worker.fullName)} — Progress</h2>
          <p class="admin-panel-sub">${escape(detailData.worker.email)}${detailData.worker.phone ? ` · ${escape(detailData.worker.phone)}` : ''}${detailData.worker.region ? ` · ${escape(detailData.worker.region)}` : ''}</p>
        </div>
      </div>

      <h3 style="font-size:14px;margin:0 0 10px;">Assigned Shops &amp; Setup Matrix (${detailData.shops.length})</h3>
      ${detailData.shops.length ? `
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Shop</th>
                <th>Progress</th>
                <th>Test Print</th>
                <th>Razorpay</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              ${detailData.shops.map(s => `
                <tr>
                  <td>
                    <strong>${escape(s.name)}</strong><br>
                    <small class="muted">${escape(s.location)}</small><br>
                    <span class="status-pill ${s.status === 'active' ? 'status-ready' : 'status-review'}">${escape(s.status)}</span>
                  </td>
                  <td>
                    <strong>${s.checklist.completedSteps}/${s.checklist.totalSteps} (${s.checklist.percent}%)</strong><br>
                    <small class="muted">Conn: ${s.checklist.connectorOnline ? 'Online' : (s.checklist.connectorCount ? 'Paired' : 'No')} · Printers: ${s.checklist.printerCount}</small>
                  </td>
                  <td>
                    <span class="status-pill ${s.checklist.testPrintStatus === 'passed' ? 'status-ready' : s.checklist.testPrintStatus === 'failed' ? 'status-failed' : 'status-payment'}">
                      ${escape(s.checklist.testPrintStatus)}
                    </span>
                  </td>
                  <td>
                    <span class="status-pill ${s.checklist.razorpayTestStatus === 'passed' ? 'status-ready' : 'status-payment'}">
                      ${escape(s.checklist.razorpayTestStatus)}
                    </span>
                    ${s.checklist.razorpayPaymentId ? `<br><small class="muted">${escape(s.checklist.razorpayPaymentId)}</small>` : ''}
                  </td>
                  <td>
                    ${s.status === 'pending' ? `
                      <button type="button" class="btn-approve-sm" data-afw-approve-shop="${escape(s.id)}">
                        ${icon('check')} Approve &amp; Activate
                      </button>
                    ` : '<span class="muted small">Live</span>'}
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      ` : '<p class="muted">No shops assigned to this worker yet.</p>'}

      <h3 style="font-size:14px;margin:18px 0 8px;">Recent Field Activity (${detailData.activity.length})</h3>
      ${detailData.activity.length ? `
        <div class="recent-activity-feed" style="max-height:300px;overflow-y:auto;">
          ${detailData.activity.slice(0, 25).map(a => `
            <div class="activity-feed-row">
              <div class="activity-text-col">
                <strong>${escape(a.action.replaceAll('.', ' '))}</strong>${a.shop_name ? ` — <small>${escape(a.shop_name)}</small>` : ''}
                ${a.detail ? `<br><small class="muted">${escape(a.detail)}</small>` : ''}
              </div>
              <div class="activity-time-col">${time(a.created)}</div>
            </div>
          `).join('')}
        </div>
      ` : '<p class="muted">No activity logged yet.</p>'}
    `;
  }

  const html = `
    <div class="admin-header-wrapper">
      <div class="admin-header-left">
        <span class="admin-greeting">Field Team Operations</span>
        <h1 class="admin-page-title">Field Workers &amp; Setup Progress</h1>
        <p class="admin-page-sub">Manage field staff, assign shops, and track onboarding milestones (connector, printer, test print, ₹1 Razorpay test).</p>
      </div>
      <div class="admin-header-actions" style="display:flex;gap:10px;flex-wrap:wrap;">
        <button type="button" class="secondary btn-refresh-pill" id="admin-refresh">${icon('refresh')} <span>Refresh</span></button>
        <button type="button" class="primary" id="afw-open-create">+ Add Field Worker</button>
      </div>
    </div>

    <div class="overview-metrics-grid admin-metrics-grid">
      <div class="metric-card admin-kpi-card">
        <div class="admin-kpi-top">
          <div class="metric-card-icon-wrap icon-blue">${icon('users')}</div>
          <span class="trend-badge trend-blue">${activeWorkers} active</span>
        </div>
        <span class="metric-card-label">Field workers</span>
        <strong class="metric-card-value">${totalWorkers}</strong>
        <span class="metric-card-sub">${totalAssigned} assigned shops</span>
      </div>
      <div class="metric-card admin-kpi-card">
        <div class="admin-kpi-top">
          <div class="metric-card-icon-wrap icon-amber">${icon('check')}</div>
          <span class="trend-badge ${totalReady ? 'trend-amber' : 'trend-neutral'}">${totalReady} ready</span>
        </div>
        <span class="metric-card-label">Ready for approval</span>
        <strong class="metric-card-value">${totalReady}</strong>
        <span class="metric-card-sub">6/6 setup steps completed</span>
      </div>
      <div class="metric-card admin-kpi-card">
        <div class="admin-kpi-top">
          <div class="metric-card-icon-wrap icon-green">${icon('printer')}</div>
          <span class="trend-badge trend-green">Verified</span>
        </div>
        <span class="metric-card-label">Test prints passed</span>
        <strong class="metric-card-value">${totalTestPrints}</strong>
        <span class="metric-card-sub">Diagnostic pages verified</span>
      </div>
      <div class="metric-card admin-kpi-card">
        <div class="admin-kpi-top">
          <div class="metric-card-icon-wrap icon-purple">${icon('wallet')}</div>
          <span class="trend-badge trend-purple">₹1 Checkout</span>
        </div>
        <span class="metric-card-label">Razorpay tests passed</span>
        <strong class="metric-card-value">${totalRzpPassed}</strong>
        <span class="metric-card-sub">End-to-end payment verified</span>
      </div>
    </div>

    <div class="afw-split-grid">
      <section class="panel admin-panel-card">
        <div class="admin-panel-head">
          <div>
            <h2 class="admin-panel-title">Field Worker Roster (${workers.length})</h2>
            <p class="admin-panel-sub">Select a worker to inspect shop-by-shop progress.</p>
          </div>
        </div>
        ${workers.length ? `
          <div class="table-wrap">
            <table class="premium-admin-table">
              <thead>
                <tr>
                  <th>Worker</th>
                  <th>Shops</th>
                  <th>Avg Progress</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                ${workers.map(w => `
                  <tr class="${w.id === selectedWorkerId ? 'is-selected' : ''}" style="${w.id === selectedWorkerId ? 'background:#eff6ff;' : ''}">
                    <td>
                      <button type="button" class="link-btn" data-afw-select="${escape(w.id)}" style="background:none;border:none;padding:0;text-align:left;cursor:pointer;font-weight:600;color:inherit;">
                        ${escape(w.fullName)}
                      </button><br>
                      <small class="muted">${escape(w.email)}${w.region ? ` · ${escape(w.region)}` : ''}</small><br>
                      <span class="status-pill ${w.status === 'active' ? 'status-ready' : 'status-failed'}">${escape(w.status)}</span>
                    </td>
                    <td>
                      <strong>${w.metrics.assignedShops}</strong><br>
                      <small class="muted">${w.metrics.activeShops} live · ${w.metrics.pendingShops} pending</small>
                    </td>
                    <td>
                      <strong>${w.metrics.avgCompletionPct}%</strong>
                      <div style="width:90px;height:6px;background:#e2e8f0;border-radius:99px;overflow:hidden;margin-top:4px;">
                        <div style="width:${w.metrics.avgCompletionPct}%;height:100%;background:${w.metrics.avgCompletionPct === 100 ? '#16a34a' : '#2563eb'};"></div>
                      </div>
                      <small class="muted">TP: ${w.metrics.testPrintsPassed} · RZP: ${w.metrics.razorpayTestsPassed}</small>
                    </td>
                    <td>
                      <button type="button" class="secondary small" data-afw-toggle="${escape(w.id)}" data-next="${w.status === 'active' ? 'suspended' : 'active'}">
                        ${w.status === 'active' ? 'Suspend' : 'Activate'}
                      </button>
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        ` : '<div class="empty"><strong>No field workers yet.</strong><span class="muted">Click "+ Add Field Worker" to create your first field staff account.</span></div>'}

        <hr style="margin:18px 0;border:none;border-top:1px solid var(--border,#e2e8f0);">
        <h3 style="margin:0 0 8px;font-size:15px;">Assign / Reassign Shop to Field Worker</h3>
        <form id="afw-assign-form" style="display:flex;gap:8px;flex-wrap:wrap;align-items:end;">
          <label class="field" style="flex:1;min-width:160px;">Shop
            <select name="shopId" required>
              <option value="">Select shop…</option>
              ${shops.map(s => `<option value="${escape(s.id)}">${escape(s.name)} (${escape(s.status)})</option>`).join('')}
            </select>
          </label>
          <label class="field" style="flex:1;min-width:160px;">Field Worker
            <select name="workerId">
              <option value="">— Unassign —</option>
              ${workers.filter(w => w.status === 'active').map(w => `<option value="${escape(w.id)}" ${w.id === selectedWorkerId ? 'selected' : ''}>${escape(w.fullName)}</option>`).join('')}
            </select>
          </label>
          <button type="submit" class="primary small">Assign</button>
        </form>
      </section>

      <section class="panel admin-panel-card" id="afw-detail-panel">
        ${buildDetailMarkup(detail)}
      </section>
    </div>
    ${modalHtml}
  `;

  const bindDetailApprove = () => {
    document.querySelectorAll('[data-afw-approve-shop]').forEach(btn => {
      btn.onclick = () => busy(btn, async () => {
        await api(`/api/admin/shops/${encodeURIComponent(btn.dataset.afwApproveShop)}/status`, {
          method: 'POST',
          body: { status: 'active' }
        });
        notify('Shop approved and activated for customer orders!');
        invalidatePrefix('admin:field-workers:');
        await refresh();
      });
    });
  };

  let detailAbort = null;
  const bind = () => {
    const setModalOpen = open => {
      showCreateModal = open;
      const bd = document.querySelector('#afw-modal-backdrop');
      if (bd) bd.hidden = !open;
    };
    document.querySelector('#afw-open-create')?.addEventListener('click', () => setModalOpen(true));
    document.querySelector('#afw-close-modal')?.addEventListener('click', () => setModalOpen(false));
    document.querySelector('#afw-cancel-modal')?.addEventListener('click', () => setModalOpen(false));
    document.querySelector('#afw-modal-backdrop')?.addEventListener('click', e => {
      if (e.target.id === 'afw-modal-backdrop') setModalOpen(false);
    });

    document.querySelectorAll('[data-afw-select]').forEach(btn => {
      btn.onclick = async () => {
        const workerId = btn.dataset.afwSelect;
        selectedWorkerId = workerId;
        document.querySelectorAll('[data-afw-select]').forEach(b => {
          const row = b.closest('tr');
          const sel = b.dataset.afwSelect === selectedWorkerId;
          if (row) {
            row.classList.toggle('is-selected', sel);
            row.style.background = sel ? '#eff6ff' : '';
          }
        });
        const panel = document.querySelector('#afw-detail-panel');
        if (!panel) return;
        detailAbort?.abort();
        detailAbort = new AbortController();
        panel.innerHTML = '<div class="workspace-skeleton"><div class="sk-bar sk-title"></div><div class="sk-panel"></div></div>';
        try {
          const nextDetail = await swrLoad(
            `admin:field-workers:detail:${workerId}`,
            () => api(`/api/admin/field-workers/${encodeURIComponent(workerId)}`, { signal: detailAbort.signal }),
            { maxAgeMs: 20000, signal: detailAbort.signal }
          );
          if (selectedWorkerId !== workerId || !panel.isConnected) return;
          panel.innerHTML = buildDetailMarkup(nextDetail);
          bindDetailApprove();
        } catch (err) {
          if (err?.name !== 'AbortError' && panel.isConnected) panel.innerHTML = `<p class="error">${escape(err.message)}</p>`;
        }
      };
    });

    document.querySelectorAll('[data-afw-toggle]').forEach(btn => {
      btn.onclick = () => busy(btn, async () => {
        await api(`/api/admin/field-workers/${encodeURIComponent(btn.dataset.afwToggle)}`, {
          method: 'PATCH',
          body: { status: btn.dataset.next }
        });
        notify(`Field worker ${btn.dataset.next === 'active' ? 'activated' : 'suspended'}.`);
        invalidatePrefix('admin:field-workers:');
        await refresh();
      });
    });

    bindDetailApprove();

    const createForm = document.querySelector('#afw-create-form');
    if (createForm) {
      createForm.onsubmit = async e => {
        e.preventDefault();
        const errBox = document.querySelector('#afw-create-error');
        errBox.style.display = 'none';
        const fd = new FormData(createForm);
        const submitBtn = createForm.querySelector('button[type=submit]');
        submitBtn.disabled = true;
        try {
          const created = await api('/api/admin/field-workers', {
            method: 'POST',
            body: {
              fullName: fd.get('fullName'),
              email: fd.get('email'),
              phone: fd.get('phone'),
              region: fd.get('region'),
              password: fd.get('password')
            }
          });
          selectedWorkerId = created.id;
          showCreateModal = false;
          notify(`Field worker ${created.fullName} added.`);
          invalidatePrefix('admin:field-workers:');
          await refresh();
        } catch (err) {
          errBox.textContent = err.message;
          errBox.style.display = 'block';
          submitBtn.disabled = false;
        }
      };
    }

    const assignForm = document.querySelector('#afw-assign-form');
    if (assignForm) {
      assignForm.onsubmit = e => {
        e.preventDefault();
        busy(assignForm.querySelector('button[type=submit]'), async () => {
          const fd = new FormData(assignForm);
          const shopId = fd.get('shopId');
          const workerId = fd.get('workerId') || null;
          await api(`/api/admin/shops/${encodeURIComponent(shopId)}/assign-worker`, {
            method: 'POST',
            body: { workerId }
          });
          if (workerId) selectedWorkerId = workerId;
          notify(workerId ? 'Shop assigned to field worker.' : 'Shop unassigned.');
          invalidatePrefix('admin:field-workers:');
          await refresh();
        });
      };
    }
  };

  return { html, bind };
}
