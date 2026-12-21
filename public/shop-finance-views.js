export function balanceCards(balances, money, { admin = false } = {}) {
  if (!balances) return '';
  const cards = [
    ['Captured','captured'], [admin ? 'SmartPrint fees' : 'Platform fees','fee'], ['Pending','pending'],
    ['Available in journal','available'], ['Reserved','reserved'], ['On hold','held'],
    ['Settled','settled'], ['Refunded','refunds'], ['Recovery due','recovery']
  ];
  return `<section class="panel finance-panel" aria-label="Financial balances"><h2>Balances</h2>
    <dl class="finance-breakdown finance-summary">${cards.map(([label,key]) =>
      `<div><dt>${label}</dt><dd>${money(balances[key])}</dd></div>`).join('')}</dl></section>`;
}

export async function financeSupplement({ api, base, section, page, data, money, time, escape, reload, notify, busy, admin, selectedMode: mode }) {
  const validSection = ['ledger','reconcile','bank','fees'];
  if (!validSection.includes(section)) return null;
  if (section === 'ledger') {
    const journal = await api(`${base}/ledger?page=${page}&mode=${mode}`);
    return { html: `${balanceCards(journal.balances, money, { admin })}
      <section class="panel finance-panel"><div class="finance-heading"><h2>Journal</h2>
      <a class="secondary small" href="${base}/ledger?page=${page}&amp;mode=${mode}&amp;format=csv">Download this page</a></div>
      ${journal.rows.length ? `<div class="table-wrap"><table class="finance-table"><thead>
        <tr><th>Order</th><th>Debit</th><th>Credit</th><th>Amount</th><th>Evidence</th></tr></thead><tbody>
        ${journal.rows.map(row => `<tr><td>${escape(row.order_id)}<span class="finance-subline">${escape(time(row.created))}</span></td>
          <td>${escape(row.debit.replaceAll('_',' '))}</td><td>${escape(row.credit.replaceAll('_',' '))}</td>
          <td>${money(Number(row.amount))}</td><td>${escape(row.source)}</td></tr>`).join('')}
        </tbody></table></div>` : '<p class="muted">No posted entries in this mode.</p>'}
      ${journal.hasMore || page > 1 ? `<div class="row spaced"><button id="finance-prev" class="secondary" ${page === 1 ? 'disabled' : ''}>Previous</button><span>Page ${page}</span>
        <button id="finance-next" class="secondary" ${journal.hasMore ? '' : 'disabled'}>Next</button></div>` : ''}</section>` };
  }
  if (section === 'bank') {
    const result = await api(base + '/bank');
    if (!result.route && !data.route) {
      const pd = result.payoutDestination;
      const activeMethod = pd?.method === 'bank' ? 'bank' : 'upi';
      return {
        html: `<section class="panel finance-panel"><h2>Bank &amp; UPI payout settings</h2>
          <p class="muted">Online customer payments are collected by SmartPrint via Razorpay and transferred to your saved UPI ID or bank account after you submit a payout request.</p>
          ${pd ? `<div class="notice-inline" style="margin-bottom:14px;">
            <strong>Current payout destination:</strong>
            ${pd.method === 'bank'
              ? `${escape(pd.account_holder || '')} · ${escape(pd.bank_name || 'Bank')} · Ending ••••${escape(pd.account_number_last4 || '')} · IFSC ${escape(pd.ifsc || '')}`
              : `UPI ID <code>${escape(pd.upi_id || '')}</code>${pd.inherited ? ' (from shop payment settings — click Save to confirm)' : ''}`}
          </div>` : ''}
          <form id="finance-payout-dest-form">
            <div class="fields">
              <label class="field">Transfer method
                <select name="method" id="payout-dest-method">
                  <option value="upi" ${activeMethod === 'upi' ? 'selected' : ''}>UPI ID (GPay, PhonePe, Paytm, BHIM)</option>
                  <option value="bank" ${activeMethod === 'bank' ? 'selected' : ''}>Bank Account (NEFT / IMPS)</option>
                </select>
              </label>
              <label class="field" data-dest-field="upi">UPI ID<input name="upiId" value="${escape(pd?.upi_id || '')}" placeholder="shop@okaxis" maxlength="120"></label>
              <label class="field" data-dest-field="bank">Account holder name<input name="accountHolder" value="${escape(pd?.account_holder || '')}" maxlength="100"></label>
              <label class="field" data-dest-field="bank">Bank name<input name="bankName" value="${escape(pd?.bank_name || '')}" maxlength="100"></label>
              <label class="field" data-dest-field="bank">Account number<input name="accountNumber" placeholder="${pd?.account_number_last4 ? `••••${escape(pd.account_number_last4)} (enter full number to update)` : 'Enter account number'}" maxlength="22" autocomplete="off"></label>
              <label class="field" data-dest-field="bank">IFSC code<input name="ifsc" value="${escape(pd?.ifsc || '')}" placeholder="SBIN0001234" maxlength="11" style="text-transform:uppercase"></label>
            </div>
            <button type="submit" class="primary">Save payout destination</button>
          </form>
        </section>`,
        bind() {
          const form = document.querySelector('#finance-payout-dest-form');
          const methodSel = document.querySelector('#payout-dest-method');
          const syncFields = () => {
            const isBank = methodSel.value === 'bank';
            form.querySelectorAll('[data-dest-field="upi"]').forEach(el => { el.hidden = isBank; });
            form.querySelectorAll('[data-dest-field="bank"]').forEach(el => { el.hidden = !isBank; });
          };
          methodSel.onchange = syncFields;
          syncFields();
          form.onsubmit = event => {
            event.preventDefault();
            const fd = new FormData(form);
            busy(event.submitter, async () => {
              await api(base + '/bank', { method: 'POST', body: {
                method: fd.get('method'),
                upiId: fd.get('upiId'),
                accountHolder: fd.get('accountHolder'),
                bankName: fd.get('bankName'),
                accountNumber: fd.get('accountNumber'),
                ifsc: fd.get('ifsc')
              } });
              notify('Payout destination saved.');
              await reload();
            });
          };
        }
      };
    }
    return {
      html: `<section class="panel finance-panel"><h2>Bank &amp; payout settings</h2>
        <p>${result.destination?.enabled ? 'Verified Razorpay destination' : 'Bank verification required'}
          ${result.destination ? `· Linked account ending ${escape(result.destination.account_id.slice(-6))}` : ''}</p>
        <p class="muted">Complete bank onboarding or update your bank details in Razorpay. Request verification before changing your destination. New online checkout and payout releases pause while the admin reviews the change.</p>
        ${data.route && data.mode !== 'disabled' && !result.reviews.some(review => review.status === 'pending')
          ? '<button id="finance-bank-review" type="button" class="primary">Request bank verification</button>' : ''}
        ${result.reviews.map(review => `<div class="finance-batch"><strong>${escape(review.status)}</strong>
          <span>${escape(time(review.requested_at))}</span><span>${escape(review.reason ?? '')}</span></div>`).join('')}
        </section>`,
      bind() {
        const button = document.querySelector('#finance-bank-review');
        if (button) button.onclick = () => busy(button, async () => {
          if (!confirm('Pause online checkout and payout releases while the admin verifies your bank destination?')) return;
          await api(base + '/bank', { method: 'POST', body: {} });
          notify('Bank verification requested.');
          await reload();
        });
      }
    };
  }
  if (section === 'fees') {
    const result = await api(base + '/fee-rules');
    const settlementDays = Number.isInteger(result.settlementDays) ? result.settlementDays : 2;
    const defaultPct = (result.defaultFeeBps ?? 500) / 100;
    const latestCompany = result.rules.find(r => !r.shop_id);
    const currentPct = latestCompany ? (latestCompany.percentage_bps / 100) : defaultPct;
    return {
      html: `<section class="panel finance-panel"><h2>Settlement schedule (T+N)</h2>
        <p class="muted">Completed online orders unlock for shop payout requests after <strong>T+${settlementDays}</strong> business days (Mon–Fri). Changes take effect immediately for pending and future payouts.</p>
        ${data.mode !== 'disabled' ? `<form id="finance-settlement-policy" style="margin-bottom:18px;"><div class="fields">
          <label class="field">Settlement hold (business days)<input name="settlementDays" type="number" min="0" max="30" step="1" value="${settlementDays}" required></label>
        </div><button class="primary" type="submit">Save settlement schedule</button>
        ${result.settlementUpdatedAt ? `<span class="muted small" style="margin-left:10px;">Last updated ${escape(time(result.settlementUpdatedAt))}</span>` : ''}</form>` : ''}
        <hr style="margin:18px 0;border:0;border-top:1px solid var(--border, #e2e8f0);">
        <h2>Platform fee rules</h2>
        <p class="muted">Default platform charge is <strong>${defaultPct}%</strong> when no rule is published. Currently active company rate: <strong>${currentPct}%</strong>. A shop rule overrides the company rule. Once a Razorpay order is created, its fee is locked.</p>
        ${data.mode !== 'disabled' ? `<form id="finance-fee-rule"><div class="fields">
          <label class="field">Scope<select name="shopId"><option value="">Company default</option>
            ${data.shops.map(shop => `<option value="${escape(shop.id)}">${escape(shop.name)}</option>`).join('')}</select></label>
          <label class="field">Percentage (%)<input name="percentage" type="number" min="0" max="99.99" step="0.01" value="${currentPct}" required></label>
          <label class="field">Fixed fee (₹)<input name="fixed" type="number" min="0" step="0.01" value="0" required></label>
          <label class="field">Minimum fee (₹)<input name="min" type="number" min="0" step="0.01" value="0" required></label>
          <label class="field">Maximum fee (₹)<input name="max" type="number" min="0" step="0.01"></label>
          <label class="field">Effective time<input name="effective" type="datetime-local"></label>
          </div><button class="primary" type="submit">Publish rule</button></form>` : ''}
        ${result.rules.length ? `<div class="table-wrap"><table class="finance-table"><thead><tr>
          <th>Scope</th><th>Percentage</th><th>Fixed</th><th>Minimum</th><th>Maximum</th><th>Effective</th>
          </tr></thead><tbody>${result.rules.map(rule => `<tr>
          <td>${escape(data.shops.find(shop => shop.id === rule.shop_id)?.name ?? 'Company')}</td>
          <td>${rule.percentage_bps / 100}%</td><td>${money(rule.fixed_paise)}</td><td>${money(rule.min_paise)}</td>
          <td>${rule.max_paise === null ? '—' : money(rule.max_paise)}</td><td>${escape(time(rule.effective_at))}</td>
          </tr>`).join('')}</tbody></table></div>` : `<p class="muted">No custom fee rules published yet — using the ${defaultPct}% default platform charge.</p>`}</section>`,
      bind() {
        const policyForm = document.querySelector('#finance-settlement-policy');
        if (policyForm) {
          policyForm.onsubmit = event => {
            event.preventDefault();
            const days = Number(new FormData(policyForm).get('settlementDays'));
            busy(event.submitter, async () => {
              await api(base + '/settlement-policy', { method: 'PUT', body: { settlementDays: days } });
              notify(`Settlement schedule updated to T+${days}.`);
              await reload();
            });
          };
        }
        const form = document.querySelector('#finance-fee-rule');
        if (!form) return;
        form.onsubmit = event => {
          event.preventDefault();
          const fields = new FormData(form);
          const getPaise = name => Math.round(Number(fields.get(name)) * 100);
          busy(event.submitter, async () => {
            await api(base + '/fee-rules', { method: 'POST', body: {
              shopId: fields.get('shopId'), percentageBps: getPaise('percentage'), fixedPaise: getPaise('fixed'),
              minPaise: getPaise('min'), maxPaise: fields.get('max') ? getPaise('max') : null,
              effectiveAt: fields.get('effective') ? new Date(fields.get('effective')).toISOString() : null
            } });
            notify('Fee rule published.');
            await reload();
          });
        };
      }
    };
  }
  const result = await api(`${base}/reconciliation?mode=${mode}`);
  const company = result.company;
  return {
    html: `<section class="panel finance-panel"><h2>Reconciliation</h2>
      <p class="muted">Review mismatches and match processed Razorpay settlements to verified bank credits.</p>
      ${data.mode === mode ? `<form id="finance-settlement-evidence"><div class="fields">
        <label class="field">Account<select name="scope"><option value="company">Company bank</option><option value="shop">Linked shop bank</option></select></label>
        <label class="field">Settlement ID<input name="settlementId" required placeholder="setl_…" maxlength="72"></label>
        <label class="field">Bank UTR<input name="utr" required maxlength="80"></label>
        <label class="field">Amount credited (₹)<input name="amount" type="number" min="0.01" step="0.01" required></label>
        <label class="field">Bank credit date<input name="creditedOn" type="date" required></label>
        </div><label><input type="checkbox" required> I checked the bank statement</label>
        <button class="primary" type="submit">Match bank credit</button></form>` : ''}
      ${result.cases.length ? `<div class="table-wrap"><table class="finance-table"><thead>
        <tr><th>Shop and order</th><th>Provider references</th><th>Review</th></tr></thead><tbody>
        ${result.cases.map(item => `<tr><td><strong>${escape(item.shop_name)}</strong><span class="finance-subline">${escape(item.id)}</span></td>
          <td>${[item.payment_id,item.transfer_id,item.settlement_id].filter(Boolean).map(id => `<span class="finance-subline">${escape(id)}</span>`).join('')}</td>
          <td>${item.issues.map(issue => `<div>${escape(issue)}</div>`).join('')}</td></tr>`).join('')}
        </tbody></table></div>` : '<p class="muted">No open reconciliation cases in this mode.</p>'}</section>
      <section class="panel finance-panel"><h2>Company settlement report</h2>
        ${company.run ? `<p>${escape(company.run.day)} · ${company.run.completed_at ? 'Provider import complete' : 'Import pending'}
          ${company.run.error ? `· ${escape(company.run.error)}` : ''}</p>` : '<p class="muted">No provider settlement report has been imported.</p>'}
        ${company.unmatched.length ? `<div class="table-wrap"><table class="finance-table"><thead>
          <tr><th>Provider record</th><th>Settlement</th><th>Amount</th><th>Razorpay fee and tax</th><th>Review</th></tr></thead><tbody>
          ${company.unmatched.map(row => `<tr><td>${escape(row.provider_id)}</td><td>${escape(row.settlement_id)}</td>
            <td>${money(Number(row.amount))}</td><td>${money(Number(row.fee))} and ${money(Number(row.tax))}</td>
            <td>${row.recorded_amount === null ? 'Check unmatched provider record' : Number(row.recorded_amount) !== Number(row.amount) ? 'Amount differs' : 'Bank credit needs matching'}</td></tr>`).join('')}
          </tbody></table></div>` : ''}</section>`,
    bind() {
      const form = document.querySelector('#finance-settlement-evidence');
      if (!form) return;
      form.onsubmit = event => {
        event.preventDefault();
        const fields = Object.fromEntries(new FormData(form));
        busy(event.submitter, async () => {
          await api(base + '/settlement-evidence', { method: 'POST', body: {
            ...fields, amount: Math.round(Number(fields.amount) * 100), confirmed: true
          } });
          notify('Bank credit matched.');
          await reload();
        });
      };
    }
  };
}
