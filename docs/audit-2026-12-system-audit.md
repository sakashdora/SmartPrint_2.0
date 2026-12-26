# System audit, December 2026

Baseline: `main` at `601a76f`. Scope: customer order, payment, print, confirmation, payout, printer connector, owner and admin pages.

**How findings were checked.** "Reproduced" means a script against a real server process and an in-memory database showed the behaviour. "Read" means it was found in the code and not executed. Nothing here was tested against the live site, the Neon database or Razorpay.

Baseline test run: 320 tests, 315 pass, 4 fail, 1 skipped. The four failures existed before this work (A-19, A-20).

## The journey as built

Registration → admin approval → prices and QR → connector paired (ZIP, 6-digit code or local link) → printer linked → customer uploads → server prepares a PDF and quotes → cash or Razorpay → `queued` → a printer's worker claims a lease → spooler accepts → owner confirms the paper → `completed` → payout request → admin decision → Razorpay Route release, or a manual bank/UPI transfer.

## Findings

| ID | Severity | Problem | Root cause | Where | Evidence | Fix |
|---|---|---|---|---|---|---|
| A-01 | High | A network printer that is switched off is shown as **Ready**, and online payment is accepted for it | The connector probes the printer's address but sends the server only the Windows status code, which stays "normal" | `connector/index.js`, `server/devices.js` | Reproduced | Send reachability; the server classifies it as its own state |
| A-02 | High | A printer removed from Windows (driver missing) still takes paid jobs, which then fail | A missing printer was reported as "status unknown", and unknown does not block | same | Reproduced | New `driver_missing` state, sent only when the Windows scan itself succeeded |
| A-03 | High | Owner "Remote Print" says "sent directly to X", but any printer may take the job. It is also accepted when every printer is jammed | The order was stored without a target; only the heartbeat was checked, not printer health | `server/devices.js` | Reproduced | Store the target, check health, let the owner choose the printer |
| A-04 | High | "Print Now" prints even when the server refuses, so a job the connector already took is printed twice | The refusal was swallowed (`.catch(() => {})`) and the browser printed anyway | `public/app.js` | Read | Stop on any refusal |
| A-05 | High | A cancelled, failed, printing or "check output" order turns into `expired` a day later. A paid order that never printed expires without telling anyone | Cleanup rewrote every status except `completed` | `server/maintenance.js` | Reproduced | Expire only unpaid and queued orders; notify the owner about paid ones |
| A-06 | High | If the print engine rejects a job's settings, the job is printed again without them: 5 paid copies become 1, two-sided becomes one-sided. After a timeout it may print twice | Fallback dropped the settings | `connector/sumatra-helper.js` | Read | Never retry after a timeout; never drop copies or duplex; report the failure |
| A-07 | High | A stranger can guess 6-digit computer link codes at 120 a minute. A hit registers their PC to the shop and gives it customers' documents | No dedicated limit on `/api/connector/register` | `server/connector-relay.js` | Reproduced (102 guesses before the general limit) | 10 attempts per 15 minutes per address; never issue a code that is already live |
| A-08 | Medium | The owner's default printer is undone within a minute, and each PC can set its own | The Windows default and the shop default shared one column | `server/devices.js` | Reproduced | Separate columns; the shop default is changed only by the owner |
| A-09 | Medium | Disconnecting a remote PC's last printer cuts the whole PC off (401) and it must be paired again | The connector was revoked with its last printer | `server/devices.js` | Reproduced | Keep a running cloud-linked PC paired |
| A-10 | Medium | A queued job cannot be sent to another printer, and a job aimed at a printer that went away waits in silence | No endpoint; alerts covered only colour and duplex mismatches | `server/devices.js` | Read | Reroute action, waiting reason on the order, one alert per waiting job |
| A-11 | Medium | Two PCs with the same printer name show as one printer | Lists merged by name | `server/windows-printers.js`, `public/printer-connect.js` | Reproduced | Key by computer and name |
| A-12 | Medium | With several shop PCs, only the first online one can be scanned or managed remotely | The page took the first online connector | `public/printer-connect.js` | Read | Computer picker |
| A-13 | Medium | Fabricated figures: "+12% from yesterday" on every shop, "DCP-T820DW" on orders no printer has touched, all orders shown as "Today's orders" when there were none today | Hard-coded values | `public/dashboards.js` | Read | Real values or nothing |
| A-14 | Medium | "Printers online" counts live connectors, so a jammed printer counts as online | Heartbeat used instead of health | `public/dashboards.js` | Read | Use the evaluated state |
| A-15 | Medium | A shop that registers itself gets no onboarding guidance | Progress is recorded only for shops assigned to a field worker | `server/field-workers.js` | Read | Owner checklist worked out from real records |
| A-16 | Medium | The printer's device key stays readable in the command table after use | The payload was never cleared | `server/connector-relay.js` | Reproduced | Clear it when the connector collects the command |
| A-17 | Medium | A manual bank transfer typed in by an admin is shown as "Settled", the same word used for a Razorpay-confirmed settlement | One label for two different facts | `public/shop-payouts.js` | Read | Label it "Transferred (recorded by admin)" |
| A-18 | Low | Printer details sent by the connector are cut after 25 fields, which drops the "verified by driver" flag | Fixed limit lower than the field count | `server/windows-printers.js` | Read | Raise the limit |
| A-19 | Low | Paying online for an order that is not payable answers 404, so a customer whose order is already paid is told it does not exist | The state check was moved into the lookup query | `server/index.js` | Failing tests | 404 for unknown orders, 409 for the wrong state |
| A-20 | Low | Two tests still expect the old product name | Tests not updated after the rebrand | `test/` | Failing tests | Update the tests |
| A-21 | Low | A serial (COM) port is called "Wired USB Cable"; Bluetooth ports are not recognised | Port patterns | `server/printer-capabilities.js` | Read | Classify both |
| A-22 | Critical | On the Printers page, every command to another computer failed in the browser with "sleep is not defined": scan, connect, disconnect, set default, add network printer. The owner's test-print follow-up failed the same way | The helper function was never defined; it arrived broken with Cloud Relay (`a7102ce`), and tests covered only the server side | `public/printer-connect.js` | Reproduced in a browser | Define it; add a test that runs the page's own code |
| A-23 | Low | When managing a PC remotely, "Connector update available" shows even on the current version, and its printers are labelled "This PC" | A missing fingerprint was treated as a mismatch; the label ignored remote mode | `public/printer-connect.js` | Reproduced in a browser | Compare only when a fingerprint was sent; show the computer's name |
| A-24 | Low | Small text on many pages is indented and too tall; an inline image handler is blocked by the security policy on every page | `.small` is a button size but also matched text; the policy forbids inline handlers | `public/premium.css`, `public/ui.js` | Reproduced in a browser | Limit the size to buttons; remove the handler |

## Status

All 24 findings are fixed in the working tree. The fixes for A-01 to A-03, A-05, A-07 to A-11, A-16, A-19, A-20 and A-22 have automated tests, and A-06 and A-21 are covered by connector tests. The screens for A-10, A-12 to A-15 and A-22 to A-24 were also used in a browser on a demo. A-04 and A-17 were changed and read through, but not exercised in a browser. No fix has been tried with real hardware or the live site. See the [test record](release-2026-12-printing-update.md).

## Checked and sound (kept as is)

- Checkout signature, webhook signature over the raw body, event de-duplication, and a second check with Razorpay that the payment is **captured** before a job is released.
- Finance ledger protected by database triggers; refunds, disputes and settlement reconciliation; encrypted bank account numbers.
- Print leases with fencing tokens and the connector's on-disk journal, which prevent a job printing twice after a crash.
- "Sent to the spooler" is never shown as printed: the owner confirms the paper.
- Every owner route resolves the shop from the signed-in user, and queries are limited to that shop.

## Payment model: what is and is not supported

- **Route mode** (`razorpay_route`): the platform collects, and each shop's share is transferred to its Razorpay **linked account**. This matches "each shop connects its own account". It needs Razorpay to activate Route and verify each shop. Settlement is marked from Razorpay's own data.
- **Single merchant mode**: money settles to the platform. The existing payout screen records a bank or UPI transfer that an admin made outside the system. This is not a Razorpay payout and Razorpay cannot confirm it. It was already in the product and is kept, but now labelled honestly.
- Shops entering their own Razorpay secret keys was **not** added: it would mean storing every shop's live payment secrets. Linked accounts are the supported route.

## Target design

See [printer-connectivity.md](printer-connectivity.md).
