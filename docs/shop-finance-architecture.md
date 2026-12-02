# SmartPrint shop finance architecture

Research and implementation baseline, 2 December 2026.

## Existing system and gaps

SmartPrint uses browser JavaScript modules, a Node.js and Express API, PostgreSQL on Render, and SQLite for local development. The Windows connector claims a paid order using a printer-scoped credential and a fenced lease. Shop owners and admins already have separate authenticated workspaces. The institution wallet has its own accounting, organization scope and provider credentials.

| Area | Existing implementation | Required work |
| --- | --- | --- |
| Checkout | Private receipt token, server pricing, Razorpay Orders API, signed checkout verification and capture webhook. A direct UPI QR path asked for a customer reference. | Use Razorpay for online payment and retain cash at the counter. Track failed attempts separately from capture and send the verified order to its shop’s print queue. |
| Collections | Unique provider order ID, one transaction per order, webhook event deduplication and shop-scoped views. | Record immutable journal entries from verified captures and keep test and live reporting distinct. |
| Route | Provider-verified product activation, current shop account and percentage split, held transfers, refunds and dispute events. | Version payout destinations and fees, snapshot the split and pause releases on account changes or missing evidence. |
| Payouts | In-progress migration 0024 adds atomic reservations of completed orders, admin decisions and persisted execution state. | Post reservation and settlement changes to the journal, strengthen exception handling and expose balances and reconciliation. |
| Reconciliation | Transfer/refund reconciliation and manual recovery of unmatched provider orders. | Provide per-shop exception reporting, settlement comparison and a controlled process for company bank evidence. |
| Production | The deployed health endpoint reported payments disabled in single-merchant mode. | Stage the migration and verify Test Mode before activating the approved live product. |

## Provider comparison

| Question | Company Payment Gateway + Route | Company Payment Gateway + RazorpayX |
| --- | --- | --- |
| Fund flow | Capture creates an order-linked split. The shop share goes to a verified Route linked account on settlement hold. An authorized SmartPrint approval releases the hold and Razorpay settles to its verified destination. | Gateway settles to the company bank under the gateway schedule. An eligible, funded RazorpayX source debits the company balance for each payout to a verified Fund Account. Treasury reconciles settlement, funding and payout as separate movements. |
| Eligibility | Live company Payment Gateway plus Route activation and merchant approval. Each shop completes linked-account business, KYC and bank onboarding. Verify the exact Route product on the company account. | Live company Payment Gateway, an eligible RazorpayX business banking source, business KYC, funded balance and enabled payout APIs. Domestic funding and recipient validation depend on the account’s approved products. |
| APIs | Orders with `transfers`, Payments and Webhooks for collection, linked account and product configuration, transfer fetch and hold update, reversals and settlement reports. Payment-sourced transfers are another supported Route operation. Direct transfers have a distinct funding and idempotency contract and are outside this order-linked flow. | Contacts, Fund Accounts, enabled validation, payout creation with `X-Payout-Idempotency` and source IP allowlisting, payout status and webhooks. Provider-side approval is account and role dependent. Confirm available approval operations with Razorpay before implementing them. |
| Timing | Authorization and capture precede settlement eligibility. Hold release starts the linked account’s configured settlement schedule. Provider and bank processing determine the actual credit date. | Indian domestic Gateway settlement has a published standard of T+2 working days, subject to the merchant’s schedule and bank approval. Treasury funding and payout rail timing are separate. |
| Charges | Provider Gateway fees, Route transfer fees and GST follow the commercial agreement. SmartPrint’s per-order fee is a separate amount. | Provider Gateway pricing applies to collections. RazorpayX payout fees and taxes depend on the funding product and rail. Treasury also needs working capital for funding gaps and reversals. |
| Risks | Holds, bank verification, reversals or operations performed directly in the Razorpay Dashboard can affect settlement. The split is fixed before capture. | Captured Gateway funds are not an API-accessible payout balance. Low funding can queue payouts. Company authorization to collect and disburse on behalf of shops, account eligibility, static egress and approval rules need separate confirmation. |

Recommend **Route with order-linked held transfers** for SmartPrint. The SmartPrint admin approves the release of the linked-account settlement. This requires Route activation and confirmation that the company’s contract allows this marketplace use, the desired holds and the recovery process. Confirm the fees, supported merchant/shop profiles, KYC steps, hold limits and settlement schedule with Razorpay before launch. The public documentation describes capabilities and does not establish SmartPrint’s eligibility or pricing. Obtain approval for a separately funded RazorpayX design if the company instead needs treasury-funded disbursements.

[Razorpay Standard Checkout](https://razorpay.com/docs/payments/payment-gateway/web-integration/standard/integration-steps/) · [Route linked accounts](https://razorpay.com/docs/payments/route/linked-account/) · [Order transfers](https://razorpay.com/docs/api/payments/route/create-transfers-orders/) · [Settlement hold API](https://razorpay.com/docs/api/payments/route/modify-settlement-hold/) · [Gateway settlement cycle](https://razorpay.com/docs/payments/settlements/) · [Route pricing](https://razorpay.com/route/) · [RazorpayX bank payout API](https://razorpay.com/docs/api/x/payouts/create/bank-account/)

## Fund and order flow

```mermaid
flowchart TD
  A[Customer selects shop and prepares print] --> B[SmartPrint prices order and locks fee and destination]
  B --> C[Company Razorpay Checkout captures exact INR amount]
  C --> D[Verified webhook or server-side capture check]
  D --> E[Atomic payment and journal entries]
  E --> F[Shop connector claims the print]
  E --> G[Route holds the shop share]
  E --> H[Platform fee recorded separately]
  F --> I[Shop confirms physical output]
  G --> I
  I --> J[Shop requests payout and reserves eligible orders]
  J --> K[Admin reviews, places on hold, approves or declines]
  K --> L[Worker verifies payment and releases approved Route holds]
  L --> M[Razorpay settles to the verified linked account]
  M --> N[Provider settlement confirmation and reconciliation]
```

## Data model and invariants

Keep the existing orders, transactions, gateway finance, linked accounts, refund/dispute, webhook and audit tables. Extend them additively. The customer’s private receipt token authorizes access to its order. Guest checkout does not require a SmartPrint account. Signed-in customer identity can be attached where supported without replacing receipt authorization.

| Data | Design |
| --- | --- |
| Provider order and payment | `orders.provider_order` and the captured online transaction identify the provider objects. The order supplies the authoritative shop, customer, currency and amount. |
| Fee rules | Immutable versions by mode and optional shop, effective from a UTC timestamp. Store a rule ID, exact fee and net in the order finance snapshot next to the historical Route account. |
| Bank destination | Use provider-onboarded accounts for KYC and bank details. Save provider account/product IDs and restrictive verification state. Retain prior destinations for historical orders. Owners see status and request review. Provider responses and the UI must never expose full bank numbers. |
| Journal | An append-only table records one debit account, one credit account and one positive amount in paise per posting. Unique operation keys and transaction boundaries enforce replay safety. Scope every posting to a shop, order and payment mode. Record compensating entries for corrections. |
| Balance | Derive the shop’s pending, available, reserved, settled, held and recovery amounts from posted movements. Use confirmed transfer evidence and atomic order reservations as eligibility controls. Do not accept balances from a client request. |
| Exceptions | Track provider refund and reversal IDs, disputes, uncertain transfers and reconciliation results separately from customer fulfilment. An external provider discrepancy blocks payout until checked. |

At capture, debit provider clearing and credit shop pending and platform fee. Move the shop share among payable accounts when it becomes available, reserved or held. Settle the liability only with bank settlement evidence from Razorpay. Debit outstanding liability or recovery receivable and reverse the applicable fee when a provider-confirmed refund is recorded. Recovery amounts after settlement are separate receivables and do not make available balances negative.

## Fees, payout states and API

Use integer paise and basis points. Calculate the SmartPrint fee as fixed paise plus the percentage of the gross, rounding down the percentage component. Apply the configured floor and ceiling, then validate the net against Route’s minimum transfer limit. Fixed, percentage and combined rules share this formula. A current shop override takes precedence over a current platform rule. The transfer amount is locked at checkout. Payout approval verifies those snapshots. Gateway processing fees and provider taxes are reconciled separately under the merchant agreement. No automatic tax or other deductions are applied without an approved rule.

The application transitions a request from **Requested** to **On hold**, **Declined** or **Approved**. Approval places the request in the durable release queue, where each order moves to **Processing**, **Needs review**, or **Released to bank settlement**. **Settled** requires provider confirmation for every included transfer. A declined or cancelled pre-release request returns eligible orders to available balance. Verified failures, reversals and disputes enter review. Once a transfer may have been released, the request cannot be declined to free the same funds. Retry reads provider state before attempting a release again.

Use the existing private order payment and verify routes and signed webhook. Use owner and admin `/online-payments` and `/payout-requests` entry points for scoped journal, statement, fee, account and payout operations. Use an admin-only report for unresolved captures, transfer and settlement discrepancies and bank reconciliation. Return provider and internal references in role-scoped financial views and exports.

## Security and rollout

- Use a dedicated webhook secret and authenticate raw request bytes. Deduplicate deliveries and accept legitimate late capture following a failed attempt. Verify references, amounts and INR on server-side provider records. Never place a Razorpay secret or bank data in browser state.
- Keep shop and admin permissions separate, require production MFA and audit destination changes, rule changes, approval, release and reconciliation. Verify the destination and payment immediately before releasing a hold. Use provider-dashboard restrictions to limit off-platform changes. Separate review and approval roles should be agreed for high-value payouts before activating those limits.
- Apply migrations to a restored staging copy first. Take a Neon backup or branch and record the migration version before production changes. Check row counts, source amounts, fees, journal balances and existing payout reservations by mode. Existing paid rows must remain readable. Import historical accounting only from verifiable records and send differences to review. Restore via a separate database branch if needed, preserving any newly received payment and settlement evidence.
- Run local regression and PostgreSQL migration tests, then use a separate Razorpay Test Mode merchant with its own webhook and linked accounts. Verify capture, print, refund, dispute, duplicate delivery, payout reservations, timeout recovery and final settlement observations. No live transfer or payout belongs in testing.
- Implement in order: checkout and verification, immutable journal and migrations, fee and destination history, payout controls and views, reconciliation and reporting, then verification. Live dependencies include written product acceptance, approved bank-change workflow, approved charges, production backup, rotated credentials and an authorized activation window.

[Webhook verification](https://razorpay.com/docs/webhooks/validate-test/) · [Payment and refund events](https://razorpay.com/docs/webhooks/payments/) · [Route refund and reversal](https://razorpay.com/docs/api/payments/route/refund-payments-and-reverse-transfer/)
