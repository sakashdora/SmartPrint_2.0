import test from 'node:test';
import assert from 'node:assert/strict';
import { trackingPage } from '../public/workspaces.js';
import { stopUpdates } from '../public/live.js';

test('new online receipts open Razorpay and send signed proof without a customer reference field', async t => {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  t.after(() => { stopUpdates(); globalThis.document = originalDocument; globalThis.window = originalWindow; });
  const button = { textContent: 'Pay with Razorpay', isConnected: true };
  const elements = { '#refresh': {}, '#pay-online-btn': button, '#online-pay-error': {} };
  globalThis.document = { querySelector: selector => elements[selector] ?? null };
  let checkout;
  globalThis.window = { Razorpay: class {
    constructor(options) { checkout = options; }
    open() { checkout.opened = true; }
  } };
  let markup, refreshed = 0;
  const receipt = { id: 'private-order', token: 'receipt-token' };
  const order = { id: receipt.id, status: 'awaiting_payment', method: 'online', payment: 'pending', amount: 200,
    options: { copies: 1, color: 'bw', duplex: false }, pages: 1, sheets: 1 };
  const signed = { razorpay_payment_id: 'pay_test', razorpay_order_id: 'order_test', razorpay_signature: 'signed-test' };
  const api = async (path, options) => {
    assert.equal(options.token, receipt.token);
    if (path === '/api/orders/private-order') return order;
    if (path.endsWith('/verify')) {
      assert.deepEqual(options.body, signed);
      return { verified: true, status: 'queued' };
    }
    assert.equal(path, '/api/orders/private-order/payment');
    return { key: 'rzp_test_fixture', order_id: 'order_test', amount: 200, currency: 'INR' };
  };
  await trackingPage({
    api, mount: html => { markup = html; }, money: String, escape: String,
    receipt, notify: () => {}, refresh: () => { refreshed++; }, paymentMode: 'test', openCheckout: true
  });
  assert.match(markup, /Razorpay Checkout/);
  assert.doesNotMatch(markup, /name="reference"/);
  assert.equal(checkout.opened, true);
  await checkout.handler(signed);
  assert.equal(refreshed, 1);
});
