# Printer connectivity

```mermaid
flowchart LR
  subgraph Cloud
    API[PrintFlow server]
    DB[(Database)]
    API --- DB
  end
  subgraph PC1[Shop computer 1]
    C1[Connector]
    W1[Worker: printer A]
    W2[Worker: printer B]
    S1[Windows print queues]
    C1 --> W1 --> S1
    C1 --> W2 --> S1
  end
  subgraph PC2[Shop computer 2]
    C2[Connector]
    W3[Worker: printer A]
    S2[Windows print queue]
    C2 --> W3 --> S2
  end
  Owner[Owner dashboard] --> API
  Customer[Customer page] --> API
  C1 -- outbound HTTPS --> API
  C2 -- outbound HTTPS --> API
  S1 -- USB / Bluetooth --> P1[Printer B]
  S1 -- LAN or Wi-Fi --> P2[Printer A]
  S2 -- LAN or Wi-Fi --> P2
  Browser[Browser print station] --> API
```

## Which path is used when

| Connection | Path | Needs |
|---|---|---|
| USB | Connector → Windows queue | Maker's driver installed |
| Ethernet, Wi-Fi | Connector → Windows queue on a TCP/IP or WSD port | Driver installed; the PC on the same network |
| Shared printer on another PC | Connector → Windows shared queue | Sharing set up in Windows |
| Bluetooth | Connector → Windows queue on a Bluetooth or COM port | Paired in Windows, driver installed |
| No installation possible | Browser print station, or email-to-print | An open dashboard tab, or a printer with an email address |

A web page cannot drive a USB, network or Bluetooth printer silently, so a small connector is required for unattended printing. The connector only makes outbound HTTPS calls, so routers and firewalls need no changes. The page also talks to it on `127.0.0.1` when both are on the same PC.

The connector talks to printers through the operating system and never sends raw printer commands. Supporting macOS or Linux later means replacing the scan and print modules (`sumatra-helper.js`, `network-printer.js`); the server protocol does not change.

## Four separate facts

| Layer | Source | Refreshed |
|---|---|---|
| Is the connector running? | Heartbeat | ~25 s; offline after 3 min |
| Is the printer installed in Windows, and what does Windows say? | Windows print queue | 60 s |
| Does a network printer answer? | Connection test to ports 9100, 631, 515 | 60 s |
| Did paper come out? | Owner confirms | Per job |

The Printers page shows all four under **Diagnostics**. A printer is "Ready" only when Windows reported it recently and nothing blocks it.

| Shown | State | Takes jobs |
|---|---|---|
| Ready | `ready` | Yes |
| Printing / Busy | `printing`, `busy` | Yes |
| Toner or ink is low | `toner_low` | Yes |
| Status not reported | `unknown` | Yes (older connectors never report) |
| Connecting… | no heartbeat yet | No |
| Connector not running | `connector_offline` | No |
| Offline in Windows | `offline` | No |
| USB cable not detected | `usb_missing` | No |
| Not answering on the network | `network_unreachable` | No |
| Not installed in Windows | `driver_missing` | No |
| Paper jam, out of paper, cover open, toner out, printer error | as named | No |
| Paused, Disconnected | `paused_by_owner`, `disconnected` | No |

## Which printer gets a job

1. A job sent to a named printer waits for that printer only.
2. Otherwise any ready printer that supports the job's colour and sides may take it. One database update decides, so two printers cannot take the same job.
3. If the owner chose a shop default, that printer goes first while it is ready and free. Others step in after 15 seconds.

If no printer can take a paid job for 2 minutes, the owner gets one notification for that job. The order shows why it is waiting, and **Send to another printer** moves it. The customer sees that the job is saved and waiting for the shop.

Moving or retrying is refused while a print attempt may still be running.

## Finding network printers

**Add Network Printer → Find printers** tries ports 9100, 631 and 515 on the PC's own private subnet (at most 254 addresses per adapter, virtual adapters skipped). Where a printer answers IPP it is asked for its model. Nothing is sent to port 9100, because some printers would print it. Adding the printer still uses a driver already installed in Windows.
