import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { boot, pdf, PASSWORD } from './helpers/edu.js';
import { hashPassword } from '../server/security.js';
import { shopSettlementRecon } from '../server/shop-settlement-recon.js';

test('Route auto-print, fee snapshots, payout approval, and refund recovery', async t => {
  const settings = {
    PAYMENT_SETTLEMENT_MODE: 'razorpay_route',
    RAZORPAY_KEY_ID: 'rzp_test_shopfinance',
    RAZORPAY_KEY_SECRET: 'fixture-api-key',
    RAZORPAY_WEBHOOK_SECRET: 'fixture-webhook-secret'
  };
  const saved = Object.fromEntries(Object.keys(settings).map(name => [name, process.env[name]]));
  Object.assign(process.env, settings);
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const { base, db, call } = await boot(t);
  const orders = new Map();
  const payments = new Map();
  const transfers = new Map();
  const refunds = new Map();
  const accountId = 'acc_route_fixture';
  const productId = 'acc_prd_route_fixture';
  const otherAccountId = 'acc_other_fixture';
  const otherProductId = 'acc_prd_other_fixture';
  let orderCalls = 0, releaseCalls = 0, refundCalls = 0;
  let feeBps = 250;
  let otherFee = 0, otherActive = true;
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    if (!String(url).startsWith('https://api.razorpay.com/')) return nativeFetch(url, options);
    const path = new URL(url).pathname.replace(/\/$/, '');
    if (path === `/v2/accounts/${accountId}/products/${productId}`) {
      return Response.json({ id: productId, account_id: accountId, product_name: 'route', activation_status: 'activated' });
    }
    if (path === `/v2/accounts/${otherAccountId}/products/${otherProductId}`) {
      return Response.json({ id: otherProductId, account_id: otherAccountId, product_name: 'route', activation_status: otherActive ? 'activated' : 'needs_clarification' });
    }
    if (path === '/v1/orders') {
      const body = JSON.parse(options.body);
      const destination = body.transfers[0].account;
      assert.ok([accountId, otherAccountId].includes(destination));
      const net = body.amount - (destination === accountId ? Math.floor(body.amount * feeBps / 10000) : otherFee);
      assert.deepEqual(body.transfers, [{ account: destination, amount: net, currency: 'INR', on_hold: true }]);
      const id = `order_route_${++orderCalls}`;
      const order = { id, amount: body.amount, currency: 'INR', receipt: body.receipt };
      orders.set(id, order);
      transfers.set(id, { id: `trf_route_${orderCalls}`, source: id, recipient: destination, currency: 'INR', amount: net, amount_reversed: 0, transfer_status: 'processed', settlement_status: 'on_hold', on_hold: true });
      payments.set(`pay_route_${orderCalls}`, { id: `pay_route_${orderCalls}`, order_id: id, amount: body.amount, currency: 'INR', status: 'captured', amount_refunded: 0 });
      return Response.json(order);
    }
    if (path === '/v1/transfers' && new URL(url).searchParams.get('recipient_settlement_id') === 'setl_fixture') {
      return Response.json({ items: [{ currency: 'INR', recipient_settlement: {
        id: 'setl_fixture', status: 'processed', amount: transfers.get('order_route_1').amount, utr: 'TESTUTR012345'
      } }] });
    }
    const [, entity, id, resource] = path.split('/').slice(1);
    if (entity === 'orders' && resource === 'payments') return Response.json({ items: [...payments.values()].filter(payment => payment.order_id === id) });
    if (entity === 'orders') return Response.json({ ...orders.get(id), transfers: { items: [transfers.get(id)] } });
    if (entity === 'payments' && resource === 'refunds') return Response.json({ items: refunds.has(id) ? [refunds.get(id)] : [] });
    if (entity === 'payments' && resource === 'refund') {
      refundCalls++;
      const body = JSON.parse(options.body);
      assert.equal(options.headers['X-Refund-Idempotency'], body.receipt);
      assert.equal(body.reverse_all, true);
      const refund = { id: 'rfnd_' + id, payment_id: id, currency: 'INR', status: 'pending', amount: body.amount, receipt: body.receipt };
      refunds.set(id, refund);
      if (id === 'pay_route_2') throw new Error('Response lost after Razorpay accepted the refund');
      return Response.json(refund);
    }
    if (entity === 'payments') return Response.json(payments.get(id) ?? {}, { status: payments.has(id) ? 200 : 404 });
    if (entity === 'transfers' && options.method === 'PATCH') {
      releaseCalls++;
      assert.deepEqual(JSON.parse(options.body), { on_hold: false });
      const transfer = [...transfers.values()].find(item => item.id === id);
      Object.assign(transfer, { on_hold: false, settlement_status: 'pending' });
      if (releaseCalls === 1) throw new Error('Response lost after Razorpay released the transfer');
      return Response.json(transfer);
    }
    throw new Error(`Unexpected provider request: ${path}`);
  });

  async function signIn(email, password = 'SmartPrintDemo!2026') {
    const response = await call('/api/auth/login', { method: 'POST', body: { email, password } });
    assert.equal(response.status, 200);
    return response.cookie;
  }
  const admin = await signIn('admin@smartprint.local');
  const owner = await signIn('owner@smartprint.local');
  await db.query("INSERT INTO users (id,email,password,role) VALUES ('other-owner','other-shop@example.test',$1,'owner')", [await hashPassword(PASSWORD)]);
  await db.query("INSERT INTO shops (id,owner_id,slug,name,location,status) VALUES ('other-shop','other-owner','other-shop','Other Shop','Local test','active')");
  const other = await signIn('other-shop@example.test', PASSWORD);
  const adminRoot = '/api/admin/online-payments';
  const ownerRoot = '/api/owner/online-payments';
  const post = (path, body = {}, auth = {}) => call(path, { method: 'POST', body, ...auth });
  const link = (shopId, cookie) => call(`${adminRoot}/shops/${shopId}`, { method: 'PUT', cookie, body: { enabled: true, accountId, productId, feeBps } });
  const ownerPayouts = '/api/owner/payout-requests', adminPayouts = '/api/admin/payout-requests';
  const lookup = async id => (await call(`${adminRoot}?q=${id}`, { cookie: admin })).body.orders[0];
  assert.equal((await call('/api/shops/campus-print')).body.onlinePayments, false);
  assert.equal((await link('shop-demo', owner)).status, 403);

  const makeQuote = async (slug = 'campus-print') => {
    const response = await post('/api/quotes', { slug, files: [{ data: (await pdf()).toString('base64') }], options: { color: 'bw' } });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    return response.body;
  };
  const place = quote => post('/api/orders', { quoteId: quote.id, method: 'online' }, { bearer: quote.token });
  const quote = await makeQuote();
  assert.equal((await place(quote)).status, 409);
  assert.equal((await link('shop-demo', admin)).status, 200);
  assert.equal((await link('other-shop', admin)).status, 409);
  assert.equal((await place(quote)).status, 409, 'Route checkout requires a connected printer');
  const device = await post('/api/owner/devices', { name: 'Test printer', color: false, duplex: false }, { cookie: owner });
  assert.equal(device.status, 201);
  const deviceAuth = { bearer: device.body.token };
  assert.equal((await post('/api/device/heartbeat', {}, deviceAuth)).status, 200);
  const publicShop = (await call('/api/shops/campus-print')).body;
  assert.equal(publicShop.onlinePayments, true);
  assert.equal(JSON.stringify(publicShop).includes(accountId), false);

  const webhook = async (event, entity, eventId, createdAt = 1500) => {
    const type = event.startsWith('payment.dispute.') ? 'dispute' : event.split('.')[0];
    const payload = event === 'order.paid' ? {
      payment: { entity }, order: { entity: { id: entity.order_id, status: 'paid', currency: 'INR', amount: entity.amount } }
    } : { [type]: { entity } };
    const body = JSON.stringify({ event, created_at: createdAt, payload });
    return nativeFetch(base + '/api/payments/webhook', {
      method: 'POST', body,
      headers: {
        'Content-Type': 'application/json', 'x-razorpay-event-id': eventId,
        'x-razorpay-signature': createHmac('sha256', settings.RAZORPAY_WEBHOOK_SECRET).update(body).digest('hex')
      }
    });
  };
  async function openCheckout(prepared = null) {
    const created = await place(prepared ?? await makeQuote());
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const order = created.body;
    const checkout = () => post(`/api/orders/${order.id}/payment`, {}, { bearer: order.token });
    const first = await checkout();
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal((await checkout()).body.order_id, first.body.order_id);
    return order;
  }
  const first = await openCheckout(quote);
  assert.equal(orderCalls, 1);
  const claimPrint = () => post('/api/device/claim', {}, deviceAuth);
  assert.equal((await claimPrint()).body, null, 'an unpaid order cannot be claimed');
  const payment = payments.get('pay_route_1');
  assert.equal((await webhook('payment.failed', { ...payment, status: 'failed' }, 'evt_failed')).status, 200);
  const failedReceipt = (await call(`/api/orders/${first.id}`, { bearer: first.token })).body;
  assert.equal(failedReceipt.payment_attempt_failed, true);
  assert.equal(failedReceipt.payment, 'pending');
  const isPg = Boolean(db.kind?.includes('PostgreSQL'));
  if (isPg) {
    await db.query("CREATE OR REPLACE FUNCTION smartprint.test_capture_rollback_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Test journal unavailable'; END; $$");
    await db.query('CREATE TRIGGER test_capture_rollback BEFORE INSERT ON shop_finance_postings FOR EACH ROW EXECUTE FUNCTION smartprint.test_capture_rollback_fn()');
  } else {
    await db.query("CREATE TRIGGER test_capture_rollback BEFORE INSERT ON shop_finance_postings BEGIN SELECT RAISE(ABORT, 'Test journal unavailable'); END");
  }
  assert.equal((await webhook('order.paid', payment, 'evt_first')).status, 500);
  assert.equal((await call(`/api/orders/${first.id}`, { bearer: first.token })).body.payment, 'pending', 'Payment, print release and journal roll back together');
  if (isPg) {
    await db.query('DROP TRIGGER test_capture_rollback ON shop_finance_postings');
    await db.query('DROP FUNCTION IF EXISTS smartprint.test_capture_rollback_fn()');
  } else {
    await db.query('DROP TRIGGER test_capture_rollback');
  }
  assert.equal((await webhook('order.paid', payment, 'evt_first')).status, 200);
  assert.equal((await webhook('payment.captured', payments.get('pay_route_1'), 'evt_first')).status, 200);
  assert.equal((await webhook('payment.captured', payment, 'evt_capture_repeated')).status, 200);
  const balances = async (cookie = owner) => (await call(`${ownerRoot}/ledger?mode=test`, { cookie })).body.balances;
  assert.equal((await balances()).captured, payment.amount);
  assert.equal((await balances()).pending, transfers.get('order_route_1').amount);
  assert.equal((await balances(other)).captured, 0);
  await assert.rejects(db.query("UPDATE shop_finance_postings SET amount=1 WHERE order_id=$1", [first.id]), /immutable/);
  assert.equal((await call(`/api/orders/${first.id}`, { bearer: first.token })).body.status, 'queued');
  assert.equal((await call(ownerRoot, { cookie: other })).body.orders.length, 0);
  assert.equal((await post(`${ownerRoot}/${first.id}/refund`, { reason: 'Wrong shop trying to refund' }, { cookie: other })).status, 404);
  assert.equal((await post(`${adminRoot}/${first.id}/release`, { confirmed: true }, { cookie: admin })).status, 409);
  const claim = await claimPrint();
  assert.equal(claim.body.id, first.id, 'the connector claims a captured order without an owner start action');
  assert.equal((await claimPrint()).body, null, 'the same job is not offered twice');
  const available = async (cookie = owner) => (await call(ownerPayouts, { cookie })).body.available;
  assert.deepEqual(await available(), [], 'a printing order is not payable');
  for (const event of ['submitted', 'awaiting_confirmation']) {
    const sent = await post(`/api/device/jobs/${first.id}/events`, { event }, { ...deviceAuth, headers: { 'x-lease-token': claim.body.token } });
    assert.equal(sent.status, 200);
  }
  assert.equal((await post(`/api/owner/orders/${first.id}/complete`, { confirmed: true }, { cookie: owner })).status, 200);
  assert.equal((await call('/api/admin/online-payments/settlement-policy', { method: 'PUT', cookie: admin, body: { settlementDays: 0 } })).status, 200);
  assert.equal((await post(`${adminRoot}/${first.id}/reconcile`, {}, { cookie: admin })).body.settlement_state, 'on_hold');
  feeBps = 1000;
  assert.equal((await link('shop-demo', admin)).status, 200);
  const [batch] = await available();
  assert.equal(batch.gross, payments.get('pay_route_1').amount);
  assert.equal(batch.fee, Math.floor(batch.gross * 250 / 10000), 'changing the fee cannot change an existing transfer');
  assert.equal(batch.net, batch.gross - batch.fee);
  assert.deepEqual(await available(other), []);
  const submit = (requestId, cookie = owner) => post(ownerPayouts, {
    requestId, accountId, orderIds: batch.orderIds, expectedGross: batch.gross, expectedFee: batch.fee, expectedNet: batch.net
  }, { cookie });
  assert.equal((await submit(randomUUID(), other)).status, 409);
  const declinedId = randomUUID();
  assert.equal((await submit(declinedId)).status, 201);
  assert.equal((await post(`${adminPayouts}/${declinedId}/decision`, {
    decision: 'decline', confirmed: true, reason: 'Verify this payout again'
  }, { cookie: admin })).body.status, 'declined');
  assert.equal((await available())[0].net, batch.net, 'declining releases the reservation');
  assert.equal((await balances()).available, batch.net);
  const cancelledId = randomUUID();
  assert.equal((await submit(cancelledId)).status, 201);
  const cancel = cookie => post(`${ownerPayouts}/${cancelledId}/cancel`, { confirmed: true }, { cookie });
  assert.equal((await cancel(other)).status, 404);
  assert.equal((await cancel(owner)).body.status, 'cancelled');
  const requestId = randomUUID();
  assert.equal((await submit(requestId)).status, 201);
  assert.equal((await submit(requestId)).body.id, requestId);
  assert.equal((await submit(randomUUID())).status, 409, 'a second request cannot reserve the same order');
  assert.equal((await balances()).reserved, batch.net);
  assert.equal((await call(`${ownerPayouts}/${requestId}`, { cookie: other })).status, 404);
  const decide = (net, cookie = admin) => post(`${adminPayouts}/${requestId}/decision`,
    { decision: 'approve', confirmed: true, expectedNet: net }, { cookie });
  assert.equal((await decide(batch.net, owner)).status, 403);
  assert.equal((await decide(batch.net + 1)).status, 409);
  const holdDecision = decision => post(`${adminPayouts}/${requestId}/decision`,
    { decision, confirmed: true, reason: 'Verify bank settlement information' }, { cookie: admin });
  assert.equal((await holdDecision('hold')).body.status, 'on_hold');
  assert.equal((await balances()).held, batch.net);
  assert.equal((await decide(batch.net)).status, 409);
  assert.equal((await holdDecision('resume')).body.status, 'requested');
  assert.equal((await webhook('payment.dispute.created', { id: 'disp_fixture', payment_id: 'pay_route_1' }, 'evt_dispute')).status, 200);
  assert.equal((await decide(batch.net)).status, 409);
  assert.equal((await webhook('payment.dispute.won', { id: 'disp_fixture', payment_id: 'pay_route_1' }, 'evt_won', 1502)).status, 200);
  assert.equal((await webhook('payment.dispute.created', { id: 'disp_fixture', payment_id: 'pay_route_1' }, 'evt_late', 1501)).status, 200);
  transfers.get('order_route_1').recipient = 'acc_wrong';
  assert.equal((await decide(batch.net)).body.decision, 'approved');
  const payout = async () => (await call(`${adminPayouts}/${requestId}`, { cookie: admin })).body;
  async function waitForItem(check) {
    for (let attempt = 0; attempt < 30; attempt++) {
      // The release worker updates the item asynchronously after the request is committed.
      const [row] = await db.query('SELECT state,error_message FROM shop_payout_items WHERE payout_id=$1', [requestId]);
      if (check(row)) return row;
      await delay(20);
    }
    assert.fail('Payout item did not reach the expected state');
  }
  await waitForItem(item => item.state === 'review');
  assert.equal(releaseCalls, 0);
  transfers.get('order_route_1').recipient = accountId;
  const retry = () => post(`${adminPayouts}/${requestId}/retry`, {}, { cookie: admin });
  assert.equal((await retry()).status, 200);
  await waitForItem(item => releaseCalls === 1 && item.state === 'review');
  assert.equal((await retry()).status, 200);
  await waitForItem(item => item.state === 'released');
  assert.equal((await payout()).status, 'bank_pending');
  assert.equal(releaseCalls, 1);
  Object.assign(transfers.get('order_route_1'), { settlement_status: 'settled', recipient_settlement_id: 'setl_fixture' });
  assert.equal((await post(`${adminRoot}/${first.id}/reconcile`, {}, { cookie: admin })).body.settlement_id, 'setl_fixture');
  assert.equal((await payout()).status, 'settled');
  assert.equal((await balances()).settled, batch.net);
  assert.equal((await call(adminPayouts, { cookie: admin })).body.counts.settled, 1);
  const bankEvidence = { scope: 'shop', settlementId: 'setl_fixture', utr: 'TESTUTR012345',
    amount: batch.net, creditedOn: '2026-12-02', confirmed: true };
  assert.equal((await post(`${adminRoot}/settlement-evidence`, bankEvidence, { cookie: owner })).status, 403);
  assert.equal((await post(`${adminRoot}/settlement-evidence`, { ...bankEvidence, amount: batch.net + 1 }, { cookie: admin })).status, 409);
  assert.equal((await post(`${adminRoot}/settlement-evidence`, bankEvidence, { cookie: admin })).status, 200);

  const second = await openCheckout();
  assert.equal(transfers.get('order_route_2').amount, Math.floor(payments.get('pay_route_2').amount * 0.9));
  assert.equal((await post(`${adminRoot}/${second.id}/reconcile`, {}, { cookie: admin })).body.order_status, 'queued');
  assert.equal((await post(`/api/owner/orders/${second.id}/cancel`, { confirmed: true }, { cookie: owner })).status, 200);
  assert.equal((await post(`${ownerRoot}/${second.id}/refund`, { reason: 'Print could not be fulfilled' }, { cookie: owner })).status, 200);
  assert.equal((await post(`${adminRoot}/${second.id}/refund`, { decision: 'approve', confirmed: true }, { cookie: owner })).status, 403);
  const approve = () => post(`${adminRoot}/${second.id}/refund`, { decision: 'approve', confirmed: true }, { cookie: admin });
  assert.equal((await approve()).status, 503);
  assert.equal((await approve()).body.refund_state, 'pending');
  assert.equal(refundCalls, 1);
  const finalRefund = { ...refunds.get('pay_route_2'), status: 'processed' };
  assert.equal((await webhook('refund.processed', finalRefund, 'evt_refund')).status, 200);
  assert.equal((await webhook('refund.created', refunds.get('pay_route_2'), 'evt_old_refund')).status, 200);
  assert.equal((await lookup(second.id)).refunded_amount, finalRefund.amount);
  assert.equal((await call(`/api/orders/${second.id}`, { bearer: second.token })).body.payment, 'refunded');
  assert.equal((await approve()).body.refund_state, 'processed');

  const third = await openCheckout();
  const thirdPayment = payments.get('pay_route_3');
  assert.equal((await webhook('refund.processed', {
    id: 'rfnd_before_capture', payment_id: thirdPayment.id, currency: 'INR', status: 'processed', amount: thirdPayment.amount
  }, 'evt_early_refund')).status, 200);
  assert.equal((await webhook('payment.captured', thirdPayment, 'evt_third')).status, 200);
  const tracking = (await call(`/api/orders/${third.id}`, { bearer: third.token })).body;
  assert.equal(tracking.payment, 'refunded');
  assert.equal(tracking.status, 'payment_review');
  assert.equal((await db.query('SELECT order_id FROM transactions WHERE order_id=$1', [third.id])).length, 1);

  const fourth = await openCheckout();
  assert.equal((await webhook('payment.captured', payments.get('pay_route_4'), 'evt_fourth')).status, 200);
  const heldJob = await claimPrint();
  assert.equal(heldJob.body.id, fourth.id);
  assert.equal((await webhook('payment.dispute.created', {
    id: 'disp_before_print', payment_id: 'pay_route_4'
  }, 'evt_early_dispute')).status, 200);
  assert.equal((await post(`/api/device/jobs/${fourth.id}/events`, { event: 'submitted' },
    { ...deviceAuth, headers: { 'x-lease-token': heldJob.body.token } })).status, 404);

  for (const [id, gross, net] of [['payout-fixture-a', 1000, 900], ['payout-fixture-b', 300, 270]]) {
    await db.query(`INSERT INTO orders (id,shop_id,document_id,token,options,pages,sides,sheets,amount,method,status,payment,created)
      VALUES ($1,'shop-demo','fixture','unused','{}',1,1,1,$2,'online','completed','paid',$3)`, [id, gross, new Date().toISOString()]);
    await db.query(`INSERT INTO order_gateway_finance (order_id,mode,route_account_id,transfer_amount,transfer_state,settlement_state)
      VALUES ($1,'test',$2,$3,'processed','on_hold')`, [id, accountId, net]);
    await db.query(`INSERT INTO transactions (id,order_id,shop_id,amount,method,reference,created)
      VALUES ($1,$2,'shop-demo',$3,'online',$4,$5)`, [randomUUID(), id, gross, 'pay_' + id, new Date().toISOString()]);
  }
  const [combined] = await available();
  assert.equal(combined.orderIds.length, 2);
  assert.deepEqual([combined.gross, combined.fee, combined.net], [1300, 130, 1170]);
  const queueBatch = () => post(ownerPayouts, {
    requestId: randomUUID(), accountId, orderIds: combined.orderIds,
    expectedGross: combined.gross, expectedFee: combined.fee, expectedNet: combined.net
  }, { cookie: owner });
  const concurrent = await Promise.all([queueBatch(), queueBatch()]);
  assert.deepEqual(concurrent.map(response => response.status).sort(), [201, 409]);

  const otherLink = await call(`${adminRoot}/shops/other-shop`, { method: 'PUT', cookie: admin, body: {
    enabled: true, accountId: otherAccountId, productId: otherProductId, feeBps: 0
  } });
  assert.equal(otherLink.status, 200);
  const otherDevice = await post('/api/owner/devices', { name: 'Other shop printer', color: false }, { cookie: other });
  assert.equal(otherDevice.status, 201);
  const otherDeviceAuth = { bearer: otherDevice.body.token };
  assert.equal((await post('/api/device/heartbeat', {}, otherDeviceAuth)).status, 200);
  const otherOrder = await openCheckout(await makeQuote('other-shop'));
  const otherCheckout = await post(`/api/orders/${otherOrder.id}/payment`, {}, { bearer: otherOrder.token });
  const otherPayment = [...payments.values()].find(payment => payment.order_id === otherCheckout.body.order_id);
  assert.equal(transfers.get(otherPayment.order_id).recipient, otherAccountId);
  assert.equal((await call(`/api/orders/${otherOrder.id}`, { bearer: first.token })).status, 404);
  assert.equal((await webhook('payment.captured', otherPayment, 'evt_other_shop')).status, 200);
  assert.equal((await claimPrint()).body, null, 'The first shop cannot claim the second shop’s paid order');
  assert.equal((await post('/api/device/claim', {}, otherDeviceAuth)).body.id, otherOrder.id);
  assert.equal((await call(`${ownerRoot}?q=${otherOrder.id}`, { cookie: owner })).body.orders.length, 0);
  assert.equal((await call(`${ownerRoot}?q=${otherOrder.id}`, { cookie: other })).body.orders[0].payment_id, otherPayment.id);

  const firstRefund = Math.floor(payment.amount / 2);
  const adminRefund = (decision, amount) => post(`${adminRoot}/${first.id}/refund`,
    { decision, amount, confirmed: true, reason: 'Partial refund after settlement' }, { cookie: admin });
  assert.equal((await adminRefund('request', payment.amount + 1)).status, 409);
  assert.equal((await adminRefund('request', firstRefund)).status, 201);
  assert.equal((await adminRefund('approve')).body.refund_state, 'pending');
  assert.equal(refunds.get(payment.id).amount, firstRefund);
  const refundAfterSettlement = { ...refunds.get(payment.id), status: 'processed' };
  assert.equal((await webhook('refund.processed', refundAfterSettlement, 'evt_after_settlement')).status, 200);
  const afterRefund = await balances();
  assert.equal(afterRefund.recovery, firstRefund - Math.floor(firstRefund * batch.fee / batch.gross));
  assert.equal((await webhook('refund.processed', refundAfterSettlement, 'evt_after_settlement_replayed')).status, 200);
  assert.equal((await balances()).recovery, afterRefund.recovery);
  assert.ok((await balances()).available >= 0);

  const bankReview = await post(ownerRoot + '/bank', {}, { cookie: other });
  assert.equal(bankReview.status, 201);
  assert.equal((await call('/api/shops/other-shop')).body.onlinePayments, false);
  assert.equal((await post(ownerRoot + '/bank', {}, { cookie: other })).status, 409);
  const verifyOther = () => call(`${adminRoot}/shops/other-shop`, { method: 'PUT', cookie: admin, body: {
    enabled: true, accountId: otherAccountId, productId: otherProductId
  } });
  otherActive = false;
  assert.equal((await verifyOther()).status, 409);
  otherActive = true;
  assert.equal((await verifyOther()).status, 200);
  assert.equal((await call(ownerRoot + '/bank', { cookie: other })).body.reviews[0].status, 'verified');
  assert.equal((await call('/api/shops/other-shop')).body.onlinePayments, true);

  const newRule = { shopId: 'other-shop', percentageBps: 100, fixedPaise: 6, minPaise: 8, maxPaise: 8 };
  assert.equal((await post(adminRoot + '/fee-rules', newRule, { cookie: other })).status, 403);
  const published = await post(adminRoot + '/fee-rules', newRule, { cookie: admin });
  assert.equal(published.status, 201);
  otherFee = 8;
  const priced = await openCheckout(await makeQuote('other-shop'));
  const [snapshot] = await db.query('SELECT rule_id,fee FROM shop_fee_snapshots WHERE order_id=$1', [priced.id]);
  assert.deepEqual([snapshot.rule_id, snapshot.fee], [published.body.id, 8]);
  const [original] = await db.query('SELECT fee FROM shop_fee_snapshots WHERE order_id=$1', [otherOrder.id]);
  assert.equal(original.fee, 0);
});

test('daily company reconciliation imports provider records without claiming bank credit', async t => {
  const { db } = await boot(t);
  const previous = process.env.RAZORPAY_WEBHOOK_SECRET;
  process.env.RAZORPAY_WEBHOOK_SECRET = 'reconciliation-test-fixture';
  t.after(() => {
    if (previous === undefined) delete process.env.RAZORPAY_WEBHOOK_SECRET;
    else process.env.RAZORPAY_WEBHOOK_SECRET = previous;
  });
  const days = [];
  const recon = shopSettlementRecon({
    db, config: { payments: true, paymentMode: 'test' },
    gateway: async path => {
      assert.match(path, /^\/v1\/settlements\/recon\/combined\?/);
      const params = new URLSearchParams(path.split('?')[1]);
      days.push(params.get('day'));
      return { items: [{ currency: 'INR', type: 'payment', entity_id: 'pay_missing', settlement_id: 'setl_fixture', amount: 100, fee: 3, tax: 1 }] };
    }
  });
  for (let day = 0; day < 4; day++) await recon.processDue();
  assert.equal(days.length, 3, 'Completed reports are not downloaded again by the worker');
  const result = await recon.latest('test');
  assert.ok(result.run.completed_at);
  assert.equal(result.unmatched.length, 1);
  assert.equal(result.unmatched[0].provider_id, 'pay_missing');
  assert.equal(result.unmatched[0].recorded_amount, null);
  assert.equal(result.unmatched[0].credited_on, null);
  assert.equal((await recon.latest('live')).run, null);
});
