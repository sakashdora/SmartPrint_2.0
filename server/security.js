import { isIP } from 'node:net';
import { randomBytes, scrypt, timingSafeEqual, createHash, createHmac, createCipheriv, createDecipheriv } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { promisify } from 'node:util';
import { hash as argonHash, verify as argonVerify, Algorithm } from '@node-rs/argon2';
const derive = promisify(scrypt);

export const token = () => randomBytes(32).toString('hex');
export const digest = value => createHash('sha256').update(String(value)).digest('hex');
export async function hashPassword(password) {
  return await argonHash(password, {
    algorithm: Algorithm.Argon2id,
    memoryCost: 65536,
    timeCost: 3,
    parallelism: 4
  });
}
export async function checkPassword(password, hash) {
  if (typeof hash !== 'string' || typeof password !== 'string') return false;
  if (hash.startsWith('$argon2')) {
    try {
      return await argonVerify(hash, password);
    } catch {
      return false;
    }
  }
  let salt, expected, options;
  if (hash.startsWith('scrypt$')) {
    const parts = hash.split('$');
    if (parts.length !== 6 || parts.slice(1,4).join(':') !== '32768:8:3') return false;
    [, , , , salt, expected] = parts; options = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
  } else [salt, expected] = hash.split(':');
  if (!/^[a-f0-9]{32}$/.test(salt || '') || !/^[a-f0-9]{128}$/.test(expected || '')) return false;
  return timingSafeEqual(Buffer.from(expected, 'hex'), await derive(password, salt, 64, options));
}
export function loadKey() {
  const ring = process.env.FILE_ENCRYPTION_KEYS;
  if (ring) {
    const parsed = ring.split(',').map(s => s.trim()).filter(Boolean).map(entry => {
      const hex = entry.includes(':') ? entry.split(':').slice(1).join(':').trim() : entry;
      if (!/^[a-f0-9]{64}$/i.test(hex)) throw new Error('FILE_ENCRYPTION_KEYS entries must contain 64 hex characters');
      return Buffer.from(hex, 'hex');
    });
    if (!parsed.length) throw new Error('FILE_ENCRYPTION_KEYS must contain at least one key');
    const primary = Buffer.from(parsed[0]);
    if (parsed.length > 1) primary._fallbackKeys = parsed.slice(1);
    return primary;
  }
  const supplied = process.env.FILE_ENCRYPTION_KEY;
  if (supplied && !/^[a-f0-9]{64}$/i.test(supplied)) throw new Error('FILE_ENCRYPTION_KEY must contain 64 hex characters');
  if (supplied) return Buffer.from(supplied, 'hex');
  if (process.env.NODE_ENV === 'production') throw new Error('FILE_ENCRYPTION_KEY is required.');
  mkdirSync('.data', { recursive: true });
  const path = '.data/development.key';
  if (!existsSync(path)) writeFileSync(path, randomBytes(32), { mode: 0o600 });
  return readFileSync(path);
}
export function encrypt(bytes, key) { const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', key, iv); return { payload: Buffer.concat([cipher.update(bytes), cipher.final()]), iv: iv.toString('hex'), tag: cipher.getAuthTag().toString('hex') }; }
export function decrypt(row, key) {
  const candidates = key?._fallbackKeys?.length ? [key, ...key._fallbackKeys] : [key];
  const iv = Buffer.from(row.iv, 'hex'), tag = Buffer.from(row.tag, 'hex'), payload = Buffer.from(row.payload);
  let lastError;
  for (const candidate of candidates) {
    try {
      const cipher = createDecipheriv('aes-256-gcm', candidate, iv);
      cipher.setAuthTag(tag);
      return Buffer.concat([cipher.update(payload), cipher.final()]);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}
export function totp(secret, step = Math.floor(Date.now() / 30000), digits = 6) {
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(step));
  const hash = createHmac('sha1', secret).update(counter).digest();
  return ((hash.readUInt32BE(hash[19] & 15) & 0x7fffffff) % 10 ** digits).toString().padStart(digits, '0');
}
export function totpStep(secret, code, lastStep = -1) {
  const cleanCode = String(code ?? '').replace(/[\s-]/g, '').trim();
  if (!/^\d{6}$/.test(cleanCode)) return null;
  const step = Math.floor(Date.now() / 30000);
  for (const n of [step, step - 1, step + 1]) if (n > Number(lastStep) && timingSafeEqual(Buffer.from(totp(secret, n)), Buffer.from(cleanCode))) return n;
  return null;
}
export function base32(bytes) { let bits = 0, value = 0, result = ''; for (const byte of bytes) { value = (value << 8) | byte; bits += 8; while (bits >= 5) { result += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[(value >>> (bits -= 5)) & 31]; } } if (bits) result += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[(value << (5 - bits)) & 31]; return result; }
// The address a request really came from, for rate limits and logs. Cloudflare puts the visitor's address in
// CF-Connecting-IP, but anyone who can reach the server directly can send that header too, which would let an
// attacker dodge every per-address limit (including the sign-in limit) by changing it on each request. So the header
// is believed only when the connection comes from this same computer (a cloudflared tunnel) or the operator has
// said the server is reachable only through Cloudflare (TRUST_CF_CONNECTING_IP=true). Otherwise Express's own
// answer is used (which honours X-Forwarded-For only for the proxy hops configured with "trust proxy").
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
export function clientIp(req) {
  const claimed = String(req.headers?.['cf-connecting-ip'] ?? '').trim();
  if (claimed && isIP(claimed) && (process.env.TRUST_CF_CONNECTING_IP === 'true' || LOOPBACK.has(String(req.socket?.remoteAddress ?? '')))) return claimed;
  return req.ip;
}

const memoryRateBuckets = new WeakMap();

export async function limitRate(db, scope, identity, max, seconds = 60) {
  const id = digest(`${scope}:${identity}`), nowMs = Date.now(), nowIso = new Date(nowMs).toISOString(), expiresMs = nowMs + seconds * 1000, expires = new Date(expiresMs).toISOString();
  if (process.env.DISTRIBUTED_RATE_LIMITS === 'true') {
    const [row] = await db.query('INSERT INTO rate_limits (id,count,expires) VALUES ($1,1,$2) ON CONFLICT(id) DO UPDATE SET count=CASE WHEN rate_limits.expires<$3 THEN 1 ELSE rate_limits.count+1 END, expires=CASE WHEN rate_limits.expires<$3 THEN $2 ELSE rate_limits.expires END RETURNING count', [id, expires, nowIso]);
    if (row.count > max) throw Object.assign(new Error('Too many attempts. Please try again later.'), { status: 429 });
    return;
  }
  let store = memoryRateBuckets.get(db);
  if (!store) {
    store = new Map();
    memoryRateBuckets.set(db, store);
  }
  if (store.size > 5000) {
    for (const [k, v] of store) {
      if (v.expiresMs <= nowMs) store.delete(k);
    }
  }
  const existing = store.get(id);
  if (!existing || existing.expiresMs <= nowMs) {
    store.set(id, { count: 1, expiresMs });
    return;
  }
  existing.count += 1;
  if (existing.count > max) throw Object.assign(new Error('Too many attempts. Please try again later.'), { status: 429 });
}

// One place decides who must use a second factor.
//  - ENFORCE_MFA=true      : everybody.
//  - admins                : always in production.
//  - shop owners           : from OWNER_MFA_REQUIRED_FROM (an ISO date). Before that date owners are only
//                            reminded (`graceEnds`); unset keeps today's behaviour (not required).
export function mfaPolicy(user, mfaDone, production = process.env.NODE_ENV === 'production') {
  const from = Date.parse(process.env.OWNER_MFA_REQUIRED_FROM || '');
  const dated = user.role === 'owner' && Number.isFinite(from);
  const required = process.env.ENFORCE_MFA === 'true' || (user.role === 'admin' && production) || (dated && Date.now() >= from);
  return { required, mfaRequired: Boolean(required && !mfaDone), graceEnds: dated && Date.now() < from && !mfaDone ? new Date(from).toISOString() : null };
}
