import { randomUUID } from 'node:crypto';

const now = () => new Date().toISOString();
const liability = ['shop_pending', 'shop_available', 'shop_reserved', 'shop_on_hold'];
const ratio = (amount, share, gross) => Number(BigInt(amount) * BigInt(share) / BigInt(gross));

export function shopLedger({ db }) {
  async function sync(tx, orderId) {
    await tx.query('UPDATE orders SET id=id WHERE id=$1', [orderId]);
    const [order] = await tx.query(`SELECT o.id,o.shop_id,o.status,o.amount,o.payment,t.reference AS payment_id,
      f.mode,f.route_account_id,f.transfer_amount,f.transfer_state,f.settlement_state,f.settlement_id,f.reversed_amount,
      f.review_reason,i.payout_id,i.state AS payout_state,h.payout_id AS payout_hold,r.state AS refund_state,
      COALESCE(rr.amount,0) AS refunded_amount,rr.reference AS refund_reference,
      CASE WHEN EXISTS (SELECT id FROM order_gateway_refunds WHERE order_id=o.id AND state='pending') THEN 1 ELSE 0 END AS refund_pending,
      CASE WHEN EXISTS (SELECT id FROM order_gateway_disputes WHERE order_id=o.id AND state<>'won') THEN 1 ELSE 0 END AS disputed
      FROM orders o JOIN transactions t ON t.order_id=o.id AND t.method='online'
      JOIN order_gateway_finance f ON f.order_id=o.id
      LEFT JOIN shop_payout_items i ON i.order_id=o.id AND i.state<>'declined'
      LEFT JOIN shop_payout_holds h ON h.payout_id=i.payout_id
      LEFT JOIN order_refund_requests r ON r.order_id=o.id
      LEFT JOIN refunds rr ON rr.order_id=o.id AND rr.state='completed' AND rr.method='online'
      WHERE o.id=$1 AND o.method='online'`, [orderId]);
    if (!order) return;

    const gross = Number(order.amount);
    const hasSplit = Boolean(order.route_account_id || (order.transfer_amount !== null && order.transfer_amount !== undefined && Number(order.transfer_amount) > 0));
    const net = hasSplit ? Number(order.transfer_amount) : 0;
    const fee = hasSplit ? gross - net : 0;
    if (!Number.isSafeInteger(gross) || gross <= 0 || !Number.isSafeInteger(net) || net < 0 || net > gross ||
        (hasSplit && net === 0)) throw new Error('Invalid captured shop financial amounts.');

    const balances = new Map();
    const adjust = (account, delta) => balances.set(account, (balances.get(account) ?? 0) + delta);
    const entries = await tx.query('SELECT operation,debit,credit,amount FROM shop_finance_postings WHERE order_id=$1', [orderId]);
    let previousRefund = 0, previousRecovery = 0;
    for (const row of entries) {
      const amount = Number(row.amount);
      adjust(row.debit, -amount);
      adjust(row.credit, amount);
      if (row.operation.startsWith('refund:')) previousRefund += amount;
      if (row.operation.startsWith('recovery:')) previousRecovery += amount;
    }

    async function post(operation, debit, credit, amount, source) {
      if (!amount) return;
      const rows = await tx.query(`INSERT INTO shop_finance_postings (id,shop_id,order_id,mode,operation,source,debit,credit,amount,created)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(order_id,operation) DO NOTHING RETURNING id`,
      [randomUUID(), order.shop_id, orderId, order.mode, operation, source, debit, credit, amount, now()]);
      if (!rows.length) return;
      adjust(debit, -amount);
      adjust(credit, amount);
    }

    if (!entries.length) {
      if (hasSplit) {
        await post('capture:shop', 'gateway_clearing', 'shop_pending', net, order.payment_id);
        await post('capture:fee', 'gateway_clearing', 'platform_fee', fee, order.payment_id);
      } else {
        await post('capture:merchant', 'gateway_clearing', 'merchant_collections', gross, order.payment_id);
      }
    }

    if (order.settlement_state === 'settled' && order.settlement_id && order.transfer_state === 'processed' &&
        Number(order.reversed_amount) === 0 && !entries.some(row => row.operation.startsWith('settlement:'))) {
      let outstanding = net;
      for (const account of liability) {
        const amount = balances.get(account) ?? 0;
        await post(`settlement:${account}`, account, 'gateway_clearing', amount, order.settlement_id);
        outstanding -= amount;
      }
      await post('settlement:recovery', 'shop_recovery', 'gateway_clearing', outstanding, order.settlement_id);
    }

    const refunded = Math.min(gross, Number(order.refunded_amount));
    if (refunded > previousRefund) {
      const delta = refunded - previousRefund;
      const source = order.refund_reference ?? order.payment_id;
      if (!hasSplit) {
        await post(`refund:${refunded}:merchant`, 'merchant_collections', 'gateway_clearing', delta, source);
      } else {
        const feeDelta = ratio(refunded, fee, gross) - ratio(previousRefund, fee, gross);
        await post(`refund:${refunded}:fee`, 'platform_fee', 'gateway_clearing', feeDelta, source);
        let remainder = delta - feeDelta;
        for (const account of liability) {
          const amount = Math.min(remainder, balances.get(account) ?? 0);
          await post(`refund:${refunded}:${account}`, account, 'gateway_clearing', amount, source);
          remainder -= amount;
        }
        await post(`refund:${refunded}:recovery`, 'shop_recovery', 'gateway_clearing', remainder, source);
      }
    }

    const recoveryDelta = Math.min(Math.max(0, Number(order.reversed_amount) - previousRecovery), Math.max(0, -(balances.get('shop_recovery') ?? 0)));
    await post(`recovery:${previousRecovery + recoveryDelta}`, 'gateway_clearing', 'shop_recovery', recoveryDelta, order.settlement_id ?? order.payment_id);

    if (!hasSplit) return;
    const held = order.payout_hold || order.payout_state === 'review' || order.disputed || order.refund_pending ||
      order.refund_state && order.refund_state !== 'rejected' || refunded || Number(order.reversed_amount) ||
      order.review_reason || !['awaiting_payment','queued','printing','awaiting_confirmation','completed'].includes(order.status) ||
      (order.settlement_state === 'pending' && !order.payout_id);
    const bucket = held ? 'shop_on_hold' : order.payout_id ? 'shop_reserved' :
      order.status === 'completed' && order.transfer_state === 'processed' && order.settlement_state === 'on_hold'
        ? 'shop_available' : 'shop_pending';
    for (const account of liability) {
      if (account !== bucket) {
        await post(`move:${randomUUID()}`, account, bucket, balances.get(account) ?? 0, order.payout_id ?? order.id);
      }
    }
  }

  async function backfill() {
    const rows = await db.query(`SELECT f.order_id FROM order_gateway_finance f
      JOIN transactions t ON t.order_id=f.order_id AND t.method='online'
      WHERE NOT EXISTS (SELECT id FROM shop_finance_postings WHERE order_id=f.order_id)
      ORDER BY t.created,t.id LIMIT 25`);
    for (const { order_id: id } of rows) await db.transaction(tx => sync(tx, id));
  }

  async function summary(mode, shopId = null) {
    const rows = await db.query(`SELECT debit,credit,
      CASE WHEN operation LIKE 'capture:%' THEN 'capture' WHEN operation LIKE 'settlement:%' THEN 'settlement'
        WHEN operation LIKE 'refund:%' THEN 'refund' ELSE 'other' END AS activity,
      SUM(amount) AS amount FROM shop_finance_postings
      WHERE mode=$1${shopId ? ' AND shop_id=$2' : ''} GROUP BY debit,credit,activity`, shopId ? [mode, shopId] : [mode]);
    const result = { captured: 0, fee: 0, pending: 0, available: 0, reserved: 0, held: 0, settled: 0, refunds: 0, recovery: 0 };
    const accounts = {
      platform_fee: 'fee', shop_pending: 'pending', shop_available: 'available',
      shop_reserved: 'reserved', shop_on_hold: 'held', shop_recovery: 'recovery'
    };
    for (const row of rows) {
      const amount = Number(row.amount);
      if (accounts[row.debit]) result[accounts[row.debit]] -= amount;
      if (accounts[row.credit]) result[accounts[row.credit]] += amount;
      if (row.activity === 'capture') result.captured += amount;
      else if (row.activity === 'settlement') result.settled += amount;
      else if (row.activity === 'refund') result.refunds += amount;
    }
    result.recovery = -result.recovery;
    return result;
  }

  async function statement(mode, shopId, page) {
    const offset = (page - 1) * 50;
    const rows = await db.query(`SELECT id,shop_id,order_id,operation,source,debit,credit,amount,created
      FROM shop_finance_postings WHERE mode=$1${shopId ? ' AND shop_id=$3' : ''}
      ORDER BY created DESC,id DESC LIMIT 51 OFFSET $2`, shopId ? [mode, offset, shopId] : [mode, offset]);
    return { rows: rows.slice(0, 50), page, hasMore: rows.length > 50 };
  }

  return { sync, backfill, summary, statement };
}
