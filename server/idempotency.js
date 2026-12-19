import { digest } from './security.js';

const now = () => new Date().toISOString();

export async function getIdempotentResult(db, key, actor, operation) {
  if (!key) return null;
  const hashedKey = digest(`${actor}:${operation}:${key}`);
  try {
    const [row] = await db.query(
      'SELECT * FROM idempotency_keys WHERE key=$1 AND expires>$2',
      [hashedKey, now()]
    );
    if (!row || row.response_status === 0) return null;
    return {
      status: row.response_status,
      body: JSON.parse(row.response_body),
      replayed: true
    };
  } catch (err) {
    console.warn('[Idempotency] Read failed, proceeding without cache:', err.message);
    return null;
  }
}

export async function saveIdempotentResult(db, key, actor, operation, resourceId, status, body, ttlMinutes = 60) {
  if (!key) return;
  const hashedKey = digest(`${actor}:${operation}:${key}`);
  const expires = new Date(Date.now() + ttlMinutes * 60000).toISOString();
  const insert = q => q(
    'INSERT INTO idempotency_keys (key,actor,operation,resource_id,response_status,response_body,expires,created) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(key) DO UPDATE SET response_status=$5, response_body=$6, expires=$7',
    [
      hashedKey,
      String(actor || 'anonymous').slice(0, 100),
      String(operation).slice(0, 50),
      resourceId ? String(resourceId).slice(0, 100) : null,
      status,
      typeof body === 'string' ? body : JSON.stringify(body),
      expires,
      now()
    ]
  );
  // A top-level handle (it has .transaction) is not inside a transaction: a SAVEPOINT there fails on
  // PostgreSQL and opens a stray transaction on SQLite, so a single atomic INSERT is used instead.
  if (typeof db.transaction === 'function') {
    try { await insert(db.query); } catch (err) { console.warn('[Idempotency] Save failed:', err.message); }
    return;
  }
  try {
    await db.query('SAVEPOINT idemp_save_sp');
    await insert(db.query);
    await db.query('RELEASE SAVEPOINT idemp_save_sp');
  } catch (err) {
    await db.query('ROLLBACK TO SAVEPOINT idemp_save_sp').catch(() => {});
    console.warn('[Idempotency] Save failed:', err.message);
  }
}

export async function reserveIdempotencyKey(db, key, actor, operation, resourceId = null, ttlMinutes = 60) {
  if (!key) return { reserved: true };
  const hashedKey = digest(`${actor}:${operation}:${key}`);
  const expires = new Date(Date.now() + ttlMinutes * 60000).toISOString();
  const inserted = await db.query(
    `INSERT INTO idempotency_keys (key,actor,operation,resource_id,response_status,response_body,expires,created)
     VALUES ($1,$2,$3,$4,0,'',$5,$6)
     ON CONFLICT(key) DO NOTHING
     RETURNING key`,
    [
      hashedKey,
      String(actor || 'anonymous').slice(0, 100),
      String(operation).slice(0, 50),
      resourceId ? String(resourceId).slice(0, 100) : null,
      expires,
      now()
    ]
  );
  if (inserted.length) return { reserved: true, hashedKey };
  // Expired placeholder may be reclaimed atomically.
  const reclaimed = await db.query(
    `UPDATE idempotency_keys SET response_status=0, response_body='', expires=$2, created=$3
     WHERE key=$1 AND expires<=$3
     RETURNING key`,
    [hashedKey, expires, now()]
  );
  if (reclaimed.length) return { reserved: true, hashedKey };
  const [existing] = await db.query(
    'SELECT response_status, response_body FROM idempotency_keys WHERE key=$1',
    [hashedKey]
  );
  if (existing && existing.response_status > 0) {
    return {
      reserved: false,
      result: {
        status: existing.response_status,
        body: JSON.parse(existing.response_body),
        replayed: true
      }
    };
  }
  return { reserved: false, inFlight: true };
}

export async function releaseIdempotencyKey(db, key, actor, operation) {
  if (!key) return;
  const hashedKey = digest(`${actor}:${operation}:${key}`);
  await db.query('DELETE FROM idempotency_keys WHERE key=$1 AND response_status=0', [hashedKey]).catch(() => {});
}

export async function withIdempotency(db, { key, actor, operation, resourceId, handler }) {
  if (!key) {
    return handler();
  }

  const reservation = await reserveIdempotencyKey(db, key, actor, operation, resourceId);
  if (!reservation.reserved) {
    if (reservation.result) return reservation.result;
    throw Object.assign(new Error('A request with this idempotency key is already in progress.'), {
      status: 409,
      code: 'idempotency.in_flight'
    });
  }

  try {
    const result = await handler();
    const status = result.status || 200;
    const body = result.body !== undefined ? result.body : result;
    await saveIdempotentResult(db, key, actor, operation, resourceId, status, body);
    return { status, body, replayed: false };
  } catch (err) {
    await releaseIdempotencyKey(db, key, actor, operation);
    throw err;
  }
}
