# Release notes and test record: December 2026 printing update

Findings: [audit-2026-12-system-audit.md](audit-2026-12-system-audit.md). Printer design: [printer-connectivity.md](printer-connectivity.md).

## Deploying

Order matters. Production refuses to start when a migration is missing.

1. Take a database backup.
2. Apply migration `0034_device_names_and_defaults` with the database **owner** login (`MIGRATION_DATABASE_URL`): `npm run migrate`. The local `.env` can point at the production database, so check which database it names first.
3. Deploy the server and the static files together.
4. Shop PCs: the server announces connector 3.4.0, and connectors that support automatic updates install it themselves. **Deploying therefore also updates the shop PCs.** Others download the ZIP from the Printers page.
5. Open the Printers page of one shop and confirm that its computer, printer and status are right before telling other shops.

No new environment variables.

### Schema change

| Table | Added | Meaning |
|---|---|---|
| `devices` | `display_name` (nullable) | Owner's name for the printer. The Windows name is unchanged |
| `devices` | `os_default` (nullable) | Default printer in Windows, kept apart from the shop default `is_default` |
| `connectors` | `display_name` (nullable) | Owner's name for the computer |
| `orders` | index `orders_queued_created` | Finds waiting jobs quickly |

**Rolling back:** redeploy the previous version. It ignores the new columns, so nothing has to be dropped and no data is lost.

**After the update:** earlier versions copied the Windows default into the shop default, so a shop may start with several shop defaults. They are treated as equal until the owner chooses one.

## Test results

- Automated: 344 tests, 343 passed, 0 failed, 1 skipped. Before this work: 320 tests, 315 passed, 4 failed, 1 skipped.
- Browser: owner and customer pages were used by hand on an in-memory demo with two **simulated** shop computers, at desktop and phone width.
- **Not tested:** real paper, a real network search, Bluetooth, the connector 3.4.0 self-update, PostgreSQL with migration 0034, Razorpay's servers, the live site, and the admin pages in a browser.

Existing tests whose expectation was changed:

| Test file | Change | Reason |
|---|---|---|
| `authentication-audit-repair`, `complete-system-audit` | Page title is PrintFlow | The product was renamed earlier |
| `phase1-fixes` (503 → 409), `system-improvements` (404 → 409) | Paying online for an order that is not payable online | The order exists, so "not found" and "unavailable" were wrong |
| `fixtures/api-contract.json` | Three new routes | New endpoints |

## The 20 required scenarios

"Automated" means the server and connector code ran against a test database with simulated printers or provider replies.

| # | Scenario | Automated | Still needs a person |
|---|---|---|---|
| 1 | Shop registration | Yes | |
| 2 | Shop onboarding | Yes | First real shop |
| 3 | Connect Razorpay | Simulated replies | Razorpay must activate Route and verify the shop |
| 4 | Successful payment | Simulated replies | One test-mode checkout |
| 5 | Failed payment | Simulated replies | One declined test-mode checkout |
| 6 | Duplicate webhook | Yes | |
| 7 | Reconciliation | Simulated replies | Compare one day with the Razorpay dashboard |
| 8 | Payout request and approval | Yes | |
| 9 | USB printer | Simulated | H1 |
| 10 | LAN printer | Simulated | H2 |
| 11 | Wi-Fi printer | Simulated (same path as LAN) | H3 |
| 12 | Bluetooth printer | Recognised by port only | H4 |
| 13 | Several computers | Yes | H5 |
| 14 | Several printers | Yes | H5 |
| 15 | Printer goes offline | Yes | H6 |
| 16 | Retry | Yes | H7 |
| 17 | Connector stops | Yes | H8 |
| 18 | Computer restarts | Partly (saved settings, crash journal) | H9 |
| 19 | Network drops while printing | Yes (leases and journal) | H10 |
| 20 | Customer sees the true status | Yes | H6 |

## Hardware checklist

Use a test shop and a cash order. Record the date, printer model, Windows version and result.

| ID | Do this | Expect |
|---|---|---|
| H1 | Plug in a USB printer and scan. Print 2 copies, two-sided, then confirm | Shows as USB and Ready. Exactly 2 two-sided copies. The order completes only after you confirm |
| H2 | Add Network Printer → Find printers → choose the printer and its driver | Found within about 30 seconds with its model, added to Windows, prints a test page |
| H3 | Repeat H2 with a Wi-Fi printer on the shop network | Same as H2. Not found on a guest network that isolates devices |
| H4 | Pair a Bluetooth printer in Windows, then scan | Shows as Bluetooth. Test page prints |
| H5 | Link two PCs. Rename both. Remote Print to a named printer on each | Paper comes out of the chosen printer only |
| H6 | Switch the network printer off, then place an order for it | Within about a minute: "Not answering on the network". The order says why it waits. The customer is told not to pay again. The owner is alerted after 2 minutes |
| H7 | While it waits, send the job to another printer. Turn the first one back on | Prints once, on the second printer |
| H8 | Stop the connector | "Connector not running" within about 3 minutes. Jobs wait |
| H9 | Restart the PC and sign in | The connector comes back without a new code. Waiting jobs print once |
| H10 | Unplug the PC's network cable during a 20-page job | One set of pages. The order asks you to check the output and does not print again by itself |
| H11 | Remove the printer from Windows | "Driver missing". No job is sent to it |
| H12 | Open the paper tray, then cause a jam | "Paper out" or "Paper jam" if the driver reports it. Some drivers report nothing |

## Limits and outside dependencies

- **Paper cannot be proved.** Windows only says that a job left the queue, so the owner confirms the output.
- **Status depends on the driver.** Many USB drivers never report paper or jams.
- **Network search** covers the PC's own private networks and finds printers that answer on common printing ports. The driver must already be installed.
- **Windows only.** Other systems can use browser printing or a printer's e-mail address.
- **Razorpay Route** needs activation by Razorpay and a verified linked account for each shop. Without it, payments settle to the platform and an admin records each transfer to a shop. Razorpay cannot confirm those transfers.
- **Paper size** is A4, scaled to fit.
- The SumatraPDF download is not checked against a known fingerprint.
- The latest printer scan is kept in server memory. It returns with the next connector report after a restart, and is not shared between several server instances.
- The link-code limit counts per internet address, so shops sharing one address share it.

## Second update: paid jobs always reach the printer (connector 3.4.0)

| Problem | Cause | Now |
| --- | --- | --- |
| Paid, printer connected, nothing printed | An open shop tab with Auto-Print on claimed the job and opened a print dialog nobody answered | A shop with a printer seen in the last 24 hours keeps its jobs for that printer. The tab prints only for shops without one, or when the owner chooses "Browser Auto-Print Station only" |
| Job stuck on "printing" after an unanswered dialog | Nothing followed up a browser print | After 10 minutes it moves to "Needs review" and the owner can confirm or retry |
| A finished print reported as failed | The connection dropped after printing | The connector keeps telling the server for 8 minutes and never reports a finished print as failed |
| Shop PC fell asleep | Nothing asked Windows to stay awake | The connector does while printers are linked. The screen may turn off. Set `PRINTFLOW_ALLOW_SLEEP=1` to switch this off. A closed lid or a manual Sleep still stops printing |
| Customers could not pay during a printer fault | Checkout required a ready printer | Orders are taken and kept if a suitable printer was seen in the last 24 hours. The customer is told before paying. Files are still deleted after 24 hours, and the owner is alerted if a paid order expires |
| Other shops and equipment were visible | Messages named the other shop; the tray icon read another program's port | No other shop or server is named. Customers see neither printer names nor faults |
| Slow updates | Pages waited for the next check | Order and printer changes are pushed to open pages |

No new migration and no new files in the connector package: installed connectors reject an update with a file they do not know.

Extra hardware checks: H13 pay online with the shop tab open and Auto-Print on, and again with every tab closed. H14 leave the PC idle past its sleep time, then pay. H15 unplug the network just after the printer starts; the order must not say "failed". H16 empty the paper tray, pay, add paper; it should print within about 30 seconds.
