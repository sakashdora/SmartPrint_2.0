# Shop payments and settlements

SmartPrint's merchant account collects the customer's exact INR quote. Razorpay Route moves the print amount to the verified linked account for that order's shop. SmartPrint starts with no platform commission. Razorpay fees and tax follow the merchant's agreement. SmartPrint measures the payment, transfer and bank settlement separately.

| Step | Customer | Shop owner | Platform admin |
| --- | --- | --- | --- |
| Set up online checkout | Sees it after the shop is eligible | Completes onboarding in Razorpay and checks the connection in SmartPrint | Verifies the shop's Route product and links or disables its account in SmartPrint |
| Pay | Pays in Razorpay Checkout and follows the private receipt | Sees the captured payment and prints the order | Reviews missing or failed payment and settlement records |
| Complete the print | Sees the completed print | Confirms successful physical output | Reviews and releases the held transfer |
| Settle | | Sees the released or settled amount | Checks Razorpay's settlement ID and resolves exceptions |
| Refund an unfulfilled order | Sees the payment move through refund processing | Requests a refund for a cancelled, failed, expired or payment-review order | Approves or rejects the request and reconciles the result |

The server determines the amount, shop and linked account. A capture with the matching payment, order, amount and currency releases the print. Route attaches a single held transfer to the Razorpay order. Changing the shop's linked account applies to future checkout attempts. For eligible full refunds, SmartPrint requests reversal of the associated Route transfer with the refund. Razorpay uses the original payment method for customer refunds.

Payment, settlement and refund states are reconciled through signed events and provider API reads. A provider timeout can leave the outcome unknown. Reconciliation checks what Razorpay recorded before a money-moving action is retried. Partial external refunds and disputes block release and appear for admin review. Cash and direct UPI retain their existing owner confirmation and refund workflow. College wallet top-ups use institution-owned accounts and their own reconciliation.

## Daily operations

- In the shop workspace, open **Online payments** to check captures, held transfers, settlement references and refunds. Confirm physical output in **Print queue**. If output failed, stop the job and request the refund from **Online payments**.
- In the admin workspace, open **Online payments** and select **Needs attention**. Use **Reconcile** to recover a missed capture or refresh a transfer or refund. If order creation timed out, find the matching Razorpay receipt in the Dashboard and supply its order ID when prompted. SmartPrint verifies the order and destination before attaching the reference.
- An approved refund can stay pending or need reconciliation. Use **Reconcile** before retrying it. For partial refunds, disputes, refunds after confirmed printing, or a transfer that needs post-settlement reversal, manage the case in the Razorpay Dashboard and reconcile SmartPrint afterward. Compare payment, settlement and refund references with the provider reports.
- If a linked account is disabled, new checkout attempts for that shop stop. Signed capture and refund events still reconcile existing records. Each established transfer retains its original linked account.

## Rollout

1. Enable Route for the company merchant account and onboard each shop in Razorpay. Collect bank and identity details through Razorpay. SmartPrint stores the linked account and product IDs.
2. Apply migration `0023_shop_gateway_finance` using the database owner credentials. Configure the test service with `PAYMENT_SETTLEMENT_MODE=razorpay_route`, the merchant's Test Mode API key pair, and a dedicated `RAZORPAY_WEBHOOK_SECRET`. Link a shop to a Test Mode Route account.
3. Subscribe the test endpoint `/api/payments/webhook` to `payment.captured`, `refund.created`, `refund.processed`, `refund.failed`, `transfer.processed`, `transfer.failed`, `settlement.processed` and the available payment dispute events. Confirm automatic capture. Test a successful order, a failed checkout, a stopped print and refund, and a completed print with settlement release.
4. Use separate Live Mode keys, webhook secret and linked accounts when approved to launch. Set `RAZORPAY_LIVE_ENABLED=true` at launch. Check that a test shop's order, capture, transfer, refund and settlement references match the Razorpay Dashboard before opening checkout to other shops.

Orders already created in `single_merchant` mode remain on that collection flow. Reconcile them from **Online payments**. They have no SmartPrint Route transfer to release.

Use the linked account ID beginning with `acc_` and the product configuration ID beginning with `acc_prd_`. Both are in the Razorpay Route product activation record. In SmartPrint, select the shop and use **Verify and enable** to confirm that Razorpay activated that exact product for the linked account. [Route activation event](https://razorpay.com/docs/webhooks/route)

Provider references

- [Razorpay Route](https://razorpay.com/route/)
- [Route transfers at checkout](https://razorpay.com/docs/api/payments/route/create-transfers-orders)
- [Fetch a linked account product](https://razorpay.com/docs/api/payments/route/fetch-product-config)
- [Manage holds](https://razorpay.com/docs/api/payments/route/modify-settlement-hold)
- [Refund and reverse a shop transfer](https://razorpay.com/docs/api/payments/route/refund-payments-and-reverse-transfer)
