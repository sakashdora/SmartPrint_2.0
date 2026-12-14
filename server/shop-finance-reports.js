const fail = (status, message) => Object.assign(new Error(message), { status });
const now = () => new Date().toISOString();
const columns = ['id','shop_id','order_id','operation','source','debit','credit','amount','created'];
const csvCell = value => {
  const text = String(value ?? '');
  const literal = /^[=+\-@\t\r]/.test(text.trimStart()) ? "'" + text : text;
  return '"' + literal.replaceAll('"', '""') + '"';
};

export function shopFinanceReports({ db, config, audit, ledger, gateway, requireGateway, settlementRecon }) {
  function mode(value) {
    const selected = value ?? (config.paymentMode === 'test' ? 'test' : 'live');
    if (!['test','live'].includes(selected)) throw fail(400, 'Choose Test or Live Mode.');
    return selected;
  }

  async function statement(req, res, shopId) {
    const selected = mode(req.query.mode);
    const page = Number(req.query.page ?? 1);
    if (!Number.isSafeInteger(page) || page < 1 || page > 100000) throw fail(400, 'Invalid journal page.');
    if (req.query.format === 'csv') {
      const { rows } = await ledger.statement(selected, shopId, page);
      res.attachment('smartprint-journal-' + selected + '-page-' + page + '.csv');
      return res.type('text/csv').send([columns.join(','), ...rows.map(row => columns.map(column => csvCell(row[column])).join(','))].join('\r\n'));
    }
    const [{ rows, hasMore }, balances] = await Promise.all([
      ledger.statement(selected, shopId, page),
      ledger.summary(selected, shopId)
    ]);
    res.json({ mode: selected, balances, rows, page, hasMore });
  }

  async function discrepancies(selected, shopId) {
    const rows = await db.query(`SELECT o.id,o.shop_id,s.name AS shop_name,o.payment,o.status,o.provider_order,o.amount,
      t.reference AS payment_id,f.transfer_id,f.transfer_state,f.settlement_id,f.settlement_state,f.review_reason,
      f.release_requested_at,be.credited_on AS bank_matched_on,
      CASE WHEN t.id IS NOT NULL AND NOT EXISTS (SELECT id FROM shop_finance_postings WHERE order_id=o.id) THEN 1 ELSE 0 END AS journal_missing,
      CASE WHEN EXISTS (SELECT id FROM audit WHERE target=o.id AND action='payment.additional_capture_requires_review') THEN 1 ELSE 0 END AS additional_capture,
      CASE WHEN EXISTS (SELECT id FROM order_gateway_disputes WHERE order_id=o.id AND state<>'won') THEN 1 ELSE 0 END AS disputed,
      CASE WHEN f.settlement_state='settled' AND NOT EXISTS (SELECT i.order_id FROM shop_payout_items i
        JOIN shop_payout_requests p ON p.id=i.payout_id WHERE i.order_id=o.id AND p.decision='approved') THEN 1 ELSE 0 END AS unapproved_settlement
      FROM orders o JOIN shops s ON s.id=o.shop_id JOIN order_gateway_finance f ON f.order_id=o.id
      LEFT JOIN transactions t ON t.order_id=o.id AND t.method='online'
      LEFT JOIN shop_bank_settlement_evidence be ON be.mode=f.mode AND be.scope='shop' AND be.settlement_id=f.settlement_id
      WHERE f.mode=$1 AND (f.review_reason IS NOT NULL OR o.status='payment_review' OR f.transfer_state IN ('failed','reversed','partially_reversed')
        OR (o.payment='pending' AND o.provider_order IS NOT NULL AND o.created<=$2)
        OR (t.id IS NOT NULL AND NOT EXISTS (SELECT id FROM shop_finance_postings WHERE order_id=o.id))
        OR (f.route_account_id IS NOT NULL AND f.settlement_state='settled' AND be.settlement_id IS NULL)
        OR (f.settlement_state='pending' AND f.release_requested_at<=$3)
        OR EXISTS (SELECT id FROM order_gateway_disputes WHERE order_id=o.id AND state<>'won')
        OR EXISTS (SELECT id FROM audit WHERE target=o.id AND action='payment.additional_capture_requires_review'))
      ${shopId ? 'AND o.shop_id=$4' : ''} ORDER BY o.created DESC,o.id DESC LIMIT 100`,
    [selected,new Date(Date.now() - 30 * 60000).toISOString(),new Date(Date.now() - 72 * 3600000).toISOString(), ...(shopId ? [shopId] : [])]);
    return rows.map(row => ({
      ...row,
      issues: [
        row.review_reason,
        row.status === 'payment_review' && 'Payment needs order review',
        row.payment === 'pending' && (String(row.provider_order).startsWith('creating:') ? 'Provider order creation needs reconciliation' : 'No capture recorded'),
        Boolean(row.journal_missing) && 'Capture has no journal posting',
        Boolean(row.additional_capture) && 'Additional provider capture requires review',
        Boolean(row.disputed) && 'Dispute or chargeback requires review',
        Boolean(row.unapproved_settlement) && 'Settlement lacks a SmartPrint approval',
        row.settlement_state === 'settled' && !row.bank_matched_on && 'Bank credit still needs matching',
        row.settlement_state === 'pending' && 'Bank settlement pending',
        ['failed','reversed','partially_reversed'].includes(row.transfer_state) && 'Transfer is ' + row.transfer_state.replaceAll('_', ' ')
      ].filter(Boolean)
    }));
  }

  function routes(app, { ownerShop }) {
    app.get('/api/owner/online-payments/ledger', async (req, res) => statement(req, res, (await ownerShop(req)).id));
    app.get('/api/admin/online-payments/ledger', async (req, res) => statement(req, res, req.query.shop));
    app.get('/api/admin/online-payments/reconciliation', async (req, res) => {
      const selected = mode(req.query.mode);
      const [cases, company] = await Promise.all([
        discrepancies(selected, req.query.shop),
        settlementRecon.latest(selected)
      ]);
      res.json({ mode: selected, cases, company });
    });
    app.post('/api/admin/online-payments/settlement-evidence', async (req, res) => {
      requireGateway();
      const { settlementId, utr, amount, creditedOn, scope, confirmed } = req.body;
      const bankDay = typeof creditedOn === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(creditedOn) ? new Date(creditedOn) : null;
      if (confirmed !== true || !['company','shop'].includes(scope) || !/^setl_[A-Za-z0-9_]{1,64}$/.test(String(settlementId)) ||
          typeof utr !== 'string' || !/^[A-Za-z0-9-]{5,80}$/.test(utr) || !Number.isSafeInteger(amount) || amount <= 0 ||
          !bankDay || !Number.isFinite(bankDay.getTime()) || bankDay.toISOString().slice(0, 10) !== creditedOn) {
        throw fail(400, 'Confirm the bank credit and enter its settlement ID, UTR, amount and credit date.');
      }
      let provider;
      if (scope === 'shop') {
        const result = await gateway('/v1/transfers?' + new URLSearchParams({ recipient_settlement_id: settlementId, 'expand[]': 'recipient_settlement' }));
        provider = result.items?.find(item => item.currency === 'INR' && item.recipient_settlement?.id === settlementId)?.recipient_settlement;
      } else {
        provider = await gateway('/v1/settlements/' + settlementId);
        if (provider.currency !== 'INR') throw fail(409, 'The Razorpay settlement is not in INR.');
      }
      if (provider?.id !== settlementId || provider.status !== 'processed' || provider.utr !== utr || provider.amount !== amount) {
        throw fail(409, 'The bank credit does not match the processed Razorpay settlement.');
      }
      const selected = config.paymentMode;
      await db.transaction(async tx => {
        const [inserted] = await tx.query(`INSERT INTO shop_bank_settlement_evidence (settlement_id,mode,scope,utr,amount,credited_on,actor,created)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(mode,scope,settlement_id) DO NOTHING RETURNING settlement_id`,
        [settlementId, selected, scope, utr, amount, creditedOn, req.user.id, now()]);
        if (inserted) return audit(tx, req.user.id, 'settlement.bank_credit_matched', settlementId);
        const [prior] = await tx.query('SELECT utr,amount,credited_on FROM shop_bank_settlement_evidence WHERE mode=$1 AND scope=$2 AND settlement_id=$3', [selected, scope, settlementId]);
        if (prior.utr !== utr || Number(prior.amount) !== amount || prior.credited_on !== creditedOn) throw fail(409, 'Different bank evidence already exists for this settlement.');
      });
      res.json({ ok: true });
    });
  }

  return { routes };
}
