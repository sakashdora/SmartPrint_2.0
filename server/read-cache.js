// Short-TTL write-invalidated read cache designed specifically to absorb multi-hundred-millisecond
// remote Neon/PostgreSQL WAN roundtrips during workspace tab & section switches.
// Automatically disabled for local SQLite (used by unit/integration tests so direct SQL writes never stale).

export function createReadCache(db, { defaultTtlMs = 4500 } = {}) {
  const enabled = Boolean(db?.kind && db.kind.includes('PostgreSQL'));
  const store = new Map();
  const inflight = new Map();

  function sweepExpired(now = Date.now()) {
    if (store.size < 256) return;
    for (const [k, entry] of store) {
      if (entry.expiresAt <= now) store.delete(k);
    }
  }

  async function remember(key, loader, { ttlMs = defaultTtlMs } = {}) {
    if (!enabled || ttlMs <= 0) return loader();
    const now = Date.now();
    const hit = store.get(key);
    if (hit && hit.expiresAt > now) return hit.value;
    if (inflight.has(key)) return inflight.get(key);

    const pending = Promise.resolve()
      .then(loader)
      .then(value => {
        sweepExpired();
        store.set(key, { value, expiresAt: Date.now() + ttlMs });
        return value;
      })
      .finally(() => {
        inflight.delete(key);
      });
    inflight.set(key, pending);
    return pending;
  }

  function delPrefix(prefix) {
    if (!enabled) return;
    for (const key of store.keys()) {
      if (key.startsWith(prefix)) store.delete(key);
    }
    for (const key of inflight.keys()) {
      if (key.startsWith(prefix)) inflight.delete(key);
    }
  }

  return {
    enabled,
    remember,
    del(key) {
      store.delete(key);
      inflight.delete(key);
    },
    invalidateShop(shopId) {
      if (!shopId) return;
      delPrefix(`shop:${shopId}:`);
      delPrefix('shop-slug:');
      store.delete('public:shops');
      inflight.delete('public:shops');
      delPrefix('admin:');
    },
    invalidateUser(userId) {
      if (!userId) return;
      delPrefix(`user:${userId}:`);
      for (const [key, entry] of store) {
        if (key.startsWith('session:') && entry.value?.id === userId) {
          store.delete(key);
        }
      }
    },
    invalidateSession(sessionDigest) {
      if (!sessionDigest) return;
      store.delete(`session:${sessionDigest}`);
      inflight.delete(`session:${sessionDigest}`);
    },
    invalidateAdmin() {
      delPrefix('admin:');
      store.delete('public:shops');
      inflight.delete('public:shops');
      delPrefix('shop-slug:');
    },
    clear() {
      store.clear();
      inflight.clear();
    }
  };
}
