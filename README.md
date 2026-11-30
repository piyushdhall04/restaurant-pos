# Restaurant POS

![tests](https://github.com/piyushdhall04/restaurant-pos/actions/workflows/test.yml/badge.svg)
![Node](https://img.shields.io/badge/node-%E2%89%A522.13-339933)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

A touch-first restaurant management system for a full-service venue. It covers table service, ordering by seat, kitchen display routing, an expo screen, a host stand and a durable print queue. Every screen stays in sync in real time.

It's built with **Node.js, Express, WebSockets and SQLite**, and the frontend is framework-free JavaScript with **no build step**. It ships with a fictional demo venue, *Masala Street Kitchen*, an Indian street-food restaurant in Canberra.

> Demo integrations are clearly labelled: printers are **simulated** and card payments use a **mock adapter**. See [Going live](#going-live-hardware--providers) for the real-hardware path.

<p align="center">
  <img src="docs/screenshots/03-order-entry.png" width="49%" alt="Order entry with seats, courses and item codes">
  <img src="docs/screenshots/04-kitchen-display.png" width="49%" alt="Kitchen display with allergy alert">
  <img src="docs/screenshots/02-floor-map.png" width="49%" alt="Live seating map">
  <img src="docs/screenshots/05-expo.png" width="49%" alt="Expo screen with per-station progress">
</p>

<details>
<summary>More screenshots</summary>

| | |
|---|---|
| ![Sign-in](docs/screenshots/01-sign-in.png) | ![Payment and split bill](docs/screenshots/06-payment-split.png) |
| ![Host stand](docs/screenshots/07-host-stand.png) | ![Station routing](docs/screenshots/08-station-routing.png) |
| ![Floor plan editor](docs/screenshots/09-floor-plan-editor.png) | ![Print queue](docs/screenshots/10-print-queue.png) |

</details>

## Features

**Front of house**
- Live seating map with clear statuses: Available, Reserved, Seated, Ordered, Food Ready, Bill Requested, Needs Reset. A later booking appears as a future booking, not current occupancy.
- Order entry: seat or shared items, courses, modifiers, spice levels, dietary requests and prominent allergy notes.
- Find items by code or name (`BR3`, `dosa`).
- **Send** fires only new items, as an `ADDITION` ticket. Hold courses and release them later. Edits and voids print `AMENDMENT` and `VOID` tickets.
- Move and join tables, and split bills by seat, item, equal shares or custom amounts.
- Cash with 5c rounding, card through a payment adapter, and mixed payments.
- Refunds, voids and discounts need a manager PIN and are recorded in the audit trail.
- Pickup and takeaway orders, ASAP (with an estimate based on kitchen load) or Later, with a confirm step.
- Out-of-stock ("86") items update on every screen instantly.
- AUD pricing with configurable GST, and tax invoices with the venue's ABN.

**Back of house**
- A kitchen display per station: Tandoor, Curry, Rice, Chaat, Dosa, Indo-Chinese, Bar and Desserts.
- Items can route to several stations, and combo components route individually.
- Ticket timers, line-by-line Queued → Preparing → Ready, recall of tickets completed by accident, and a read-only seating map for the kitchen.
- Expo screen with per-station progress, ready-to-serve and packing.

**Management**
- Staff PIN sign-in with role-based permissions (Manager, Cashier, Server, Host, Kitchen, Expo), **enforced on the server**.
- Configure the menu, routing, drag-and-drop floor plan, printers, screens, staff and venue settings.
- Reports (daily sales, payment totals, popular items, kitchen ticket times) and an audit trail.

## Architecture highlights

| Problem | Approach |
|---|---|
| Two terminals editing the same order | **Optimistic locking**: every order mutation carries a `version`. Stale writes get `409 VERSION_CONFLICT` plus the fresh order, so nothing is silently overwritten. |
| Settling the same balance twice | Payments validate against the live balance (and split check) inside a serialised transaction. Card payments **reserve** the amount (`pending`) before calling the provider. Idempotency keys make retries safe. |
| Duplicate kitchen tickets | A **durable print queue**: every document is a row with a unique idempotency key (`ticket:<id>`, `bill:<order>:<tap>`). Refreshes, retries and double-taps never print twice. Retry and reroute reuse the same job. |
| Printer goes offline mid-service | The job stays queued as `failed` with its error. The ticket stays on the kitchen display with a fix-it badge, and authorised staff retry or reroute. Status is `printed` only where the hardware confirms paper. |
| Real-time sync | A WebSocket broadcast of changed scopes. Clients refetch, show Live/Offline, pause input while disconnected and **reconcile on reconnect**. |
| Kitchen routing | Items map to one or more stations. Combos split into components with their own stations. Each send creates one ticket per station, plus prints. |
| Card data | A payment adapter interface (`server/payments.js`). The POS never sees card numbers; only a provider reference and the last 4 digits come back. |

```
server/
  app.js       REST API, permissions, order/kitchen/payment logic, realtime fan-out
  db.js        SQLite schema (node:sqlite) + migrations
  print.js     durable print queue + drivers: simulated, ESC/POS over TCP, local HTTP agent
  render.js    80/58 mm layouts for tickets, bills, receipts, slips
  payments.js  payment adapters (mock + live template)
  seed.js      demo venue
public/js/     touch UI: main (shell), pos, host, kds (kitchen + expo), manager, floor, core
test/          end-to-end acceptance tests (real HTTP + WebSocket server)
```

## Quick start

Requires **Node.js 22.13+**. It uses the built-in `node:sqlite`, so there are no native builds.

```bash
git clone https://github.com/piyushdhall04/restaurant-pos.git
cd restaurant-pos
npm install
npm start            # http://localhost:3000, seeds the demo venue on first run
```

Open `http://localhost:3000/?device=POS-FLOOR`, register the screen with manager PIN **1111**, then sign in.

| Staff | Role | PIN |
|---|---|---|
| Anika | Manager | 1111 |
| Ben | Cashier | 2222 |
| Priya | Server | 3333 |
| Sam | Host | 4444 |
| Ravi | Kitchen | 5555 |
| Mei | Expo | 6666 |

Screen codes: `POS-MAIN`, `POS-FLOOR`, `CASHIER-2`, `HOST`, `EXPO`, `OFFICE`, and `KDS-TANDOOR` / `KDS-CURRY` / `KDS-RICE` / `KDS-CHAAT` / `KDS-DOSA` / `KDS-WOK` / `KDS-BAR` / `KDS-DESSERT`.

To run several screens on one computer, give each one its own origin, e.g. `localhost:3000`, `127.0.0.1:3000` and your LAN IP, or use separate browser profiles. Each holds one screen registration. Tablets on the same Wi-Fi use the LAN address printed at startup.

| Command | |
|---|---|
| `npm start` | Run the server (`PORT`, `DB_FILE` env vars supported) |
| `npm run reset` | Wipe and re-seed the demo database |
| `npm test` | End-to-end acceptance tests |

### Try this
1. On `POS-FLOOR`, open **Table 12**, add Garlic Naan, Paneer Butter Masala and Mango Lassi, then **Send**. Each item lands only on its own station display (`KDS-TANDOOR`, `KDS-CURRY`, `KDS-BAR`).
2. Mark the lassi ready on the Bar display. The POS and Expo update instantly.
3. Add another naan and Send. Only Tandoor gets an **ADDITION** ticket.
4. More… → Move to Table 8. Kitchen tickets show **MOVED from 12**.
5. On `POS-MAIN`: Pay → Split by seat → cash for one seat and card for the other → print receipts.
6. Manager → Printers → **Simulate disconnect** on the Tandoor printer, then send a naan. The ticket shows **FAILED – fix**. Reconnect and retry: it prints once.

## Tests

`npm test` starts the real server on a temporary database and drives it over HTTP and WebSocket. It covers:
- station-only routing and printing
- live updates in under a second
- addition-only tickets
- table moves reflected on kitchen screens
- split-by-seat with a concurrent double-settle race
- printer disconnect recovery without duplicates
- no reprints on refresh
- version conflicts, manager approvals, out-of-stock items and counter items picked at expo

CI runs these on every push (`.github/workflows/test.yml`).

## Operations guide

### Setting up real screens

1. **Server computer:** a small always-on PC or mini PC at the venue runs `npm start`. Give it a fixed IP address on your router (DHCP reservation).
2. **Create the screen:** in Manager → **Screens** → *Register screen*, set a code (e.g. `TABLET-3`), a role, and for kitchen displays a station and printer.
3. **On the tablet:**
   - Open `http://<server-ip>:3000`, enter the code and a manager PIN.
   - Add the page to the home screen (iPad: Share → Add to Home Screen; Android Chrome: ⋮ → Add to Home screen) so it runs full-screen.
   - Turn off auto-lock on kitchen displays.
4. **Staff sign in** with their PIN on whatever screen they use. **Lock** returns to the PIN pad.
5. **Moving a tablet:** to move one to another role, *Unpair* it in Manager → Screens and register it again.

**Kitchen displays:** 15–22" touch monitors or wall-mounted Android tablets work well. Each display shows only its configured station.

---

### Printers & print routing

**Routing rules:**

| Document | Prints to |
|---|---|
| Prep tickets | The station's dedicated printer, only for that station's items |
| Bills / receipts | The printer of the screen that pressed the button; optional per-dining-area override (e.g. Patio orders → Patio printer) |
| Reservation / waitlist slips | The host screen's printer |
| Expo copies / packing slips | The Expo station printer, per **Venue settings → Expo printing**: `none`, `takeaway` (packing slips for takeaway/pickup, the default) or `all` (consolidated copy of every order) |
| Test prints | Any printer, from Manager → Printers, Manager → Screens, or **🖨 Test** in each screen's header |

**Guarantees:**

- **Durable queue.** Every print is a row in `print_jobs` with status `pending → printed | sent | failed | unknown`.
  - `printed` is used only when the driver/hardware confirms paper output; the simulator does.
  - Raw network ESC/POS reports `sent`, because a TCP accept is not proof of paper.
  - `unknown` means the connection dropped mid-send, so check the paper before retrying.
- **No duplicates.** Each job has a unique idempotency key (`ticket:<id>`, `bill:<order>:<tap-id>`, …). Retried HTTP requests, double-taps, refreshes and re-opening screens never create a second job. **Retry** re-sends the *same* job, and **Reroute** moves the *same* job to another printer.
- **Printer offline.** The job is marked failed and stays in the queue. The ticket stays on the kitchen display with a red "FAILED – fix" badge, and authorised staff (kitchen, expo, cashier, manager) can Retry or Reroute. You can also turn on *auto-fallback* per printer.
- **Manual reprints** are separate jobs printed with a `*** MANUAL REPRINT *** by <name> at <time>` header and are recorded in the audit trail. Second copies of bills and receipts are printed as "REPRINT / COPY".

**Connecting real printers** (Manager → Printers → Edit → *Connection*):

| Connection | Use for | Settings |
|---|---|---|
| **Network ESC/POS (TCP 9100)**, built in | Epson TM-T82/TM-T88/TM-m30, Star TSP143/TSP654 (LAN), Bixolon, most Ethernet/Wi-Fi kitchen printers | Printer's fixed IP, port 9100, paper width |
| **Local print agent (HTTP)** | USB/Bluetooth printers attached to a terminal | Agent host/port. The server POSTs `{job_id, idem_key, content}` to `http://<host>:<port>/print` and expects `{printed: true}` if the hardware can confirm. Write a small agent for your printer, or adapt a vendor SDK such as Epson ePOS SDK or Star WebPRNT. |
| **Simulated** | Development and demos | View the output under Manager → Print queue → View |

Tips: give each printer a fixed IP, run Test print after setting it up, and use **Simulate disconnect** on a simulated printer to practise recovery.

---

### Going live: hardware & providers

| Area | Demo (included) | Required for live operation |
|---|---|---|
| **Card payments** | `server/payments.js` mock adapter: approves everything except amounts ending in **.13** (demo decline). Receipts say "DEMO". | Integrate an Australian certified card-present provider (e.g. Tyro, Square Terminal, Stripe Terminal or Windcave) by implementing `charge()` and `refund()` in `server/payments.js`, and set the `card_provider` setting. The POS must **never** collect or store card numbers: the terminal handles the card and only a reference and last 4 digits come back. This keeps the POS out of PCI scope. Use the provider's sandbox first. |
| **Printers** | Simulated in-process printers | Network ESC/POS printers (built in) or a local print agent for USB printers. Set fixed IPs and use Test print. Physical "printed" confirmation needs a printer or agent that reports it (e.g. Epson ePOS status, Star WebPRNT). |
| **Network** | `http://` on the LAN | A dedicated restaurant Wi-Fi/VLAN for POS devices. For access beyond the LAN, or to use secure-context browser features, put the server behind HTTPS (e.g. a reverse proxy with a local certificate). Do not expose it directly to the internet. |
| **Server** | Any computer | An always-on mini PC with a UPS, automatic start on boot (Windows Task Scheduler, `systemd`, or `pm2`), and daily database backups off the machine. |
| **Cash drawer** | Not connected | Most drawers connect to the receipt printer's DK port. Add an ESC/POS drawer-kick command (`ESC p`) in `server/print.js` for cash payments. |
| **Accounting / tax** | GST on receipts and reports | Confirm receipt wording and rounding with your accountant. Export reports to your accounting system as needed. |


## Known limits

- One venue and one server process, with SQLite as the source of truth. An offline screen pauses rather than queueing edits.
- No shift open/close or cash-drawer counts, surcharges, tipping, stock control, online ordering or loyalty yet.
- The UI takes workflow cues from Lightspeed Restaurant K-Series (table service, seat billing, production routing, printer profiles). The interface and code are original.

## License

[MIT](LICENSE) © Piyush Dhall. The Inter font is bundled under the SIL Open Font License (`public/fonts`).
