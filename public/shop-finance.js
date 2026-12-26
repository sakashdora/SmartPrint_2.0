import { payoutPanel } from './shop-payouts.js?v=2.7.0';
import { balanceCards, financeSupplement } from './shop-finance-views.js';
import { swrLoad, invalidatePrefix } from './cache.js';

const stopped = new Set(['failed', 'cancelled', 'expired', 'payment_review']);
const refundLabels = {
  requested: 'Awaiting admin approval', rejected: 'Declined', submitting: 'Submitting to Razorpay',
  pending: 'Processing at Razorpay', processed: 'Refund confirmed', failed: 'Refund failed', review: 'Needs reconciliation'
};

let sectionSeq = 0;
let sectionAbort = null;
const lastKnownMode = new Map();

function sectionQueryKey(admin, { section, query, attention, page, payoutPage, payoutShop, pending, reportMode }) {
  return `finance:${admin ? 'admin' : 'owner'}:${section}:${query}:${attention}:${page}:${payoutPage}:${payoutShop}:${pending}:${reportMode ?? 'auto'}`;
}

async function fetchFinancePayload({ api, base, admin, section, query, attention, page, payoutPage, payoutShop, pending, reportMode, signal }) {
  const mainPath = `${base}?${new URLSearchParams({ section, q: query, attention: String(attention), page: String(page) })}`;
  const mainPromise = api(mainPath, { signal });
  const hintMode = reportMode ?? lastKnownMode.get(base) ?? 'test';
  const preloaded = new Map();

  if (section === 'payouts') {
    const pPath = `/api/${admin ? 'admin' : 'owner'}/payout-requests?${new URLSearchParams({ page: payoutPage, shop: payoutShop, pending })}`;
    preloaded.set(pPath, api(pPath, { signal }));
  } else if (section === 'bank') {
    preloaded.set(`${base}/bank`, api(`${base}/bank`, { signal }));
  } else if (section === 'fees') {
    preloaded.set(`${base}/fee-rules`, api(`${base}/fee-rules`, { signal }));
  } else if (section === 'ledger') {
    const lPath = `${base}/ledger?page=${page}&mode=${hintMode}`;
    preloaded.set(lPath, api(lPath, { signal }));
  } else if (section === 'reconcile') {
    const rPath = `${base}/reconciliation?mode=${hintMode}`;
    preloaded.set(rPath, api(rPath, { signal }));
  }

  // Wait for both main data and preloaded sub-endpoint in one Promise.all so aborts never leave unhandled rejections.
  const subPromises = Array.from(preloaded.entries()).map(async ([k, p]) => [k, await p]);
  const [data, ...subResults] = await Promise.all([mainPromise, ...subPromises]);
  if (data?.mode) lastKnownMode.set(base, data.mode === 'test' ? 'test' : 'live');
  const resolved = new Map(subResults);
  return { data, resolved };
}

export function prefetchFinance(api, { admin = false, section = 'payouts' } = {}) {
  const base = `/api/${admin ? 'admin' : 'owner'}/online-payments`;
  const opts = { section, query: '', attention: false, page: 1, payoutPage: 1, payoutShop: '', pending: false, reportMode: undefined };
  const key = sectionQueryKey(admin, opts);
  swrLoad(key, () => fetchFinancePayload({ api, base, admin, ...opts }), { maxAgeMs: 25000 }).catch(() => {});
}

export async function financePage({ api, workspace, workspacePending, setNavProgress, money, time, escape, notify, busy, admin, nav,
  section = 'payouts', query = '', attention = false, page = 1, payoutPage = 1, payoutShop = '', pending = false, reportMode, forceRefresh = false }) {
  const view = admin ? 'admin-finance' : 'shop-finance';
  const base = `/api/${admin ? 'admin' : 'owner'}/online-payments`;
  sectionAbort?.abort();
  sectionAbort = new AbortController();
  const localSeq = ++sectionSeq;
  const signal = (typeof AbortSignal?.any === 'function' && nav?.signal)
    ? AbortSignal.any([sectionAbort.signal, nav.signal])
    : (nav?.signal || sectionAbort.signal);
  const isStale = () => localSeq !== sectionSeq || Boolean(nav?.isStale?.()) || location.hash !== `#${view}`;

  if (document.querySelector(`.finance-workspace`)) {
    document.querySelectorAll('[data-finance-section]').forEach(t => {
      if (t.dataset.financeSection === section) t.setAttribute('aria-current', 'page');
      else t.removeAttribute('aria-current');
    });
    setNavProgress?.(true);
  } else {
    workspacePending?.(view, admin);
  }

  const cacheKey = sectionQueryKey(admin, { section, query, attention, page, payoutPage, payoutShop, pending, reportMode });
  const wrappedApi = resolvedMap => (path, opts = {}) => {
    if ((!opts.method || opts.method === 'GET') && resolvedMap?.has(path)) {
      return Promise.resolve(resolvedMap.get(path));
    }
    return api(path, { ...opts, signal: opts.signal ?? signal });
  };
  const navigateTo = (next = {}) => financePage({ api, workspace, workspacePending, setNavProgress, money, time, escape, notify, busy, admin, nav,
    section, query, attention, page, payoutPage, payoutShop, pending, reportMode, forceRefresh: false, ...next });
  const refreshAfterMutation = (next = {}) => {
    invalidatePrefix(`finance:${admin ? 'admin' : 'owner'}:`);
    return financePage({ api, workspace, workspacePending, setNavProgress, money, time, escape, notify, busy, admin, nav,
      section, query, attention, page, payoutPage, payoutShop, pending, reportMode, forceRefresh: true, ...next });
  };
  const button = (action, label) => `<button type="button" class="secondary small" data-finance-action="${action}">${label}</button>`;

  async function renderBundle(payload) {
    if (isStale() || !payload?.data) return;
    const { data, resolved } = payload;
    const mode = data.mode === 'live' ? 'Live Mode' : data.mode === 'test' ? 'Test Mode' : 'Checkout disabled';
    const selectedMode = reportMode ?? (data.mode === 'test' ? 'test' : 'live');
    const panelApi = wrappedApi(resolved);
    const [payouts, supplement] = await Promise.all([
      section === 'payouts' ? payoutPanel({ api: panelApi, admin, data, money, time, escape, reload: refreshAfterMutation, busy, notify, payoutPage, payoutShop, pending }) : Promise.resolve(null),
      financeSupplement({ api: panelApi, base, section, page, data, money, time, escape, reload: refreshAfterMutation, notify, busy, admin, selectedMode })
    ]);
    if (isStale()) return;

  function orderRow(order) {
    const refundLabel = refundLabels[order.refund_state];
    const hold = order.settlement_state === 'on_hold';
    const currentMode = data.mode !== 'disabled' && (!order.mode || order.mode === data.mode);
    const clean = !order.disputed && !order.refund_pending && !order.refunded_amount;
    let settlement = order.payment === 'pending' ? 'Awaiting capture' :
      order.route_account_id ? 'Awaiting transfer confirmation' : 'Company merchant account';
    if (order.settlement_state === 'settled') settlement = order.route_account_id ? 'Settled by Razorpay' : 'Transferred to shop';
    else if (order.settlement_state === 'pending') settlement = 'Settlement pending';
    else if (hold) settlement = order.payout_id ? 'In payout request' : order.release_requested_at ? 'Release needs confirmation' : 'Ready for payout';
    if (order.transfer_state === 'failed') settlement = 'Transfer failed';
    if (order.transfer_state === 'reversed') settlement = 'Transfer reversed';
    if (order.transfer_state === 'partially_reversed') settlement = 'Transfer partly reversed';
    const actions = [];
    if (admin && currentMode) {
      if (order.provider_order) actions.push(button('reconcile', 'Reconcile'));
      if (!order.disputed && !order.refund_pending && ['requested', 'submitting', 'review'].includes(order.refund_state)) actions.push(button('approve', order.refund_state === 'requested' ? 'Approve refund' : 'Retry same refund'));
      if (order.refund_state === 'requested') actions.push(button('reject', 'Decline refund'));
      if (order.payment === 'paid' && !order.disputed && !order.refund_pending && !order.refund_state && (stopped.has(order.order_status) || order.order_status === 'completed')) {
        actions.push(button('prepare-refund', 'Prepare refund'));
      }
    }
    if (!admin && clean && order.payment === 'paid' && stopped.has(order.order_status) && !order.refund_state) {
      actions.push(button('request', 'Request refund'));
    }
    return `<tr data-finance-order="${escape(order.order_id)}">
      <td><strong>#${escape(order.order_id.slice(0, 8).toUpperCase())}</strong>
        ${admin ? `<div class="muted small">${escape(order.shop_name)}</div>` : ''}
        <div class="muted small">${escape(order.order_status.replaceAll('_', ' '))}</div>
        <div class="muted small">${escape(time(order.created))}</div>
        ${order.mode ? `<div class="muted small">${order.mode === 'live' ? 'Live' : 'Test'}</div>` : ''}
      </td>
      <td><strong>${money(order.amount)}</strong><div class="muted small">${escape(order.payment)}</div>
        ${order.payment_id ? `<div class="muted small">${escape(order.payment_id)}</div>` : ''}</td>
      <td>${escape(settlement)}
        ${order.transfer_amount ? `<div>Shop share ${money(order.transfer_amount)}</div><span class="finance-subline">Fee ${money(order.amount - order.transfer_amount)}</span>` : ''}
        ${order.settlement_id ? `<div class="muted small">${escape(order.settlement_id)}</div>` : ''}
        ${order.reversed_amount ? `<div class="muted small">${money(order.reversed_amount)} reversed</div>` : ''}
        ${order.review_reason ? `<div class="muted small">${escape(order.review_reason)}</div>` : ''}
        ${order.disputed ? '<div>Dispute requires admin review</div>' : ''}
      </td>
      <td>${escape(refundLabel || (order.refund_pending ? 'Processing at Razorpay' : '—'))}
        ${order.refund_state ? `<div class="muted small">${money(order.refund_amount ?? order.amount)}</div>` : ''}
        ${order.refunded_amount ? `<div>${money(order.refunded_amount)} refunded</div>` : ''}
        ${order.provider_refund_id ? `<div class="muted small">${escape(order.provider_refund_id)}</div>` : ''}
        ${order.refund_reason ? `<div class="muted small">${escape(order.refund_reason)}</div>` : ''}
      </td>
      <td><div class="row">${actions.join('')}</div></td>
    </tr>`;
  }

  const sections = [['payouts', admin ? 'Payout requests' : 'Payouts'], ['transactions', 'Transactions'], ['ledger', 'Journal'],
    ...(admin ? [['shops', 'Listed shops'], ['fees', 'Fees'], ['reconcile', 'Reconciliation']] : [['bank', 'Bank settings']])];
  const canLink = admin && data.route && data.mode !== 'disabled';
  const shopSetup = canLink ? `<section class="panel finance-panel">
    <h2>Shop linked accounts</h2>
    <p class="muted">Link the shop’s activated Razorpay Route product. Publish fee rules in Fees.</p>
    <form id="finance-link-form">
      <div class="fields">
        <label class="field">Shop<select name="shop" required><option value="">Choose a shop</option>
          ${data.shops.map(shop => `<option value="${escape(shop.id)}">${escape(shop.name)}${shop.enabled ? ' · linked' : ''}</option>`).join('')}
        </select></label>
        <label class="field">Linked account ID<input name="accountId" placeholder="acc_…" maxlength="72" autocomplete="off" required></label>
        <label class="field">Route product ID<input name="productId" placeholder="acc_prd_…" maxlength="72" autocomplete="off" required></label>
      </div>
      <div class="finance-actions"><button class="primary" type="submit">Verify and save</button>
        <button id="finance-disable" class="secondary" type="button" disabled>Disable checkout</button></div>
    </form>
  </section>` : '';
  const accountStatus = data.route
    ? (admin ? 'Route settlement' : data.connected ? 'Shop settlement account linked' : 'Awaiting a linked Razorpay account')
    : (admin ? 'Company merchant settlement' : data.payoutConfigured ? 'UPI / bank payout ready' : 'Add UPI or bank details under Bank settings');
  const listedShops = section === 'shops' ? `<section class="panel finance-panel">
    <div class="finance-heading"><h2>Listed shops</h2></div>
    <div class="table-wrap"><table class="finance-table">
      <thead><tr><th>Shop</th><th>Shop status</th><th>${data.route ? 'Razorpay account' : 'Payout destination'}</th>${canLink ? '<th>Actions</th>' : ''}</tr></thead>
      <tbody>${data.shops.map(shop => `<tr><td><strong>${escape(shop.name)}</strong></td><td>${escape(shop.status)}</td>
        <td>${data.route
          ? `${shop.bank_review_id ? 'Bank verification pending' : shop.enabled ? 'Verified' : shop.account_id ? 'Disabled' : 'Awaiting setup'}
             ${shop.account_id ? `<span class="finance-subline">Ending ${escape(shop.account_id.slice(-6))}</span>` : ''}`
          : `${shop.payout_method === 'bank'
            ? `Bank account${shop.payout_account_last4 ? ` ••••${escape(shop.payout_account_last4)}` : ''}${shop.payout_bank_name ? ` (${escape(shop.payout_bank_name)})` : ''}`
            : shop.payout_upi_id
            ? `UPI · ${escape(shop.payout_upi_id)}`
            : 'Not set'}`}
        </td>
        ${canLink ? `<td><button class="secondary small" data-edit-finance-shop="${escape(shop.id)}">${shop.enabled ? 'Edit settings' : 'Verify account'}</button>
          ${shop.bank_review_id ? `<button class="secondary small" data-bank-decline="${escape(shop.bank_review_id)}">Decline bank review</button>` : ''}</td>` : ''}
      </tr>`).join('')}</tbody>
    </table></div>
  </section>` : '';
  workspace(`<div class="finance-workspace"><div class="workhead"><div><h1>Online payments</h1><p class="muted">${escape(mode)} · ${escape(accountStatus)}</p></div>
    <button id="finance-refresh" class="secondary">Refresh</button></div>
    <nav class="finance-tabs" aria-label="Payment workspace">${sections.map(([id, label]) => `<button type="button" data-finance-section="${id}" ${id === section ? 'aria-current="page"' : ''}>${label}</button>`).join('')}</nav>
    ${section === 'payouts' && data.mode !== 'disabled' ? balanceCards(data.balances, money, { admin }) : ''}
    ${payouts?.html ?? ''}
    ${['ledger','reconcile'].includes(section) ? `<label class="field">Report mode
      <select id="finance-report-mode"><option value="live" ${selectedMode === 'live' ? 'selected' : ''}>Live</option>
        <option value="test" ${selectedMode === 'test' ? 'selected' : ''}>Test</option></select></label>` : ''}
    ${supplement?.html ?? ''}
    ${listedShops}
    ${section === 'shops' ? shopSetup : ''}
    ${section === 'transactions' ? `<section class="panel finance-panel">
      <form id="finance-search" class="finance-filters">
        <label class="field">${admin ? 'Order, payment, or shop' : 'Order or payment'}<input name="q" value="${escape(query)}" maxlength="100"></label>
        ${admin ? `<label><input type="checkbox" name="attention" ${attention ? 'checked' : ''}> Needs attention</label>` : ''}
        <button type="submit" class="secondary">Search</button>
      </form>
      ${data.orders.length ? `<div class="table-wrap"><table class="finance-table">
        <thead><tr><th>Order</th><th>Payment</th><th>Shop settlement</th><th>Refund</th><th>Actions</th></tr></thead>
        <tbody>${data.orders.map(orderRow).join('')}</tbody>
      </table></div>` : '<p class="muted">No online orders match this view.</p>'}
      ${data.hasMore || page > 1 ? `<div class="row spaced">
        <button id="finance-prev" class="secondary" ${page === 1 ? 'disabled' : ''}>Previous</button>
        <span>Page ${page}</span>
        <button id="finance-next" class="secondary" ${data.hasMore ? '' : 'disabled'}>Next</button>
      </div>` : ''}
    </section>` : ''}
  </div>`, view, admin);
  payouts?.bind();
  supplement?.bind?.();
  const modeSelect = document.querySelector('#finance-report-mode');
  if (modeSelect) modeSelect.onchange = () => busy(modeSelect, () => navigateTo({ reportMode: modeSelect.value, page: 1 }));
  for (const tab of document.querySelectorAll('[data-finance-section]')) {
    const targetSection = tab.dataset.financeSection;
    tab.onpointerenter = () => { prefetchFinance(api, { admin, section: targetSection }); };
    tab.onfocus = () => { prefetchFinance(api, { admin, section: targetSection }); };
    tab.onclick = () => navigateTo({ section: targetSection, page: 1 }).catch(err => { if (err?.name !== 'AbortError') notify(err.message); });
  }
  for (const buttonEl of document.querySelectorAll('[data-bank-decline]')) {
    buttonEl.onclick = () => busy(buttonEl, async () => {
      const reason = prompt('Why are you declining this bank verification?');
      if (!reason?.trim()) return;
      await api(`${base}/bank/${buttonEl.dataset.bankDecline}/decline`, { method: 'POST', body: { reason } });
      await refreshAfterMutation();
    });
  }

  const search = document.querySelector('#finance-search');
  if (search) search.onsubmit = event => {
    event.preventDefault();
    const filters = new FormData(search);
    busy(event.submitter, () => navigateTo({ query: String(filters.get('q') ?? '').trim(), attention: filters.has('attention'), page: 1 }));
  };
  const refreshButton = document.querySelector('#finance-refresh');
  refreshButton.onclick = () => busy(refreshButton, () => refreshAfterMutation());
  const previousButton = document.querySelector('#finance-prev');
  const nextButton = document.querySelector('#finance-next');
  if (previousButton) previousButton.onclick = () => busy(previousButton, () => navigateTo({ page: page - 1 }));
  if (nextButton) nextButton.onclick = () => busy(nextButton, () => navigateTo({ page: page + 1 }));

  const linkForm = document.querySelector('#finance-link-form');
  if (linkForm) {
    const fields = linkForm.elements;
    const disable = document.querySelector('#finance-disable');
    fields.shop.onchange = () => {
      const shop = data.shops.find(item => item.id === fields.shop.value);
      fields.accountId.value = shop?.account_id ?? '';
      fields.productId.value = shop?.product_id ?? '';
      disable.disabled = !shop?.enabled;
    };
    linkForm.onsubmit = event => {
      event.preventDefault();
      busy(event.submitter, async () => {
        const accountId = fields.accountId.value.trim();
        const productId = fields.productId.value.trim();
        await api(`${base}/shops/${encodeURIComponent(fields.shop.value)}`, { method: 'PUT', body: { enabled: true, accountId, productId } });
        notify('Shop account verified and checkout settings saved.');
        await refreshAfterMutation();
      });
    };
    for (const buttonEl of document.querySelectorAll('[data-edit-finance-shop]')) {
      buttonEl.onclick = () => {
        fields.shop.value = buttonEl.dataset.editFinanceShop;
        fields.shop.onchange();
        fields.accountId.focus();
      };
    }
    disable.onclick = () => busy(disable, async () => {
      if (!confirm('Pause new online checkout attempts and payout releases for this shop?')) return;
      await api(`${base}/shops/${encodeURIComponent(fields.shop.value)}`, { method: 'PUT', body: { enabled: false } });
      notify('New online checkout attempts are disabled.');
      await refreshAfterMutation();
    });
  }

  for (const actionButton of document.querySelectorAll('[data-finance-action]')) {
    actionButton.onclick = () => busy(actionButton, async () => {
      const action = actionButton.dataset.financeAction;
      const id = actionButton.closest('[data-finance-order]').dataset.financeOrder;
      const order = data.orders.find(item => item.order_id === id);
      const path = `${base}/${encodeURIComponent(id)}`;
      if (action === 'request') {
        const reason = prompt('Why does this order need a full refund?');
        if (!reason) return;
        await api(`${path}/refund`, { method: 'POST', body: { reason } });
        notify('Refund request sent for admin review.');
      } else if (action === 'prepare-refund') {
        const remaining = order.amount - order.refunded_amount;
        const rupees = prompt('How many rupees should be refunded?', (remaining / 100).toFixed(2));
        if (rupees === null) return;
        const value = rupees.trim();
        if (!/^\d+(?:\.\d{1,2})?$/.test(value) || Number(value) <= 0) throw new Error('Enter a valid refund amount.');
        const reason = prompt('Why are you requesting this refund?');
        if (!reason?.trim()) return;
        await api(`${path}/refund`, { method: 'POST', body: { decision: 'request', amount: Math.round(Number(value) * 100), reason } });
        notify('Refund prepared for approval.');
      } else if (action === 'approve' || action === 'reject') {
        const message = action === 'approve' ? `Request a ${money(order.refund_amount ?? order.amount)} refund to the customer’s original payment method?` : 'Decline this refund request?';
        if (!confirm(message)) return;
        await api(`${path}/refund`, { method: 'POST', body: { decision: action, confirmed: true } });
        notify(action === 'approve' ? 'Refund status updated from Razorpay.' : 'Refund request declined.');
      } else if (action === 'reconcile') {
        const pending = order.provider_order?.startsWith('creating:');
        const providerOrderId = pending ? prompt('Enter the Razorpay order ID for this PrintFlow receipt.')?.trim() : undefined;
        if (pending && !providerOrderId) return;
        await api(`${path}/reconcile`, { method: 'POST', body: { providerOrderId } });
        notify('Reconciliation checked Razorpay for updates.');
      }
      await refreshAfterMutation();
    });
  }
  } // end renderBundle

  let renderPromise = Promise.resolve();
  await swrLoad(
    cacheKey,
    () => fetchFinancePayload({ api, base, admin, section, query, attention, page, payoutPage, payoutShop, pending, reportMode, signal }),
    {
      maxAgeMs: 25000,
      force: forceRefresh,
      signal,
      onData: bundle => { renderPromise = renderBundle(bundle); }
    }
  );
  await renderPromise;
}
