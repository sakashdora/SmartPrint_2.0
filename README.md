# SmartPrint

QR-based document printing platform for independent print shops and educational institutions — featuring live document previews, mobile-first uploads, shop/college workspaces, centralized Razorpay & cash payments, and real-time printer dispatch.

---

## Key Features

- **Customer QR Ordering:** Mobile-first upload for PDF, JPG, PNG, and office documents (up to 20 MiB / 100 pages), with live page-range selection, colour/grayscale, duplex, 2-up layout, and ID card front/back pairing.
- **Image Preparation:** Built-in crop, rotation, blank-border trimming, and contrast/sharpness enhancement.
- **Workspaces & Multi-Tenant Roles:** Dedicated portals for **Customers**, **Print Shop Owners**, **College/Institution Admins**, and **Platform Admins**.
- **Payments & Ledgers:** Centralized **Razorpay** (`single_merchant` mode with webhook reconciliation), counter cash/UPI confirmation, immutable transaction ledgers, and CSV exports.
- **Hardware Print Dispatch:** Persistent long-polling connector (`connector/` & `agent/`) for Windows/local printers with lease tracking, failure recovery, and automatic file deletion after confirmed output.
- **Security & Privacy:** Argon2id password hashing, TOTP/WebAuthn MFA, AES-256-GCM encrypted file storage, distributed rate limiting, origin validation, and automated retention sweeps.

---

## Tech Stack

- **Runtime:** Node.js 24 (`ESM`) + Express 5
- **Database:** PostgreSQL ([Neon](https://neon.tech)) in production, SQLite fallback for isolated local demos
- **Image & PDF:** `sharp`, `pdf-lib`, `pdfjs-dist`, `@napi-rs/canvas`
- **Frontend:** Vanilla ES modules, PWA (`manifest.json` + service worker), responsive CSS design tokens

---

## Local Development

Requires **Node.js 24.x**:

```powershell
# 1. Install dependencies and build static assets
npm ci
npm run build

# 2. Configure environment
cp .env.example .env

# 3. Apply database migrations
npm run migrate

# 4. Provision an admin account
$env:ADMIN_PASSWORD="YourStrongPassword123!"
npm run admin:create

# 5. Start the development server
npm run dev
```

Open **http://localhost:3000**.

> **Isolated Local Demo:** Run `npm run demo` (without remote `DATABASE_URL`) to preview with sample SQLite accounts (`owner@smartprint.local` / `admin@smartprint.local`, password `SmartPrintDemo!2026`).

### Razorpay Test Mode

1. In your company's Razorpay Dashboard, select the company merchant account and switch to **Test Mode**. Open **Account & Settings → API Keys**. Use the team's existing test key pair or generate a key if the account has none. Put the `rzp_test_` key ID and its secret in the local `.env` as `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`. Enable automatic payment capture in the dashboard. [Razorpay API keys](https://razorpay.com/docs/payments/dashboard/account-settings/api-keys) · [Payment capture](https://razorpay.com/docs/payments/payment-gateway/web-integration/standard/integration-steps#2-payment-capture)
2. Run `npm run build` and `npm run demo:razorpay`. Open [Campus Print Studio](http://127.0.0.1:3100/?shop=campus-print). The demo uses an in-memory database and has no paired printer. Its orders clear when the demo exits.
3. Upload a sample PDF, choose **Razorpay (Test Mode)**, place the order, and open checkout from the receipt. Select **Cards** and use Razorpay's test Visa `4100 2800 0000 1007` with any future expiry and a sample CVV such as `123`. SmartPrint should show **Ready in print queue** after Razorpay captures the simulated payment. For a failure test, use a documented error card on a new order and confirm that the order stays unpaid. [Razorpay test payments](https://razorpay.com/docs/payments/payment-gateway/web-integration/standard/integration-steps#2-test-integration)

The local demo confirms capture through Razorpay’s Payments API. To test asynchronous delivery, use a test deployment with a public HTTPS URL, set `RAZORPAY_WEBHOOK_SECRET` in that environment, and configure the matching secret and the `payment.captured` event for `/api/payments/webhook` in the Test Mode Dashboard.

For shops that receive their own bank settlements, see the [Razorpay Route workflow](docs/shop-payments-and-settlements.md).

---

## Production Deployment (Render + Neon)

SmartPrint runs best on a persistent Node.js / Docker host such as **Render** (`render.yaml` & `Dockerfile` included) backed by **Neon PostgreSQL**:

1. **Database:** Provision a PostgreSQL database on [Neon](https://neon.tech) and run `npm run migrate`.
2. **Web Service:** Deploy the `main` branch on [Render](https://render.com) using the **Docker** runtime and Health Check Path `/api/health`.
3. **Required Environment Variables:**
   - `NODE_ENV=production`
   - `PORT=3000`
   - `DATABASE_URL` — Neon pooled PostgreSQL connection string
   - `FILE_ENCRYPTION_KEY` — 64-character hex secret *(keep unchanged across deployments)*
   - `CRON_SECRET` — 64-character hex secret for maintenance sweeps
4. **Centralized Razorpay (Optional):**
   - Set `PAYMENT_SETTLEMENT_MODE=single_merchant`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, and `RAZORPAY_LIVE_ENABLED=true` (for live keys).
   - Point Razorpay Webhooks (`payment.captured`) to `https://<your-domain>/api/payments/webhook` and set the same dedicated webhook secret in Razorpay and Render.
5. **Keep-Alive:** Ping `/readyz` every 5–10 minutes (e.g., via a Cloudflare Worker Cron trigger `*/5 * * * *`) if hosting on a free tier that sleeps on inactivity.

---

## Connecting a Shop Printer

On the Windows PC connected to your printer:

```cmd
start-connector.bat
```

Keep the connector window open. On the same PC, open the [live SmartPrint dashboard](https://smartprint-2-0.onrender.com), go to **Printers**, and click **Scan Printers**. Allow local network or loopback access if the browser prompts you. Click **Connect** on the Windows printer you want to use.

If the shop still has an older connector, close it and run these commands in PowerShell from its SmartPrint folder, then scan again.

```powershell
$env:SMARTPRINT_TRUSTED_ORIGINS = 'https://smartprint-2-0.onrender.com'
.\start-connector.bat
```

---

## Verification & Maintenance

```powershell
npm run check       # JavaScript syntax verification
npm test            # Full unit & integration test suite
npm run test:neon   # Live Neon transaction & schema integration check (auto-rolls back)
npm run env:check   # Verify environment variable presence
npm audit --omit=dev
```

> Schema migrations live in `server/migrations.js` and are tracked in `schema_migrations`. Always run `npm run migrate` before deploying a release that introduces new migrations.

---

## Documentation

- [Documentation Index](docs/README.md)
- [Product Requirements](docs/01-product-requirements.md)
- [Architecture & Data Model](docs/02-architecture-and-data.md)
- [Security & Privacy](docs/03-security-and-privacy.md)
- [Test & Release Plan](docs/06-test-and-release-plan.md)
- [Deployment & Shop Setup](docs/08-deployment-and-shop-setup.md)
- [Operations & Recovery](docs/09-operations-and-recovery.md)

---

## License

This project is licensed under the MIT License — see the [LICENSE](LICENSE) file for details.
