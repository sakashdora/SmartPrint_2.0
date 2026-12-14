// Unified client SWR + inflight deduplication cache + sessionStorage snapshot helpers.
const store = new Map();
const inflight = new Map();
const MAX_ENTRIES = 120;

export function getCached(key, { maxAgeMs = 20000, staleWhileRevalidateMs = 120000 } = {}) {
  const entry = store.get(key);
  if (!entry) return { hit: false, fresh: false, data: undefined };
  const age = Date.now() - entry.updatedAt;
  if (age <= maxAgeMs) return { hit: true, fresh: true, age, data: entry.data };
  if (age <= staleWhileRevalidateMs) return { hit: true, fresh: false, age, data: entry.data };
  return { hit: false, fresh: false, age, data: undefined };
}

export function setCached(key, data) {
  if (store.has(key)) store.delete(key);
  store.set(key, { data, updatedAt: Date.now() });
  while (store.size > MAX_ENTRIES) {
    const oldest = store.keys().next().value;
    store.delete(oldest);
  }
  return data;
}

export function invalidatePrefix(prefix) {
  for (const key of store.keys()) {
    if (key.startsWith(prefix)) store.delete(key);
  }
  for (const key of inflight.keys()) {
    if (key.startsWith(prefix)) inflight.delete(key);
  }
}

export function clearCache() {
  store.clear();
  inflight.clear();
}

export function dedupeInflight(key, loader) {
  if (inflight.has(key)) return inflight.get(key);
  const p = Promise.resolve()
    .then(loader)
    .then(data => {
      setCached(key, data);
      return data;
    })
    .finally(() => {
      if (inflight.get(key) === p) inflight.delete(key);
    });
  inflight.set(key, p);
  return p;
}

export async function swrLoad(
  key,
  loader,
  {
    maxAgeMs = 20000,
    staleWhileRevalidateMs = 120000,
    force = false,
    onData = null,
    onFresh = null,
    signal = null
  } = {}
) {
  if (!force) {
    const cached = getCached(key, { maxAgeMs, staleWhileRevalidateMs });
    if (cached.hit) {
      if (!signal?.aborted) onData?.(cached.data, { cached: true, fresh: cached.fresh });
      if (!cached.fresh) {
        dedupeInflight(key, loader)
          .then(freshData => {
            if (!signal?.aborted) (onFresh || onData)?.(freshData, { cached: false, fresh: true });
          })
          .catch(() => {});
      }
      return cached.data;
    }
  }
  const freshData = await dedupeInflight(key, loader);
  if (!signal?.aborted) onData?.(freshData, { cached: false, fresh: true });
  return freshData;
}

export function readBootSnapshot(key, maxAgeMs = 300000) {
  try {
    const raw = sessionStorage.getItem(`sp_snap_${key}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.at !== 'number' || Date.now() - parsed.at > maxAgeMs) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

export function writeBootSnapshot(key, data) {
  try {
    sessionStorage.setItem(`sp_snap_${key}`, JSON.stringify({ at: Date.now(), data }));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

export function clearBootSnapshots() {
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const k = sessionStorage.key(i);
      if (k && k.startsWith('sp_snap_')) sessionStorage.removeItem(k);
    }
  } catch {
    // Ignore storage restrictions.
  }
}
