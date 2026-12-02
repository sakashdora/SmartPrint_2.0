import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { openDatabase } from '../server/db.js';
import { createApp } from '../server/index.js';

const file = readFileSync(new URL('../.env', import.meta.url), { encoding: 'utf8', flag: 'r' });
const { RAZORPAY_KEY_ID: keyId, RAZORPAY_KEY_SECRET: secret } = parseEnv(file);
if (!keyId?.startsWith('rzp_test_') || !secret) {
  throw new Error('Set your Razorpay Test Mode key ID and secret in .env.');
}

const host = '127.0.0.1';
const port = 3100;
const origin = `http://${host}:${port}`;
for (const name of ['DATABASE_URL', 'PROCESSOR_URL', 'S3_ENDPOINT', 'RAZORPAY_WEBHOOK_SECRET']) {
  delete process.env[name];
}
Object.assign(process.env, {
  NODE_ENV: 'development',
  PUBLIC_BASE_URL: origin,
  PORT: String(port),
  FILE_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  CONNECTOR_PROCESSING: 'false',
  PAYMENT_SETTLEMENT_MODE: 'single_merchant',
  RAZORPAY_KEY_ID: keyId,
  RAZORPAY_KEY_SECRET: secret,
  RAZORPAY_LIVE_ENABLED: 'false'
});

const database = await openDatabase({ url: null, path: ':memory:' });
const { app } = await createApp({ database });
app.listen(port, host, () => {
  console.log(`Razorpay Test Mode demo: ${origin}/?shop=campus-print`);
});
