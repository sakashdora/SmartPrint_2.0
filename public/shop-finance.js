const stopped = new Set(['failed', 'cancelled', 'expired', 'payment_review']);
const refundLabels = {
  requested: 'Awaiting admin approval', rejected: 'Declined', submitting: 'Submitting to Razorpay',
  pending: 'Processing at Razorpay', processed: 'Refund confirmed', failed: 'Refund failed', review: 'Needs reconciliation'
};

export async function financePage({ api, workspace, money, time, escape, notify, busy, admin, query = '', attention = false, page = 1 }) {
  const view = admin ? 'admin-finance' : 'shop-finance';
  const base = `/api/${admin ? 'admin' : 'owner'}/online-payments`;
  const data = await api(`${base}?${new URLSearchParams({ q: query, attention: String(attention), page: String(page) })}`);
  if (location.hash !== `#${view}`) return;

  const mode = data.mode === 'live' ? 'Live Mode' : data.mode === 'test' ? 'Test Mode' : 'Checkout disabled';
  const reload = (next = {}) => financePage({ api, workspace, money, time, escape, notify, busy, admin, query, attention, page, ...next });
  const button = (action, label) => `<button type="button" class="secondary small" data-finance-action="${action}">${label}</button>`;

  function orderRow(order) {
    const refundLabel = refundLabels[order.refund_state];
    const hold = order.settlement_state === 'on_hold';
    const currentMode = data.mode !== 'disabled' && (!order.mode || order.mode === data.mode);
    const clean = !order.disputed && !order.refund_pending && !order.refunded_amount;
    let settlement = order.payment === 'pending' ? 'Awaiting capture' :
      order.route_account_id ? 'Awaiting transfer confirmation' : 'Company merchant account';
    if (order.settlement_state === 'settled') settlement = 'Settled by Razorpay';
    else if (order.settlement_state === 'pending') settlement = 'Settlement pending';
    else if (hold) settlement = order.release_requested_at ? 'Release needs confirmation' : 'Held';
    if (order.transfer_state === 'failed') settlement = 'Transfer failed';
    if (order.transfer_state === 'reversed') settlement = 'Transfer reversed';
    if (order.transfer_state === 'partially_reversed') settlement = 'Transfer partly reversed';
    const actions = [];
    if (admin && currentMode) {
      if (order.provider_order) actions.push(button('reconcile', 'Reconcile'));
      if (clean && hold && order.transfer_state === 'processed' && order.order_status === 'completed' &&
          (!order.refund_state || order.refund_state === 'rejected')) actions.push(button('release', 'Release settlement'));
      if (clean && ['requested', 'submitting', 'review'].includes(order.refund_state)) actions.push(button('approve', order.refund_state === 'requested' ? 'Approve refund' : 'Retry same refund'));
      if (order.refund_state === 'requested') actions.push(button('reject', 'Decline refund'));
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
        ${order.transfer_amount ? `<div>Shop share ${money(order.transfer_amount)}</div>` : ''}
        ${order.settlement_id ? `<div class="muted small">${escape(order.settlement_id)}</div>` : ''}
        ${order.reversed_amount ? `<div class="muted small">${money(order.reversed_amount)} reversed</div>` : ''}
        ${order.review_reason ? `<div class="muted small">${escape(order.review_reason)}</div>` : ''}
        ${order.disputed ? '<div>Dispute requires admin review</div>' : ''}
      </td>
      <td>${escape(refundLabel || (order.refund_pending ? 'Processing at Razorpay' : '—'))}
        ${order.refunded_amount ? `<div>${money(order.refunded_amount)} refunded</div>` : ''}
        ${order.provider_refund_id ? `<div class="muted small">${escape(order.provider_refund_id)}</div>` : ''}
        ${order.refund_reason ? `<div class="muted small">${escape(order.refund_reason)}</div>` : ''}
      </td>
      <td><div class="row">${actions.join('')}</div></td>
    </tr>`;
  }

  const shopSetup = admin && data.route && data.mode !== 'disabled' ? `<section class="panel">
    <h2>Shop linked accounts</h2>
    <p class="muted">Onboard the shop in Razorpay, then link its activated Route product. Changes apply to future checkouts.</p>
    <form id="finance-link-form">
      <div class="fields">
        <label class="field">Shop<select name="shop" required><option value="">Choose a shop</option>
          ${data.shops.map(shop => `<option value="${escape(shop.id)}">${escape(shop.name)}${shop.enabled ? ' · linked' : ''}</option>`).join('')}
        </select></label>
        <label class="field">Linked account ID<input name="accountId" placeholder="acc_…" maxlength="72" autocomplete="off"></label>
        <label class="field">Route product ID<input name="productId" placeholder="acc_prd_…" maxlength="72" autocomplete="off"></label>
      </div>
      <div class="row"><button class="primary" type="submit">Verify and enable</button>
        <button id="finance-disable" class="secondary" type="button" disabled>Disable checkout</button></div>
    </form>
  </section>` : '';
  const accountStatus = data.route
    ? (admin ? 'Route settlement' : data.connected ? 'Shop settlement account linked' : 'Awaiting a linked Razorpay account')
    : 'Company merchant checkout';
  workspace(`<div class="workhead"><div><h1>Online payments</h1><p class="muted">${escape(mode)} · ${escape(accountStatus)}</p></div>
    <button id="finance-refresh" class="secondary">Refresh</button></div>
    ${shopSetup}
    <section class="panel">
      <form id="finance-search" class="row">
        <label class="field">${admin ? 'Order, payment, or shop' : 'Order or payment'}<input name="q" value="${escape(query)}" maxlength="100"></label>
        ${admin ? `<label><input type="checkbox" name="attention" ${attention ? 'checked' : ''}> Needs attention</label>` : ''}
        <button type="submit" class="secondary">Search</button>
      </form>
      ${data.orders.length ? `<div class="table-wrap"><table>
        <thead><tr><th>Order</th><th>Payment</th><th>Shop settlement</th><th>Refund</th><th>Actions</th></tr></thead>
        <tbody>${data.orders.map(orderRow).join('')}</tbody>
      </table></div>` : '<p class="muted">No online orders match this view.</p>'}
      ${data.hasMore || page > 1 ? `<div class="row spaced">
        <button id="finance-prev" class="secondary" ${page === 1 ? 'disabled' : ''}>Previous</button>
        <span>Page ${page}</span>
        <button id="finance-next" class="secondary" ${data.hasMore ? '' : 'disabled'}>Next</button>
      </div>` : ''}
    </section>`, view, admin);

  const search = document.querySelector('#finance-search');
  search.onsubmit = event => {
    event.preventDefault();
    const filters = new FormData(search);
    busy(event.submitter, () => reload({ query: String(filters.get('q') ?? '').trim(), attention: filters.has('attention'), page: 1 }));
  };
  const refreshButton = document.querySelector('#finance-refresh');
  refreshButton.onclick = () => busy(refreshButton, () => reload());
  const previousButton = document.querySelector('#finance-prev');
  const nextButton = document.querySelector('#finance-next');
  if (previousButton) previousButton.onclick = () => busy(previousButton, () => reload({ page: page - 1 }));
  if (nextButton) nextButton.onclick = () => busy(nextButton, () => reload({ page: page + 1 }));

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
        notify('Verified in Razorpay. Online checkout is enabled for this shop.');
        await reload();
      });
    };
    disable.onclick = () => busy(disable, async () => {
      if (!confirm('Disable new online checkout attempts for this shop?')) return;
      await api(`${base}/shops/${encodeURIComponent(fields.shop.value)}`, { method: 'PUT', body: { enabled: false } });
      notify('New online checkout attempts are disabled.');
      await reload();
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
      } else if (action === 'approve' || action === 'reject') {
        const message = action === 'approve' ? `Request a full ${money(order.amount)} refund to the customer’s original payment method?` : 'Decline this refund request?';
        if (!confirm(message)) return;
        await api(`${path}/refund`, { method: 'POST', body: { decision: action, confirmed: true } });
        notify(action === 'approve' ? 'Refund status updated from Razorpay.' : 'Refund request declined.');
      } else if (action === 'release') {
        if (!confirm(`Release the ${money(order.transfer_amount)} hold for ${order.shop_name}?`)) return;
        await api(`${path}/release`, { method: 'POST', body: { confirmed: true } });
        notify('Settlement status updated from Razorpay.');
      } else if (action === 'reconcile') {
        const pending = order.provider_order?.startsWith('creating:');
        const providerOrderId = pending ? prompt('Enter the Razorpay order ID for this SmartPrint receipt.')?.trim() : undefined;
        if (pending && !providerOrderId) return;
        await api(`${path}/reconcile`, { method: 'POST', body: { providerOrderId } });
        notify('Reconciliation checked Razorpay for updates.');
      }
      await reload();
    });
  }
}
