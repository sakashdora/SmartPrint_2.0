import { digest } from './security.js';
import { deleteExternalObjectKeys, sweepObjectStore } from './storage.js';
import { sweepLeases } from './devices.js';
import { sweepAttempts } from './queue.js';
import { sweepReservations } from './offline.js';
import { runMonitoring } from './monitoring.js';
import { runDeliveries } from './webhooks.js';
import { retryOutbox } from './mailer.js';

const now = () => new Date().toISOString();

export function createMaintenance({ db, finance, collect, audit }) {
  const maintainIntervalMs = Math.max(60000, Number(process.env.SMARTPRINT_MAINTAIN_INTERVAL_MS || 120000));
  let timer = null;

  const cleanup = async () => {
    const deletedKeys = [];
    await db.transaction(async tx => {
      const expiredChunks = await tx.query('SELECT uc.object_key FROM upload_chunks uc JOIN uploads u ON u.id=uc.upload_id WHERE u.expires<=$1 AND uc.object_key IS NOT NULL', [now()]);
      for (const row of expiredChunks) deletedKeys.push(row.object_key);
      await tx.query('DELETE FROM uploads WHERE expires<=$1', [now()]);
      await tx.query('DELETE FROM preparations WHERE expires<=$1', [now()]);
      const expired = await tx.query('SELECT id, object_key FROM documents WHERE expires<=$1', [now()]);
      for (const doc of expired) {
        if (doc.object_key) deletedKeys.push(doc.object_key);
        await tx.query("UPDATE orders SET status='expired',deleted_at=$1 WHERE document_id=$2 AND status<>'completed'", [now(), doc.id]);
        await tx.query('DELETE FROM documents WHERE id=$1', [doc.id]);
        await audit(tx, 'cleanup', 'file.expired.deleted', doc.id);
      }
      const grace = new Date(Date.now() - 5 * 60000).toISOString();
      const unquoted = await tx.query('SELECT id, object_key FROM documents WHERE EXISTS (SELECT 1 FROM quotes q WHERE q.document_id=documents.id) AND NOT EXISTS (SELECT 1 FROM quotes q WHERE q.document_id=documents.id AND q.expires>$1) AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.document_id=documents.id)', [grace]);
      for (const doc of unquoted) if (doc.object_key) deletedKeys.push(doc.object_key);
      await tx.query('DELETE FROM documents WHERE EXISTS (SELECT 1 FROM quotes q WHERE q.document_id=documents.id) AND NOT EXISTS (SELECT 1 FROM quotes q WHERE q.document_id=documents.id AND q.expires>$1) AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.document_id=documents.id)', [grace]);
      await tx.query('DELETE FROM quotes WHERE expires<=$1', [new Date(Date.now() - 7 * 86400000).toISOString()]);
      await tx.query('DELETE FROM idempotency_keys WHERE expires<=$1', [now()]);
      await tx.query('UPDATE stored_objects SET payload=$1, deleted_at=$2 WHERE expires<=$2 AND deleted_at IS NULL', [Buffer.alloc(0), now()]);
      await tx.query('DELETE FROM email_outbox WHERE created<=$1', [new Date(Date.now() - 14 * 86400000).toISOString()]);
      await tx.query('DELETE FROM auth_tokens WHERE expires<=$1', [new Date(Date.now() - 86400000).toISOString()]);
      await tx.query('DELETE FROM invitations WHERE expires<=$1 AND used_at IS NULL', [new Date(Date.now() - 30 * 86400000).toISOString()]);
      await tx.query('DELETE FROM notifications WHERE created<=$1', [new Date(Date.now() - 90 * 86400000).toISOString()]);
    });
    deleteExternalObjectKeys(deletedKeys).catch(() => {});
  };

  const maintain = async () => {
    const isPg = Boolean(db.kind?.includes('PostgreSQL'));
    if (isPg) {
      const [lock] = await db.query('SELECT pg_try_advisory_lock(74619201) AS acquired').catch(() => [{ acquired: true }]);
      if (lock && lock.acquired === false) return;
    }
    try {
      await cleanup();
      await sweepLeases(db);
      await sweepAttempts(db);
      await sweepReservations(db).catch(error => console.warn('[Offline] reservation sweep failed:', error.message));
      await sweepObjectStore(db).catch(error => console.warn('[Storage] sweep failed:', error.message));
      await runMonitoring(db).catch(error => console.warn('[Monitoring] run failed:', error.message));
      await runDeliveries(db).catch(error => console.warn('[Webhooks] delivery run failed:', error.message));
      await retryOutbox(db).catch(error => console.warn('[Mailer] outbox retry failed:', error.message));
      await db.query('DELETE FROM sessions WHERE expires<=$1', [now()]);
      await db.query('DELETE FROM rate_limits WHERE expires<=$1', [now()]);
      await db.query("INSERT INTO worker_status (id,last_success) VALUES ('cleanup',$1) ON CONFLICT(id) DO UPDATE SET last_success=$1", [now()]);
    } finally {
      if (isPg) await db.query('SELECT pg_advisory_unlock(74619201)').catch(() => {});
    }
  };

  const reconcileFinance = async () => {
    await finance.reconcileDue(collect).catch(() => console.warn('[Payments] Reconciliation will retry on the next cycle.'));
    await finance.processPayouts().catch(() => console.warn('[Payouts] The next maintenance cycle will check for work.'));
    await finance.reconcileSettlements().catch(() => console.warn('[Payments] Settlement reporting will retry on the next cycle.'));
  };

  const attachRoutes = app => {
    app.get('/maintenance', async (req, res) => {
      if (!process.env.CRON_SECRET || digest(req.headers.authorization || '') !== digest(`Bearer ${process.env.CRON_SECRET}`)) return res.sendStatus(401);
      await maintain();
      res.json({ ok: true });
    });
    app.get('/readyz', async (req, res) => {
      const [row] = await db.query("SELECT last_success FROM worker_status WHERE id='cleanup'");
      const ready = row && Date.now() - Date.parse(row.last_success) < Math.max(180000, maintainIntervalMs * 2);
      res.status(ready ? 200 : 503).json({ ready: Boolean(ready) });
    });
  };

  const start = async () => {
    timer = setInterval(() => {
      maintain().catch(() => console.error('Maintenance failed; check database and cleanup alerts.'));
      reconcileFinance();
    }, maintainIntervalMs);
    timer.unref();
    if (process.env.VERCEL) {
      maintain().catch(error => console.warn('[SmartPrint] Initial serverless maintenance sweep deferred:', error.message));
    } else {
      await maintain();
    }
    reconcileFinance();
  };

  const stop = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  return { cleanup, maintain, reconcileFinance, attachRoutes, start, stop };
}
