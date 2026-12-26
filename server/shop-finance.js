import { randomUUID } from 'node:crypto';
import { razorpayBreaker } from './circuit-breaker.js';
import { shopPayouts } from './shop-payouts.js';
import { shopLedger } from './shop-ledger.js';
import { shopFinancePolicy } from './shop-finance-policy.js';
import { shopFinanceReports } from './shop-finance-reports.js';
import { shopSettlementRecon } from './shop-settlement-recon.js';

const now = () => new Date().toISOString();
const later = minutes => new Date(Date.now() + minutes * 60_000).toISOString();
const fail = (status, message) => Object.assign(new Error(message), { status });
const providerId = (id, prefix) => typeof id === 'string' && new RegExp(`^${prefix}_[A-Za-z0-9_]{1,64}$`).test(id);
const refundable = new Set(['cancelled', 'failed', 'expired', 'payment_review']);
const transferStates = new Set(['created', 'pending', 'processed', 'failed', 'reversed', 'partially_reversed']);
const refundStates = new Set(['pending', 'processed', 'failed']);
const disputeEvents = new Set(['created', 'under_review', 'action_required', 'won', 'lost', 'closed', 'accepted']);

// This factory is for walk-in shop orders. Institution wallet payments have their own credentials and ledger.
export function shopFinance({ db, config, audit }) {
  const ledger = shopLedger({ db });
  const policy = shopFinancePolicy({ db, config, audit });
  const settlementRecon = shopSettlementRecon({ db, config, gateway });
  const reports = shopFinanceReports({ db, config, audit, ledger, gateway, requireGateway, settlementRecon });
  const payouts = shopPayouts({ db, config, audit, release, syncLedger: ledger.sync, activeFeeRule: policy.activeRule, settlementPolicy: policy.settlementPolicy });
  function requireGateway() {
    if (!config.payments || !process.env.RAZORPAY_WEBHOOK_SECRET) throw fail(503, 'Configure Razorpay and its dedicated webhook secret first.');
  }

  async function gateway(path, { method = 'GET', body, headers = {} } = {}) {
    const credentials = Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString('base64');
    return razorpayBreaker.exec(async () => {
      try {
        const response = await fetch(`https://api.razorpay.com${path}`, {
          method, headers: { Authorization: `Basic ${credentials}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
          ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(8000), redirect: 'error'
        });
        if (!response.ok) throw Object.assign(fail(502, 'Razorpay could not complete this request. Check the provider record before retrying.'), { upstreamStatus: response.status });
        return await response.json();
      } catch (error) {
        if (error.status) throw error;
        throw fail(503, 'Razorpay did not confirm the outcome. Reconcile the record before retrying.');
      }
    }, { isFailure: err => !err.upstreamStatus || err.upstreamStatus >= 500 || err.upstreamStatus === 429 });
  }

  async function linkedAccount(shopId, q = db) {
    if (config.paymentMode === 'disabled') return null;
    const [account] = await q.query('SELECT account_id, product_id, enabled, fee_bps, verified_at FROM shop_route_accounts WHERE shop_id=$1 AND mode=$2', [shopId, config.paymentMode]);
    return account ?? null;
  }

  async function allowCheckout(shopId, q = db, amount) {
    if (!config.payments) return false;
    if (!config.route) {
      if (amount !== undefined && (await policy.fee(q, shopId, amount)).net <= 0) {
        throw fail(409, 'This order is below the minimum online transfer amount. Choose a counter payment.');
      }
      return true;
    }
    const account = await linkedAccount(shopId, q);
    if (account?.enabled && amount !== undefined && (await policy.fee(q, shopId, amount, account.fee_bps)).net < 100) {
      throw fail(409, 'This order is below the minimum online transfer amount. Choose a counter payment.');
    }
    return Boolean(account?.enabled);
  }

  async function claimCheckout(order, marker) {
    return db.transaction(async tx => {
      if (config.route) await tx.query('UPDATE shops SET id=id WHERE id=$1', [order.shop_id]);
      const [claimed] = await tx.query("UPDATE orders SET provider_order=$1 WHERE id=$2 AND provider_order IS NULL AND payment='pending' AND status='awaiting_payment' RETURNING id", [marker, order.id]);
      if (!claimed) throw fail(409, 'Payment setup is in progress. Refresh shortly.');
      const account = config.route ? await linkedAccount(order.shop_id, tx) : null;
      if (config.route && !account?.enabled) throw fail(409, 'Online checkout is unavailable for this shop. Choose a counter payment.');
      const snapshot = await policy.fee(tx, order.shop_id, order.amount, account?.fee_bps);
      const net = snapshot.net;
      if ((account && net < 100) || net <= 0) throw fail(409, 'This order is below the minimum online transfer amount. Choose a counter payment.');
      await tx.query('INSERT INTO order_gateway_finance (order_id,mode,route_account_id,transfer_amount) VALUES ($1,$2,$3,$4) ON CONFLICT(order_id) DO NOTHING', [
        order.id, config.paymentMode, account?.account_id ?? null, net
      ]);
      await tx.query('INSERT INTO shop_fee_snapshots (order_id,rule_id,gross,fee,net,created) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(order_id) DO NOTHING',
        [order.id, snapshot.ruleId, snapshot.gross, snapshot.fee, snapshot.net, now()]);
      return account ? [{ account: account.account_id, amount: net, currency: 'INR', on_hold: true }] : null;
    });
  }

  async function captureReady(tx, orderId) {
    const [fin] = await tx.query('SELECT order_id, route_account_id FROM order_gateway_finance WHERE order_id=$1', [orderId]);
    if (!fin) {
      const [ord] = await tx.query("SELECT id, shop_id, amount FROM orders WHERE id=$1 AND method='online'", [orderId]);
      if (ord && ord.amount > 0 && config.paymentMode !== 'disabled') {
        const snapshot = await policy.fee(tx, ord.shop_id, ord.amount);
        if (snapshot.net > 0) {
          await tx.query(
            `INSERT INTO order_gateway_finance (order_id,mode,route_account_id,transfer_amount,transfer_state,settlement_state)
             VALUES ($1,$2,NULL,$3,'processed','on_hold') ON CONFLICT(order_id) DO NOTHING`,
            [ord.id, config.paymentMode, snapshot.net]
          );
          await tx.query(
            `INSERT INTO shop_fee_snapshots (order_id,rule_id,gross,fee,net,created)
             VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(order_id) DO NOTHING`,
            [ord.id, snapshot.ruleId, snapshot.gross, snapshot.fee, snapshot.net, now()]
          );
        }
      }
      return;
    }
    if (fin.route_account_id) {
      await tx.query('UPDATE order_gateway_finance SET next_check=$1 WHERE order_id=$2 AND route_account_id IS NOT NULL', [now(), orderId]);
    } else {
      await tx.query(
        `UPDATE order_gateway_finance
         SET transfer_state='processed', settlement_state=COALESCE(settlement_state, 'on_hold'), next_check=NULL
         WHERE order_id=$1 AND route_account_id IS NULL`,
        [orderId]
      );
    }
  }

  const entries = `SELECT o.id AS order_id,o.shop_id,s.name AS shop_name,o.amount,o.status AS order_status,o.payment,
    o.created,o.provider_order,t.reference AS payment_id,f.mode,f.route_account_id,f.transfer_id,f.transfer_amount,
    f.transfer_state,f.settlement_state,f.settlement_id,f.reversed_amount,f.review_reason,f.release_requested_at,f.checked_at,
    (SELECT payout_id FROM shop_payout_items WHERE order_id=o.id AND state<>'declined') AS payout_id,
    r.state AS refund_state,r.reason AS refund_reason,r.provider_refund_id,COALESCE(rr.amount,0) AS refunded_amount,
    ra.receipt AS refund_receipt,COALESCE(ra.amount,o.amount) AS refund_amount,COALESCE(ra.prior_amount,0) AS refund_prior_amount,
    CASE WHEN EXISTS (SELECT id FROM order_gateway_refunds gr WHERE gr.order_id=o.id AND gr.state='pending') THEN 1 ELSE 0 END AS refund_pending,
    CASE WHEN EXISTS (SELECT id FROM order_gateway_disputes d WHERE d.order_id=o.id AND d.state<>'won') THEN 1 ELSE 0 END AS disputed
    FROM orders o JOIN shops s ON s.id=o.shop_id
    LEFT JOIN transactions t ON t.order_id=o.id AND t.method='online'
    LEFT JOIN order_gateway_finance f ON f.order_id=o.id
    LEFT JOIN order_refund_requests r ON r.order_id=o.id
    LEFT JOIN shop_refund_amounts ra ON ra.order_id=o.id
    LEFT JOIN refunds rr ON rr.order_id=o.id`;

  async function findOrder(q, id) {
    const [order] = await q.query(`${entries} WHERE o.id=$1 AND o.method='online'`, [id]);
    if (!order) throw fail(404, 'Online order not found.');
    return order;
  }

  async function statement(shopId, query, attention, requestedPage) {
    const filters = ["o.method='online'"];
    const params = [];
    if (shopId) filters.push(`o.shop_id=$${params.push(shopId)}`);
    if (query) {
      const term = String(query).trim().slice(0, 100).replace(/[%_]/g, '');
      const position = params.push(`%${term.toLowerCase()}%`);
      filters.push(`(LOWER(o.id) LIKE $${position} OR LOWER(s.name) LIKE $${position} OR LOWER(t.reference) LIKE $${position})`);
    }
    if (attention) filters.push(`(o.status='payment_review' OR o.provider_order LIKE 'creating:%'
      OR r.state IN ('requested','submitting','pending','failed','review')
      OR f.review_reason IS NOT NULL OR (o.status='completed' AND f.settlement_state='on_hold')
      OR (rr.amount>0 AND rr.amount<o.amount)
      OR EXISTS (SELECT id FROM order_gateway_refunds gr WHERE gr.order_id=o.id AND gr.state='pending')
      OR EXISTS (SELECT id FROM order_gateway_disputes d WHERE d.order_id=o.id AND d.state<>'won'))`);
    const page = Number(requestedPage ?? 1);
    if (!Number.isSafeInteger(page) || page < 1 || page > 100000) throw fail(400, 'Invalid payments page.');
    const offset = params.push((page - 1) * 50);
    const rows = await db.query(`${entries} WHERE ${filters.join(' AND ')} ORDER BY o.created DESC,o.id DESC LIMIT 51 OFFSET $${offset}`, params);
    return { orders: rows.slice(0, 50), page, hasMore: rows.length > 50 };
  }

  function requireOrderMode(order) {
    requireGateway();
    if (order.mode && order.mode !== config.paymentMode) throw fail(409, 'Switch to the Razorpay mode used for this order to reconcile it.');
  }

  async function fetchPayment(order) {
    if (!providerId(order.payment_id, 'pay') || !providerId(order.provider_order, 'order')) throw fail(409, 'This order has no verifiable Razorpay payment.');
    const payment = await gateway(`/v1/payments/${order.payment_id}`);
    if (payment.id !== order.payment_id || payment.order_id !== order.provider_order || payment.amount !== order.amount ||
        payment.currency !== 'INR' || !['captured', 'refunded'].includes(payment.status)) {
      throw fail(409, 'The Razorpay payment does not match this order.');
    }
    return payment;
  }

  function matchesTransfer(transfer, order) {
    return providerId(transfer?.id, 'trf') && [order.provider_order, order.payment_id].includes(transfer.source) &&
      transfer.recipient === order.route_account_id && transfer.amount === order.transfer_amount && transfer.currency === 'INR';
  }

  async function recordTransfer(order, transfer, checked) {
    const state = transfer.transfer_status ?? transfer.status;
    const transferState = transferStates.has(state) ? state : 'pending';
    const onHold = transfer.on_hold === true || transfer.on_hold === 1;
    const settlement = transfer.settlement_status === 'settled' ? 'settled' :
      onHold ? 'on_hold' : (transfer.on_hold === false || transfer.on_hold === 0) && transferState === 'processed' ? 'pending' :
      ['on_hold','pending'].includes(transfer.settlement_status) ? transfer.settlement_status : null;
    const settlementId = providerId(transfer.recipient_settlement_id, 'setl') ? transfer.recipient_settlement_id : null;
    const reversed = Number.isSafeInteger(transfer.amount_reversed) ? transfer.amount_reversed : 0;
    let review = null;
    if (transferState === 'failed') review = 'Razorpay reported that the shop transfer failed.';
    if (order.refunded_amount === order.amount && reversed < order.transfer_amount) {
      review = 'The customer refund is confirmed. Check the remaining shop transfer reversal.';
    }
    await db.transaction(async tx => {
      await tx.query('UPDATE orders SET id=id WHERE id=$1', [order.order_id]);
      const changed = await tx.query(`UPDATE order_gateway_finance SET transfer_id=$2,transfer_state=$3,
      settlement_state=$4,settlement_id=COALESCE($5,settlement_id),reversed_amount=$6,checked_at=$7,next_check=$8,review_reason=$9
      WHERE order_id=$1 AND (checked_at IS NULL OR checked_at<$7) AND (transfer_id IS NULL OR transfer_id=$2) RETURNING order_id`, [
        order.order_id, transfer.id, transferState, settlement, settlementId, reversed, checked,
        !review && ((settlement === 'settled' && settlementId) || transferState === 'reversed') ? null : later(review ? 30 : 5), review
      ]);
      if (changed.length) await ledger.sync(tx, order.order_id);
    });
  }

  async function fetchTransfer(order) {
    const checked = now();
    const provider = await gateway(`/v1/orders/${order.provider_order}/?expand%5B%5D=transfers`);
    if (provider.id !== order.provider_order || provider.amount !== order.amount || provider.currency !== 'INR' ||
        !Array.isArray(provider.transfers?.items)) throw fail(409, 'Razorpay returned an unexpected transfer record.');
    const items = provider.transfers.items;
    const transfer = items.length === 1 && matchesTransfer(items[0], order) &&
      (!order.transfer_id || items[0].id === order.transfer_id) ? items[0] : null;
    if (!transfer) {
      await db.transaction(async tx => {
        await tx.query('UPDATE orders SET id=id WHERE id=$1', [order.order_id]);
        await tx.query(`UPDATE order_gateway_finance SET next_check=$1,review_reason=$2
          WHERE order_id=$3 AND (checked_at IS NULL OR checked_at<$4)`,
        [later(5), items.length ? 'Razorpay transfers differ from the expected shop or amount.' : 'Razorpay has not reported the expected transfer yet.', order.order_id, checked]);
        await ledger.sync(tx, order.order_id);
      });
      return null;
    }
    await recordTransfer(order, transfer, checked);
    return transfer;
  }

  async function recordRefund(tx, refund, order) {
    if (!providerId(refund?.id, 'rfnd') || refund.payment_id !== order.payment_id || refund.currency !== 'INR' ||
        !Number.isSafeInteger(refund.amount) || refund.amount <= 0 || refund.amount > order.amount ||
        !refundStates.has(refund.status)) return false;
    // Lock the order so concurrent refunds for one payment share a single aggregate.
    await tx.query('UPDATE orders SET id=id WHERE id=$1', [order.order_id]);
    const [previous] = await tx.query('SELECT order_id,amount,state FROM order_gateway_refunds WHERE id=$1', [refund.id]);
    if (previous && (previous.order_id !== order.order_id || previous.amount !== refund.amount)) return false;
    if (previous?.state === 'processed' || (previous?.state === 'failed' && refund.status === 'pending')) return true;
    await tx.query(`INSERT INTO order_gateway_refunds (id,order_id,amount,state,updated) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT(id) DO UPDATE SET state=excluded.state,updated=excluded.updated`, [refund.id, order.order_id, refund.amount, refund.status, now()]);
    if (refund.amount === Number(order.refund_amount) && refund.receipt === (order.refund_receipt ?? order.order_id)) {
      await tx.query(`UPDATE order_refund_requests SET state=$1,provider_refund_id=$2,updated=$3
        WHERE order_id=$4 AND state IN ('submitting','pending','review','failed') AND (provider_refund_id IS NULL OR provider_refund_id=$2)`,
      [refund.status, refund.id, now(), order.order_id]);
    }
    if (refund.status === 'processed') {
      const [total] = await tx.query("SELECT SUM(amount) AS amount FROM order_gateway_refunds WHERE order_id=$1 AND state='processed'", [order.order_id]);
      const refunded = Math.min(order.amount, Number(total.amount));
      await tx.query(`INSERT INTO refunds (order_id,shop_id,amount,method,state,reference,reason,created)
        VALUES ($1,$2,$3,'online','completed',$4,'Refund confirmed by Razorpay',$5)
        ON CONFLICT(order_id) DO UPDATE SET amount=excluded.amount,reference=excluded.reference`,
      [order.order_id, order.shop_id, refunded, refund.id, now()]);
      await tx.query(`UPDATE orders SET payment=CASE WHEN amount=$2 THEN 'refunded' ELSE payment END,
        status=CASE WHEN status='awaiting_payment' THEN 'payment_review' ELSE status END WHERE id=$1`, [order.order_id, refunded]);
      await holdUnsubmittedPrint(tx, order.order_id);
      await audit(tx, 'gateway', 'payment.refund_processed', order.order_id);
    } else if (refund.status === 'pending') {
      await holdUnsubmittedPrint(tx, order.order_id);
    }
    await captureReady(tx, order.order_id);
    await ledger.sync(tx, order.order_id);
    return true;
  }

  async function holdUnsubmittedPrint(tx, orderId) {
    const changed = await tx.query(`UPDATE orders SET status='payment_review' WHERE id=$1 AND
      (status='queued' OR (status='printing' AND EXISTS (SELECT order_id FROM print_leases WHERE order_id=$1 AND state='claimed'))) RETURNING id`, [orderId]);
    if (changed.length) await tx.query("DELETE FROM print_leases WHERE order_id=$1 AND state='claimed'", [orderId]);
  }

  async function findPaymentOrder(q, paymentId) {
    if (!providerId(paymentId, 'pay')) return null;
    const [order] = await q.query(`${entries} WHERE t.reference=$1 AND o.method='online'`, [paymentId]);
    return order;
  }

  async function deferSignal(tx, eventId, paymentId, signal) {
    await tx.query('INSERT INTO order_gateway_signals (event_id,payment_id,payload,created) VALUES ($1,$2,$3,$4) ON CONFLICT(event_id) DO NOTHING', [
      eventId, paymentId, JSON.stringify(signal), now()
    ]);
  }

  async function flushSignals(tx, paymentId) {
    const rows = await tx.query('SELECT event_id,payload FROM order_gateway_signals WHERE payment_id=$1 ORDER BY created,event_id', [paymentId]);
    for (const row of rows) {
      await acceptEvent(tx, JSON.parse(row.payload), null);
      await tx.query('DELETE FROM order_gateway_signals WHERE event_id=$1', [row.event_id]);
    }
  }

  async function acceptEvent(tx, event, eventId) {
    if (['refund.processed', 'refund.failed', 'refund.created'].includes(event.event)) {
      const refund = event.payload?.refund?.entity;
      if (!providerId(refund?.payment_id, 'pay') || !providerId(refund.id, 'rfnd') || !refundStates.has(refund.status) ||
          !Number.isSafeInteger(refund.amount) || refund.currency !== 'INR') return;
      const order = await findPaymentOrder(tx, refund?.payment_id);
      if (order) await recordRefund(tx, refund, order);
      else if (eventId) {
        const { id, payment_id, amount, currency, status, receipt } = refund;
        await deferSignal(tx, eventId, payment_id, { event: event.event, payload: { refund: { entity: { id, payment_id, amount, currency, status, receipt: String(receipt ?? '').slice(0, 40) } } } });
      }
      return;
    }
    if (event.event.startsWith('payment.dispute.')) {
      const dispute = event.payload?.dispute?.entity;
      const state = event.event.split('.').at(-1);
      if (!disputeEvents.has(state) || !providerId(dispute?.id, 'disp') ||
          !providerId(dispute.payment_id, 'pay') || !Number.isSafeInteger(event.created_at)) return;
      const order = await findPaymentOrder(tx, dispute.payment_id);
      if (!order) {
        if (eventId) {
          const { id, payment_id } = dispute;
          await deferSignal(tx, eventId, payment_id, { event: event.event, created_at: event.created_at, payload: { dispute: { entity: { id, payment_id } } } });
        }
        return;
      }
      await tx.query('UPDATE orders SET id=id WHERE id=$1', [order.order_id]);
      const [previous] = await tx.query('SELECT order_id,provider_timestamp,state FROM order_gateway_disputes WHERE id=$1', [dispute.id]);
      if (previous && (previous.order_id !== order.order_id || Number(previous.provider_timestamp) > event.created_at ||
          (Number(previous.provider_timestamp) === event.created_at && previous.state !== 'won' && state === 'won'))) return;
      await tx.query(`INSERT INTO order_gateway_disputes (id,order_id,state,provider_timestamp) VALUES ($1,$2,$3,$4)
        ON CONFLICT(id) DO UPDATE SET state=excluded.state,provider_timestamp=excluded.provider_timestamp`,
      [dispute.id, order.order_id, state, event.created_at]);
      if (state !== 'won') await holdUnsubmittedPrint(tx, order.order_id);
      await audit(tx, 'gateway', `payment.dispute_${state}`, order.order_id);
      await ledger.sync(tx, order.order_id);
      return;
    }
    if (['transfer.processed', 'transfer.failed', 'transfer.reversed'].includes(event.event)) {
      const transfer = event.payload?.transfer?.entity;
      if (!providerId(transfer?.id, 'trf')) return;
      const [order] = await tx.query(`${entries} WHERE f.transfer_id=$1 OR o.provider_order=$2 OR t.reference=$2`, [transfer.id, String(transfer.source ?? '')]);
      if (order && matchesTransfer(transfer, order)) await captureReady(tx, order.order_id);
    }
    if (event.event === 'settlement.processed') {
      const settlementId = event.payload?.settlement?.entity?.id;
      if (providerId(settlementId, 'setl')) await tx.query('UPDATE order_gateway_finance SET next_check=$1 WHERE settlement_id=$2', [now(), settlementId]);
    }
  }

  async function syncRefunds(order) {
    const list = await gateway(`/v1/payments/${order.payment_id}/refunds?count=100`);
    if (!Array.isArray(list.items)) throw fail(502, 'Razorpay returned an unexpected refund record.');
    await db.transaction(async tx => {
      for (const refund of list.items) await recordRefund(tx, refund, order);
    });
    return list.items;
  }

  async function refresh(id) {
    let order = await findOrder(db, id);
    requireOrderMode(order);
    if (!order.payment_id) throw fail(409, 'There is no captured payment to reconcile yet.');
    const payment = await fetchPayment(order);
    if (payment.amount_refunded || ['submitting', 'pending', 'review', 'failed'].includes(order.refund_state)) {
      await syncRefunds(order);
      order = await findOrder(db, id);
    }
    if (order.route_account_id) await fetchTransfer(order);
    return findOrder(db, id);
  }

  async function reconcile(id, providerOrderId, collect) {
    let order = await findOrder(db, id);
    requireOrderMode(order);
    if (String(order.provider_order ?? '').startsWith('creating:')) {
      if (!providerId(providerOrderId, 'order')) throw fail(400, 'Enter the Razorpay order ID shown for this SmartPrint receipt.');
      const provider = await gateway(`/v1/orders/${providerOrderId}/?expand%5B%5D=transfers`);
      if (provider.id !== providerOrderId || provider.receipt !== id || provider.amount !== order.amount || provider.currency !== 'INR' ||
          (order.route_account_id && (provider.transfers?.items?.length !== 1 ||
            !matchesTransfer(provider.transfers.items[0], { ...order, provider_order: providerOrderId })))) {
        throw fail(409, 'The Razorpay order does not match this receipt and its expected transfer.');
      }
      await db.query('UPDATE orders SET provider_order=$1 WHERE id=$2 AND provider_order=$3', [providerOrderId, id, order.provider_order]);
      order = await findOrder(db, id);
    }
    if (!order.payment_id && providerId(order.provider_order, 'order')) {
      const attempts = await gateway(`/v1/orders/${order.provider_order}/payments`);
      if (!Array.isArray(attempts.items)) throw fail(502, 'Razorpay returned an unexpected payment record.');
      const captures = attempts.items.filter(payment => payment.order_id === order.provider_order &&
        ['captured', 'refunded'].includes(payment.status) && payment.currency === 'INR' &&
        payment.amount === order.amount && providerId(payment.id, 'pay'));
      if (captures.length > 1) throw fail(409, 'Razorpay reports multiple captures. Review this order in its dashboard.');
      if (!captures.length) return order;
      const capture = captures[0];
      await db.transaction(async tx => {
        const [stored] = await tx.query("SELECT * FROM orders WHERE id=$1 AND method='online' AND provider_order=$2", [id, capture.order_id]);
        if (stored) await collect(tx, stored, capture.id, capture.status === 'refunded' || capture.amount_refunded > 0);
      });
    }
    return refresh(id);
  }

  async function release(id, actor, payoutId) {
    const initial = await findOrder(db, id);
    requireOrderMode(initial);
    await payouts.assertApproved(db, id, payoutId);
    const account = await linkedAccount(initial.shop_id);
    if (!account?.enabled || account.account_id !== initial.route_account_id) throw fail(409, 'Verify the original bank destination before releasing this transfer.');
    await verifyRouteProduct(account.account_id, account.product_id);
    const payment = await fetchPayment(initial);
    if (payment.status !== 'captured' || payment.amount_refunded !== 0) throw fail(409, 'This payment is no longer available in full for settlement.');
    if (!initial.route_account_id) throw fail(409, 'Only a Razorpay Route transfer can be released here.');
    const refunds = await syncRefunds(initial);
    if (refunds.some(refund => refund.status !== 'failed')) throw fail(409, 'Razorpay reports a refund. This transfer requires review.');
    const transfer = await fetchTransfer(initial);
    if (!transfer || (transfer.transfer_status ?? transfer.status) !== 'processed' || transfer.amount_reversed !== 0 ||
        (![true, false, 0, 1].includes(transfer.on_hold) && transfer.settlement_status !== 'settled')) {
      throw fail(409, 'Wait for the verified shop transfer before releasing settlement.');
    }
    await db.transaction(async tx => {
      await tx.query('UPDATE orders SET id=id WHERE id=$1', [id]);
      await payouts.assertApproved(tx, id, payoutId);
      const order = await findOrder(tx, id);
      if (order.order_status !== 'completed' || order.payment !== 'paid' || order.disputed || order.refunded_amount || order.refund_pending ||
          (order.refund_state && order.refund_state !== 'rejected')) throw fail(409, 'Settlement release requires a completed print with no refund or dispute.');
      const scheduled = await tx.query('UPDATE order_gateway_finance SET release_requested_at=$1 WHERE order_id=$2 AND release_requested_at IS NULL RETURNING order_id', [now(), id]);
      if (scheduled.length) await audit(tx, actor, 'settlement.release_approved', id);
    });
    // A repeated release fetches first and issues only the same hold-state change.
    if ((transfer.on_hold === true || transfer.on_hold === 1) && transfer.settlement_status !== 'settled') {
      const updated = await gateway(`/v1/transfers/${transfer.id}`, { method: 'PATCH', body: { on_hold: false } });
      if (!matchesTransfer(updated, initial) || updated.id !== transfer.id || (updated.on_hold !== false && updated.on_hold !== 0)) {
        throw fail(502, 'Razorpay has not confirmed release. Reconcile this transfer.');
      }
      await recordTransfer(initial, updated, now());
    }
    return findOrder(db, id);
  }

  async function requestRefund(orderId, reason, actor, shopId) {
    reason = String(reason ?? '').trim();
    if (reason.length < 5 || reason.length > 300) throw fail(400, 'Enter a refund reason between 5 and 300 characters.');
    await db.transaction(async tx => {
      const [locked] = await tx.query("UPDATE orders SET id=id WHERE id=$1 AND shop_id=$2 AND method='online' RETURNING id", [orderId, shopId]);
      if (!locked) throw fail(404, 'Online order not found.');
      const order = await findOrder(tx, orderId);
      if (order.payment !== 'paid' || !order.payment_id || !refundable.has(order.order_status) ||
          order.refunded_amount || order.refund_pending || order.disputed) throw fail(409, 'Only a paid, stopped order without a refund or dispute is eligible for a full refund here.');
      const inserted = await tx.query(`INSERT INTO order_refund_requests (order_id,requested_by,state,reason,created,updated)
        VALUES ($1,$2,'requested',$3,$4,$4) ON CONFLICT(order_id) DO NOTHING RETURNING order_id`, [orderId, actor, reason, now()]);
      if (inserted.length) {
        await audit(tx, actor, 'payment.refund_requested', orderId);
        await ledger.sync(tx, orderId);
      }
    });
  }

  async function approveRefund(id, actor) {
    const order = await findOrder(db, id);
    requireOrderMode(order);
    if (['pending', 'processed'].includes(order.refund_state)) return refresh(id);
    if (!['requested', 'submitting', 'review'].includes(order.refund_state)) throw fail(409, 'No refund request is awaiting approval.');
    const receipt = order.refund_receipt ?? id;
    const amount = Number(order.refund_amount);
    const priorAmount = Number(order.refund_prior_amount);
    const payment = await fetchPayment(order);
    const existing = await syncRefunds(order);
    const reconciled = await findOrder(db, id);
    if (['pending', 'processed'].includes(reconciled.refund_state)) return reconciled;
    const providerRefunded = existing.filter(refund => refund.status === 'processed').reduce((sum, refund) => sum + refund.amount, 0);
    if (payment.status !== 'captured' || payment.amount_refunded !== priorAmount || providerRefunded !== priorAmount ||
        existing.some(refund => refund.status === 'pending') || amount + priorAmount > order.amount) {
      throw fail(409, 'Razorpay shows a different refundable balance. Review it before proceeding.');
    }
    await db.transaction(async tx => {
      await tx.query('UPDATE orders SET id=id WHERE id=$1', [id]);
      const current = await findOrder(tx, id);
      const eligibleStatus = refundable.has(current.order_status) || (current.refund_receipt && current.order_status === 'completed');
      if (current.payment !== 'paid' || !eligibleStatus || current.disputed || current.refunded_amount !== priorAmount || current.refund_pending ||
          !['requested', 'submitting', 'review'].includes(current.refund_state)) throw fail(409, 'This order is no longer eligible for this refund.');
      await tx.query("UPDATE order_refund_requests SET state='submitting',updated=$1 WHERE order_id=$2", [now(), id]);
      if (current.refund_state === 'requested') await audit(tx, actor, 'payment.refund_approved', id);
    });
    try {
      const refund = await gateway(`/v1/payments/${order.payment_id}/refund`, {
        method: 'POST', headers: { 'X-Refund-Idempotency': receipt },
        body: { amount, receipt, ...(order.route_account_id ? { reverse_all: true } : {}) }
      });
      if (refund.receipt !== receipt || refund.amount !== amount || !await db.transaction(tx => recordRefund(tx, refund, order))) {
        throw fail(502, 'Razorpay returned an unexpected refund record. Reconcile before retrying.');
      }
    } catch (error) {
      await db.query("UPDATE order_refund_requests SET state='review',updated=$1 WHERE order_id=$2 AND state='submitting'", [now(), id]);
      throw error;
    }
    return findOrder(db, id);
  }

  async function prepareAdminRefund(id, { amount, reason }, actor) {
    reason = String(reason ?? '').trim();
    if (!Number.isSafeInteger(amount) || amount <= 0 || reason.length < 5 || reason.length > 300) {
      throw fail(400, 'Enter a refund amount in paise and a reason between 5 and 300 characters.');
    }
    const initial = await findOrder(db, id);
    requireOrderMode(initial);
    await refresh(id);
    return db.transaction(async tx => {
      await tx.query('UPDATE orders SET id=id WHERE id=$1', [id]);
      const order = await findOrder(tx, id);
      if (order.payment !== 'paid' || (!refundable.has(order.order_status) && order.order_status !== 'completed') ||
          order.refund_state || order.refund_pending || order.disputed || amount > order.amount - order.refunded_amount) {
        throw fail(409, 'This order has an active exception or insufficient refundable funds.');
      }
      await tx.query('INSERT INTO shop_refund_amounts (order_id,receipt,amount,prior_amount,created) VALUES ($1,$2,$3,$4,$5)',
        [id, randomUUID(), amount, order.refunded_amount, now()]);
      await tx.query(`INSERT INTO order_refund_requests (order_id,requested_by,state,reason,created,updated)
        VALUES ($1,$2,'requested',$3,$4,$4)`, [id, actor, reason, now()]);
      await audit(tx, actor, 'payment.refund_requested_by_admin', id);
      await ledger.sync(tx, id);
      return findOrder(tx, id);
    });
  }

  let polling = false;
  async function reconcileDue(collect) {
    if (polling) return;
    polling = true;
    try {
      await ledger.backfill().catch(() => console.warn('[Payments] Journal backfill needs review and will retry.'));
      if (!config.payments || !process.env.RAZORPAY_WEBHOOK_SECRET) return;
      const signals = await db.query(`SELECT DISTINCT p.payment_id FROM order_gateway_signals p JOIN transactions t ON t.reference=p.payment_id
        WHERE t.method='online' LIMIT 16`);
      for (const signal of signals) await db.transaction(tx => flushSignals(tx, signal.payment_id));
      await db.query('DELETE FROM order_gateway_signals WHERE created<$1', [later(-10080)]);
      const rows = await db.query(`SELECT f.order_id,f.route_account_id,o.payment,o.created
        FROM order_gateway_finance f JOIN orders o ON o.id=f.order_id WHERE f.mode=$1 AND f.next_check<=$2
        ORDER BY f.next_check LIMIT 6`, [config.paymentMode, now()]);
      await Promise.all(rows.map(async row => {
        const nextCheck = later(row.payment === 'pending' && row.created <= later(-30) ? 30 : 5);
        const claimed = await db.query('UPDATE order_gateway_finance SET next_check=$1 WHERE order_id=$2 AND next_check<=$3 RETURNING order_id', [nextCheck, row.order_id, now()]);
        if (!claimed.length) return;
        try {
          if (row.payment === 'pending') {
            if (row.created > later(-1440)) await reconcile(row.order_id, null, collect);
            else await db.query('UPDATE order_gateway_finance SET next_check=NULL WHERE order_id=$1 AND next_check=$2', [row.order_id, nextCheck]);
          } else {
            await refresh(row.order_id);
            if (!row.route_account_id) await db.query('UPDATE order_gateway_finance SET next_check=NULL WHERE order_id=$1 AND route_account_id IS NULL', [row.order_id]);
          }
        }
        catch (error) {
          await db.transaction(async tx => {
            await tx.query('UPDATE orders SET id=id WHERE id=$1', [row.order_id]);
            await tx.query('UPDATE order_gateway_finance SET review_reason=$1 WHERE order_id=$2', [error.status ? error.message : 'Reconciliation needs another provider check.', row.order_id]);
            await ledger.sync(tx, row.order_id);
          });
        }
      }));
      const requests = await db.query(`SELECT r.order_id FROM order_refund_requests r
        LEFT JOIN order_gateway_finance f ON f.order_id=r.order_id
        WHERE r.state IN ('submitting','pending','review') AND r.updated<=$1 AND (f.mode IS NULL OR f.mode=$2) ORDER BY r.updated LIMIT 4`,
      [later(-5), config.paymentMode]);
      await Promise.all(requests.map(async ({ order_id }) => {
        const claimed = await db.query("UPDATE order_refund_requests SET updated=$1 WHERE order_id=$2 AND state IN ('submitting','pending','review') AND updated<=$3 RETURNING order_id", [now(), order_id, later(-5)]);
        if (claimed.length) await refresh(order_id).catch(() => {});
      }));
    } finally {
      polling = false;
    }
  }

  function routes(app, { ownerShop, collect }) {
    payouts.routes(app, { ownerShop });
    policy.routes(app, { ownerShop });
    reports.routes(app, { ownerShop });
    app.get('/api/owner/online-payments', async (req, res) => {
      const shop = await ownerShop(req);
      const wantTransactions = !req.query.section || req.query.section === 'transactions';
      const wantPayouts = req.query.section === 'payouts';
      const [account, payoutDestRows, fallbackRows, history, balances] = await Promise.all([
        linkedAccount(shop.id),
        !config.route
          ? db.query('SELECT method,upi_id,account_holder,bank_name,account_number,ifsc,updated_at FROM shop_payout_destinations WHERE shop_id=$1', [shop.id])
          : Promise.resolve([]),
        !config.route
          ? db.query("SELECT upi_id,payee FROM shop_payments WHERE shop_id=$1 AND COALESCE(upi_id,'')<>''", [shop.id])
          : Promise.resolve([]),
        wantTransactions ? statement(shop.id, req.query.q, false, req.query.page) : Promise.resolve({}),
        wantPayouts ? ledger.summary(config.paymentMode, shop.id) : Promise.resolve(undefined)
      ]);
      const payoutDest = payoutDestRows[0];
      const fallback = !payoutDest ? fallbackRows[0] : undefined;
      res.json({
        mode: config.paymentMode,
        route: config.route,
        connected: Boolean(account?.enabled),
        payoutConfigured: config.route ? Boolean(account?.enabled) : Boolean(payoutDest || fallback),
        balances,
        ...history
      });
    });
    app.post('/api/owner/online-payments/:id/refund', async (req, res) => {
      const shop = await ownerShop(req);
      await requestRefund(req.params.id, req.body.reason, req.user.id, shop.id);
      res.json({ ok: true });
    });
    app.get('/api/admin/online-payments', async (req, res) => {
      const wantTransactions = !req.query.section || req.query.section === 'transactions';
      const wantPayouts = req.query.section === 'payouts';
      const [shopRows, history, balances] = await Promise.all([
        db.query(`SELECT s.id,s.name,s.status,a.account_id,a.product_id,a.enabled,a.verified_at,a.fee_bps,b.id AS bank_review_id,
          COALESCE(pd.method, CASE WHEN COALESCE(sp.upi_id,'')<>'' THEN 'upi' ELSE NULL END) AS payout_method,
          COALESCE(pd.upi_id, sp.upi_id) AS payout_upi_id,
          pd.bank_name AS payout_bank_name,
          pd.ifsc AS payout_ifsc,
          pd.account_number AS _payout_account_number,
          pd.account_number_last4 AS _payout_account_number_last4
          FROM shops s
          LEFT JOIN shop_route_accounts a ON a.shop_id=s.id AND a.mode=$1
          LEFT JOIN shop_bank_reviews b ON b.shop_id=s.id AND b.mode=$1 AND b.status='pending'
          LEFT JOIN shop_payout_destinations pd ON pd.shop_id=s.id
          LEFT JOIN shop_payments sp ON sp.shop_id=s.id
          ORDER BY s.name`, [config.paymentMode]),
        wantTransactions ? statement(null, req.query.q, req.query.attention === 'true', req.query.page) : Promise.resolve({}),
        wantPayouts ? ledger.summary(config.paymentMode) : Promise.resolve(undefined)
      ]);
      const shops = shopRows.map(({ _payout_account_number, _payout_account_number_last4, ...rest }) => ({
        ...rest,
        payout_account_last4: _payout_account_number_last4 || (_payout_account_number ? String(_payout_account_number).slice(-4) : null)
      }));
      res.json({ mode: config.paymentMode, route: config.route, shops, balances, ...history });
    });
    app.put('/api/admin/online-payments/shops/:id', async (req, res) => {
      requireGateway();
      if (!config.route) throw fail(409, 'Enable Razorpay Route mode first.');
      const shopId = req.params.id;
      const [shop] = await db.query('SELECT id FROM shops WHERE id=$1', [shopId]);
      if (!shop) throw fail(404, 'Shop not found.');
      const { enabled, accountId, productId, feeBps } = req.body;
      if (typeof enabled !== 'boolean') throw fail(400, 'Choose whether to enable online checkout.');
      if (enabled) {
        if (feeBps !== undefined && (!Number.isSafeInteger(feeBps) || feeBps < 0 || feeBps >= 10000)) throw fail(400, 'Enter a platform fee from 0% to 99.99%.');
        if (!providerId(accountId, 'acc') || !providerId(productId, 'acc_prd')) throw fail(400, 'Enter the linked account ID and Route product ID.');
        await verifyRouteProduct(accountId, productId);
      }
      let reviewCompleted = false;
      try {
        await db.transaction(async tx => {
          await tx.query('UPDATE shops SET id=id WHERE id=$1', [shopId]);
          await policy.assertNoSendingPayout(tx, shopId);
          if (enabled) {
            const [historical] = await tx.query(`SELECT o.id FROM order_gateway_finance f JOIN orders o ON o.id=f.order_id
              WHERE f.mode=$1 AND f.route_account_id=$2 AND o.shop_id<>$3 LIMIT 1`, [config.paymentMode, accountId, shopId]);
            if (historical) throw fail(409, 'That linked account has payment history with a different shop.');
            const existing = await linkedAccount(shopId, tx);
            const fee = feeBps ?? existing?.fee_bps ?? 0;
            await tx.query(`INSERT INTO shop_route_accounts (shop_id,mode,account_id,product_id,enabled,verified_at,fee_bps)
              VALUES ($1,$2,$3,$4,1,$5,$6) ON CONFLICT(shop_id,mode) DO UPDATE SET account_id=excluded.account_id,
              product_id=excluded.product_id,enabled=1,verified_at=excluded.verified_at,fee_bps=excluded.fee_bps`, [shopId, config.paymentMode, accountId, productId, now(), fee]);
            if (fee !== (existing?.fee_bps ?? 0)) await policy.appendFee(tx, {
              shopId, percentageBps: fee, fixedPaise: 0, minPaise: 0, maxPaise: null, effectiveAt: now()
            }, req.user.id);
            const destinationChanged = existing?.account_id !== accountId || existing?.product_id !== productId;
            reviewCompleted = await policy.bankReview(tx, shopId, { accountId, productId }, req.user.id, destinationChanged);
          } else await tx.query('UPDATE shop_route_accounts SET enabled=0 WHERE shop_id=$1 AND mode=$2', [shopId, config.paymentMode]);
          await audit(tx, req.user.id, enabled ? 'settlement.account_linked' : 'settlement.account_disabled', shopId);
        });
      } catch (error) {
        if (error.code === '23505' || error.message.includes('UNIQUE constraint')) throw fail(409, 'That linked account already belongs to another shop.');
        throw error;
      }
      if (reviewCompleted) await policy.bankNotice(shopId, 'Bank verification complete', 'The admin verified your Razorpay destination. Eligible orders for that destination can be requested for payout.');
      res.json({ ok: true });
    });
    app.post('/api/admin/online-payments/:id/reconcile', async (req, res) => res.json(await reconcile(req.params.id, req.body.providerOrderId, collect)));
    app.post('/api/admin/online-payments/:id/release', async () => {
      throw fail(409, 'Approve a shop payout request to queue this transfer for release.');
    });
    app.post('/api/admin/online-payments/:id/refund', async (req, res) => {
      if (req.body.decision === 'request') return res.status(201).json(await prepareAdminRefund(req.params.id, req.body, req.user.id));
      if (req.body.decision === 'reject') {
        await db.transaction(async tx => {
          await tx.query('UPDATE orders SET id=id WHERE id=$1', [req.params.id]);
          const rows = await tx.query("UPDATE order_refund_requests SET state='rejected',updated=$1 WHERE order_id=$2 AND state='requested' RETURNING order_id", [now(), req.params.id]);
          if (!rows.length) throw fail(409, 'Only a new refund request can be rejected.');
          await audit(tx, req.user.id, 'payment.refund_rejected', req.params.id);
          await ledger.sync(tx, req.params.id);
        });
        return res.json({ ok: true });
      }
      if (req.body.decision !== 'approve' || req.body.confirmed !== true) throw fail(400, 'Confirm that you want Razorpay to issue the recorded refund amount.');
      res.json(await approveRefund(req.params.id, req.user.id));
    });
  }

  async function verifyRouteProduct(accountId, productId) {
    const product = await gateway(`/v2/accounts/${accountId}/products/${productId}/`);
    if (product.account_id !== accountId || product.id !== productId || product.product_name !== 'route' || product.activation_status !== 'activated') {
      throw fail(409, 'Razorpay has not activated that Route product for this linked account.');
    }
  }

  async function receiptStatus(id) {
    const [row] = await db.query(`SELECT r.state,COALESCE(rr.amount,0) AS refunded_amount
      FROM orders o LEFT JOIN order_refund_requests r ON r.order_id=o.id LEFT JOIN refunds rr ON rr.order_id=o.id WHERE o.id=$1`, [id]);
    const [lastFailure] = await db.query(`SELECT id FROM order_history
      WHERE order_id=$1 AND action='payment.attempt_failed' LIMIT 1`, [id]);
    return { refund_status: row?.state ?? null, refunded_amount: row?.refunded_amount ?? 0, payment_attempt_failed: Boolean(lastFailure) };
  }

  return { allowCheckout, claimCheckout, captureReady, acceptEvent, flushSignals, reconcileDue, processPayouts: payouts.processDue,
    reconcileSettlements: settlementRecon.processDue, routes, receiptStatus, syncLedger: ledger.sync };
}
