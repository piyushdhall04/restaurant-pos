// End-to-end acceptance tests for the seven required workflows (plus concurrency & approvals).
// Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');
const { open } = require('../server/db');
const { seed } = require('../server/seed');
const { createApp } = require('../server/app');

let server, base, ctx, db, tmp, wss;
const MANAGER_PIN = '1111';

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pos-test-'));
  db = open(path.join(tmp, 'test.db'));
  seed(db);
  ctx = createApp(db);
  server = http.createServer(ctx.app);
  wss = ctx.attach(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { ctx.print.stop(); wss.close(); server.closeAllConnections?.(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

async function call(method, url, { device, session, body } = {}) {
  const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(device ? { 'x-device-token': device } : {}), ...(session ? { authorization: 'Bearer ' + session } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
}
// Registers a screen (manager PIN) and signs a staff member in on it.
async function screen(code, pin) {
  const claim = await call('POST', '/api/devices/claim', { body: { code, manager_pin: MANAGER_PIN } });
  assert.equal(claim.status, 200, JSON.stringify(claim.body));
  const login = await call('POST', '/api/login', { device: claim.body.token, body: { pin } });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const s = { device: claim.body.token, session: login.body.token, info: claim.body.device };
  for (const m of ['GET', 'POST', 'PATCH', 'PUT', 'DELETE']) s[m.toLowerCase()] = (url, body) => call(m, url, { ...s, body });
  return s;
}
const ok = (r) => { assert.ok(r.status < 300, `HTTP ${r.status}: ${JSON.stringify(r.body)}`); return r.body; };
const settle = async () => { for (let i = 0; i < 200; i++) { await new Promise((r) => setTimeout(r, 25)); if (ctx.print.idle()) return; } throw new Error('print queue did not settle'); };
const jobs = () => db.all('SELECT j.*, p.name printer FROM print_jobs j JOIN printers p ON p.id=j.printer_id ORDER BY j.id');
const tableId = (n) => db.get('SELECT id FROM tables WHERE number=?', String(n)).id;
const itemId = (name) => db.get('SELECT id FROM menu_items WHERE name=?', name).id;
const stationId = (code) => db.get('SELECT id FROM stations WHERE code=?', code).id;

let pos, mainPos, cashier2, kds = {}, expo, manager, orderId;

test('setup: register screens and sign in', async () => {
  pos = await screen('POS-FLOOR', '3333');      // secondary server POS, Priya (Server)
  mainPos = await screen('POS-MAIN', '2222');   // main POS, Ben (Cashier)
  cashier2 = await screen('CASHIER-2', '1111'); // secondary cashier, Anika (Manager)
  for (const c of ['TANDOOR', 'CURRY', 'RICE', 'CHAAT', 'DOSA', 'WOK', 'BAR', 'DESSERT']) kds[c] = await screen(`KDS-${c}`, '5555');
  expo = await screen('EXPO', '6666');
  manager = await screen('OFFICE', '1111');
});

test('1. Table 12 from the secondary POS: naan, paneer butter masala, mango lassi route to Tandoor, Curry, Bar only; Expo sees all', async () => {
  const order = ok(await pos.post('/api/orders', { type: 'dine_in', table_id: tableId(12), guest_count: 2 }));
  orderId = order.id;
  let o = ok(await pos.post(`/api/orders/${orderId}/items`, { version: order.version, items: [
    { menu_item_id: itemId('Garlic Naan'), seat: 1 },
    { menu_item_id: itemId('Paneer Butter Masala'), seat: 2, spice: 'Medium', allergy: 'Cashew nuts' },
    { menu_item_id: itemId('Mango Lassi'), seat: 1 },
  ] }));
  assert.equal(o.items.length, 3);
  assert.equal(jobs().length, 0, 'holding items as a draft must not print anything');
  o = ok(await pos.post(`/api/orders/${orderId}/send`, { version: o.version }));
  assert.equal(o.sent_count, 3);
  await settle();

  const expectStation = { TANDOOR: ['BR3 Garlic Naan'], CURRY: ['CU1 Paneer Butter Masala'], BAR: ['DR1 Mango Lassi'], RICE: [], CHAAT: [], DOSA: [], WOK: [], DESSERT: [] };
  for (const [code, names] of Object.entries(expectStation)) {
    const k = ok(await kds[code].get(`/api/kds/${stationId(code)}`));
    assert.deepEqual(k.active.flatMap((t) => t.preps.map((p) => p.label)), names, `${code} display`);
    if (names.length) {
      assert.equal(k.active[0].order.ref, 'Table 12');
      assert.equal(k.active[0].kind, 'NEW');
    }
  }
  const printed = jobs();
  assert.deepEqual(printed.map((j) => j.printer).sort(), ['Bar Printer', 'Curry Line Printer', 'Tandoor Printer']);
  for (const j of printed) assert.equal(j.status, 'printed');
  const byPrinter = Object.fromEntries(printed.map((j) => [j.printer, j.content]));
  assert.match(byPrinter['Tandoor Printer'], /Garlic Naan/); assert.doesNotMatch(byPrinter['Tandoor Printer'], /Lassi|Masala/);
  assert.match(byPrinter['Bar Printer'], /Mango Lassi/); assert.doesNotMatch(byPrinter['Bar Printer'], /Naan|Masala/);
  assert.match(byPrinter['Curry Line Printer'], /Paneer Butter Masala/); assert.match(byPrinter['Curry Line Printer'], /ALLERGY: CASHEW NUTS/);

  const e = ok(await expo.get('/api/expo')).find((x) => x.id === orderId);
  assert.equal(e.lines.length, 3);
  assert.deepEqual(e.progress.map((p) => p.name).sort(), ['Bar & Beverages', 'Curry & Hot Line', 'Tandoor']);
});

test('2. Bar marks the lassi ready; POS and Expo update immediately', async () => {
  const messages = [];
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?token=${pos.device}`);
  const wsExpo = new WebSocket(`${base.replace('http', 'ws')}/ws?token=${expo.device}`);
  await Promise.all([ws, wsExpo].map((s) => new Promise((r) => s.on('open', r))));
  ws.on('message', (m) => messages.push(['pos', JSON.parse(m)]));
  wsExpo.on('message', (m) => messages.push(['expo', JSON.parse(m)]));

  const bar = ok(await kds.BAR.get(`/api/kds/${stationId('BAR')}`));
  const prep = bar.active[0].preps[0];
  const t0 = Date.now();
  ok(await kds.BAR.post(`/api/preps/${prep.id}/status`, { status: 'ready' }));
  for (let i = 0; i < 40 && messages.filter(([, m]) => m.type === 'changed').length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  const pushed = messages.filter(([, m]) => m.type === 'changed' && m.scopes.includes('orders'));
  assert.ok(pushed.some(([w]) => w === 'pos') && pushed.some(([w]) => w === 'expo'), 'both POS and Expo receive a live update');
  assert.ok(Date.now() - t0 < 1000, 'update pushed within a second');
  ws.close(); wsExpo.close();

  const o = ok(await pos.get(`/api/orders/${orderId}`));
  assert.equal(o.items.find((i) => i.name === 'Mango Lassi').kitchen_status, 'ready');
  assert.equal(o.items.find((i) => i.name === 'Garlic Naan').kitchen_status, 'queued');
  const e = ok(await expo.get('/api/expo')).find((x) => x.id === orderId);
  assert.deepEqual(e.progress.find((p) => p.name === 'Bar & Beverages'), { station_id: stationId('BAR'), name: 'Bar & Beverages', color: e.progress.find((p) => p.name === 'Bar & Beverages').color, total: 1, ready: 1, preparing: 0 });
  // Bar ticket is complete and available to recall.
  const bar2 = ok(await kds.BAR.get(`/api/kds/${stationId('BAR')}`));
  assert.equal(bar2.active.length, 0); assert.equal(bar2.recent.length, 1);
  // Another station's display cannot update the bar's item.
  assert.equal((await kds.TANDOOR.post(`/api/preps/${prep.id}/status`, { status: 'queued' })).status, 403);
});

test('3. Adding another naan after the first send sends an ADDITION ticket to Tandoor only', async () => {
  const before = jobs().length;
  let o = ok(await pos.get(`/api/orders/${orderId}`));
  o = ok(await pos.post(`/api/orders/${orderId}/items`, { version: o.version, items: [{ menu_item_id: itemId('Garlic Naan'), seat: 1 }] }));
  o = ok(await pos.post(`/api/orders/${orderId}/send`, { version: o.version }));
  assert.equal(o.sent_count, 1, 'only the new item is sent');
  await settle();
  const newJobs = jobs().slice(before);
  assert.equal(newJobs.length, 1);
  assert.equal(newJobs[0].printer, 'Tandoor Printer');
  assert.match(newJobs[0].content, /ADDITION/);
  assert.equal((newJobs[0].content.match(/Garlic Naan/g) || []).length, 1, 'addition ticket shows only the new naan');
  const tandoor = ok(await kds.TANDOOR.get(`/api/kds/${stationId('TANDOOR')}`));
  assert.deepEqual(tandoor.active.map((t) => t.kind), ['NEW', 'ADDITION']);
  for (const c of ['CURRY', 'BAR']) {
    const k = ok(await kds[c].get(`/api/kds/${stationId(c)}`));
    assert.ok(![...k.active, ...k.recent].some((t) => t.kind === 'ADDITION'), `${c} must not get the addition`);
  }
});

test('4. Moving Table 12 to Table 8 updates the seating map, station tickets and Expo, and records history', async () => {
  let o = ok(await pos.get(`/api/orders/${orderId}`));
  o = ok(await pos.post(`/api/orders/${orderId}/transfer`, { version: o.version, table_id: tableId(8) }));
  assert.equal(o.ref, 'Table 8');
  const floor = ok(await pos.get('/api/floor'));
  const t8 = floor.find((t) => t.number === '8'), t12 = floor.find((t) => t.number === '12');
  assert.equal(t8.order_id, orderId); assert.equal(t8.status, 'ordered');
  assert.equal(t12.order_id, null); assert.equal(t12.status, 'needs_reset');
  assert.ok(t8.next_reservation, 'later booking is still shown as a future booking, separate from current occupancy');
  for (const c of ['TANDOOR', 'CURRY']) {
    const k = ok(await kds[c].get(`/api/kds/${stationId(c)}`));
    for (const t of k.active) { assert.equal(t.order.ref, 'Table 8'); assert.equal(t.order.moved_from, '12'); }
  }
  const e = ok(await expo.get('/api/expo')).find((x) => x.id === orderId);
  assert.equal(e.ref, 'Table 8');
  const ev = o.events.find((x) => x.type === 'transferred');
  assert.deepEqual([ev.detail.from, ev.detail.to], ['12', '8']);
  // Kitchen gets a read-only map: table numbers and progress, no money.
  const kfloor = ok(await kds.TANDOOR.get('/api/floor'));
  const k8 = kfloor.find((t) => t.number === '8');
  assert.ok(k8.progress && k8.total === undefined && k8.guests === undefined);
  assert.equal((await kds.TANDOOR.post(`/api/orders/${orderId}/transfer`, { version: o.version, table_id: tableId(1) })).status, 403);
});

test('5. Split by seat, take cash and card, print receipts on the correct POS printer; no double settlement', async () => {
  let o = ok(await mainPos.get(`/api/orders/${orderId}`));
  // Server POS screen/role cannot take payments.
  assert.equal((await pos.post(`/api/orders/${orderId}/payments`, { method: 'cash' })).status, 403);
  o = ok(await mainPos.post(`/api/orders/${orderId}/split`, { version: o.version, mode: 'seat' }));
  assert.deepEqual(o.checks.map((c) => [c.label, c.amount_cents]), [['Seat 1', 650 + 750 + 650], ['Seat 2', 2490]]);
  assert.equal(o.checks.reduce((a, c) => a + c.amount_cents, 0), o.totals.total);
  const [seat1, seat2] = o.checks;

  // Two terminals try to settle Seat 2 at the same moment: exactly one succeeds.
  const [a, b] = await Promise.all([
    mainPos.post(`/api/orders/${orderId}/payments`, { method: 'card', check_id: seat2.id, idempotency_key: 'k-a' }),
    cashier2.post(`/api/orders/${orderId}/payments`, { method: 'card', check_id: seat2.id, idempotency_key: 'k-b' }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  // Retrying the same request (same idempotency key) does not charge twice.
  const winner = a.status === 200 ? ['k-a', mainPos] : ['k-b', cashier2];
  const retry = ok(await winner[1].post(`/api/orders/${orderId}/payments`, { method: 'card', check_id: seat2.id, idempotency_key: winner[0] }));
  assert.equal(retry.duplicate, true);

  const cash = ok(await mainPos.post(`/api/orders/${orderId}/payments`, { method: 'cash', check_id: seat1.id, tendered_cents: 3000, idempotency_key: 'k-cash' }));
  assert.equal(cash.payment.change_cents, 950);
  assert.equal(cash.order.status, 'paid');
  assert.equal(cash.order.totals.balance, 0);
  assert.equal(db.get(`SELECT COUNT(*) c FROM payments WHERE order_id=? AND status='approved'`, orderId).c, 2);
  assert.equal((await mainPos.post(`/api/orders/${orderId}/payments`, { method: 'cash', idempotency_key: 'k-late' })).status, 409);

  const before = jobs().length;
  ok(await mainPos.post(`/api/orders/${orderId}/receipt`, { check_id: seat1.id, idem: 'r1' }));
  ok(await mainPos.post(`/api/orders/${orderId}/receipt`, { check_id: seat2.id, idem: 'r2' }));
  await settle();
  const receipts = jobs().slice(before);
  assert.equal(receipts.length, 2);
  for (const r of receipts) { assert.equal(r.printer, 'Front Counter Printer'); assert.equal(r.status, 'printed'); assert.match(r.content, /TAX INVOICE/); }
  assert.match(receipts[0].content, /Seat 1/); assert.match(receipts[0].content, /Cash/);
  assert.match(receipts[1].content, /Seat 2/); assert.match(receipts[1].content, /Card \*\*\*\*4242/);
  const floor = ok(await mainPos.get('/api/floor'));
  assert.equal(floor.find((t) => t.number === '8').status, 'needs_reset');
});

test('6. A disconnected station printer keeps the ticket on the display and the job recovers without duplicates', async () => {
  const tandoorPrinter = db.get(`SELECT id FROM printers WHERE name='Tandoor Printer'`).id;
  ok(await manager.post(`/api/printers/${tandoorPrinter}/online`, { online: false }));
  let o = ok(await pos.post('/api/orders', { type: 'dine_in', table_id: tableId(3), guest_count: 2 }));
  o = ok(await pos.post(`/api/orders/${o.id}/items`, { version: o.version, items: [{ menu_item_id: itemId('Butter Tandoori Roti'), qty: 2 }] }));
  o = ok(await pos.post(`/api/orders/${o.id}/send`, { version: o.version }));
  await settle();
  let k = ok(await kds.TANDOOR.get(`/api/kds/${stationId('TANDOOR')}`));
  const ticket = k.active.find((t) => t.order.id === o.id);
  assert.ok(ticket, 'ticket is still visible on the kitchen display');
  assert.equal(ticket.print_job.status, 'failed');
  const jobId = ticket.print_job.id;
  // Retry while still offline (twice, as an impatient cook would) – same job, still failed, no new jobs.
  ok(await kds.TANDOOR.post(`/api/print-jobs/${jobId}/retry`)); ok(await kds.TANDOOR.post(`/api/print-jobs/${jobId}/retry`));
  await settle();
  const ticketJobs = () => db.all(`SELECT * FROM print_jobs WHERE ref_type='ticket' AND ref_id=?`, ticket.id);
  assert.equal(ticketJobs().length, 1);
  assert.equal(ticketJobs()[0].status, 'failed');
  ok(await manager.post(`/api/printers/${tandoorPrinter}/online`, { online: true }));
  ok(await kds.TANDOOR.post(`/api/print-jobs/${jobId}/retry`));
  await settle();
  assert.equal(ticketJobs().length, 1, 'still exactly one job for the ticket');
  assert.equal(ticketJobs()[0].status, 'printed');
  // Retrying a printed job is a no-op (no duplicate paper).
  const attempts = ticketJobs()[0].attempts;
  ok(await kds.TANDOOR.post(`/api/print-jobs/${jobId}/retry`)); await settle();
  assert.equal(ticketJobs()[0].attempts, attempts, 'retrying a printed job does not print again');
  assert.equal(db.get(`SELECT COUNT(*) c FROM print_jobs WHERE status='pending'`).c, 0);

  // Reroute path: printer offline again, job rerouted to the expo printer (same job id).
  ok(await manager.post(`/api/printers/${tandoorPrinter}/online`, { online: false }));
  let o2 = ok(await pos.post('/api/orders', { type: 'takeaway', customer_name: 'Lee' }));
  o2 = ok(await pos.post(`/api/orders/${o2.id}/items`, { version: o2.version, items: [{ menu_item_id: itemId('Cheese Naan') }] }));
  ok(await pos.post(`/api/orders/${o2.id}/send`, { version: o2.version }));
  await settle();
  const failed = db.get(`SELECT * FROM print_jobs WHERE status='failed' ORDER BY id DESC LIMIT 1`);
  const expoPrinter = db.get(`SELECT id FROM printers WHERE name='Expo & Packing Printer'`).id;
  ok(await expo.post(`/api/print-jobs/${failed.id}/reroute`, { printer_id: expoPrinter }));
  await settle();
  const after = db.get('SELECT * FROM print_jobs WHERE id=?', failed.id);
  assert.equal(after.status, 'printed'); assert.equal(after.printer_id, expoPrinter);
  assert.equal(db.get(`SELECT COUNT(*) c FROM print_jobs WHERE ref_type='ticket' AND ref_id=?`, failed.ref_id).c, 1);
  ok(await manager.post(`/api/printers/${tandoorPrinter}/online`, { online: true }));
  // A manual reprint is a separate, clearly labelled job and is audited.
  const re = ok(await kds.TANDOOR.post(`/api/tickets/${ticket.id}/reprint`, { idem: 'rp1' }));
  assert.match(re.content, /MANUAL REPRINT/);
  assert.ok(db.get(`SELECT 1 FROM audit WHERE action='print.reprint'`));
});

test('7. Reopening or refreshing screens never reprints existing tickets', async () => {
  await settle();
  const before = jobs().length;
  for (let i = 0; i < 3; i++) {
    await pos.get('/api/floor'); await pos.get('/api/orders'); await pos.get(`/api/orders/${orderId}`);
    for (const c of Object.keys(kds)) await kds[c].get(`/api/kds/${stationId(c)}`);
    await expo.get('/api/expo'); await pos.get('/api/config');
  }
  // Sign in again on a screen (like reopening the app) and reload everything.
  const again = await call('POST', '/api/login', { device: kds.TANDOOR.device, body: { pin: '5555' } });
  assert.equal(again.status, 200);
  await call('GET', `/api/kds/${stationId('TANDOOR')}`, { device: kds.TANDOOR.device, session: again.body.token });
  // Double-tapped "Print bill" with the same idempotency key creates one job.
  let o = ok(await pos.post('/api/orders', { type: 'dine_in', table_id: tableId(4), guest_count: 1 }));
  o = ok(await pos.post(`/api/orders/${o.id}/items`, { version: o.version, items: [{ menu_item_id: itemId('Masala Tea') }] }));
  const midCount = jobs().length;
  await Promise.all([pos.post(`/api/orders/${o.id}/bill`, { idem: 'tap-1' }), pos.post(`/api/orders/${o.id}/bill`, { idem: 'tap-1' })]);
  await settle();
  assert.equal(before, midCount, 'refreshing and signing in created no print jobs');
  assert.equal(jobs().length, midCount + 1, 'double-tap produced a single bill');
});

test('Concurrency: two terminals editing the same order cannot overwrite each other', async () => {
  let o = ok(await pos.post('/api/orders', { type: 'dine_in', table_id: tableId(6), guest_count: 2 }));
  const v = o.version;
  const r1 = await pos.post(`/api/orders/${o.id}/items`, { version: v, items: [{ menu_item_id: itemId('Gulab Jamun') }] });
  const r2 = await mainPos.post(`/api/orders/${o.id}/items`, { version: v, items: [{ menu_item_id: itemId('Mango Kulfi') }] });
  assert.equal(r1.status, 200); assert.equal(r2.status, 409); assert.equal(r2.body.code, 'VERSION_CONFLICT');
  assert.equal(r2.body.order.items.length, 1, 'conflict response carries the fresh order');
  // Opening an already-occupied table from another terminal is refused.
  const dup = await mainPos.post('/api/orders', { type: 'dine_in', table_id: tableId(6), guest_count: 2 });
  assert.equal(dup.status, 409); assert.equal(dup.body.order_id, o.id);
});

test('Approvals: voids and refunds need a manager; changes print AMENDMENT/VOID tickets', async () => {
  let o = ok(await pos.post('/api/orders', { type: 'dine_in', table_id: tableId(7), guest_count: 2 }));
  o = ok(await pos.post(`/api/orders/${o.id}/items`, { version: o.version, items: [{ menu_item_id: itemId('Palak Paneer'), seat: 1 }, { menu_item_id: itemId('Gulab Jamun'), course: 3 }] }));
  o = ok(await pos.patch(`/api/orders/${o.id}`, { version: o.version, held_courses: [3] }));
  o = ok(await pos.post(`/api/orders/${o.id}/send`, { version: o.version }));
  assert.equal(o.items.find((i) => i.name === 'Gulab Jamun').state, 'held', 'dessert course is held');
  const bc = o.items.find((i) => i.name === 'Palak Paneer');
  o = ok(await pos.patch(`/api/orders/${o.id}/items/${bc.id}`, { version: o.version, qty: 2, spice: 'Hot' }));
  let curry = ok(await kds.CURRY.get(`/api/kds/${stationId('CURRY')}`));
  assert.ok(curry.active.some((t) => t.kind === 'AMENDMENT' && t.preps[0].detail.was.startsWith('1 x Palak Paneer')));
  const denied = await pos.post(`/api/orders/${o.id}/items/${bc.id}/void`, { version: o.version, reason: 'Guest changed mind' });
  assert.equal(denied.status, 403); assert.equal(denied.body.code, 'APPROVAL_REQUIRED');
  o = ok(await pos.post(`/api/orders/${o.id}/items/${bc.id}/void`, { version: o.version, reason: 'Guest changed mind', approval_pin: MANAGER_PIN }));
  curry = ok(await kds.CURRY.get(`/api/kds/${stationId('CURRY')}`));
  assert.ok(curry.active.some((t) => t.kind === 'VOID'));
  o = ok(await pos.post(`/api/orders/${o.id}/release`, { version: o.version, course: 3 }));
  const dessert = ok(await kds.DESSERT.get(`/api/kds/${stationId('DESSERT')}`));
  assert.match(dessert.active[0].note, /COURSE RELEASED/);
  const audit = db.get(`SELECT * FROM audit WHERE action='item.void' ORDER BY id DESC`);
  assert.ok(audit.approver_id, 'void records the approving manager');

  const pay = ok(await mainPos.post(`/api/orders/${o.id}/payments`, { method: 'card', idempotency_key: 'pay-7' }));
  assert.equal(pay.order.status, 'paid');
  assert.equal((await mainPos.post(`/api/payments/${pay.payment.id}/refund`, { amount_cents: 100, reason: 'test' })).status, 403);
  const rf = ok(await mainPos.post(`/api/payments/${pay.payment.id}/refund`, { amount_cents: 100, reason: 'Cold dessert', approval_pin: MANAGER_PIN, idempotency_key: 'rf-1' }));
  assert.equal(rf.refund.amount_cents, -100);
  const reports = ok(await manager.get('/api/reports'));
  assert.ok(reports.sales.orders >= 2 && reports.popular.length && reports.ticket_times.length);
});

test('Out of stock (86): sold-out items cannot be ordered and every screen is told', async () => {
  const dosa = itemId('Masala Dosa');
  ok(await kds.DOSA.post(`/api/menu/${dosa}/sold-out`, { sold_out: true }));
  let o = ok(await pos.post('/api/orders', { type: 'takeaway', customer_name: 'Asha' }));
  const r = await pos.post(`/api/orders/${o.id}/items`, { version: o.version, items: [{ menu_item_id: dosa }] });
  assert.equal(r.status, 409); assert.equal(r.body.code, 'SOLD_OUT');
  assert.equal((await pos.post(`/api/menu/${dosa}/sold-out`, { sold_out: false })).status, 403, 'servers cannot change stock');
  ok(await manager.post(`/api/menu/${dosa}/sold-out`, { sold_out: false }));
  o = ok(await pos.post(`/api/orders/${o.id}/items`, { version: o.version, items: [{ menu_item_id: dosa, spice: 'Medium' }] }));
  o = ok(await pos.post(`/api/orders/${o.id}/send`, { version: o.version }));
  const k = ok(await kds.DOSA.get(`/api/kds/${stationId('DOSA')}`));
  assert.ok(k.active.some((t) => t.preps.some((p) => p.label === 'DS2 Masala Dosa')), 'dosa goes to the dosa station with its code');
  assert.ok(db.get(`SELECT 1 FROM audit WHERE action='menu.sold_out'`));
  const est = ok(await pos.get('/api/pickup-estimate'));
  assert.ok(est.minutes >= 15);
});

test('Counter sweets route to Expo and are marked picked on the Expo screen', async () => {
  let o = ok(await pos.post('/api/orders', { type: 'dine_in', table_id: tableId(2), guest_count: 4 }));
  o = ok(await pos.post(`/api/orders/${o.id}/items`, { version: o.version, items: [{ menu_item_id: itemId('Kaju Katli 250g') }, { menu_item_id: itemId('Motichoor Ladoo 3 pcs'), seat: 4 }] }));
  ok(await pos.post(`/api/orders/${o.id}/send`, { version: o.version }));
  let e = ok(await expo.get('/api/expo')).find((x) => x.id === o.id);
  assert.deepEqual(e.progress.map((p) => [p.name, p.total]), [['Counter (expo)', 2]]);
  for (const l of e.lines) { assert.ok(l.at_expo); ok(await expo.post(`/api/preps/${l.id}/status`, { status: 'ready' })); }
  e = ok(await expo.get('/api/expo')).find((x) => x.id === o.id);
  assert.ok(e.all_ready);
  const t2 = ok(await pos.get('/api/floor')).find((t) => t.number === '2');
  assert.equal(t2.status, 'food_ready');
});
