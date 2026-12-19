import { randomUUID } from 'node:crypto';
import { CircuitBreaker } from './circuit-breaker.js';

// Outgoing e-mail. Every message is written to `email_outbox` first, so nothing is lost and a platform
// administrator can hand a link over manually while no provider is configured. If RESEND_API_KEY and
// EMAIL_FROM are set the message is also sent through Resend's HTTPS API (no extra dependency).
const now = () => new Date().toISOString();
export const resendBreaker = new CircuitBreaker({ name: 'Resend', failureThreshold: 4, cooldownMs: 30000, maxConcurrent: 8 });

async function postToResend({ key, from, to, subject, text, attachments = null, timeoutMs = 15000 }) {
  return resendBreaker.exec(async () => {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: [to], subject, text, ...(attachments ? { attachments } : {}) }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!response.ok) {
      const status = response.status >= 500 || response.status === 429 ? 502 : 400;
      throw Object.assign(new Error(`provider answered ${response.status}`), { status });
    }
  });
}

export async function sendMail(db, { to, subject, text, kind }) {
  const id = randomUUID();
  try {
    await db.query("INSERT INTO email_outbox (id,to_email,subject,body,kind,status,created) VALUES ($1,$2,$3,$4,$5,'queued',$6)", [id, to, subject, text, kind, now()]);
  } catch (error) {
    console.warn('[Mailer] Could not store message:', error.message);
    return null;
  }
  const key = process.env.RESEND_API_KEY, from = process.env.EMAIL_FROM;
  if (!key || !from || process.env.NODE_ENV === 'test') return id;
  try {
    await postToResend({ key, from, to, subject, text, timeoutMs: 15000 });
    await db.query("UPDATE email_outbox SET status='sent', sent_at=$1, error=NULL WHERE id=$2", [now(), id]);
  } catch (error) {
    await db.query("UPDATE email_outbox SET status='failed', error=$1 WHERE id=$2", [String(error.message).slice(0, 200), id]).catch(() => {});
  }
  return id;
}

export async function sendPrintEmail(db, { to, subject, text, filename, bytes }) {
  const id = randomUUID();
  const body = `${text}\n\n[PDF attachment: ${filename} (${bytes.length} bytes)]`;
  try {
    await db.query("INSERT INTO email_outbox (id,to_email,subject,body,kind,status,created) VALUES ($1,$2,$3,$4,'print.email','queued',$5)", [id, to, subject, body, now()]);
  } catch (error) {
    return { id: null, sent: false, error: error.message };
  }
  if (process.env.NODE_ENV === 'test') return { id, sent: true, simulated: true };
  const key = process.env.RESEND_API_KEY, from = process.env.EMAIL_FROM;
  if (!key || !from) return { id, sent: false, queued: true, error: 'Email provider not configured' };
  try {
    await postToResend({
      key,
      from,
      to,
      subject,
      text,
      attachments: [{ filename, content: Buffer.from(bytes).toString('base64') }],
      timeoutMs: 20000
    });
    await db.query("UPDATE email_outbox SET status='sent', sent_at=$1, error=NULL WHERE id=$2", [now(), id]);
    return { id, sent: true };
  } catch (error) {
    await db.query("UPDATE email_outbox SET status='failed', error=$1 WHERE id=$2", [String(error.message).slice(0, 200), id]).catch(() => {});
    return { id, sent: false, error: error.message };
  }
}

// Retries queued or transiently failed emails (non-attachment messages within 24h) during maintenance sweeps.
export async function retryOutbox(db, { limit = 15 } = {}) {
  const key = process.env.RESEND_API_KEY, from = process.env.EMAIL_FROM;
  if (!key || !from || process.env.NODE_ENV === 'test') return 0;
  const cutoff = new Date(Date.now() - 86400000).toISOString();
  const rows = await db.query(
    "SELECT id, to_email, subject, body FROM email_outbox WHERE status IN ('queued','failed') AND kind<>'print.email' AND created>$1 ORDER BY created ASC LIMIT $2",
    [cutoff, limit]
  );
  let sent = 0;
  for (const row of rows) {
    try {
      await postToResend({ key, from, to: row.to_email, subject: row.subject, text: row.body, timeoutMs: 15000 });
      await db.query("UPDATE email_outbox SET status='sent', sent_at=$1, error=NULL WHERE id=$2", [now(), row.id]);
      sent++;
    } catch (error) {
      await db.query("UPDATE email_outbox SET status='failed', error=$1 WHERE id=$2", [String(error.message).slice(0, 200), row.id]).catch(() => {});
      if (error.code === 'circuit.open') break;
    }
  }
  return sent;
}
