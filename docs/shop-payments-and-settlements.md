# Shop payments and settlements

See the [architecture, provider comparison and migration plan](shop-finance-architecture.md).

SmartPrint's merchant account collects the customer's exact INR quote. Razorpay Route creates a held transfer for the shop's share. The shop requests payout after it confirms the physical print, and a platform admin reviews the request. Razorpay handles settlement to the bank account on the verified linked account.

| Step | Customer | Shop owner | Platform admin |
| --- | --- | --- | --- |
| Set up online checkout | Sees it while a linked shop has a ready printer | Completes onboarding in Razorpay and pairs a printer | Verifies the Route product and sets the shop's platform fee under **Listed shops** |
| Pay | Pays in Razorpay Checkout and follows the private receipt | The connected printer claims the captured order automatically | Reviews missing payments and printer exceptions |
| Complete the print | Sees the completed print | Confirms physical output, then requests a payout showing gross, fee and net | Reviews the request, destination and included orders |
| Settle | | Follows approval, release and bank settlement in **Payout history** | Approves or declines the request. SmartPrint checks and releases each eligible hold. |
| Refund an unfulfilled order | Sees the payment move through refund processing | Requests a refund for a cancelled, failed, expired or payment-review order | Approves or rejects the request and reconciles the result |

The server checks that a compatible printer is connected before opening Route checkout. A capture with matching payment, order, amount and currency queues the print. The connector claims the order once. If a printer becomes unavailable after capture, the paid job waits in the queue and the shop can resolve a failed print. For eligible full refunds, SmartPrint requests reversal of the Route transfer with the refund. Razorpay refunds the original payment method.

The admin publishes fee rules in **Online payments → Fees**. A rule combines percentage and fixed paise and can have a minimum, maximum, effective time and shop override. The server rounds down the percentage portion and locks the rule, gross, fee and shop share when it creates the Razorpay order. At 5%, a ₹100 order has a ₹5 platform fee and a ₹95 shop share. Razorpay processing fees and taxes are reported separately. The linked account and fee remain fixed for an existing order.

Each payout request reserves up to 25 completed orders for one linked account in one payment mode. The same order can appear in only one active payout. Declining or cancelling an unapproved request releases the reservation. An admin can put a request on hold. Approval triggers provider checks before each hold is released. SmartPrint reads Razorpay's state before retrying a timed-out release. It records settlement only when Razorpay supplies a settled transfer and settlement reference. Cash uses owner confirmation. Older direct UPI receipts can still be reconciled with the shop. College wallet top-ups use institution-owned accounts.

## Daily operations

- In the shop workspace, confirm output in **Print queue**, then use **Online payments → Payouts → Request payout**. Use **Transactions** for captures and refunds. If output failed, stop the job and request a refund.
- In the admin workspace, use **Online payments → Payout requests** to review by shop and see gross, platform fee, net, and the included orders. If a release needs review, inspect its provider reference and use **Reconcile and retry releases** after resolving the issue. Check any unresolved transfer in the Razorpay Dashboard. A release can be pending bank settlement for multiple orders with different settlement references.
- In **Transactions**, use **Needs attention** and **Reconcile** to recover a missed capture or check a transfer or refund. The worker also checks recent outstanding Razorpay orders by provider ID. If order creation timed out before a provider ID was saved, find the matching Razorpay receipt and supply its order ID. SmartPrint checks the order and transfer before attaching it.
- An admin can prepare a full or partial refund and then approve its recorded amount. For a shop-initiated refund, the owner can request the full amount of an unfulfilled order. Razorpay can leave a refund pending or refuse to reverse a settled transfer. Check **Reconciliation** before retrying. One in-app approved refund operation is supported per order. Additional provider refunds and disputes are reconciled from Razorpay. A refund after settlement can create a shop recovery receivable, which stays separate from spendable balance. Finance resolves chargebacks and offsets using verified provider evidence.
- Owners use **Bank settings** to request a review and complete bank onboarding in Razorpay. SmartPrint stores the linked account reference and review history. Checkout and releases pause while verification is pending. Each existing transfer retains its original destination. Changing to a new linked account requires review of outstanding transfers on the old account.
- **Journal** shows double-entry postings by payment mode. Its CSV download contains the displayed page. **Reconciliation** shows exceptions and the imported company settlement report. Compare a processed settlement with the independently reviewed bank statement before matching the UTR, INR amount and bank date. The application does not receive a bank statement feed.

## Rollout

1. Enable Route for the company merchant account and onboard each shop in Razorpay. Collect bank and identity details through Razorpay. SmartPrint stores the linked account and product IDs.
2. Create a Neon backup or branch, deploy to a restored staging database and run `npm run migrate` through `0025_shop_finance_journal` using the migration role. Review legacy Route postings and test/live balances. Configure staging with `PAYMENT_SETTLEMENT_MODE=razorpay_route`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` and a dedicated `RAZORPAY_WEBHOOK_SECRET`. Use Test Mode credentials, an activated Test Mode Route account and a ready test printer.
3. Subscribe the public HTTPS endpoint `/api/payments/webhook` to `payment.captured`, `payment.failed`, `order.paid`, `refund.created`, `refund.processed`, `refund.failed`, `transfer.processed`, `transfer.failed`, `transfer.reversed`, `settlement.processed` and available dispute events. Enable automatic capture. Duplicate capture notifications are safe. Test checkout, printer claim, physical output, payout approval, settlement evidence and refunds in staging.
4. Confirm the company’s Route activation, fees and settlement terms with Razorpay before switching to Live Mode. Use separate Live Mode keys, webhook secret and linked accounts. Set `RAZORPAY_LIVE_ENABLED=true` when ready. Start with one shop and reconcile its first confirmed settlement and refund before enabling more shops.

An existing `single_merchant` Razorpay order can still be reconciled. Its payment has no SmartPrint Route transfer. New live checkout requires company Route.

## API and security review

| Endpoint | Access and purpose |
| --- | --- |
| `POST /api/orders/:id/payment` and `/payment/verify` | Private order receipt. Creates or reuses the server-priced Razorpay order and confirms capture. |
| `POST /api/payments/webhook` | Dedicated secret with raw-body HMAC verification. Retries of the same event cannot repeat postings or print release. |
| `GET /api/{owner,admin}/online-payments/ledger` | Scoped journal, totals and optional CSV with `format=csv`. Use `mode=test` or `mode=live`. |
| `GET/POST /api/owner/online-payments/bank` | Current destination, history and bank verification request for the signed-in shop. |
| `PUT /api/admin/online-payments/shops/:id` | Provider-verified linked account and shop checkout enablement. |
| `GET/POST /api/admin/online-payments/fee-rules` | Read or publish versioned effective fee rules. |
| `POST /api/owner/payout-requests`, `/:id/cancel`, and admin request actions | Owners submit or cancel a request. Admins use `POST /api/admin/payout-requests/:id/decision` to hold, resume, approve or decline and `/:id/retry` to reconcile a release. |
| `GET /api/admin/online-payments/reconciliation` and `POST /api/admin/online-payments/settlement-evidence` | Compare imported provider reports and record bank credit matched against provider evidence. |

Review and approve the fee and recovery policy before activation. Rotate exposed credentials, keep the payment and webhook secrets out of browser code and Git, require MFA, restrict the app and migration database roles, and audit Razorpay Dashboard permissions. Confirm static egress and IP allowlisting wherever required by the approved product. Verify worker wakeups, deployment health and webhook delivery on the planned host. Record baseline balances, take a database recovery point, and keep live activation and high-value maker-checker policy subject to company approval.

Held Route transfers created before payout requests use their original shop share and can enter a payout request after provider verification. If an admin already attempted to release a hold under the previous workflow, use **Transactions → Reconcile** to identify its current provider status. Resolve any uncertain legacy release in Razorpay.

Use the linked account ID beginning with `acc_` and the product configuration ID beginning with `acc_prd_`. Both are in the Razorpay Route product activation record. In SmartPrint, select the shop and use **Verify and save** to confirm that Razorpay activated that exact product for the linked account. [Route activation event](https://razorpay.com/docs/webhooks/route)

Provider references

- [Razorpay Route](https://razorpay.com/route/)
- [Route transfers at checkout](https://razorpay.com/docs/api/payments/route/create-transfers-orders)
- [Fetch a linked account product](https://razorpay.com/docs/api/payments/route/fetch-product-config)
- [Manage holds](https://razorpay.com/docs/api/payments/route/modify-settlement-hold)
- [Refund and reverse a shop transfer](https://razorpay.com/docs/api/payments/route/refund-payments-and-reverse-transfer)
