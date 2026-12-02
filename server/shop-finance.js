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
  function requireGateway() {
    if (!config.payments || !process.env.RAZORPAY_WEBHOOK_SECRET) throw fail(503, 'Configure Razorpay and its dedicated webhook secret first.');
  }

  async function gateway(path, { method = 'GET', body, headers = {} } = {}) {
    const credentials = Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString('base64');
    try {
      const response = await fetch(`https://api.razorpay.com${path}`, {
        method, headers: { Authorization: `Basic ${credentials}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(8000), redirect: 'error'
      });
      if (!response.ok) throw fail(502, 'Razorpay could not complete this request. Check the provider record before retrying.');
      return await response.json();
    } catch (error) {
      if (error.status) throw error;
      throw fail(503, 'Razorpay did not confirm the outcome. Reconcile the record before retrying.');
    }
  }

  async function linkedAccount(shopId, q = db) {
    if (config.paymentMode === 'disabled') return null;
    const [account] = await q.query('SELECT account_id, product_id, enabled, verified_at FROM shop_route_accounts WHERE shop_id=$1 AND mode=$2', [shopId, config.paymentMode]);
    return account ?? null;
  }

  async function allowCheckout(shopId, q = db) {
    return config.payments && (!config.route || Boolean((await linkedAccount(shopId, q))?.enabled));
  }

  async function claimCheckout(order, marker) {
    return db.transaction(async tx => {
      const [claimed] = await tx.query("UPDATE orders SET provider_order=$1 WHERE id=$2 AND provider_order IS NULL AND payment='pending' AND status='awaiting_payment' RETURNING id", [marker, order.id]);
      if (!claimed) throw fail(409, 'Payment setup is in progress. Refresh shortly.');
      const account = config.route ? await linkedAccount(order.shop_id, tx) : null;
      if (config.route && !account?.enabled) throw fail(409, 'Online checkout is unavailable for this shop. Choose a counter payment.');
      await tx.query('INSERT INTO order_gateway_finance (order_id,mode,route_account_id,transfer_amount) VALUES ($1,$2,$3,$4)', [
        order.id, config.paymentMode, account?.account_id ?? null, account ? order.amount : null
      ]);
      return account ? [{ account: account.account_id, amount: order.amount, currency: 'INR', on_hold: true }] : null;
    });
  }

  async function captureReady(tx, orderId) {
    await tx.query('UPDATE order_gateway_finance SET next_check=$1 WHERE order_id=$2 AND route_account_id IS NOT NULL', [now(), orderId]);
  }

  const entries = `SELECT o.id AS order_id,o.shop_id,s.name AS shop_name,o.amount,o.status AS order_status,o.payment,
    o.created,o.provider_order,t.reference AS payment_id,f.mode,f.route_account_id,f.transfer_id,f.transfer_amount,
    f.transfer_state,f.settlement_state,f.settlement_id,f.reversed_amount,f.review_reason,f.release_requested_at,f.checked_at,
    r.state AS refund_state,r.reason AS refund_reason,r.provider_refund_id,COALESCE(rr.amount,0) AS refunded_amount,
    CASE WHEN EXISTS (SELECT id FROM order_gateway_refunds gr WHERE gr.order_id=o.id AND gr.state='pending') THEN 1 ELSE 0 END AS refund_pending,
    CASE WHEN EXISTS (SELECT id FROM order_gateway_disputes d WHERE d.order_id=o.id AND d.state<>'won') THEN 1 ELSE 0 END AS disputed
    FROM orders o JOIN shops s ON s.id=o.shop_id
    LEFT JOIN transactions t ON t.order_id=o.id AND t.method='online'
    LEFT JOIN order_gateway_finance f ON f.order_id=o.id
    LEFT JOIN order_refund_requests r ON r.order_id=o.id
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
      onHold || transfer.settlement_status === 'on_hold' ? 'on_hold' : transfer.settlement_status === 'pending' ? 'pending' : null;
    const settlementId = providerId(transfer.recipient_settlement_id, 'setl') ? transfer.recipient_settlement_id : null;
    const reversed = Number.isSafeInteger(transfer.amount_reversed) ? transfer.amount_reversed : 0;
    let review = null;
    if (transferState === 'failed') review = 'Razorpay reported that the shop transfer failed.';
    if (order.refunded_amount === order.amount && reversed < order.transfer_amount) {
      review = 'The customer refund is confirmed. Check the remaining shop transfer reversal.';
    }
    await db.query(`UPDATE order_gateway_finance SET transfer_id=$2,transfer_state=$3,
      settlement_state=$4,settlement_id=COALESCE($5,settlement_id),reversed_amount=$6,checked_at=$7,next_check=$8,review_reason=$9
      WHERE order_id=$1 AND (checked_at IS NULL OR checked_at<$7) AND (transfer_id IS NULL OR transfer_id=$2)`, [
      order.order_id, transfer.id, transferState, settlement, settlementId, reversed, checked,
      !review && (settlement === 'settled' || transferState === 'reversed') ? null : later(review ? 30 : 5), review
    ]);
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
      await db.query(`UPDATE order_gateway_finance SET next_check=$1,review_reason=$2
        WHERE order_id=$3 AND (checked_at IS NULL OR checked_at<$4)`,
      [later(5), items.length ? 'Razorpay transfers differ from the expected shop or amount.' : 'Razorpay has not reported the expected transfer yet.', order.order_id, checked]);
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
    // SmartPrint uses the order UUID as the immutable provider receipt and full amount for its refund request.
    if (refund.amount === order.amount && refund.receipt === order.order_id) {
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
        status=CASE WHEN status IN ('awaiting_payment','queued') THEN 'payment_review' ELSE status END WHERE id=$1`, [order.order_id, refunded]);
      await audit(tx, 'gateway', 'payment.refund_processed', order.order_id);
    } else if (refund.status === 'pending') {
      await tx.query("UPDATE orders SET status='payment_review' WHERE id=$1 AND status='queued'", [order.order_id]);
    }
    await captureReady(tx, order.order_id);
    return true;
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
      if (state !== 'won') await tx.query("UPDATE orders SET status='payment_review' WHERE id=$1 AND status='queued'", [order.order_id]);
      await audit(tx, 'gateway', `payment.dispute_${state}`, order.order_id);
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

  async function release(id, actor) {
    const initial = await findOrder(db, id);
    requireOrderMode(initial);
    const payment = await fetchPayment(initial);
    if (payment.status !== 'captured' || payment.amount_refunded !== 0) throw fail(409, 'This payment is no longer available in full for settlement.');
    if (!initial.route_account_id) throw fail(409, 'Only a Razorpay Route transfer can be released here.');
    const refunds = await syncRefunds(initial);
    if (refunds.some(refund => refund.status !== 'failed')) throw fail(409, 'Razorpay reports a refund. This transfer requires review.');
    const transfer = await fetchTransfer(initial);
    if (!transfer || (transfer.transfer_status ?? transfer.status) !== 'processed' || transfer.amount_reversed !== 0 ||
        (transfer.on_hold !== true && transfer.on_hold !== 1 && transfer.settlement_status !== 'pending' && transfer.settlement_status !== 'settled')) {
      throw fail(409, 'Wait for the verified shop transfer before releasing settlement.');
    }
    await db.transaction(async tx => {
      await tx.query('UPDATE orders SET id=id WHERE id=$1', [id]);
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
      if (inserted.length) await audit(tx, actor, 'payment.refund_requested', orderId);
    });
  }

  async function approveRefund(id, actor) {
    const order = await findOrder(db, id);
    requireOrderMode(order);
    if (['pending', 'processed'].includes(order.refund_state)) return refresh(id);
    if (!['requested', 'submitting', 'review'].includes(order.refund_state)) throw fail(409, 'No refundable request is awaiting approval.');
    const payment = await fetchPayment(order);
    const existing = await syncRefunds(order);
    if (existing.some(refund => refund.status !== 'failed')) {
      const current = await findOrder(db, id);
      if (['pending', 'processed'].includes(current.refund_state)) return current;
      throw fail(409, 'Razorpay already shows a refund for this payment. Review it before proceeding.');
    }
    if (payment.status !== 'captured' || payment.amount_refunded !== 0) throw fail(409, 'The original payment is no longer available in full.');
    await db.transaction(async tx => {
      await tx.query('UPDATE orders SET id=id WHERE id=$1', [id]);
      const current = await findOrder(tx, id);
      if (current.payment !== 'paid' || !refundable.has(current.order_status) || current.disputed || current.refunded_amount || current.refund_pending ||
          !['requested', 'submitting', 'review'].includes(current.refund_state)) throw fail(409, 'This order is no longer eligible for a full refund.');
      await tx.query("UPDATE order_refund_requests SET state='submitting',updated=$1 WHERE order_id=$2", [now(), id]);
      if (current.refund_state === 'requested') await audit(tx, actor, 'payment.refund_approved', id);
    });
    try {
      const refund = await gateway(`/v1/payments/${order.payment_id}/refund`, {
        method: 'POST', headers: { 'X-Refund-Idempotency': id },
        body: { amount: order.amount, receipt: id, ...(order.route_account_id ? { reverse_all: true } : {}) }
      });
      if (refund.receipt !== id || refund.amount !== order.amount || !await db.transaction(tx => recordRefund(tx, refund, order))) {
        throw fail(502, 'Razorpay returned an unexpected refund record. Reconcile before retrying.');
      }
    } catch (error) {
      await db.query("UPDATE order_refund_requests SET state='review',updated=$1 WHERE order_id=$2 AND state='submitting'", [now(), id]);
      throw error;
    }
    return findOrder(db, id);
  }

  let polling = false;
  async function reconcileDue() {
    if (polling || !config.payments || !process.env.RAZORPAY_WEBHOOK_SECRET) return;
    polling = true;
    try {
      const signals = await db.query(`SELECT DISTINCT p.payment_id FROM order_gateway_signals p JOIN transactions t ON t.reference=p.payment_id
        WHERE t.method='online' LIMIT 16`);
      for (const signal of signals) await db.transaction(tx => flushSignals(tx, signal.payment_id));
      await db.query('DELETE FROM order_gateway_signals WHERE created<$1', [later(-10080)]);
      const rows = await db.query('SELECT order_id FROM order_gateway_finance WHERE mode=$1 AND next_check<=$2 ORDER BY next_check LIMIT 6', [config.paymentMode, now()]);
      await Promise.all(rows.map(async row => {
        const claimed = await db.query('UPDATE order_gateway_finance SET next_check=$1 WHERE order_id=$2 AND next_check<=$3 RETURNING order_id', [later(5), row.order_id, now()]);
        if (!claimed.length) return;
        try { await refresh(row.order_id); }
        catch (error) { await db.query('UPDATE order_gateway_finance SET review_reason=$1 WHERE order_id=$2', [error.status ? error.message : 'Reconciliation needs another provider check.', row.order_id]); }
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
    app.get('/api/owner/online-payments', async (req, res) => {
      const shop = await ownerShop(req);
      const account = await linkedAccount(shop.id);
      res.json({ mode: config.paymentMode, route: config.route, connected: Boolean(account?.enabled), ...await statement(shop.id, req.query.q, false, req.query.page) });
    });
    app.post('/api/owner/online-payments/:id/refund', async (req, res) => {
      const shop = await ownerShop(req);
      await requestRefund(req.params.id, req.body.reason, req.user.id, shop.id);
      res.json({ ok: true });
    });
    app.get('/api/admin/online-payments', async (req, res) => {
      const shops = await db.query(`SELECT s.id,s.name,a.account_id,a.product_id,a.enabled,a.verified_at FROM shops s
        LEFT JOIN shop_route_accounts a ON a.shop_id=s.id AND a.mode=$1 ORDER BY s.name`, [config.paymentMode]);
      res.json({ mode: config.paymentMode, route: config.route, shops, ...await statement(null, req.query.q, req.query.attention === 'true', req.query.page) });
    });
    app.put('/api/admin/online-payments/shops/:id', async (req, res) => {
      requireGateway();
      if (!config.route) throw fail(409, 'Enable Razorpay Route mode first.');
      const shopId = req.params.id;
      const [shop] = await db.query('SELECT id FROM shops WHERE id=$1', [shopId]);
      if (!shop) throw fail(404, 'Shop not found.');
      const { enabled, accountId, productId } = req.body;
      if (typeof enabled !== 'boolean') throw fail(400, 'Choose whether to enable online checkout.');
      if (enabled) {
        if (!providerId(accountId, 'acc') || !providerId(productId, 'acc_prd')) throw fail(400, 'Enter the linked account ID and Route product ID.');
        const product = await gateway(`/v2/accounts/${accountId}/products/${productId}/`);
        if (product.account_id !== accountId || product.id !== productId || product.product_name !== 'route' || product.activation_status !== 'activated') {
          throw fail(409, 'Razorpay has not activated that Route product for this linked account.');
        }
      }
      try {
        await db.transaction(async tx => {
          if (enabled) {
            await tx.query(`INSERT INTO shop_route_accounts (shop_id,mode,account_id,product_id,enabled,verified_at)
              VALUES ($1,$2,$3,$4,1,$5) ON CONFLICT(shop_id,mode) DO UPDATE SET account_id=excluded.account_id,
              product_id=excluded.product_id,enabled=1,verified_at=excluded.verified_at`, [shopId, config.paymentMode, accountId, productId, now()]);
          } else await tx.query('UPDATE shop_route_accounts SET enabled=0 WHERE shop_id=$1 AND mode=$2', [shopId, config.paymentMode]);
          await audit(tx, req.user.id, enabled ? 'settlement.account_linked' : 'settlement.account_disabled', shopId);
        });
      } catch (error) {
        if (error.code === '23505' || error.message.includes('UNIQUE constraint')) throw fail(409, 'That linked account already belongs to another shop.');
        throw error;
      }
      res.json({ ok: true });
    });
    app.post('/api/admin/online-payments/:id/reconcile', async (req, res) => res.json(await reconcile(req.params.id, req.body.providerOrderId, collect)));
    app.post('/api/admin/online-payments/:id/release', async (req, res) => {
      if (req.body.confirmed !== true) throw fail(400, 'Confirm that you want to release this held settlement.');
      res.json(await release(req.params.id, req.user.id));
    });
    app.post('/api/admin/online-payments/:id/refund', async (req, res) => {
      if (req.body.decision === 'reject') {
        await db.transaction(async tx => {
          const rows = await tx.query("UPDATE order_refund_requests SET state='rejected',updated=$1 WHERE order_id=$2 AND state='requested' RETURNING order_id", [now(), req.params.id]);
          if (!rows.length) throw fail(409, 'Only a new refund request can be rejected.');
          await audit(tx, req.user.id, 'payment.refund_rejected', req.params.id);
        });
        return res.json({ ok: true });
      }
      if (req.body.decision !== 'approve' || req.body.confirmed !== true) throw fail(400, 'Confirm that you want Razorpay to issue this full refund.');
      res.json(await approveRefund(req.params.id, req.user.id));
    });
  }

  async function receiptStatus(id) {
    const [row] = await db.query(`SELECT r.state,COALESCE(rr.amount,0) AS refunded_amount
      FROM orders o LEFT JOIN order_refund_requests r ON r.order_id=o.id LEFT JOIN refunds rr ON rr.order_id=o.id WHERE o.id=$1`, [id]);
    return { refund_status: row?.state ?? null, refunded_amount: row?.refunded_amount ?? 0 };
  }

  return { allowCheckout, claimCheckout, captureReady, acceptEvent, flushSignals, reconcileDue, routes, receiptStatus };
}
