// The shop owner's setup checklist. Nothing here is stored as "done": every step is worked out from the real
// records each time, so it can be left and resumed at any point and can never disagree with the shop.
import { evaluateDevice, stationReadiness } from './printer-health.js';
import { TEST_PAGE_NAME } from './print-routing.js';

const CONNECTOR_FRESH_MS = 180000;

export async function shopSetup(db, shop, config, nowMs = Date.now()) {
  const mode = config.paymentMode === 'live' ? 'live' : 'test';
  const [connectors, devices, tests, priced, routeRows, payoutRows, upiRows, station] = await Promise.all([
    db.query("SELECT id, last_heartbeat FROM connectors WHERE shop_id=$1 AND status='active'", [shop.id]),
    db.query('SELECT * FROM devices WHERE shop_id=$1 AND active=1', [shop.id]),
    db.query('SELECT status FROM orders WHERE shop_id=$1 AND file_name=$2 ORDER BY created DESC LIMIT 20', [shop.id, TEST_PAGE_NAME]),
    db.query("SELECT 1 AS yes FROM audit WHERE action='prices.updated' AND target=$1 LIMIT 1", [shop.id]),
    db.query('SELECT enabled, verified_at FROM shop_route_accounts WHERE shop_id=$1 AND mode=$2 LIMIT 1', [shop.id, mode]),
    db.query('SELECT method FROM shop_payout_destinations WHERE shop_id=$1 LIMIT 1', [shop.id]),
    db.query("SELECT upi_id FROM shop_payments WHERE shop_id=$1 AND COALESCE(upi_id,'')<>'' LIMIT 1", [shop.id]),
    stationReadiness(db, shop.id, nowMs)
  ]);
  const online = connectors.filter(c => nowMs - Date.parse(c.last_heartbeat ?? '') <= CONNECTOR_FRESH_MS);
  const ready = devices.filter(d => evaluateDevice(d, nowMs).claimable);
  const testPassed = tests.some(t => t.status === 'completed');
  const route = routeRows[0];
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

  const steps = [
    { key: 'account', label: 'Create your account', done: true, detail: 'Signed in' },
    { key: 'shop', label: 'Shop details', done: Boolean(shop.name && shop.location), detail: shop.name, href: '#settings' },
    { key: 'prices', label: 'Set your prices', done: priced.length > 0, detail: priced.length ? 'Prices saved' : 'Check the starting prices and save your own', href: '#settings' }
  ];
  if (config.route) {
    steps.push(
      { key: 'payout', label: 'Connect your Razorpay account', done: Boolean(route), detail: route ? 'Razorpay account linked' : 'The platform admin links your Razorpay account after you contact them', href: '#payments' },
      { key: 'verification', label: 'Razorpay verification', done: Boolean(route && Number(route.enabled) && route.verified_at), detail: route && Number(route.enabled) && route.verified_at ? 'Verified' : 'Waiting for Razorpay and the platform admin to verify the account', href: '#payments' }
    );
  } else {
    const saved = payoutRows.length > 0 || upiRows.length > 0;
    steps.push({ key: 'payout', label: 'Add your bank or UPI details', done: saved, detail: saved ? 'Payout details saved' : 'Needed to receive your share of online payments', href: '#payments' });
  }
  const viaStation = !connectors.length && station.ready;
  steps.push(
    { key: 'computer', label: 'Connect a shop computer', done: connectors.length > 0 || viaStation, detail: connectors.length ? `${plural(connectors.length, 'computer')} linked, ${online.length} online` : viaStation ? 'Using the print station, no computer needed' : 'Install the connector on the PC your printer is attached to', href: '#printers' },
    { key: 'printer', label: 'Connect a printer', done: devices.length > 0 || viaStation, detail: devices.length ? `${plural(devices.length, 'printer')} connected, ${ready.length} ready` : viaStation ? 'Using the print station' : 'Choose which Windows printer takes orders', href: '#printers' },
    { key: 'test_print', label: 'Print a test page', done: testPassed, detail: testPassed ? 'Test page confirmed' : tests[0] && !['cancelled', 'expired', 'failed'].includes(tests[0].status) ? 'Test page sent. Confirm it in the queue once the paper is out' : 'Print one page and confirm it came out', href: '#printers' },
    { key: 'activation', label: 'Shop approval', done: shop.status === 'active', detail: shop.status === 'active' ? 'Your shop is live' : shop.status === 'suspended' ? 'Your shop is suspended. Contact the platform admin' : 'The platform admin is reviewing your shop' }
  );
  const completed = steps.filter(s => s.done).length;
  return { steps, completed, total: steps.length, finished: completed === steps.length, next: steps.find(s => !s.done)?.key ?? null };
}
