import { randomUUID } from 'node:crypto';
import { digest } from './security.js';

// Map of shopId -> Set of active SSE response objects
const shopClients = new Map();
// Map of orderId -> Set of active customer SSE response objects
const orderClients = new Map();

export function addShopClient(shopId, res) {
  if (!shopClients.has(shopId)) shopClients.set(shopId, new Set());
  shopClients.get(shopId).add(res);
}

export function removeShopClient(shopId, res) {
  const clients = shopClients.get(shopId);
  if (clients) {
    clients.delete(res);
    if (clients.size === 0) shopClients.delete(shopId);
  }
}

export function hasActiveShopStream(shopId) {
  return Boolean(shopClients.get(shopId)?.size);
}

export function addOrderClient(orderId, res) {
  if (!orderClients.has(orderId)) orderClients.set(orderId, new Set());
  orderClients.get(orderId).add(res);
}

export function removeOrderClient(orderId, res) {
  const clients = orderClients.get(orderId);
  if (clients) {
    clients.delete(res);
    if (clients.size === 0) orderClients.delete(orderId);
  }
}

// Tells the shop's open pages that something changed, so they reload now instead of at the next poll.
const shopChangeListeners = new Set();
export const onShopChange = listener => { shopChangeListeners.add(listener); return () => shopChangeListeners.delete(listener); };
export function notifyShopChange(shopId, payload = {}) {
  // Cached answers are dropped first, so the page that reloads because of this message gets the new state.
  if (shopId) for (const listener of shopChangeListeners) listener(shopId);
  const clients = shopId && shopClients.get(shopId);
  if (!clients) return;
  for (const client of clients) {
    try { client.write(`event: change\ndata: ${JSON.stringify(payload)}\n\n`); } catch { clients.delete(client); }
  }
}

// A printer went down or came back: customers waiting at that shop see it at once. They are told only that
// something changed, never which printer or why.
export function notifyPrinterChange(shopId) {
  notifyShopChange(shopId, { printers: true });
  for (const [orderId, clients] of orderClients) {
    if ([...clients].some(c => c.shopId === shopId)) notifyOrderUpdate(orderId, {});
  }
}

export function notifyOrderUpdate(orderId, payload = {}, shopId = null) {
  if (shopId) notifyShopChange(shopId, { orderId, status: payload.status });
  if (!orderId || !orderClients.has(orderId)) return;
  const clients = orderClients.get(orderId);
  const sseMessage = `event: order\ndata: ${JSON.stringify({ id: orderId, ...payload })}\n\n`;
  for (const client of clients) {
    try { client.write(sseMessage); } catch { clients.delete(client); }
  }
}

export function closeAllStreams() {
  for (const clients of shopClients.values()) {
    for (const res of clients) { try { res.end(); } catch {} }
  }
  shopClients.clear();
  for (const clients of orderClients.values()) {
    for (const res of clients) { try { res.end(); } catch {} }
  }
  orderClients.clear();
}

export async function createNotification(db, {
  shopId,
  userId = null,
  orderId = null,
  eventType,
  title,
  body,
  data = {}
}) {
  const id = randomUUID();
  const created = new Date().toISOString();
  const payload = {
    id,
    shop_id: shopId,
    user_id: userId,
    order_id: orderId,
    event_type: eventType,
    title,
    body,
    data,
    is_read: 0,
    created
  };

  try {
    await db.query(
      'INSERT INTO notifications (id, shop_id, user_id, order_id, event_type, title, body, data, is_read, created) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
      [id, shopId, userId, orderId, eventType, title, body, JSON.stringify(data), 0, created]
    );
  } catch (err) {
    console.warn('[SmartPrint Notifications] Could not persist notification to DB:', err.message);
  }

  if (shopId && shopClients.has(shopId)) {
    const clients = shopClients.get(shopId);
    const sseMessage = `event: notification\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of clients) {
      try { client.write(sseMessage); } catch { clients.delete(client); }
    }
  }

  return payload;
}

export function notificationRoutes(app, { db, ownerShop, requireRole, onStationPing = null }) {
  const owner = requireRole('owner');
  const admin = requireRole('admin');
  const fail = (status, message) => Object.assign(new Error(message), { status });

  app.get('/api/orders/:id/stream', async (req, res) => {
    const rawToken = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
    const [order] = await db.query('SELECT id, shop_id, status, payment, deleted_at FROM orders WHERE id=$1 AND token=$2', [req.params.id, digest(rawToken)]);
    if (!order) throw fail(404, 'Order not found. Use your private receipt.');
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.flushHeaders?.();
    res.shopId = order.shop_id;
    addOrderClient(order.id, res);
    res.write(`event: connected\ndata: ${JSON.stringify({ id: order.id, status: order.status, payment: order.payment })}\n\n`);
    const interval = setInterval(() => {
      try { res.write(': heartbeat\n\n'); } catch { clearInterval(interval); }
    }, 20000);
    interval.unref?.();
    const cleanup = () => { clearInterval(interval); removeOrderClient(order.id, res); };
    req.on('close', cleanup);
    res.on('close', cleanup);
  });

  app.get('/api/owner/notifications/stream', owner, async (req, res) => {
    const shop = await ownerShop(req);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.flushHeaders?.();

    addShopClient(shop.id, res);
    onStationPing?.(shop.id);

    const [unread] = await db.query('SELECT COUNT(*) as count FROM notifications WHERE shop_id=$1 AND is_read=0', [shop.id]);
    res.write(`event: connected\ndata: ${JSON.stringify({ unread: Number(unread?.count || 0) })}\n\n`);

    const interval = setInterval(() => {
      try {
        res.write(': heartbeat\n\n');
        onStationPing?.(shop.id);
      } catch {
        clearInterval(interval);
      }
    }, 20000);
    interval.unref?.();

    const cleanup = () => {
      clearInterval(interval);
      removeShopClient(shop.id, res);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  });

  app.get('/api/owner/notifications', owner, async (req, res) => {
    const shop = await ownerShop(req);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 30)));
    const rows = await db.query('SELECT * FROM notifications WHERE shop_id=$1 ORDER BY created DESC LIMIT $2', [shop.id, limit]);
    const [unread] = await db.query('SELECT COUNT(*) as count FROM notifications WHERE shop_id=$1 AND is_read=0', [shop.id]);
    res.json({
      unread: Number(unread?.count || 0),
      notifications: rows.map(r => ({
        ...r,
        data: typeof r.data === 'string' ? JSON.parse(r.data || '{}') : (r.data || {})
      }))
    });
  });

  app.post('/api/owner/notifications/:id/read', owner, async (req, res) => {
    const shop = await ownerShop(req);
    await db.query('UPDATE notifications SET is_read=1 WHERE id=$1 AND shop_id=$2', [req.params.id, shop.id]);
    res.json({ ok: true });
  });

  app.post('/api/owner/notifications/mark-all-read', owner, async (req, res) => {
    const shop = await ownerShop(req);
    await db.query('UPDATE notifications SET is_read=1 WHERE shop_id=$1', [shop.id]);
    res.json({ ok: true });
  });

  app.get('/api/admin/notifications', admin, async (req, res) => {
    const [pendingPayoutRows, paymentReviewRows, pendingShopRows] = await Promise.all([
      db.query(
        `SELECT p.id, p.shop_id, s.name AS shop_name, p.net, p.created, h.reason AS hold_reason
         FROM shop_payout_requests p
         JOIN shops s ON s.id=p.shop_id
         LEFT JOIN shop_payout_holds h ON h.payout_id=p.id
         WHERE p.decision='requested'
         ORDER BY p.created DESC LIMIT 20`
      ),
      db.query(
        `SELECT o.id, o.shop_id, s.name AS shop_name, o.amount, o.created
         FROM orders o JOIN shops s ON s.id=o.shop_id
         WHERE o.status='payment_review'
         ORDER BY o.created DESC LIMIT 20`
      ),
      db.query(
        `SELECT id, name, location
         FROM shops WHERE status='pending'
         ORDER BY name ASC LIMIT 20`
      )
    ]);

    const items = [
      ...pendingPayoutRows.map(p => ({
        id: `payout:${p.id}`,
        kind: p.hold_reason ? 'payout_held' : 'payout_requested',
        title: p.hold_reason ? `Payout on hold · ${p.shop_name}` : `Payout request · ${p.shop_name}`,
        body: `₹${(Number(p.net) / 100).toFixed(2)} awaiting approval`,
        target: '#admin-finance',
        created: p.created
      })),
      ...paymentReviewRows.map(o => ({
        id: `payment:${o.id}`,
        kind: 'payment_review',
        title: `Payment review · ${o.shop_name}`,
        body: `Order #${o.id.slice(0, 8).toUpperCase()} (₹${(Number(o.amount) / 100).toFixed(2)}) needs reconciliation`,
        target: '#admin-finance',
        created: o.created
      })),
      ...pendingShopRows.map(s => ({
        id: `shop:${s.id}`,
        kind: 'shop_pending',
        title: `Shop approval · ${s.name}`,
        body: s.location,
        target: '#admin-shops',
        created: null
      }))
    ];

    res.json({
      pendingPayouts: pendingPayoutRows.length,
      paymentReviews: paymentReviewRows.length,
      pendingShops: pendingShopRows.length,
      totalActionable: items.length,
      items
    });
  });
}
