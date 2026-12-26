// Razorpay confirms a Route settlement. A merchant transfer is only what an admin recorded, so it is never called "settled".
const isRoutePayout = payout => String(payout.account_id || '').startsWith('acc_');
const payoutLabel = payout => payout.status === 'settled' && !isRoutePayout(payout) ? 'Transferred (recorded by admin)' : statuses[payout.status];
const statuses = {
  requested: 'Awaiting approval', on_hold: 'On hold', declined: 'Declined', cancelled: 'Cancelled', reversed: 'Reversed', processing: 'Releasing transfers',
  bank_pending: 'Bank settlement pending', partly_settled: 'Partly settled', settled: 'Settled', review: 'Needs review'
};
const itemStatuses = {
  reserved: 'Held', sending: 'Checking release', released: 'Released', review: 'Needs review', declined: 'Reservation lifted'
};

export async function payoutPanel({ api, admin, data, money, time, escape, reload, busy, notify, payoutPage, payoutShop, pending }) {
  const base = `/api/${admin ? 'admin' : 'owner'}/payout-requests`;
  const result = await api(`${base}?${new URLSearchParams({ page: payoutPage, shop: payoutShop, pending })}`);
  const status = (label, kind) => `<span class="finance-status" data-kind="${kind}">${escape(label)}</span>`;
  const moneySummary = (gross, fee, net) => `<dl class="finance-breakdown">
    <div><dt>Gross</dt><dd>${money(gross)}</dd></div>
    <div><dt>Platform fee</dt><dd>${money(fee)}</dd></div>
    <div><dt>Net to shop</dt><dd>${money(net)}</dd></div>
  </dl>`;

  const batches = result.available ?? [];
  const available = batches.reduce((total, batch) => total + batch.availableNet, 0);
  const requests = new Map();
  const dest = result.payoutDestination;
  const destLabel = dest
    ? (dest.method === 'bank'
      ? `Bank ${dest.bank_name ? dest.bank_name + ' ' : ''}${dest.account_number || ''}`
      : `UPI ${dest.upi_id}`)
    : 'Not configured (set in Bank settings)';
  const feeRule = result.activeFeeRule;
  const settlementDays = Number.isInteger(result.settlementDays) ? result.settlementDays : 2;
  const pendingSettlement = result.pendingSettlement;
  const formatFeeRule = rule => {
    if (!rule) return '5% (Default platform charge)';
    const parts = [];
    if (rule.percentage_bps) parts.push(`${(rule.percentage_bps / 100).toFixed(rule.percentage_bps % 100 === 0 ? 0 : 2)}%`);
    if (rule.fixed_paise) parts.push(money(rule.fixed_paise));
    const baseText = parts.length ? parts.join(' + ') : '0%';
    const bounds = [
      rule.min_paise ? `min ${money(rule.min_paise)}` : '',
      rule.max_paise !== null && rule.max_paise !== undefined ? `max ${money(rule.max_paise)}` : ''
    ].filter(Boolean).join(', ');
    return `${baseText}${bounds ? ` (${bounds})` : ''} · ${rule.scope === 'shop' ? 'Shop rule' : 'Company rate'}`;
  };
  const balance = !admin ? `<section class="panel finance-balance" aria-label="Available payout">
    <header class="finance-heading"><div><h2>Available to request</h2><strong class="finance-total">${money(available)}</strong></div></header>
    <p class="muted">${batches.length ? `Completed online/UPI prints past the T+${settlementDays} settlement window are ready to request after platform fees.` :
      `A paid online/UPI order becomes available for payout T+${settlementDays} business days after physical print completion.`}</p>
    ${data.mode !== 'disabled' ? `<p class="muted small" style="margin-top:-4px;"><strong>Platform charge:</strong> ${escape(formatFeeRule(feeRule))} · <strong>Settlement cycle:</strong> T+${settlementDays} business days</p>` : ''}
    ${pendingSettlement?.count > 0 ? `<div class="notice-inline" style="margin:10px 0;">
      <strong>Pending T+${settlementDays} settlement:</strong> ${pendingSettlement.count} completed ${pendingSettlement.count === 1 ? 'order' : 'orders'} (${money(pendingSettlement.net)} net after fees)${pendingSettlement.nextUnlockAt ? ` · Next unlock ${escape(time(pendingSettlement.nextUnlockAt))}` : ''}.
    </div>` : ''}
    ${batches.map((batch, index) => {
      const isRoute = batch.accountId.startsWith('acc_');
      const batchTarget = isRoute ? `Linked account ending ${escape(batch.accountId.slice(-6))}` : `Payout to: ${escape(destLabel)}`;
      return `<div class="finance-batch">
      <div><strong>${batch.orderIds.length} ${batch.orderIds.length === 1 ? 'order' : 'orders'}</strong>
      <div class="muted small">${batchTarget}${batch.availableCount > batch.orderIds.length ? ` · ${batch.availableCount} eligible` : ''}</div></div>
      ${moneySummary(batch.gross, batch.fee, batch.net)}
      <button class="primary" type="button" data-payout-request="${index}" ${!isRoute && !dest ? 'disabled title="Save UPI ID or Bank Account under Bank settings first"' : ''}>Request payout</button>
    </div>`;
    }).join('')}
  </section>` : '';
  const filters = admin ? `<form id="payout-filters" class="finance-filters">
    <label class="field">Shop<select name="shop"><option value="">All shops</option>
    ${data.shops.map(shop => `<option value="${escape(shop.id)}" ${shop.id === payoutShop ? 'selected' : ''}>${escape(shop.name)}</option>`).join('')}</select></label>
    <label class="field">Show<select name="show"><option value="all" ${pending ? '' : 'selected'}>All requests</option>
    <option value="pending" ${pending ? 'selected' : ''}>Awaiting approval</option></select></label>
    <button type="submit" class="secondary">Apply filters</button>
  </form>` : '';
  const overview = admin && data.mode !== 'disabled' ? `${(result.counts?.requested || result.counts?.review) ? `<div class="admin-alert-bar" role="status">
    <div><strong>Action needed:</strong> ${result.counts?.requested ? `${result.counts.requested} payout ${result.counts.requested === 1 ? 'request' : 'requests'} awaiting approval` : ''}${result.counts?.requested && result.counts?.review ? ' · ' : ''}${result.counts?.review ? `${result.counts.review} ${result.counts.review === 1 ? 'payout needs' : 'payouts need'} review` : ''}</div>
    ${!pending && result.counts?.requested ? '<button type="button" class="secondary small" id="payout-filter-pending">Show awaiting approval</button>' : ''}
  </div>` : ''}<dl class="finance-breakdown finance-summary" aria-label="Payout counts">
    ${[['Awaiting approval','requested'], ['On hold','held'], ['Approved and pending','processing'],
      ['Settled','settled'], ['Needs review','review']].map(([label,key]) => `<div><dt>${label}</dt><dd>${result.counts[key] ?? 0}</dd></div>`).join('')}
    </dl>` : '';
  const rows = result.rows.map(payout => `<tr role="row">
    <td><strong>${admin ? escape(payout.shop_name) : `#${escape(payout.id.slice(0, 8).toUpperCase())}`}</strong>
      <span class="finance-subline">${escape(time(payout.created))} · ${payout.mode === 'live' ? 'Live' : 'Test'}</span></td>
    <td class="finance-number" data-label="Gross">${money(payout.gross)}</td>
    <td class="finance-number" data-label="Fee">${money(payout.fee)}</td>
    <td class="finance-number" data-label="Net"><strong>${money(payout.net)}</strong></td>
    <td>${status(payoutLabel(payout), payout.status)}
      <span class="finance-subline">${payout.settledCount} of ${payout.orderCount} ${isRoutePayout(payout) ? 'settled' : 'transferred'}${payout.transfer_reference ? ` · Ref ${escape(payout.transfer_reference)}` : ''}</span></td>
    <td><button class="secondary small" type="button" data-payout-detail="${escape(payout.id)}">${admin && payout.decision === 'requested' ? 'Review' : 'Details'}</button></td>
  </tr>`).join('');

  const html = `${balance}<section class="panel finance-panel">
    <div class="finance-heading"><h2>${admin ? 'Payout requests' : 'Payout history'}</h2></div>
    ${overview}
    ${filters}
    ${rows ? `<div class="table-wrap"><table class="finance-table finance-payout-table" role="table">
      <thead><tr><th scope="col">${admin ? 'Shop' : 'Request'}</th><th scope="col" class="finance-number">Gross</th><th scope="col" class="finance-number">Fee</th>
      <th scope="col" class="finance-number">Net</th><th scope="col">Status</th><th scope="col">Actions</th></tr></thead><tbody role="rowgroup">${rows}</tbody>
    </table></div>` : '<p class="finance-empty muted">No payout requests match this view.</p>'}
    ${result.hasMore || payoutPage > 1 ? `<nav class="finance-page" aria-label="Payout pages">
      <button id="payout-prev" class="secondary" ${payoutPage === 1 ? 'disabled' : ''}>Previous</button>
      <span>Page ${payoutPage}</span><button id="payout-next" class="secondary" ${result.hasMore ? '' : 'disabled'}>Next</button>
    </nav>` : ''}
  </section>
  <dialog id="payout-dialog" class="panel finance-dialog" aria-labelledby="payout-dialog-title"></dialog>`;

  function bind() {
    const dialog = document.querySelector('#payout-dialog');
    function present(title, content) {
      dialog.innerHTML = `<div class="finance-heading"><h2 id="payout-dialog-title">${escape(title)}</h2>
        <form method="dialog"><button class="secondary small" type="submit" aria-label="Close payout details">Close</button></form></div>
        ${content}<p id="payout-dialog-error" class="inline-error" role="alert" hidden></p>`;
      dialog.showModal();
    }
    const dialogAction = (button, action) => busy(button, async () => {
      const error = dialog.querySelector('#payout-dialog-error');
      error.hidden = true;
      try { await action(); } catch (failure) {
        if (!dialog.open) throw failure;
        error.textContent = failure.message;
        error.hidden = false;
      }
    });
    const pendingBtn = document.querySelector('#payout-filter-pending');
    if (pendingBtn) pendingBtn.onclick = () => busy(pendingBtn, () => reload({ pending: true, payoutPage: 1 }));
    const form = document.querySelector('#payout-filters');
    if (form) form.onsubmit = event => {
      event.preventDefault();
      const values = new FormData(form);
      busy(event.submitter, () => reload({ payoutShop: String(values.get('shop')), pending: values.get('show') === 'pending', payoutPage: 1 }));
    };
    for (const [id, step] of [['payout-prev', -1], ['payout-next', 1]]) {
      const button = document.getElementById(id);
      if (button) button.onclick = () => busy(button, () => reload({ payoutPage: payoutPage + step }));
    }
    for (const button of document.querySelectorAll('[data-payout-request]')) {
      button.onclick = () => {
        const index = Number(button.dataset.payoutRequest), batch = batches[index];
        const requestId = requests.get(index) ?? crypto.randomUUID();
        requests.set(index, requestId);
        present('Request payout', `<p class="muted">${batch.orderIds.length} completed ${batch.orderIds.length === 1 ? 'order' : 'orders'} will be submitted for review.</p>
          ${moneySummary(batch.gross, batch.fee, batch.net)}
          <button class="primary" id="payout-confirm-request">Submit request</button>`);
        const submit = document.querySelector('#payout-confirm-request');
        submit.onclick = () => dialogAction(submit, async () => {
          await api(base, { method: 'POST', body: {
            requestId, accountId: batch.accountId, orderIds: batch.orderIds, expectedGross: batch.gross,
            expectedFee: batch.fee, expectedNet: batch.net
          } });
          dialog.close();
          notify('Payout request sent for admin approval.');
          await reload({ payoutPage: 1 });
        });
      };
    }
    for (const button of document.querySelectorAll('[data-payout-detail]')) {
      button.onclick = () => busy(button, async () => {
        const path = `${base}/${encodeURIComponent(button.dataset.payoutDetail)}`;
        const payout = await api(path);
        const canProcess = payout.mode === data.mode;
        const isRoute = payout.account_id.startsWith('acc_');
        const pDest = payout.payoutDestination;
        const destBlock = !isRoute ? `<div class="notice-inline" style="margin:10px 0;">
          <strong>Transfer destination:</strong>
          ${pDest
            ? (pDest.method === 'bank'
              ? `<div style="margin-top:6px;display:flex;flex-direction:column;gap:4px;">
                  <span>Holder: <strong>${escape(pDest.account_holder || '—')}</strong> · Bank: <strong>${escape(pDest.bank_name || 'Bank')}</strong></span>
                  <span>Account No: <code>${escape(pDest.account_number || '')}</code> ${admin && pDest.account_number ? `<button type="button" class="secondary small" data-copy-text="${escape(pDest.account_number)}">Copy A/C</button>` : ''}</span>
                  <span>IFSC: <code>${escape(pDest.ifsc || '')}</code> ${admin && pDest.ifsc ? `<button type="button" class="secondary small" data-copy-text="${escape(pDest.ifsc)}">Copy IFSC</button>` : ''}</span>
                </div>`
              : `<div style="margin-top:6px;">
                  UPI ID: <code>${escape(pDest.upi_id || '')}</code>${pDest.account_holder ? ` (${escape(pDest.account_holder)})` : ''}
                  ${admin && pDest.upi_id ? ` <button type="button" class="secondary small" data-copy-text="${escape(pDest.upi_id)}">Copy UPI</button>` : ''}
                  ${admin && payout.upiQr ? `<div style="margin-top:10px;display:flex;align-items:center;gap:12px;flex-wrap:wrap;">
                    <img src="${payout.upiQr}" alt="UPI Pay QR" style="width:120px;height:120px;border-radius:8px;border:1px solid #cbd5e1;background:#fff;padding:4px;">
                    <div><strong>Scan to pay ${money(payout.net)}</strong><br><small class="muted">Scan with GPay, PhonePe, Paytm or BHIM, then enter the UTR below.</small>${payout.upiPayUri ? `<br><a href="${escape(payout.upiPayUri)}" class="secondary small" style="margin-top:6px;display:inline-block;">Open UPI App</a>` : ''}</div>
                  </div>` : ''}
                </div>`)
            : 'No payout destination saved yet'}
        </div>` : '';
        const controls = admin && payout.decision === 'requested'
          ? `${!isRoute && canProcess && !payout.hold_reason ? `<label class="field" style="margin-top:10px;">UPI / Bank Transfer Reference (UTR)<input id="payout-transfer-ref" required minlength="4" maxlength="80" placeholder="e.g. UTR1234567890" autocomplete="off"></label>` : ''}
            <div class="finance-actions">${canProcess && !payout.hold_reason ? `<button class="primary" type="button" id="payout-approve">${isRoute ? 'Approve release' : 'Approve & mark transferred'}</button>` : ''}
            ${payout.hold_reason ? '<button type="button" id="payout-resume" class="secondary">Resume review</button>' : '<button type="button" id="payout-hold" class="secondary">Put on hold</button>'}
            <button type="button" id="payout-decline" class="secondary">Decline</button></div>`
          : admin && isRoute && canProcess && payout.orders.some(order => order.state === 'review')
          ? '<button class="secondary" id="payout-retry">Reconcile and retry releases</button>'
          : !admin && payout.decision === 'requested' ? '<button class="secondary" id="payout-cancel">Cancel request</button>' : '';
        const step1 = 'is-done';
        const step2 = payout.decision === 'approved' ? 'is-done'
          : (payout.decision === 'declined' || payout.status === 'cancelled') ? 'is-error'
          : 'is-active';
        const step3 = payout.status === 'settled' || payout.status === 'bank_pending' || payout.status === 'partly_settled' ? 'is-done'
          : payout.status === 'review' || payout.status === 'reversed' ? 'is-error'
          : payout.decision === 'approved' ? 'is-active' : '';
        const step4 = payout.status === 'settled' ? 'is-done'
          : payout.status === 'bank_pending' || payout.status === 'partly_settled' ? 'is-active'
          : payout.status === 'review' || payout.status === 'reversed' ? 'is-error' : '';
        const stepper = `<div class="payout-stepper" aria-label="Payout approval steps">
          <div class="payout-step ${step1}"><span class="payout-step-num">Step 1</span><span class="payout-step-label">Requested</span></div>
          <div class="payout-step ${step2}"><span class="payout-step-num">Step 2</span><span class="payout-step-label">${payout.hold_reason ? 'On hold' : payout.decision === 'declined' ? 'Declined' : payout.status === 'cancelled' ? 'Cancelled' : 'Admin review'}</span></div>
          <div class="payout-step ${step3}"><span class="payout-step-num">Step 3</span><span class="payout-step-label">${isRoute ? 'Razorpay release' : 'UTR transfer'}</span></div>
          <div class="payout-step ${step4}"><span class="payout-step-num">Step 4</span><span class="payout-step-label">${isRoute ? 'Settled' : 'Recorded'}</span></div>
        </div>`;
        present(admin ? payout.shop_name : `Payout #${payout.id.slice(0, 8).toUpperCase()}`, `
          <p class="muted">${escape(time(payout.created))} · ${payout.mode === 'live' ? 'Live Mode' : 'Test Mode'} · ${isRoute ? `Account ending ${escape(payout.account_id.slice(-6))}` : 'Platform merchant transfer'}</p>
          ${status(payoutLabel(payout), payout.status)}
          ${stepper}
          ${moneySummary(payout.gross, payout.fee, payout.net)}
          ${destBlock}
          ${payout.transfer_reference ? `<p class="muted"><strong>Transfer reference / UTR:</strong> <code>${escape(payout.transfer_reference)}</code></p>` : ''}
          ${payout.decision_reason ? `<p class="muted">${escape(payout.decision_reason)}</p>` : ''}
          ${payout.hold_reason ? `<p class="muted">${escape(payout.hold_reason)}</p>` : ''}
          <div class="table-wrap"><table class="finance-table"><thead><tr><th>Order</th><th class="finance-number">Gross</th><th class="finance-number">Charge</th><th class="finance-number">Net</th><th>Settlement</th></tr></thead>
          <tbody>${payout.orders.map(order => `<tr><td>#${escape(order.order_id.slice(0, 8).toUpperCase())}</td>
            <td class="finance-number">${money(order.gross)}</td>
            <td class="finance-number">${money(order.fee ?? (order.gross - order.net))}</td>
            <td class="finance-number"><strong>${money(order.net)}</strong></td>
            <td>${escape(order.settlement_id && order.settlement_state === 'settled' && order.state === 'released' ? (isRoute ? 'Settled' : 'Transferred') : itemStatuses[order.state])}
              ${order.settlement_id ? `<span class="finance-subline">${escape(order.settlement_id)}</span>` : ''}
              ${order.error_message || order.review_reason ? `<span class="finance-subline">${escape(order.error_message || order.review_reason)}</span>` : ''}
            </td></tr>`).join('')}</tbody></table></div>
          ${controls}`);
        dialog.querySelectorAll('[data-copy-text]').forEach(copyBtn => {
          copyBtn.onclick = async () => {
            await navigator.clipboard?.writeText(copyBtn.dataset.copyText).catch(() => {});
            notify('Copied to clipboard.');
          };
        });
        const decide = async (decision, reason, transferReference) => {
          await api(`${path}/decision`, { method: 'POST', body: { decision, reason, ...(transferReference ? { transferReference } : {}), confirmed: true, expectedNet: payout.net } });
          dialog.close();
          const messages = {
            approve: isRoute ? 'Payout approved. Razorpay releases will be checked in the background.' : 'Transfer recorded with your reference.',
            decline: 'Payout declined. Eligible orders are available again.',
            hold: 'Payout put on hold.', resume: 'Payout review resumed.'
          };
          notify(messages[decision]);
          await reload();
        };
        const approve = document.querySelector('#payout-approve');
        if (approve) approve.onclick = () => {
          const refEl = document.querySelector('#payout-transfer-ref');
          const ref = refEl ? refEl.value.trim() : undefined;
          if (!isRoute && (!ref || ref.length < 4)) {
            const err = dialog.querySelector('#payout-dialog-error');
            err.textContent = 'Enter the UPI/bank transfer reference or UTR (at least 4 characters).';
            err.hidden = false;
            refEl?.focus();
            return;
          }
          dialogAction(approve, () => decide('approve', null, ref));
        };
        const hold = document.querySelector('#payout-hold');
        if (hold) hold.onclick = () => {
          hold.parentElement.innerHTML = `<form id="payout-hold-form">
            <label class="field">Reason for hold (shown to shop)<input name="reason" required minlength="5" maxlength="300" placeholder="e.g. Verifying bank UTR or order dispute"></label>
            <button class="secondary" type="submit">Confirm hold</button>
          </form>`;
          const holdForm = document.querySelector('#payout-hold-form');
          holdForm.onsubmit = event => {
            event.preventDefault();
            dialogAction(event.submitter, () => decide('hold', new FormData(holdForm).get('reason')));
          };
          holdForm.elements.reason.focus();
        };
        const resume = document.querySelector('#payout-resume');
        if (resume) resume.onclick = () => dialogAction(resume, () => decide('resume'));
        const decline = document.querySelector('#payout-decline');
        if (decline) decline.onclick = () => {
          decline.parentElement.innerHTML = `<form id="payout-decline-form">
            <label class="field">Reason shown to shop<input name="reason" required minlength="5" maxlength="300"></label>
            <button class="danger" type="submit">Decline request</button>
          </form>`;
          const declineForm = document.querySelector('#payout-decline-form');
          declineForm.onsubmit = event => {
            event.preventDefault();
            dialogAction(event.submitter, () => decide('decline', new FormData(declineForm).get('reason')));
          };
          declineForm.elements.reason.focus();
        };
        const retry = document.querySelector('#payout-retry');
        if (retry) retry.onclick = () => dialogAction(retry, async () => {
          await api(`${path}/retry`, { method: 'POST' });
          dialog.close();
          notify('Queued a provider check before retrying the release.');
          await reload();
        });
        const cancel = document.querySelector('#payout-cancel');
        if (cancel) cancel.onclick = () => dialogAction(cancel, async () => {
          if (!confirm('Cancel this payout request and release its eligible orders?')) return;
          await api(`${path}/cancel`, { method: 'POST', body: { confirmed: true } });
          dialog.close();
          await reload();
        });
      });
    }
  }
  return { html, bind };
}
