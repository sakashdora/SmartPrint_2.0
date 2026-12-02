import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { boot, pdf, PASSWORD } from './helpers/edu.js';
import { hashPassword } from '../server/security.js';

test('Route checkout, shop isolation, settlement release, and refund recovery', async t => {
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
  let orderCalls = 0, releaseCalls = 0, refundCalls = 0;
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    if (!String(url).startsWith('https://api.razorpay.com/')) return nativeFetch(url, options);
    const path = new URL(url).pathname.replace(/\/$/, '');
    if (path === `/v2/accounts/${accountId}/products/${productId}`) {
      return Response.json({ id: productId, account_id: accountId, product_name: 'route', activation_status: 'activated' });
    }
    if (path === '/v1/orders') {
      const body = JSON.parse(options.body);
      assert.deepEqual(body.transfers, [{ account: accountId, amount: body.amount, currency: 'INR', on_hold: true }]);
      const id = `order_route_${++orderCalls}`;
      const order = { id, amount: body.amount, currency: 'INR', receipt: body.receipt };
      orders.set(id, order);
      transfers.set(id, { id: `trf_route_${orderCalls}`, source: id, recipient: accountId, currency: 'INR', amount: body.amount, amount_reversed: 0, transfer_status: 'processed', settlement_status: 'on_hold', on_hold: true });
      payments.set(`pay_route_${orderCalls}`, { id: `pay_route_${orderCalls}`, order_id: id, amount: body.amount, currency: 'INR', status: 'captured', amount_refunded: 0 });
      return Response.json(order);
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
      const refund = { id: 'rfnd_route_2', payment_id: id, currency: 'INR', status: 'pending', amount: body.amount, receipt: body.receipt };
      refunds.set(id, refund);
      throw new Error('Response lost after Razorpay accepted the refund');
    }
    if (entity === 'payments') return Response.json(payments.get(id) ?? {}, { status: payments.has(id) ? 200 : 404 });
    if (entity === 'transfers' && options.method === 'PATCH') {
      releaseCalls++;
      assert.deepEqual(JSON.parse(options.body), { on_hold: false });
      const transfer = [...transfers.values()].find(item => item.id === id);
      Object.assign(transfer, { on_hold: false, settlement_status: 'pending' });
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
  const link = (shopId, cookie) => call(`${adminRoot}/shops/${shopId}`, { method: 'PUT', cookie, body: { enabled: true, accountId, productId } });
  const lookup = async id => (await call(`${adminRoot}?q=${id}`, { cookie: admin })).body.orders[0];
  assert.equal((await call('/api/shops/campus-print')).body.onlinePayments, false);
  assert.equal((await link('shop-demo', owner)).status, 403);

  const makeQuote = async () => {
    const response = await post('/api/quotes', { slug: 'campus-print', files: [{ data: (await pdf()).toString('base64') }], options: { color: 'bw' } });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    return response.body;
  };
  const place = quote => post('/api/orders', { quoteId: quote.id, method: 'online' }, { bearer: quote.token });
  const quote = await makeQuote();
  assert.equal((await place(quote)).status, 409);
  assert.equal((await link('shop-demo', admin)).status, 200);
  assert.equal((await link('other-shop', admin)).status, 409);
  const publicShop = (await call('/api/shops/campus-print')).body;
  assert.equal(publicShop.onlinePayments, true);
  assert.equal(JSON.stringify(publicShop).includes(accountId), false);

  const webhook = async (event, entity, eventId, createdAt = 1500) => {
    const type = event.startsWith('payment.dispute.') ? 'dispute' : event.split('.')[0];
    const body = JSON.stringify({ event, created_at: createdAt, payload: { [type]: { entity } } });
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
  assert.equal((await webhook('payment.captured', payments.get('pay_route_1'), 'evt_first')).status, 200);
  assert.equal((await webhook('payment.captured', payments.get('pay_route_1'), 'evt_first')).status, 200);
  assert.equal((await call(`/api/orders/${first.id}`, { bearer: first.token })).body.status, 'queued');
  assert.equal((await call(ownerRoot, { cookie: other })).body.orders.length, 0);
  assert.equal((await post(`${ownerRoot}/${first.id}/refund`, { reason: 'Wrong shop trying to refund' }, { cookie: other })).status, 404);
  assert.equal((await post(`${adminRoot}/${first.id}/release`, { confirmed: true }, { cookie: admin })).status, 409);
  assert.equal((await post(`/api/owner/orders/${first.id}/start`, {}, { cookie: owner })).status, 200);
  assert.equal((await post(`/api/owner/orders/${first.id}/complete`, { confirmed: true }, { cookie: owner })).status, 200);
  assert.equal((await webhook('payment.dispute.created', { id: 'disp_fixture', payment_id: 'pay_route_1' }, 'evt_dispute')).status, 200);
  assert.equal((await post(`${adminRoot}/${first.id}/release`, { confirmed: true }, { cookie: admin })).status, 409);
  assert.equal((await webhook('payment.dispute.won', { id: 'disp_fixture', payment_id: 'pay_route_1' }, 'evt_won', 1502)).status, 200);
  assert.equal((await webhook('payment.dispute.created', { id: 'disp_fixture', payment_id: 'pay_route_1' }, 'evt_late', 1501)).status, 200);
  transfers.get('order_route_1').recipient = 'acc_wrong';
  assert.equal((await post(`${adminRoot}/${first.id}/release`, { confirmed: true }, { cookie: admin })).status, 409);
  assert.equal(releaseCalls, 0);
  transfers.get('order_route_1').recipient = accountId;
  const released = await post(`${adminRoot}/${first.id}/release`, { confirmed: true }, { cookie: admin });
  assert.equal(released.status, 200, JSON.stringify(released.body));
  assert.equal(released.body.settlement_state, 'pending');
  assert.equal((await post(`${adminRoot}/${first.id}/release`, { confirmed: true }, { cookie: admin })).status, 200);
  assert.equal(releaseCalls, 1);
  Object.assign(transfers.get('order_route_1'), { settlement_status: 'settled', recipient_settlement_id: 'setl_fixture' });
  assert.equal((await post(`${adminRoot}/${first.id}/reconcile`, {}, { cookie: admin })).body.settlement_id, 'setl_fixture');

  const second = await openCheckout();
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
});
