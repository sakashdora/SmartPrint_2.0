import QRCode from 'qrcode';
import { createNotification } from './notifications.js';
import { decrypt, loadKey } from './security.js';

const fail = (status, message) => Object.assign(new Error(message), { status });
const now = () => new Date().toISOString();
const retryAfter = () => new Date(Date.now() + 120_000).toISOString();
const batchLimit = 200;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const isRouteAccount = id => /^acc_[A-Za-z0-9_]{1,64}$/.test(String(id || ''));

const cleanOrder = `o.status='completed' AND o.payment='paid' AND f.transfer_state='processed'
  AND f.reversed_amount=0 AND f.review_reason IS NULL
  AND EXISTS (SELECT id FROM transactions WHERE order_id=o.id AND shop_id=o.shop_id AND method='online' AND amount=o.amount)
  AND (f.route_account_id IS NULL OR EXISTS (SELECT account_id FROM shop_route_accounts WHERE shop_id=o.shop_id AND mode=f.mode AND enabled=1 AND account_id=f.route_account_id))
  AND NOT EXISTS (SELECT order_id FROM order_refund_requests WHERE order_id=o.id AND state<>'rejected')
  AND NOT EXISTS (SELECT id FROM order_gateway_refunds WHERE order_id=o.id AND state IN ('pending','processed'))
  AND NOT EXISTS (SELECT id FROM order_gateway_disputes WHERE order_id=o.id AND state<>'won')`;
const availableOrder = `${cleanOrder} AND f.settlement_state='on_hold' AND f.release_requested_at IS NULL
  AND f.transfer_amount>0
  AND NOT EXISTS (SELECT order_id FROM shop_payout_items WHERE order_id=o.id AND state<>'declined')`;
const amounts = rows => rows.reduce((total, row) => ({
  gross: total.gross + row.gross, fee: total.fee + row.gross - row.net, net: total.net + row.net
}), { gross: 0, fee: 0, net: 0 });

export function shopPayouts({ db, config, audit, release, syncLedger, activeFeeRule = null, settlementPolicy = null }) {
  const configured = () => config.payments && (config.route ? Boolean(process.env.RAZORPAY_WEBHOOK_SECRET) : true);
  const IST_OFFSET_MS = 330 * 60_000;
  function unlockAtIso(completedIso, settlementDays) {
    const startMs = Date.parse(completedIso);
    if (!Number.isFinite(startMs) || settlementDays <= 0) return new Date(Number.isFinite(startMs) ? startMs : Date.now()).toISOString();
    let cursor = startMs;
    let remaining = settlementDays;
    while (remaining > 0) {
      cursor += 86_400_000;
      const day = new Date(cursor + IST_OFFSET_MS).getUTCDay();
      if (day !== 0 && day !== 6) remaining -= 1;
    }
    return new Date(cursor).toISOString();
  }
  function isSettlementMature(completedIso, settlementDays, refMs = Date.now()) {
    if (settlementDays <= 0) return true;
    const unlockMs = Date.parse(unlockAtIso(completedIso, settlementDays));
    return Number.isFinite(unlockMs) && unlockMs <= refMs;
  }
  function requireMode(mode = config.paymentMode) {
    if (!configured()) throw fail(503, 'Configure Razorpay checkout before processing payouts.');
    if (mode !== config.paymentMode) throw fail(409, 'Use the Razorpay mode shown on this payout to process it.');
  }

  async function payoutDestinationOf(q, shopId, { maskAccount = false } = {}) {
    const [dest] = await q.query('SELECT method,upi_id,account_holder,bank_name,account_number,account_number_enc,account_number_last4,ifsc,updated_at FROM shop_payout_destinations WHERE shop_id=$1', [shopId]);
    if (dest) {
      let plainAccount = dest.account_number || null;
      if (!plainAccount && dest.account_number_enc && !maskAccount) {
        try {
          const parsed = JSON.parse(dest.account_number_enc);
          plainAccount = decrypt({ payload: Buffer.from(parsed.payload, 'hex'), iv: parsed.iv, tag: parsed.tag }, loadKey()).toString('utf8');
        } catch {
          plainAccount = null;
        }
      }
      const last4 = dest.account_number_last4 || (plainAccount ? String(plainAccount).slice(-4) : null);
      return {
        method: dest.method,
        upi_id: dest.upi_id || null,
        account_holder: dest.account_holder || null,
        bank_name: dest.bank_name || null,
        account_number: maskAccount ? (last4 ? `••••${last4}` : null) : plainAccount,
        account_number_last4: last4,
        ifsc: dest.ifsc || null,
        updated_at: dest.updated_at
      };
    }
    const [fallback] = await q.query("SELECT upi_id,payee FROM shop_payments WHERE shop_id=$1 AND COALESCE(upi_id,'')<>''", [shopId]);
    if (!fallback) return null;
    return { method: 'upi', upi_id: fallback.upi_id, account_holder: fallback.payee || null, bank_name: null, account_number: null, account_number_last4: null, ifsc: null, inherited: true };
  }

  async function availableSummary(shopId) {
    if (!configured()) return { batches: [], pendingSettlement: { count: 0, gross: 0, fee: 0, net: 0, nextUnlockAt: null }, settlementDays: 2 };
    const { settlementDays } = settlementPolicy ? await settlementPolicy(db) : { settlementDays: 2 };
    const rows = await db.query(`SELECT COALESCE(f.route_account_id, 'merchant:' || o.shop_id) AS account_id,
        o.id AS order_id, o.amount AS gross, f.transfer_amount AS net,
        COALESCE(o.completed_at, o.deleted_at, o.created) AS completed_at
      FROM orders o JOIN order_gateway_finance f ON f.order_id=o.id
      WHERE o.shop_id=$1 AND f.mode=$2 AND ${availableOrder}
      ORDER BY o.created, o.id`, [shopId, config.paymentMode]);

    const nowMs = Date.now();
    const mature = [];
    const pending = [];
    for (const row of rows) {
      const unlockAt = unlockAtIso(row.completed_at, settlementDays);
      if (isSettlementMature(row.completed_at, settlementDays, nowMs)) {
        mature.push(row);
      } else {
        pending.push({ ...row, unlockAt });
      }
    }

    const pendingSettlement = pending.reduce((acc, row) => ({
      count: acc.count + 1,
      gross: acc.gross + Number(row.gross),
      fee: acc.fee + Number(row.gross) - Number(row.net),
      net: acc.net + Number(row.net),
      nextUnlockAt: !acc.nextUnlockAt || row.unlockAt < acc.nextUnlockAt ? row.unlockAt : acc.nextUnlockAt
    }), { count: 0, gross: 0, fee: 0, net: 0, nextUnlockAt: null });

    const groups = Map.groupBy(mature, row => row.account_id);
    const batches = [...groups].map(([accountId, orders]) => {
      const slice = orders.slice(0, batchLimit);
      const totalsAll = amounts(orders.map(o => ({ gross: Number(o.gross), net: Number(o.net) })));
      const totalsSlice = amounts(slice.map(o => ({ gross: Number(o.gross), net: Number(o.net) })));
      return {
        accountId,
        orderIds: slice.map(o => o.order_id),
        ...totalsSlice,
        availableNet: totalsAll.net,
        availableCount: orders.length
      };
    });
    return { batches, pendingSettlement, settlementDays };
  }

  async function available(shopId) {
    return (await availableSummary(shopId)).batches;
  }

  async function list(filters = {}) {
    const values = [];
    const where = [];
    for (const [column, value] of [['p.shop_id', filters.shopId], ['p.id', filters.id], ['p.decision', filters.decision]]) {
      if (value) where.push(`${column}=$${values.push(value)}`);
    }
    const page = Number(filters.page ?? 1);
    if (!Number.isSafeInteger(page) || page < 1 || page > 100000) throw fail(400, 'Invalid payout page.');
    const offset = values.push((page - 1) * 25);
    const requests = await db.query(`SELECT p.id,p.shop_id,p.mode,p.account_id,p.decision,p.gross,p.fee,p.net,p.created,p.decided_at,p.decision_reason,
      p.transfer_reference,p.transferred_at,
      s.name AS shop_name,h.reason AS hold_reason,COUNT(i.order_id) AS order_count,
      SUM(CASE WHEN f.transfer_state='reversed' THEN 1 ELSE 0 END) AS reversed_count,
      CASE WHEN EXISTS (SELECT id FROM audit WHERE target=p.id AND action='payout.cancelled') THEN 1 ELSE 0 END AS cancelled,
      SUM(CASE WHEN f.settlement_state='settled' AND f.settlement_id IS NOT NULL AND f.transfer_state='processed' AND f.reversed_amount=0 AND o.payment='paid'
        AND NOT EXISTS (SELECT id FROM order_gateway_disputes WHERE order_id=o.id AND state<>'won')
        AND NOT EXISTS (SELECT id FROM order_gateway_refunds WHERE order_id=o.id AND state IN ('pending','processed')) THEN 1 ELSE 0 END) AS settled_count,
      SUM(CASE WHEN i.state='review' OR (i.state='released' AND (f.reversed_amount>0 OR f.transfer_state='failed' OR o.payment<>'paid'
        OR EXISTS (SELECT id FROM order_gateway_disputes WHERE order_id=o.id AND state<>'won')
        OR EXISTS (SELECT id FROM order_gateway_refunds WHERE order_id=o.id AND state IN ('pending','processed')))) THEN 1 ELSE 0 END) AS review_count,
      SUM(CASE WHEN i.state='released' THEN 1 ELSE 0 END) AS released_count
      FROM shop_payout_requests p JOIN shops s ON s.id=p.shop_id
      JOIN shop_payout_items i ON i.payout_id=p.id JOIN orders o ON o.id=i.order_id JOIN order_gateway_finance f ON f.order_id=i.order_id
      LEFT JOIN shop_payout_holds h ON h.payout_id=p.id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      GROUP BY p.id,s.name,h.reason
      ORDER BY CASE WHEN p.decision='requested' THEN 0 ELSE 1 END,p.created DESC,p.id DESC LIMIT 26 OFFSET $${offset}`, values);
    return {
      page, hasMore: requests.length > 25,
      rows: requests.slice(0, 25).map(row => {
        const gross = Number(row.gross), fee = Number(row.fee), net = Number(row.net);
        const orderCount = Number(row.order_count), settledCount = Number(row.settled_count);
        const reviewCount = Number(row.review_count), releasedCount = Number(row.released_count);
        let status = row.cancelled ? 'cancelled' : row.hold_reason && row.decision === 'requested' ? 'on_hold' : row.decision;
        if (status === 'approved') status = Number(row.reversed_count) === orderCount ? 'reversed' : reviewCount ? 'review' : settledCount === orderCount ? 'settled' :
          settledCount > 0 ? 'partly_settled' : releasedCount === orderCount ? 'bank_pending' : 'processing';
        return { ...row, gross, fee, net, orderCount, settledCount, reviewCount, releasedCount, status };
      })
    };
  }

  async function detail(id, shopId) {
    const { rows: [payout] } = await list({ id, shopId });
    if (!payout) throw fail(404, 'Payout request not found.');
    const [orderRows, payoutDestination] = await Promise.all([
      db.query(`SELECT i.order_id,i.gross,(i.gross - i.net) AS fee,i.net,i.state,i.error_message,f.transfer_id,f.settlement_id,f.settlement_state,f.review_reason
        FROM shop_payout_items i JOIN order_gateway_finance f ON f.order_id=i.order_id WHERE i.payout_id=$1 ORDER BY i.order_id`, [id]),
      isRouteAccount(payout.account_id) ? Promise.resolve(null) : payoutDestinationOf(db, payout.shop_id, { maskAccount: Boolean(shopId) })
    ]);
    const orders = orderRows.map(row => ({ ...row, gross: Number(row.gross), fee: Number(row.fee), net: Number(row.net) }));
    let upiPayUri = null;
    let upiQr = null;
    if (!shopId && payoutDestination?.method === 'upi' && payoutDestination.upi_id && payout.decision === 'requested') {
      const amountRupees = (Number(payout.net) / 100).toFixed(2);
      upiPayUri = `upi://pay?${new URLSearchParams({
        pa: payoutDestination.upi_id,
        pn: payoutDestination.account_holder || payout.shop_name || 'SmartPrint Shop',
        am: amountRupees,
        cu: 'INR',
        tn: `SmartPrint Payout ${payout.id.slice(0, 8).toUpperCase()}`
      }).toString()}`;
      try {
        upiQr = await QRCode.toDataURL(upiPayUri, { width: 280, margin: 2 });
      } catch {}
    }
    return { ...payout, payoutDestination, upiPayUri, upiQr, orders };
  }

  async function counts() {
    const rows = await db.query(`SELECT CASE
      WHEN p.decision='requested' AND h.payout_id IS NOT NULL THEN 'held'
      WHEN p.decision<>'approved' THEN p.decision
      WHEN EXISTS (SELECT i.order_id FROM shop_payout_items i JOIN orders o ON o.id=i.order_id
        JOIN order_gateway_finance f ON f.order_id=i.order_id WHERE i.payout_id=p.id
        AND (i.state='review' OR f.transfer_state IN ('failed','reversed','partially_reversed') OR o.payment='refunded')) THEN 'review'
      WHEN NOT EXISTS (SELECT i.order_id FROM shop_payout_items i JOIN order_gateway_finance f ON f.order_id=i.order_id
        WHERE i.payout_id=p.id AND (f.settlement_id IS NULL OR COALESCE(f.settlement_state,'')<>'settled'
          OR EXISTS (SELECT id FROM order_gateway_disputes WHERE order_id=i.order_id AND state<>'won')
          OR EXISTS (SELECT id FROM order_gateway_refunds WHERE order_id=i.order_id AND state IN ('pending','processed')))) THEN 'settled'
      ELSE 'processing' END AS status,COUNT(*) AS count
      FROM shop_payout_requests p LEFT JOIN shop_payout_holds h ON h.payout_id=p.id
      WHERE p.mode=$1 GROUP BY status`, [config.paymentMode]);
    return Object.fromEntries(rows.map(row => [row.status, Number(row.count)]));
  }

  async function request(shopId, actor, body) {
    requireMode();
    const { requestId, accountId, orderIds, expectedGross, expectedFee, expectedNet } = body;
    const validAccount = typeof accountId === 'string' && (isRouteAccount(accountId) || accountId === `merchant:${shopId}`);
    if (!uuid.test(String(requestId)) || !validAccount ||
        !Array.isArray(orderIds) || orderIds.length < 1 || orderIds.length > batchLimit ||
        orderIds.some(id => typeof id !== 'string' || !id || id.length > 100) || new Set(orderIds).size !== orderIds.length ||
        ![expectedGross, expectedFee, expectedNet].every(Number.isSafeInteger)) throw fail(400, 'Refresh the available payout and try again.');
    const ids = [...orderIds].sort();
    const params = [shopId, config.paymentMode, accountId, ...ids];
    const slots = ids.map((id, index) => '$' + (index + 4)).join(',');
    let createdTotals = null;
    try {
      await db.transaction(async tx => {
        await tx.query('UPDATE shops SET id=id WHERE id=$1', [shopId]);
        const [existing] = await tx.query('SELECT shop_id,mode,account_id,gross,fee,net FROM shop_payout_requests WHERE id=$1', [requestId]);
        if (existing) {
          if (existing.shop_id !== shopId || existing.mode !== config.paymentMode || existing.account_id !== accountId) throw fail(409, 'This payout request ID is already in use.');
          const saved = await tx.query('SELECT order_id FROM shop_payout_items WHERE payout_id=$1 ORDER BY order_id', [requestId]);
          if (saved.length === ids.length && saved.every((item, index) => item.order_id === ids[index]) &&
              Number(existing.gross) === expectedGross && Number(existing.fee) === expectedFee && Number(existing.net) === expectedNet) return;
          throw fail(409, 'This payout request ID is already in use.');
        }
        if (!isRouteAccount(accountId) && !(await payoutDestinationOf(tx, shopId))) {
          throw fail(409, 'Add your UPI ID or bank account under Bank settings before requesting a payout.');
        }
        for (const id of ids) await tx.query('UPDATE orders SET id=id WHERE id=$1 AND shop_id=$2', [id, shopId]);
        const { settlementDays } = settlementPolicy ? await settlementPolicy(tx) : { settlementDays: 2 };
        const selected = await tx.query(`SELECT o.id AS order_id,o.amount AS gross,f.transfer_amount AS net,
            COALESCE(o.completed_at, o.deleted_at, o.created) AS completed_at
          FROM orders o JOIN order_gateway_finance f ON f.order_id=o.id
          WHERE o.shop_id=$1 AND f.mode=$2 AND COALESCE(f.route_account_id, 'merchant:' || o.shop_id)=$3 AND o.id IN (${slots}) AND ${availableOrder}`, params);
        const nowMs = Date.now();
        const immature = selected.find(row => !isSettlementMature(row.completed_at, settlementDays, nowMs));
        if (immature) {
          throw fail(409, `One or more orders are still within the T+${settlementDays} settlement window and cannot be requested yet.`);
        }
        const totals = amounts(selected);
        if (selected.length !== ids.length || totals.gross !== expectedGross || totals.fee !== expectedFee || totals.net !== expectedNet) {
          throw fail(409, 'The eligible orders or amounts changed. Refresh the payout preview.');
        }
        await tx.query(`INSERT INTO shop_payout_requests (id,shop_id,mode,account_id,requested_by,gross,fee,net,created)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [requestId, shopId, config.paymentMode, accountId, actor, totals.gross, totals.fee, totals.net, now()]);
        for (const orderId of ids) {
          const row = selected.find(item => item.order_id === orderId);
          await tx.query("INSERT INTO shop_payout_items (payout_id,order_id,gross,net,state) VALUES ($1,$2,$3,$4,'reserved')", [requestId, row.order_id, row.gross, row.net]);
          await syncLedger(tx, orderId);
        }
        await audit(tx, actor, 'payout.requested', requestId);
        createdTotals = totals;
      });
    } catch (error) {
      if (error.code === '23505' || error.message.includes('UNIQUE constraint')) throw fail(409, 'An order is already reserved. Refresh the payout preview.');
      throw error;
    }
    if (createdTotals) {
      createNotification(db, {
        shopId,
        eventType: 'finance.payout_requested',
        title: 'Payout request submitted',
        body: `Payout #${requestId.slice(0, 8).toUpperCase()} for ₹${(createdTotals.net / 100).toFixed(2)} (${ids.length} ${ids.length === 1 ? 'order' : 'orders'}) sent for admin approval.`,
        data: { payoutId: requestId, net: createdTotals.net, fee: createdTotals.fee, orderCount: ids.length }
      }).catch(() => {});
    }
    return detail(requestId, shopId);
  }

  async function assertApproved(q, orderId, payoutId) {
    const [payout] = await q.query(`SELECT p.id,i.state FROM shop_payout_items i JOIN shop_payout_requests p ON p.id=i.payout_id
      JOIN orders o ON o.id=i.order_id JOIN order_gateway_finance f ON f.order_id=i.order_id
      WHERE i.order_id=$1 AND p.decision='approved' AND p.mode=$2 AND p.shop_id=o.shop_id
        AND p.account_id=f.route_account_id AND i.net=f.transfer_amount AND i.gross=o.amount AND i.state='sending'
        AND EXISTS (SELECT account_id FROM shop_route_accounts WHERE shop_id=o.shop_id AND mode=f.mode AND enabled=1 AND account_id=f.route_account_id)`,
    [orderId, config.paymentMode]);
    if (!payout || (payoutId && payout.id !== payoutId)) throw fail(409, 'This order needs an approved payout request.');
    return payout.id;
  }

  async function decide(id, body, actor, ownerShopId = null) {
    const { decision, confirmed, expectedNet } = body;
    const reason = String(body.reason ?? '').trim();
    const transferReference = String(body.transferReference ?? '').trim();
    const decisions = ownerShopId ? ['cancel'] : ['approve', 'decline', 'hold', 'resume'];
    if (confirmed !== true || !decisions.includes(decision)) throw fail(400, 'Confirm your payout decision.');
    if (['decline','hold'].includes(decision) && (reason.length < 5 || reason.length > 300)) throw fail(400, 'Enter a reason between 5 and 300 characters.');
    let kickRoute = false;
    let settledNotice = null;
    let statusNotice = null;
    await db.transaction(async tx => {
      const [payout] = await tx.query('UPDATE shop_payout_requests SET id=id WHERE id=$1 RETURNING *', [id]);
      if (!payout || (ownerShopId && payout.shop_id !== ownerShopId)) throw fail(404, 'Payout request not found.');
      if (payout.decision !== 'requested') throw fail(409, 'This payout has already been reviewed.');
      const items = await tx.query('SELECT order_id FROM shop_payout_items WHERE payout_id=$1 ORDER BY order_id', [id]);
      for (const item of items) await tx.query('UPDATE orders SET id=id WHERE id=$1', [item.order_id]);
      const [hold] = await tx.query('SELECT payout_id FROM shop_payout_holds WHERE payout_id=$1', [id]);
      if (decision === 'hold' || decision === 'resume') {
        if (decision === 'hold' && !hold) {
          await tx.query('INSERT INTO shop_payout_holds (payout_id,reason,actor,created) VALUES ($1,$2,$3,$4)', [id, reason, actor, now()]);
          statusNotice = { shopId: payout.shop_id, eventType: 'finance.payout_held', title: 'Payout placed on hold', body: `Payout #${id.slice(0, 8).toUpperCase()} is on hold: ${reason}` };
        } else if (decision === 'resume' && hold) {
          await tx.query('DELETE FROM shop_payout_holds WHERE payout_id=$1', [id]);
          statusNotice = { shopId: payout.shop_id, eventType: 'finance.payout_resumed', title: 'Payout review resumed', body: `Payout #${id.slice(0, 8).toUpperCase()} is ready for review again.` };
        } else throw fail(409, 'The payout hold has already changed.');
        await audit(tx, actor, decision === 'hold' ? 'payout.held' : 'payout.hold_removed', id);
        for (const item of items) await syncLedger(tx, item.order_id);
        return;
      }
      if (decision === 'approve') {
        requireMode(payout.mode);
        if (hold) throw fail(409, 'Resume review of this payout before approving it.');
        if (expectedNet !== Number(payout.net)) throw fail(409, 'The net amount does not match the request. Review it again.');
        const routePayout = isRouteAccount(payout.account_id);
        if (!routePayout && !/^[A-Za-z0-9._-]{4,80}$/.test(transferReference)) {
          throw fail(400, 'Enter the UPI/bank transfer reference or UTR (4-80 characters).');
        }
        const [eligible] = await tx.query(`SELECT COUNT(*) AS count FROM shop_payout_items i
          JOIN orders o ON o.id=i.order_id JOIN order_gateway_finance f ON f.order_id=o.id
          WHERE i.payout_id=$1 AND i.state='reserved' AND o.shop_id=$2 AND f.mode=$3 AND COALESCE(f.route_account_id, 'merchant:' || o.shop_id)=$4
            AND i.gross=o.amount AND i.net=f.transfer_amount AND f.settlement_state='on_hold' AND ${cleanOrder}`,
        [id, payout.shop_id, payout.mode, payout.account_id]);
        if (!items.length || Number(eligible.count) !== items.length) throw fail(409, 'An order needs review. Decline this request so the shop can request the remaining eligible orders.');
        if (routePayout) {
          await tx.query("UPDATE shop_payout_items SET next_attempt=$1 WHERE payout_id=$2 AND state='reserved'", [now(), id]);
          await tx.query('UPDATE shop_payout_requests SET decision=$1,decided_by=$2,decided_at=$3,decision_reason=NULL WHERE id=$4', ['approved', actor, now(), id]);
          await audit(tx, actor, 'payout.approved', id);
          for (const item of items) await syncLedger(tx, item.order_id);
          kickRoute = true;
          statusNotice = { shopId: payout.shop_id, eventType: 'finance.payout_approved', title: 'Payout approved', body: `Payout #${id.slice(0, 8).toUpperCase()} for ₹${(Number(payout.net) / 100).toFixed(2)} was approved and is releasing via Razorpay.` };
        } else {
          const ts = now();
          await tx.query("UPDATE shop_payout_items SET state='released',next_attempt=NULL WHERE payout_id=$1 AND state='reserved'", [id]);
          const orderIds = items.map(item => item.order_id);
          const slots = orderIds.map((_, idx) => '$' + (idx + 3)).join(',');
          await tx.query(
            `UPDATE order_gateway_finance
             SET settlement_state='settled',settlement_id=$1,release_requested_at=COALESCE(release_requested_at,$2),checked_at=$2
             WHERE route_account_id IS NULL AND order_id IN (${slots})`,
            [transferReference, ts, ...orderIds]
          );
          await tx.query(
            `UPDATE shop_payout_requests SET decision='approved',decided_by=$1,decided_at=$2,decision_reason=NULL,
              transfer_reference=$3,transferred_at=$2,transferred_by=$1 WHERE id=$4`,
            [actor, ts, transferReference, id]
          );
          await audit(tx, actor, 'payout.transferred', id);
          for (const item of items) await syncLedger(tx, item.order_id);
          settledNotice = { shopId: payout.shop_id, net: Number(payout.net), fee: Number(payout.fee), transferReference };
        }
        return;
      } else {
        await tx.query("UPDATE shop_payout_items SET state='declined',next_attempt=NULL WHERE payout_id=$1 AND state='reserved'", [id]);
        if (hold) await tx.query('DELETE FROM shop_payout_holds WHERE payout_id=$1', [id]);
      }
      const status = 'declined';
      const decisionReason = decision === 'cancel' ? 'Cancelled by shop' : reason;
      await tx.query('UPDATE shop_payout_requests SET decision=$1,decided_by=$2,decided_at=$3,decision_reason=$4 WHERE id=$5', [status, actor, now(), decisionReason, id]);
      await audit(tx, actor, `payout.${decision === 'cancel' ? 'cancelled' : status}`, id);
      for (const item of items) await syncLedger(tx, item.order_id);
      if (decision === 'decline') {
        statusNotice = { shopId: payout.shop_id, eventType: 'finance.payout_declined', title: 'Payout request declined', body: `Payout #${id.slice(0, 8).toUpperCase()} was declined: ${decisionReason}` };
      } else if (decision === 'cancel') {
        statusNotice = { shopId: payout.shop_id, eventType: 'finance.payout_cancelled', title: 'Payout request cancelled', body: `Payout #${id.slice(0, 8).toUpperCase()} was cancelled. Eligible orders are available again.` };
      }
    });
    if (kickRoute) kick();
    if (settledNotice) {
      createNotification(db, {
        shopId: settledNotice.shopId,
        eventType: 'finance.payout_transferred',
        title: 'Payout transferred',
        body: `₹${(settledNotice.net / 100).toFixed(2)} transferred after ₹${(settledNotice.fee / 100).toFixed(2)} platform charge. Ref: ${settledNotice.transferReference}`,
        data: { payoutId: id, transferReference: settledNotice.transferReference }
      }).catch(() => {});
    } else if (statusNotice) {
      createNotification(db, {
        shopId: statusNotice.shopId,
        eventType: statusNotice.eventType,
        title: statusNotice.title,
        body: statusNotice.body,
        data: { payoutId: id }
      }).catch(() => {});
    }
    return detail(id);
  }

  let working = false;
  async function processDue() {
    if (working || !configured()) return;
    working = true;
    try {
      const items = await db.query(`SELECT i.payout_id,i.order_id,p.decided_by FROM shop_payout_items i JOIN shop_payout_requests p ON p.id=i.payout_id
        WHERE p.decision='approved' AND p.mode=$1 AND p.account_id LIKE 'acc_%' AND i.state IN ('reserved','sending') AND i.next_attempt<=$2
        ORDER BY i.next_attempt,i.order_id LIMIT 8`, [config.paymentMode, now()]);
      await Promise.all(items.map(async item => {
        const lease = retryAfter();
        const [claimed] = await db.query(`UPDATE shop_payout_items SET state='sending',next_attempt=$1,error_message=NULL
          WHERE payout_id=$2 AND order_id=$3 AND state IN ('reserved','sending') AND next_attempt<=$4 RETURNING order_id`,
        [lease, item.payout_id, item.order_id, now()]);
        if (!claimed) return;
        try {
          await release(item.order_id, item.decided_by, item.payout_id);
          await finishRelease(item, lease, null);
        } catch (error) {
          const message = error.status ? error.message : 'Reconcile this transfer before trying again.';
          await finishRelease(item, lease, message);
        }
      }));
    } finally {
      working = false;
    }
  }

  async function finishRelease(item, lease, message) {
    await db.transaction(async tx => {
      await tx.query('UPDATE orders SET id=id WHERE id=$1', [item.order_id]);
      const [updated] = await tx.query(`UPDATE shop_payout_items SET state=$1,next_attempt=NULL,error_message=$2
        WHERE payout_id=$3 AND order_id=$4 AND state='sending' AND next_attempt=$5 RETURNING order_id`,
      [message ? 'review' : 'released', message, item.payout_id, item.order_id, lease]);
      if (updated) await syncLedger(tx, item.order_id);
    });
  }

  function kick() {
    processDue().catch(() => console.warn('[Payouts] The next maintenance cycle will check for work.'));
  }

  async function retry(id, actor) {
    const payout = await detail(id);
    requireMode(payout.mode);
    if (payout.decision !== 'approved') throw fail(409, 'Approve the request before retrying a transfer.');
    await db.transaction(async tx => {
      const items = await tx.query("SELECT order_id FROM shop_payout_items WHERE payout_id=$1 AND state='review' ORDER BY order_id", [id]);
      if (!items.length) throw fail(409, 'No release needs a retry. Refresh to see the current status.');
      for (const item of items) await tx.query('UPDATE orders SET id=id WHERE id=$1', [item.order_id]);
      const rows = await tx.query("UPDATE shop_payout_items SET state='reserved',next_attempt=$1 WHERE payout_id=$2 AND state='review' RETURNING order_id", [now(), id]);
      if (!rows.length) throw fail(409, 'No release needs a retry. Refresh to see the current status.');
      for (const row of rows) await syncLedger(tx, row.order_id);
      await audit(tx, actor, 'payout.retry_requested', id);
    });
    kick();
    return detail(id);
  }

  function routes(app, { ownerShop }) {
    app.get('/api/owner/payout-requests', async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const shop = await ownerShop(req);
      const [availSummary, payoutDestination, listData, feeRule] = await Promise.all([
        availableSummary(shop.id),
        payoutDestinationOf(db, shop.id, { maskAccount: true }),
        list({ shopId: shop.id, page: req.query.page }),
        activeFeeRule ? activeFeeRule(db, shop.id) : Promise.resolve(null)
      ]);
      res.json({
        available: availSummary.batches,
        pendingSettlement: availSummary.pendingSettlement,
        settlementDays: availSummary.settlementDays,
        payoutDestination,
        activeFeeRule: feeRule,
        ...listData
      });
    });
    app.get('/api/owner/payout-requests/:id', async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json(await detail(req.params.id, (await ownerShop(req)).id));
    });
    app.post('/api/owner/payout-requests', async (req, res) => {
      const shop = await ownerShop(req);
      res.status(201).json(await request(shop.id, req.user.id, req.body));
    });
    app.post('/api/owner/payout-requests/:id/cancel', async (req, res) => {
      const shop = await ownerShop(req);
      res.json(await decide(req.params.id, { decision: 'cancel', confirmed: req.body.confirmed }, req.user.id, shop.id));
    });
    app.get('/api/admin/payout-requests', async (req, res) => {
      const [countMap, listData] = await Promise.all([
        counts(),
        list({ shopId: req.query.shop, decision: req.query.pending === 'true' ? 'requested' : null, page: req.query.page })
      ]);
      res.json({ counts: countMap, ...listData });
    });
    app.get('/api/admin/payout-requests/:id', async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const result = await detail(req.params.id);
      if (result.payoutDestination?.method === 'bank' && result.payoutDestination.account_number) {
        audit(db, req.user.id, 'payout.bank_details_viewed', req.params.id).catch(() => {});
      }
      res.json(result);
    });
    app.post('/api/admin/payout-requests/:id/decision', async (req, res) => res.json(await decide(req.params.id, req.body, req.user.id)));
    app.post('/api/admin/payout-requests/:id/retry', async (req, res) => res.json(await retry(req.params.id, req.user.id)));
  }

  return { routes, assertApproved, processDue };
}
