const now = () => new Date().toISOString();
const indiaDay = offset => new Date(Date.now() + (330 - offset * 1440) * 60000).toISOString().slice(0, 10);
const retryAt = minutes => new Date(Date.now() + minutes * 60000).toISOString();
const providerId = value => typeof value === 'string' && /^[a-z]+_[A-Za-z0-9_]{1,72}$/.test(value);
const batchSize = 100;

export function shopSettlementRecon({ db, config, gateway }) {
  async function processDue() {
    if (!config.payments || !process.env.RAZORPAY_WEBHOOK_SECRET) return;
    for (const offset of [3, 2, 1]) {
      await db.query(`INSERT INTO shop_reconciliation_runs (mode,day,next_check) VALUES ($1,$2,$3)
        ON CONFLICT(mode,day) DO NOTHING`, [config.paymentMode, indiaDay(offset), now()]);
    }
    const [candidate] = await db.query(`SELECT day FROM shop_reconciliation_runs
      WHERE mode=$1 AND completed_at IS NULL AND next_check<=$2 ORDER BY day LIMIT 1`, [config.paymentMode, now()]);
    if (!candidate) return;
    const lease = retryAt(3);
    const [run] = await db.query(`UPDATE shop_reconciliation_runs SET next_check=$1
      WHERE mode=$2 AND day=$3 AND completed_at IS NULL AND next_check<=$4 RETURNING mode,day,cursor`,
    [lease, config.paymentMode, candidate.day, now()]);
    if (!run) return;
    const [year,month,day] = run.day.split('-');
    const query = new URLSearchParams({ year, month, day, count: String(batchSize), skip: String(run.cursor) });
    try {
      const provider = await gateway('/v1/settlements/recon/combined?' + query);
      if (!Array.isArray(provider.items) || provider.items.length > batchSize) throw new Error('Unexpected settlement page.');
      await db.transaction(async tx => {
        const [claimed] = await tx.query(`UPDATE shop_reconciliation_runs SET cursor=$1,next_check=$2,completed_at=$3,error=NULL
          WHERE mode=$4 AND day=$5 AND next_check=$6 RETURNING day`,
        [run.cursor + provider.items.length, provider.items.length === batchSize ? now() : null,
          provider.items.length === batchSize ? null : now(), run.mode, run.day, lease]);
        if (!claimed) return;
        for (const item of provider.items) {
          if (item.currency !== 'INR' || !['payment','refund','transfer','adjustment'].includes(item.type) ||
              !providerId(item.entity_id) || !providerId(item.settlement_id) ||
              ![item.amount, item.fee ?? 0, item.tax ?? 0].every(value => Number.isSafeInteger(value) && value >= 0)) continue;
          await tx.query(`INSERT INTO shop_reconciliation_items (mode,day,kind,provider_id,settlement_id,amount,fee,tax)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(mode,day,kind,provider_id,settlement_id) DO NOTHING`,
          [run.mode, run.day, item.type, item.entity_id, item.settlement_id, item.amount, item.fee ?? 0, item.tax ?? 0]);
        }
      });
    } catch {
      await db.query(`UPDATE shop_reconciliation_runs SET next_check=$1,error=$2 WHERE mode=$3 AND day=$4 AND next_check=$5`,
        [retryAt(15), 'Razorpay did not confirm the reconciliation page. The worker will retry.', run.mode, run.day, lease]);
    }
  }

  async function latest(mode) {
    const [run] = await db.query('SELECT day,cursor,completed_at,error FROM shop_reconciliation_runs WHERE mode=$1 ORDER BY day DESC LIMIT 1', [mode]);
    if (!run) return { run: null, unmatched: [] };
    const unmatched = await db.query(`SELECT src.* FROM (
      SELECT i.kind,i.provider_id,i.settlement_id,i.amount,i.fee,i.tax,be.credited_on,
        CASE i.kind
          WHEN 'payment' THEN (SELECT t.amount FROM transactions t JOIN order_gateway_finance f ON f.order_id=t.order_id
            WHERE t.reference=i.provider_id AND t.method='online' AND f.mode=i.mode LIMIT 1)
          WHEN 'refund' THEN (SELECT r.amount FROM order_gateway_refunds r JOIN order_gateway_finance f ON f.order_id=r.order_id
            WHERE r.id=i.provider_id AND r.state='processed' AND f.mode=i.mode)
          WHEN 'transfer' THEN (SELECT f.transfer_amount FROM order_gateway_finance f WHERE f.transfer_id=i.provider_id AND f.mode=i.mode)
          ELSE NULL END AS recorded_amount
      FROM shop_reconciliation_items i LEFT JOIN shop_bank_settlement_evidence be
        ON be.mode=i.mode AND be.scope='company' AND be.settlement_id=i.settlement_id
      WHERE i.mode=$1 AND i.day=$2
    ) src WHERE recorded_amount IS NULL OR recorded_amount<>amount OR credited_on IS NULL
    ORDER BY settlement_id,kind,provider_id LIMIT 100`, [mode, run.day]);
    return { run, unmatched };
  }

  return { processDue, latest };
}
