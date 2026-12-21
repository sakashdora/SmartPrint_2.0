import { randomUUID } from 'node:crypto';
import { createNotification } from './notifications.js';
import { encrypt, loadKey } from './security.js';

export const DEFAULT_PLATFORM_FEE_BPS = 500;
export const DEFAULT_SETTLEMENT_DAYS = 2;

const fail = (status, message) => Object.assign(new Error(message), { status });
const now = () => new Date().toISOString();
const fields = 'id,shop_id,mode,percentage_bps,fixed_paise,min_paise,max_paise,effective_at,created';

export function shopFinancePolicy({ db, config, audit }) {
  async function activeRule(q, shopId) {
    if (!config.paymentMode || config.paymentMode === 'disabled') return null;
    const [rule] = await q.query(`SELECT ${fields} FROM shop_fee_rules WHERE mode=$1 AND (shop_id=$2 OR shop_id IS NULL)
      AND effective_at<=$3 ORDER BY CASE WHEN shop_id IS NULL THEN 1 ELSE 0 END,effective_at DESC,created DESC,id DESC LIMIT 1`,
    [config.paymentMode, shopId, now()]);
    if (!rule) return null;
    return {
      id: rule.id,
      shop_id: rule.shop_id,
      scope: rule.shop_id ? 'shop' : 'company',
      percentage_bps: Number(rule.percentage_bps),
      fixed_paise: Number(rule.fixed_paise),
      min_paise: Number(rule.min_paise),
      max_paise: rule.max_paise === null || rule.max_paise === undefined ? null : Number(rule.max_paise),
      effective_at: rule.effective_at
    };
  }

  async function fee(q, shopId, amount, legacyBps) {
    const rule = await activeRule(q, shopId);
    const effectiveBps = rule ? rule.percentage_bps : (Number.isSafeInteger(legacyBps) ? legacyBps : DEFAULT_PLATFORM_FEE_BPS);
    const percentage = Math.floor(amount * effectiveBps / 10000);
    const charge = Math.min(rule?.max_paise ?? Number.MAX_SAFE_INTEGER,
      Math.max(rule?.min_paise ?? 0, (rule?.fixed_paise ?? 0) + percentage));
    return { ruleId: rule?.id ?? null, gross: amount, fee: charge, net: amount - charge };
  }

  async function settlementPolicy(q = db) {
    if (!config.paymentMode || config.paymentMode === 'disabled') {
      return { mode: config.paymentMode || 'disabled', settlementDays: DEFAULT_SETTLEMENT_DAYS, updatedAt: null };
    }
    const [row] = await q.query('SELECT mode, settlement_days, updated_at FROM shop_settlement_policy WHERE mode=$1', [config.paymentMode]);
    return {
      mode: config.paymentMode,
      settlementDays: row ? Number(row.settlement_days) : DEFAULT_SETTLEMENT_DAYS,
      updatedAt: row?.updated_at ?? null
    };
  }

  async function updateSettlementPolicy(tx, settlementDays, actor) {
    if (!Number.isSafeInteger(settlementDays) || settlementDays < 0 || settlementDays > 30) {
      throw fail(400, 'Settlement days must be a whole number between 0 and 30.');
    }
    const ts = now();
    await tx.query(
      `INSERT INTO shop_settlement_policy (mode, settlement_days, updated_at, updated_by)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT(mode) DO UPDATE SET settlement_days=excluded.settlement_days, updated_at=excluded.updated_at, updated_by=excluded.updated_by`,
      [config.paymentMode, settlementDays, ts, actor]
    );
    await audit(tx, actor, 'settlement.policy_updated', `${config.paymentMode}:T+${settlementDays}`);
    return { mode: config.paymentMode, settlementDays, updatedAt: ts };
  }

  async function appendFee(tx, { shopId, percentageBps, fixedPaise, minPaise, maxPaise, effectiveAt }, actor) {
    const id = randomUUID();
    await tx.query(`INSERT INTO shop_fee_rules (id,shop_id,mode,percentage_bps,fixed_paise,min_paise,max_paise,effective_at,actor,created)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, shopId, config.paymentMode, percentageBps, fixedPaise, minPaise, maxPaise, effectiveAt, actor, now()]);
    await audit(tx, actor, 'settlement.fee_rule_published', id);
    return id;
  }

  function requireMode() {
    if (!config.payments) throw fail(409, 'Configure Razorpay payments before changing these settings.');
  }

  function requireRouteMode() {
    if (!config.payments || !config.route) throw fail(409, 'Configure company Razorpay Route before changing these settings.');
  }

  async function assertNoSendingPayout(tx, shopId) {
    const [pending] = await tx.query(`SELECT i.order_id FROM shop_payout_items i JOIN shop_payout_requests p ON p.id=i.payout_id
      WHERE p.shop_id=$1 AND p.mode=$2 AND i.state='sending' LIMIT 1`, [shopId, config.paymentMode]);
    if (pending) throw fail(409, 'A payout release is being reconciled. Wait for it to finish before changing the bank destination.');
  }

  async function bankReview(tx, shopId, account, actor, destinationChanged) {
    const [review] = await tx.query("SELECT id FROM shop_bank_reviews WHERE shop_id=$1 AND mode=$2 AND status='pending'", [shopId, config.paymentMode]);
    if (review) {
      await tx.query(`UPDATE shop_bank_reviews SET status='verified',account_id=$1,product_id=$2,reviewed_by=$3,reviewed_at=$4
        WHERE id=$5 AND status='pending'`, [account.accountId, account.productId, actor, now(), review.id]);
      await audit(tx, actor, 'bank_destination.verified', review.id);
    } else if (destinationChanged) {
      const id = randomUUID();
      await tx.query(`INSERT INTO shop_bank_reviews (id,shop_id,mode,requested_by,status,account_id,product_id,requested_at,reviewed_by,reviewed_at)
        VALUES ($1,$2,$3,$4,'verified',$5,$6,$7,$4,$7)`, [id, shopId, config.paymentMode, actor, account.accountId, account.productId, now()]);
      await audit(tx, actor, 'bank_destination.verified', id);
    }
    return Boolean(review) || destinationChanged;
  }

  function bankNotice(shopId, title, body) {
    return createNotification(db, { shopId, eventType: 'finance.bank_review', title, body, data: {} }).catch(() => {});
  }

  function routes(app, { ownerShop }) {
    app.get('/api/admin/online-payments/fee-rules', async (req, res) => {
      const [history, policyRow] = await Promise.all([
        db.query(`SELECT ${fields} FROM shop_fee_rules WHERE mode=$1 ORDER BY effective_at DESC,created DESC,id DESC LIMIT 50`, [config.paymentMode]),
        settlementPolicy(db)
      ]);
      res.json({
        rules: history,
        defaultFeeBps: DEFAULT_PLATFORM_FEE_BPS,
        settlementDays: policyRow.settlementDays,
        settlementUpdatedAt: policyRow.updatedAt
      });
    });
    app.get('/api/admin/online-payments/settlement-policy', async (req, res) => {
      res.json(await settlementPolicy(db));
    });
    app.put('/api/admin/online-payments/settlement-policy', async (req, res) => {
      requireMode();
      const settlementDays = Number(req.body?.settlementDays);
      const updated = await db.transaction(tx => updateSettlementPolicy(tx, settlementDays, req.user.id));
      res.json(updated);
    });
    app.post('/api/admin/online-payments/fee-rules', async (req, res) => {
      requireMode();
      const { percentageBps = 0, fixedPaise = 0, minPaise = 0, maxPaise = null } = req.body;
      const shopId = req.body.shopId || null;
      if (!Number.isSafeInteger(percentageBps) || percentageBps < 0 || percentageBps >= 10000 ||
          ![fixedPaise, minPaise, ...(maxPaise === null ? [] : [maxPaise])].every(value => Number.isSafeInteger(value) && value >= 0 && value <= 100_000_000) ||
          (maxPaise !== null && maxPaise < minPaise)) throw fail(400, 'Enter valid percentage, fixed, minimum and maximum charges.');
      const effective = req.body.effectiveAt ? Date.parse(req.body.effectiveAt) : Date.now();
      if (!Number.isFinite(effective) || effective < Date.now() - 60_000) throw fail(400, 'Choose a current or future effective time.');
      if (shopId && !(await db.query('SELECT id FROM shops WHERE id=$1', [shopId])).length) throw fail(404, 'Shop not found.');
      const id = await db.transaction(tx => appendFee(tx, {
        shopId, percentageBps, fixedPaise, minPaise, maxPaise, effectiveAt: new Date(effective).toISOString()
      }, req.user.id));
      res.status(201).json({ id });
    });
    app.get('/api/owner/online-payments/bank', async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const shop = await ownerShop(req);
      const [destination] = await db.query('SELECT account_id,enabled,verified_at FROM shop_route_accounts WHERE shop_id=$1 AND mode=$2', [shop.id, config.paymentMode]);
      const [payoutDest] = await db.query('SELECT shop_id,method,upi_id,account_holder,bank_name,account_number,account_number_last4,ifsc,updated_at FROM shop_payout_destinations WHERE shop_id=$1', [shop.id]);
      const [fallbackPayment] = !payoutDest ? await db.query('SELECT upi_id,payee FROM shop_payments WHERE shop_id=$1', [shop.id]) : [];
      const reviews = await db.query('SELECT id,status,account_id,requested_at,reviewed_at,reason FROM shop_bank_reviews WHERE shop_id=$1 AND mode=$2 ORDER BY requested_at DESC,id DESC LIMIT 25', [shop.id, config.paymentMode]);
      const last4 = payoutDest?.account_number_last4 || (payoutDest?.account_number ? String(payoutDest.account_number).slice(-4) : null);
      const effectiveDest = payoutDest ? {
        method: payoutDest.method,
        upi_id: payoutDest.upi_id || null,
        account_holder: payoutDest.account_holder || null,
        bank_name: payoutDest.bank_name || null,
        account_number_last4: last4,
        ifsc: payoutDest.ifsc || null,
        updated_at: payoutDest.updated_at
      } : fallbackPayment?.upi_id ? {
        method: 'upi',
        upi_id: fallbackPayment.upi_id,
        account_holder: fallbackPayment.payee || null,
        bank_name: null,
        account_number_last4: null,
        ifsc: null,
        inherited: true
      } : null;
      res.json({ destination: destination ?? null, payoutDestination: effectiveDest, route: config.route, reviews });
    });
    app.post('/api/owner/online-payments/bank', async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      if (!config.route) {
        const shop = await ownerShop(req);
        const method = req.body.method === 'bank' ? 'bank' : 'upi';
        const upiId = method === 'upi' ? String(req.body.upiId ?? req.body.upi_id ?? '').trim() : null;
        const accountHolder = String(req.body.accountHolder ?? req.body.account_holder ?? '').trim();
        const bankName = String(req.body.bankName ?? req.body.bank_name ?? '').trim();
        const accountNumber = method === 'bank' ? String(req.body.accountNumber ?? req.body.account_number ?? '').replace(/\s+/g, '') : null;
        const ifsc = method === 'bank' ? String(req.body.ifsc ?? '').trim().toUpperCase() : null;
        if (method === 'upi' && !/^[a-zA-Z0-9._-]{2,80}@[a-zA-Z0-9]{2,40}$/.test(upiId)) {
          throw fail(400, 'Enter a valid UPI ID (example: shop@okaxis).');
        }
        if (method === 'bank' && (accountHolder.length < 2 || accountHolder.length > 100 || !/^[0-9]{6,22}$/.test(accountNumber) || !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc))) {
          throw fail(400, 'Enter valid account holder name, 6-22 digit account number, and 11-character IFSC.');
        }
        const savedAt = now();
        let accountNumberEnc = null;
        let accountLast4 = null;
        if (method === 'bank' && accountNumber) {
          const sealed = encrypt(Buffer.from(accountNumber, 'utf8'), loadKey());
          accountNumberEnc = JSON.stringify({ payload: sealed.payload.toString('hex'), iv: sealed.iv, tag: sealed.tag });
          accountLast4 = accountNumber.slice(-4);
        }
        await db.transaction(async tx => {
          await tx.query(`INSERT INTO shop_payout_destinations (shop_id,method,upi_id,account_holder,bank_name,account_number,account_number_enc,account_number_last4,ifsc,updated_at)
            VALUES ($1,$2,$3,$4,$5,NULL,$6,$7,$8,$9)
            ON CONFLICT(shop_id) DO UPDATE SET method=excluded.method,upi_id=excluded.upi_id,account_holder=excluded.account_holder,
            bank_name=excluded.bank_name,account_number=NULL,account_number_enc=excluded.account_number_enc,account_number_last4=excluded.account_number_last4,ifsc=excluded.ifsc,updated_at=excluded.updated_at`,
          [shop.id, method, upiId, accountHolder || null, bankName || null, accountNumberEnc, accountLast4, ifsc, savedAt]);
          await audit(tx, req.user.id, 'payout_destination.updated', shop.id);
        });
        await bankNotice(shop.id, 'Payout destination updated', method === 'upi' ? `Saved UPI ID ${upiId} for admin payout transfers.` : `Saved bank account ending ••••${accountLast4} (${ifsc}) for admin payout transfers.`);
        return res.json({
          ok: true,
          payoutDestination: {
            method,
            upi_id: upiId,
            account_holder: accountHolder || null,
            bank_name: bankName || null,
            account_number_last4: accountLast4,
            ifsc,
            updated_at: savedAt
          }
        });
      }
      requireRouteMode();
      const shop = await ownerShop(req);
      const id = randomUUID();
      await db.transaction(async tx => {
        await tx.query('UPDATE shops SET id=id WHERE id=$1', [shop.id]);
        await assertNoSendingPayout(tx, shop.id);
        if ((await tx.query("SELECT id FROM shop_bank_reviews WHERE shop_id=$1 AND mode=$2 AND status='pending'", [shop.id, config.paymentMode])).length) {
          throw fail(409, 'A bank verification review is already open.');
        }
        const [current] = await tx.query('SELECT account_id,product_id FROM shop_route_accounts WHERE shop_id=$1 AND mode=$2', [shop.id, config.paymentMode]);
        await tx.query(`INSERT INTO shop_bank_reviews (id,shop_id,mode,requested_by,status,account_id,product_id,requested_at)
          VALUES ($1,$2,$3,$4,'pending',$5,$6,$7)`, [id, shop.id, config.paymentMode, req.user.id, current?.account_id ?? null, current?.product_id ?? null, now()]);
        await tx.query('UPDATE shop_route_accounts SET enabled=0 WHERE shop_id=$1 AND mode=$2', [shop.id, config.paymentMode]);
        await audit(tx, req.user.id, 'bank_destination.review_requested', id);
      });
      await bankNotice(shop.id, 'Bank details under review', 'Update your bank details through Razorpay. Online checkout and payout releases are paused during verification.');
      res.status(201).json({ id });
    });
    app.post('/api/admin/online-payments/bank/:id/decline', async (req, res) => {
      requireRouteMode();
      const reason = String(req.body.reason ?? '').trim();
      if (reason.length < 5 || reason.length > 300) throw fail(400, 'Enter a reason between 5 and 300 characters.');
      const shopId = await db.transaction(async tx => {
        const [review] = await tx.query(`UPDATE shop_bank_reviews SET status='declined',reason=$1,reviewed_by=$2,reviewed_at=$3
          WHERE id=$4 AND status='pending' AND mode=$5 RETURNING shop_id`, [reason, req.user.id, now(), req.params.id, config.paymentMode]);
        if (!review) throw fail(409, 'This bank review is no longer pending.');
        await audit(tx, req.user.id, 'bank_destination.review_declined', req.params.id);
        return review.shop_id;
      });
      await bankNotice(shopId, 'Bank verification declined', 'Open Bank & payout settings for the review result. Ask the admin to verify the previous destination before resuming payout.');
      res.json({ ok: true });
    });
  }

  return { activeRule, fee, appendFee, settlementPolicy, updateSettlementPolicy, assertNoSendingPayout, bankReview, bankNotice, routes };
}
