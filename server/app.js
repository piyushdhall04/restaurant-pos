// HTTP API + realtime sync. All permission checks are enforced here, server-side.
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { WebSocketServer } = require('ws');
const R = require('./render');
const { createPrintService } = require('./print');
const { hashPin, checkPin } = require('./seed');
const { createPaymentAdapter } = require('./payments');

const now = () => new Date().toISOString();
const J = (s, d) => { try { return s == null ? d : JSON.parse(s); } catch { return d; } };
class HttpError extends Error { constructor(http, message, extra = {}) { super(message); this.http = http; this.extra = extra; } }
const fail = (http, msg, extra) => { throw new HttpError(http, msg, extra); };

// ---- Roles & permissions ----------------------------------------------------
const ROLE_PERMS = {
  manager: ['*'],
  cashier: ['floor.view', 'floor.details', 'floor.edit', 'order.view', 'order.edit', 'order.send', 'order.transfer', 'bill.print', 'payment.take', 'shift.view', 'host.view', 'print.view', 'print.retry', 'print.reprint'],
  server: ['floor.view', 'floor.details', 'floor.edit', 'order.view', 'order.edit', 'order.send', 'order.transfer', 'bill.print', 'shift.view', 'host.view'],
  host: ['floor.view', 'floor.details', 'floor.seat', 'host.view', 'host.manage', 'print.slip'],
  kitchen: ['floor.view', 'kds.view', 'kds.update', 'print.view', 'print.retry', 'print.reprint'],
  expo: ['floor.view', 'floor.details', 'kds.view', 'kds.update', 'expo.update', 'order.view', 'print.view', 'print.retry', 'print.reprint', 'print.packing'],
};
// Screen roles that may settle money (in addition to the staff permission).
const PAYMENT_DEVICE_ROLES = ['main_pos', 'cashier', 'manager'];
const DEVICE_ROLES = ['main_pos', 'server_pos', 'cashier', 'host', 'kds', 'expo', 'manager'];
const STAFF_ROLES = Object.keys(ROLE_PERMS);

function createApp(db, opts = {}) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  const S = (k, d) => db.setting(k, d);
  const tz = () => S('timezone', 'Australia/Sydney');
  const businessDate = (d = new Date()) => new Date(d.getTime() - 4 * 3600e3).toLocaleDateString('en-CA', { timeZone: tz() });

  // ---- realtime fan-out --------------------------------------------------
  let pendingScopes = new Set(), flushTimer = null;
  const sockets = new Set();
  function notify(scopes) {
    scopes.forEach((s) => pendingScopes.add(s));
    if (!flushTimer) flushTimer = setTimeout(() => {
      const msg = JSON.stringify({ type: 'changed', scopes: [...pendingScopes], at: now() });
      pendingScopes = new Set(); flushTimer = null;
      for (const ws of sockets) if (ws.readyState === 1) ws.send(msg);
      if (opts.onBroadcast) opts.onBroadcast(JSON.parse(msg));
    }, 25);
    flushTimer.unref?.();
  }
  const print = createPrintService(db, notify);
  const payments = createPaymentAdapter(S('card_provider', 'mock'));

  // ---- auth ---------------------------------------------------------------
  const failedPins = new Map();
  function findStaffByPin(pin) {
    if (!/^\d{4,8}$/.test(String(pin || ''))) return null;
    return db.all('SELECT * FROM staff WHERE active=1').find((s) => checkPin(pin, s.pin_hash)) || null;
  }
  function permsFor(staff) {
    const p = new Set(ROLE_PERMS[staff.role] || []);
    if (staff.role === 'server' && S('servers_can_take_payment', false)) p.add('payment.take');
    return [...p];
  }
  const can = (req, perm) => req.perms.includes('*') || req.perms.includes(perm);
  const need = (...perms) => (req, res, next) => (perms.some((p) => can(req, p)) ? next() : next(new HttpError(403, `Not permitted (${perms.join(' or ')})`, { code: 'FORBIDDEN' })));

  function deviceFromReq(req) { const t = req.get('x-device-token'); return t ? db.get('SELECT * FROM devices WHERE token=? AND active=1', t) : null; }
  function auth(req, res, next) {
    const device = deviceFromReq(req);
    if (!device) return next(new HttpError(401, 'This screen is not registered', { code: 'NO_DEVICE' }));
    const tok = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const sess = tok && db.get('SELECT * FROM sessions WHERE token=?', tok);
    if (!sess || sess.device_id !== device.id) return next(new HttpError(401, 'Please sign in', { code: 'NO_SESSION' }));
    const staff = db.get('SELECT id, name, role, active FROM staff WHERE id=?', sess.staff_id);
    if (!staff || !staff.active) return next(new HttpError(401, 'Staff inactive', { code: 'NO_SESSION' }));
    req.device = device; req.staff = staff; req.perms = permsFor(staff);
    db.run('UPDATE devices SET last_seen=? WHERE id=?', now(), device.id);
    next();
  }
  // Manager approval for authorised exceptions: the acting user has the permission, or a manager PIN is supplied.
  function approve(req, perm) {
    if (can(req, perm)) return req.staff.id;
    const pin = req.body && req.body.approval_pin;
    if (!pin) fail(403, 'Manager approval required', { code: 'APPROVAL_REQUIRED', perm });
    const mgr = findStaffByPin(pin);
    if (!mgr || mgr.role !== 'manager') fail(403, 'Approval PIN is not a manager PIN', { code: 'APPROVAL_REQUIRED', perm });
    return mgr.id;
  }
  function audit(req, action, entity, entityId, detail, approverId) {
    db.insert('audit', { at: now(), staff_id: req.staff?.id, approver_id: approverId && approverId !== req.staff?.id ? approverId : null, device_id: req.device?.id, action, entity, entity_id: entityId, detail: JSON.stringify(detail || {}) });
  }
  function event(req, orderId, type, detail) {
    db.insert('order_events', { order_id: orderId, at: now(), staff_id: req.staff?.id, device_id: req.device?.id, type, detail: JSON.stringify(detail || {}) });
  }
  const h = (fn) => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);

  // ---- order helpers -------------------------------------------------------
  const courseName = (c) => S('course_names', {})[c] || `Course ${c}`;
  const expoStation = () => db.get('SELECT * FROM stations WHERE is_expo=1 AND active=1 ORDER BY id LIMIT 1');
  function tableNumbers(order) {
    if (!order.table_id) return [];
    const ids = [order.table_id, ...J(order.joined_table_ids, [])];
    return ids.map((id) => db.get('SELECT number FROM tables WHERE id=?', id)?.number).filter(Boolean);
  }
  function orderRef(order) {
    if (order.type === 'dine_in') { const n = tableNumbers(order); return n.length ? `Table ${n.join('+')}` : 'Dine-in'; }
    return `${order.type === 'pickup' ? 'Pickup' : 'Takeaway'}${order.customer_name ? ': ' + order.customer_name : ''}`;
  }
  const lineTotal = (i) => i.qty * (i.unit_price_cents + J(i.modifiers, []).reduce((a, m) => a + (m.price_cents || 0), 0));
  const activeItems = (orderId) => db.all(`SELECT * FROM order_items WHERE order_id=? AND state!='voided' ORDER BY id`, orderId);
  function totals(order) {
    const subtotal = activeItems(order.id).reduce((a, i) => a + lineTotal(i), 0);
    const discount = Math.min(order.discount_cents || 0, subtotal);
    const rate = S('gst_rate', 10), inc = S('prices_include_gst', true);
    let total = subtotal - discount, gst;
    if (inc) gst = Math.round(total * rate / (100 + rate)); else { gst = Math.round(total * rate / 100); total += gst; }
    const paid = db.get(`SELECT COALESCE(SUM(amount_cents),0) s FROM payments WHERE order_id=? AND status IN ('approved','refund')`, order.id).s;
    const pending = db.get(`SELECT COALESCE(SUM(amount_cents),0) s FROM payments WHERE order_id=? AND status='pending'`, order.id).s;
    return { subtotal, discount, gst, total, paid, pending, balance: total - paid - pending };
  }
  const describeItem = (i) => `${i.qty} x ${i.name}` + J(i.modifiers, []).map((m) => `, ${m.name}`).join('') + (i.spice ? `, ${i.spice}` : '') + (i.notes ? ` (${i.notes})` : '');
  const ACTIVE_PREP = `status NOT IN ('superseded','voided') AND line_kind!='VOID'`;
  function itemKitchenStatus(item) {
    if (item.state !== 'sent') return item.state;
    const preps = db.all(`SELECT status FROM item_preps WHERE order_item_id=? AND ${ACTIVE_PREP}`, item.id);
    if (!preps.length) return 'sent';
    if (preps.every((p) => p.status === 'ready')) return 'ready';
    if (preps.some((p) => p.status !== 'queued')) return 'preparing';
    return 'queued';
  }
  function movedFrom(orderId) {
    const e = db.get(`SELECT detail FROM order_events WHERE order_id=? AND type='transferred' ORDER BY id DESC LIMIT 1`, orderId);
    return e ? J(e.detail, {}).from : null;
  }
  function checksWithPaid(orderId) {
    return db.all('SELECT * FROM checks WHERE order_id=? ORDER BY id', orderId).map((c) => {
      const paid = db.get(`SELECT COALESCE(SUM(amount_cents),0) s FROM payments WHERE check_id=? AND status IN ('approved','refund','pending')`, c.id).s;
      return { ...c, items: J(c.items, []), paid, balance: c.amount_cents - paid };
    });
  }
  function orderDetail(id) {
    const o = db.get('SELECT * FROM orders WHERE id=?', id);
    if (!o) fail(404, 'Order not found');
    const staffName = (sid) => (sid ? db.get('SELECT name FROM staff WHERE id=?', sid)?.name : null);
    const items = db.all('SELECT * FROM order_items WHERE order_id=? ORDER BY id', id).map((i) => ({
      ...i, modifiers: J(i.modifiers, []), line_total: lineTotal(i), kitchen_status: itemKitchenStatus(i),
      preps: db.all(`SELECT p.id, p.station_id, s.name station, p.label, p.qty, p.status, p.line_kind FROM item_preps p JOIN stations s ON s.id=p.station_id WHERE p.order_item_id=? ORDER BY p.id`, i.id),
    }));
    const table = o.table_id ? db.get('SELECT t.*, a.name area FROM tables t JOIN areas a ON a.id=t.area_id WHERE t.id=?', o.table_id) : null;
    return {
      ...o, held_courses: J(o.held_courses, []), joined_table_ids: J(o.joined_table_ids, []), ref: orderRef(o), table, server_name: staffName(o.server_id),
      moved_from: movedFrom(id), items, totals: totals(o), checks: checksWithPaid(id),
      payments: db.all('SELECT * FROM payments WHERE order_id=? ORDER BY id', id).map((p) => ({ ...p, staff_name: staffName(p.staff_id) })),
      events: db.all('SELECT * FROM order_events WHERE order_id=? ORDER BY id', id).map((e) => ({ ...e, detail: J(e.detail, {}), staff_name: staffName(e.staff_id) })),
    };
  }
  // Optimistic concurrency: every order mutation must quote the version it was based on.
  function mutateOrder(req, id, fn, { checkVersion = true, allowClosed = false } = {}) {
    const result = db.tx(() => {
      const order = db.get('SELECT * FROM orders WHERE id=?', id);
      if (!order) fail(404, 'Order not found');
      if (!allowClosed && order.status !== 'open') fail(409, `Order is ${order.status}`, { code: 'ORDER_CLOSED' });
      if (checkVersion) {
        if (req.body.version == null) fail(400, 'version is required');
        if (Number(req.body.version) !== order.version) fail(409, 'This order was changed on another terminal. It has been refreshed – please check and try again.', { code: 'VERSION_CONFLICT', order: orderDetail(id) });
      }
      const r = fn(order);
      db.run('UPDATE orders SET version=version+1 WHERE id=?', id);
      return r;
    });
    notify(['orders', 'floor', 'kds']);
    return result;
  }
  function invalidateUnpaidSplit(req, order) {
    if (!db.get('SELECT 1 FROM checks WHERE order_id=?', order.id)) return;
    if (db.get(`SELECT 1 FROM payments WHERE order_id=? AND check_id IS NOT NULL`, order.id)) return;
    db.run('DELETE FROM checks WHERE order_id=?', order.id);
    event(req, order.id, 'split_cleared', { reason: 'items changed' });
  }

  // ---- kitchen routing -----------------------------------------------------
  function routeItem(item) {
    const mi = item.menu_item_id ? db.get('SELECT * FROM menu_items WHERE id=?', item.menu_item_id) : null;
    const expo = expoStation();
    if (mi && mi.is_combo) {
      const comps = db.all('SELECT * FROM combo_components WHERE combo_item_id=? ORDER BY id', mi.id);
      if (comps.length) return comps.map((c) => ({ station_id: c.station_id || expo?.id, label: c.name, qty: c.qty * item.qty, combo: item.name }));
    }
    const sts = db.all('SELECT station_id FROM item_stations i JOIN stations s ON s.id=i.station_id WHERE i.item_id=? AND s.active=1', item.menu_item_id || 0);
    const list = sts.length ? sts.map((s) => s.station_id) : expo ? [expo.id] : [];
    const label = mi?.code ? `${mi.code} ${item.name}` : item.name;
    return list.map((sid) => ({ station_id: sid, label, qty: item.qty }));
  }
  function prepDetail(item, extra = {}) {
    return { mods: J(item.modifiers, []).map((m) => m.name), spice: item.spice, dietary: item.dietary, allergy: item.allergy, notes: item.notes, seat: item.seat, course: item.course, ...extra };
  }
  // Creates one ticket per station for the given items, plus durable print jobs (idempotent per ticket).
  function dispatch(req, order, items, kind, note, { lineKind, extraDetail } = {}) {
    const byStation = new Map();
    for (const item of items) for (const r of routeItem(item)) {
      if (!r.station_id) continue;
      if (!byStation.has(r.station_id)) byStation.set(r.station_id, []);
      byStation.get(r.station_id).push({ item, r });
    }
    const ref = orderRef(order), t = now(), ticketIds = [];
    for (const [stationId, entries] of byStation) {
      const station = db.get('SELECT * FROM stations WHERE id=?', stationId);
      const tid = db.insert('tickets', { order_id: order.id, station_id: stationId, kind, note, course: entries[0].item.course, created_at: t, header_snapshot: ref });
      ticketIds.push(tid);
      const preps = entries.map(({ item, r }) => {
        const detail = prepDetail(item, { combo: r.combo, ...(extraDetail ? extraDetail(item) : {}) });
        const pid = db.insert('item_preps', { ticket_id: tid, order_item_id: item.id, station_id: stationId, label: r.combo ? `${r.label} [${r.combo}]` : r.label, qty: r.qty, detail: JSON.stringify(detail), line_kind: lineKind || kind, status: 'queued', updated_at: t });
        return { id: pid, label: r.combo ? `${r.label} [${r.combo}]` : r.label, qty: r.qty, line_kind: lineKind || kind, detailObj: detail };
      });
      preps.sort((a, b) => a.detailObj.course - b.detailObj.course);
      const printer = station.printer_id && db.get('SELECT * FROM printers WHERE id=?', station.printer_id);
      if (printer) {
        const ticket = db.get('SELECT * FROM tickets WHERE id=?', tid);
        print.enqueue({ idemKey: `ticket:${tid}`, printerId: printer.id, docType: 'prep', refType: 'ticket', refId: tid, title: `${station.name} ${kind} #${order.number}`,
          content: R.prepTicket({ width: printer.paper_width, station, ticket, order, ref, preps, tz: tz(), courseNames: S('course_names', {}) }), deviceId: req.device?.id, staffId: req.staff?.id });
      }
    }
    // Expo consolidated copy / takeaway packing slip, per venue settings.
    const mode = S('expo_print', 'takeaway');
    const expo = expoStation();
    if (ticketIds.length && expo?.printer_id && (mode === 'all' || (mode === 'takeaway' && order.type !== 'dine_in')) && kind !== 'VOID') {
      const printer = db.get('SELECT * FROM printers WHERE id=?', expo.printer_id);
      print.enqueue({ idemKey: `packing:${order.id}:${ticketIds[0]}`, printerId: printer.id, docType: 'packing', refType: 'order', refId: order.id, title: `Packing #${order.number}`,
        content: R.packing({ width: printer.paper_width, order, ref, items: activeItems(order.id).filter((i) => i.state === 'sent'), tz: tz() }), deviceId: req.device?.id, staffId: req.staff?.id });
    }
    return ticketIds;
  }
  function refreshTicketCompletion(ticketId) {
    const open = db.get(`SELECT COUNT(*) c FROM item_preps WHERE ticket_id=? AND status NOT IN ('ready','voided','superseded')`, ticketId).c;
    const t = db.get('SELECT * FROM tickets WHERE id=?', ticketId);
    if (!open && !t.completed_at) db.run('UPDATE tickets SET completed_at=? WHERE id=?', now(), ticketId);
    if (open && t.completed_at) db.run('UPDATE tickets SET completed_at=NULL WHERE id=?', ticketId);
  }

  // ---- printers for documents ------------------------------------------------
  function receiptPrinter(device, order) {
    if (order && order.table_id) {
      const area = db.get('SELECT area_id FROM tables WHERE id=?', order.table_id)?.area_id;
      const o = area && db.get('SELECT printer_id FROM device_area_printers WHERE device_id=? AND area_id=?', device.id, area);
      if (o?.printer_id) return db.get('SELECT * FROM printers WHERE id=?', o.printer_id);
    }
    return device.printer_id ? db.get('SELECT * FROM printers WHERE id=?', device.printer_id) : null;
  }
  const billLines = (orderId) => activeItems(orderId).map((i) => ({ qty: i.qty, name: i.name, mods: J(i.modifiers, []).map((m) => m.name), total: lineTotal(i) }));
  const venueSettings = () => ({ venue: S('venue', {}), gst_rate: S('gst_rate', 10), prices_include_gst: S('prices_include_gst', true), receipt_header: S('receipt_header', ''), receipt_footer: S('receipt_footer', '') });
  const idem = (req) => String(req.body?.idempotency_key || req.body?.idem || '').slice(0, 80) || crypto.randomUUID();

  // ======================================================================
  // Public endpoints
  // ======================================================================
  app.get('/api/bootstrap', (req, res) => {
    const device = deviceFromReq(req);
    const demo = S('demo_mode', true);
    res.json({
      venue: S('venue', {}).name, tagline: S('tagline', ''), opening_hours: S('opening_hours', ''), demo_mode: demo, card_provider: S('card_provider', 'mock'),
      device: device ? { id: device.id, name: device.name, role: device.role, station_id: device.station_id, code: device.code } : null,
      devices: demo ? db.all('SELECT code, name, role FROM devices WHERE active=1 ORDER BY id') : [],
    });
  });
  app.post('/api/devices/claim', h((req, res) => {
    const { code, manager_pin } = req.body;
    const mgr = findStaffByPin(manager_pin);
    if (!mgr || mgr.role !== 'manager') fail(403, 'A manager PIN is required to register a screen');
    const device = db.get('SELECT * FROM devices WHERE code=? AND active=1', String(code || '').toUpperCase());
    if (!device) fail(404, 'No registered screen with that code. Create it in Manager → Devices first.');
    const token = crypto.randomBytes(24).toString('hex');
    db.update('devices', device.id, { token, last_seen: now() });
    db.run('DELETE FROM sessions WHERE device_id=?', device.id);
    audit({ staff: mgr, device }, 'device.paired', 'device', device.id, { code: device.code });
    res.json({ token, device: { id: device.id, name: device.name, role: device.role, station_id: device.station_id, code: device.code } });
  }));
  app.post('/api/login', h((req, res) => {
    const device = deviceFromReq(req);
    if (!device) fail(401, 'This screen is not registered', { code: 'NO_DEVICE' });
    const f = failedPins.get(device.id) || { n: 0, until: 0 };
    if (f.until > Date.now()) fail(429, 'Too many wrong PINs. Try again in 30 seconds.');
    const staff = findStaffByPin(req.body.pin);
    if (!staff) { f.n++; if (f.n >= 5) { f.until = Date.now() + 30000; f.n = 0; } failedPins.set(device.id, f); fail(401, 'Incorrect PIN'); }
    failedPins.delete(device.id);
    const token = crypto.randomBytes(24).toString('hex');
    db.insert('sessions', { token, staff_id: staff.id, device_id: device.id, created_at: now() });
    res.json({ token, staff: { id: staff.id, name: staff.name, role: staff.role }, perms: permsFor(staff), device: { id: device.id, name: device.name, role: device.role, station_id: device.station_id, code: device.code } });
  }));

  // Everything below requires a registered device + signed-in staff.
  const api = express.Router();
  app.use('/api', auth, api);

  api.post('/logout', (req, res) => { db.run('DELETE FROM sessions WHERE token=?', (req.get('authorization') || '').replace(/^Bearer\s+/i, '')); res.json({ ok: true }); });
  api.get('/me', (req, res) => res.json({ staff: req.staff, perms: req.perms, device: req.device && { id: req.device.id, name: req.device.name, role: req.device.role, station_id: req.device.station_id, code: req.device.code, printer_id: req.device.printer_id } }));

  api.get('/config', (req, res) => {
    const items = db.all('SELECT * FROM menu_items ORDER BY sort, id').map((i) => ({
      ...i, station_ids: db.all('SELECT station_id FROM item_stations WHERE item_id=?', i.id).map((r) => r.station_id),
      modifier_group_ids: db.all('SELECT group_id FROM item_modifier_groups WHERE item_id=?', i.id).map((r) => r.group_id),
      components: db.all('SELECT * FROM combo_components WHERE combo_item_id=? ORDER BY id', i.id),
    }));
    const settingKeys = ['tagline', 'opening_hours', 'pickup_base_min', 'venue', 'timezone', 'gst_rate', 'prices_include_gst', 'cash_rounding', 'course_names', 'spice_levels', 'dietary_options', 'allergy_options', 'demo_mode', 'card_provider', 'expo_print', 'reservation_hold_min', 'servers_can_take_payment', 'receipt_header', 'receipt_footer', 'tagline', 'opening_hours', 'pickup_base_min'];
    res.json({
      settings: Object.fromEntries(settingKeys.map((k) => [k, S(k, null)])),
      areas: db.all('SELECT * FROM areas ORDER BY sort, id'),
      tables: db.all('SELECT * FROM tables WHERE active=1 ORDER BY area_id, CAST(number AS INTEGER), number'),
      stations: db.all('SELECT * FROM stations ORDER BY sort, id'),
      categories: db.all('SELECT * FROM categories ORDER BY sort, id'),
      items,
      modifier_groups: db.all('SELECT * FROM modifier_groups ORDER BY id').map((g) => ({ ...g, modifiers: db.all('SELECT * FROM modifiers WHERE group_id=? ORDER BY id', g.id) })),
      printers: db.all('SELECT id, name, model, driver, address, port, paper_width, doc_types, fallback_printer_id, auto_fallback, online, supports_confirmation, last_error FROM printers ORDER BY id'),
      devices: db.all('SELECT id, name, code, role, station_id, printer_id, last_seen, active, (token IS NOT NULL) paired FROM devices ORDER BY id').map((d) => ({ ...d, online: onlineDevices().has(d.id), area_printers: db.all('SELECT area_id, printer_id FROM device_area_printers WHERE device_id=?', d.id) })),
      staff: can(req, '*') ? db.all('SELECT id, name, role, active FROM staff ORDER BY id') : db.all('SELECT id, name, role FROM staff WHERE active=1'),
      roles: { staff: STAFF_ROLES, device: DEVICE_ROLES, perms: ROLE_PERMS },
      drivers: print.drivers,
    });
  });

  // ---- floor / seating map ---------------------------------------------------
  api.get('/floor', need('floor.view'), (req, res) => {
    const tables = db.all('SELECT * FROM tables WHERE active=1');
    const open = db.all(`SELECT * FROM orders WHERE status='open' AND type='dine_in' AND table_id IS NOT NULL`);
    const byTable = new Map();
    for (const o of open) for (const tid of [o.table_id, ...J(o.joined_table_ids, [])]) byTable.set(tid, o);
    const hold = S('reservation_hold_min', 60) * 60e3, t = Date.now();
    const resv = db.all(`SELECT * FROM reservations WHERE status='booked' AND table_id IS NOT NULL ORDER BY at`);
    const details = can(req, 'floor.details'), money = can(req, 'order.view');
    res.json(tables.map((tb) => {
      const o = byTable.get(tb.id);
      const next = resv.find((r) => r.table_id === tb.id && new Date(r.at).getTime() > t - 30 * 60e3);
      let status = 'available', progress = null;
      if (o) {
        const sent = db.get(`SELECT COUNT(*) c FROM order_items WHERE order_id=? AND state='sent'`, o.id).c;
        const preps = db.get(`SELECT COUNT(*) total, SUM(status='ready') ready FROM item_preps p JOIN order_items i ON i.id=p.order_item_id WHERE i.order_id=? AND p.status NOT IN ('superseded','voided') AND p.line_kind!='VOID'`, o.id);
        progress = { items_sent: sent, preps_total: preps.total || 0, preps_ready: preps.ready || 0 };
        const allReady = preps.total > 0 && preps.ready === preps.total;
        if (o.bill_requested) status = 'bill_requested';
        else if (!sent) status = 'seated';
        else if (o.expo_status !== 'served' && (o.expo_status === 'ready' || allReady)) status = 'food_ready';
        else status = 'ordered';
      } else if (tb.needs_reset) status = 'needs_reset';
      else if (next && new Date(next.at).getTime() - t <= hold) status = 'reserved';
      const out = { id: tb.id, area_id: tb.area_id, number: tb.number, shape: tb.shape, x: tb.x, y: tb.y, w: tb.w, h: tb.h, seats: tb.seats, status, progress, order_id: o?.id || null, order_number: o?.number || null };
      if (o) out.joined = tableNumbers(o).length > 1 ? tableNumbers(o).join('+') : null;
      if (details) {
        out.next_reservation = next ? { id: next.id, at: next.at, name: next.name, party_size: next.party_size } : null;
        if (o) Object.assign(out, { guests: o.guest_count, server: db.get('SELECT name FROM staff WHERE id=?', o.server_id)?.name, seated_at: o.created_at, bill_requested: !!o.bill_requested });
      }
      if (money && o) { const tt = totals(o); out.total = tt.total; out.balance = tt.balance; }
      return out;
    }));
  });
  api.post('/tables/:id/reset', need('floor.edit', 'host.manage'), h((req, res) => {
    db.run('UPDATE tables SET needs_reset=0 WHERE id=?', Number(req.params.id));
    notify(['floor']); res.json({ ok: true });
  }));

  // ---- orders ------------------------------------------------------------------
  api.get('/orders', need('order.view', 'floor.seat'), (req, res) => {
    const scope = req.query.scope || 'open';
    const rows = scope === 'today'
      ? db.all(`SELECT * FROM orders WHERE business_date=? OR status='open' ORDER BY id DESC`, businessDate())
      : db.all(`SELECT * FROM orders WHERE status='open' ORDER BY id`);
    res.json(rows.map((o) => {
      const t = totals(o);
      const counts = db.get(`SELECT SUM(state='draft') drafts, SUM(state='held') held, SUM(state='sent') sent FROM order_items WHERE order_id=?`, o.id);
      return { id: o.id, number: o.number, type: o.type, status: o.status, ref: orderRef(o), guest_count: o.guest_count, server: db.get('SELECT name FROM staff WHERE id=?', o.server_id)?.name, created_at: o.created_at, expo_status: o.expo_status, bill_requested: !!o.bill_requested, total: t.total, balance: t.balance, drafts: counts.drafts || 0, held: counts.held || 0, sent: counts.sent || 0 };
    }));
  });
  api.get('/orders/:id', need('order.view', 'floor.seat'), (req, res) => res.json(orderDetail(Number(req.params.id))));

  function createOrder(req, { type = 'dine_in', table_id, guest_count, customer_name, customer_phone, pickup_time }) {
    if (!['dine_in', 'takeaway', 'pickup'].includes(type)) fail(400, 'Bad order type');
    return db.tx(() => {
      if (type === 'dine_in') {
        const tb = db.get('SELECT * FROM tables WHERE id=? AND active=1', table_id);
        if (!tb) fail(400, 'Choose a table');
        const busy = db.all(`SELECT id, table_id, joined_table_ids FROM orders WHERE status='open' AND type='dine_in'`).find((o) => o.table_id === tb.id || J(o.joined_table_ids, []).includes(tb.id));
        if (busy) fail(409, `Table ${tb.number} already has an open order`, { code: 'TABLE_OCCUPIED', order_id: busy.id });
        db.run('UPDATE tables SET needs_reset=0 WHERE id=?', tb.id);
      }
      const seq = S('order_seq', 100) + 1; db.setSetting('order_seq', seq);
      const id = db.insert('orders', { number: seq, type, table_id: type === 'dine_in' ? table_id : null, guest_count: Number(guest_count) || (type === 'dine_in' ? 1 : 0), server_id: req.staff.id, customer_name, customer_phone, pickup_time, status: 'open', business_date: businessDate(), created_at: now() });
      event(req, id, 'opened', { type, table: type === 'dine_in' ? db.get('SELECT number FROM tables WHERE id=?', table_id).number : null, guests: guest_count });
      return id;
    });
  }
  api.post('/orders', need('order.edit', 'floor.seat'), h((req, res) => {
    const id = createOrder(req, req.body);
    notify(['orders', 'floor']); res.json(orderDetail(id));
  }));
  api.patch('/orders/:id', need('order.edit', 'floor.seat'), h((req, res) => {
    const id = Number(req.params.id);
    mutateOrder(req, id, (o) => {
      const upd = {};
      for (const k of ['guest_count', 'customer_name', 'customer_phone', 'pickup_time']) if (k in req.body) upd[k] = req.body[k];
      if ('held_courses' in req.body) upd.held_courses = JSON.stringify((req.body.held_courses || []).map(Number));
      if ('bill_requested' in req.body) upd.bill_requested = req.body.bill_requested ? 1 : 0;
      db.update('orders', id, upd);
      event(req, id, 'updated', upd);
    });
    res.json(orderDetail(id));
  }));

  function buildItem(orderId, it) {
    const mi = db.get('SELECT * FROM menu_items WHERE id=? AND active=1', it.menu_item_id);
    if (!mi) fail(400, 'Menu item not available');
    if (mi.sold_out) fail(409, `${mi.name} is out of stock`, { code: 'SOLD_OUT' });
    const allowed = db.all('SELECT group_id FROM item_modifier_groups WHERE item_id=?', mi.id).map((r) => r.group_id);
    const mods = (it.modifier_ids || []).map((mid) => db.get('SELECT * FROM modifiers WHERE id=?', mid)).filter((m) => m && allowed.includes(m.group_id)).map((m) => ({ id: m.id, name: m.name, price_cents: m.price_cents }));
    const qty = Math.max(1, Math.min(99, Number(it.qty) || 1));
    return { order_id: orderId, menu_item_id: mi.id, name: mi.name, qty, unit_price_cents: mi.price_cents, seat: Number(it.seat) || 0, course: it.course ?? mi.course, modifiers: JSON.stringify(mods), spice: it.spice || null, dietary: it.dietary || null, allergy: it.allergy || null, notes: it.notes || null, state: 'draft', created_at: now() };
  }
  api.post('/orders/:id/items', need('order.edit'), h((req, res) => {
    const id = Number(req.params.id);
    mutateOrder(req, id, (o) => {
      const list = req.body.items || [];
      if (!list.length) fail(400, 'No items');
      for (const it of list) db.insert('order_items', buildItem(id, it));
      invalidateUnpaidSplit(req, o);
      event(req, id, 'items_added', { items: list.length });
    });
    res.json(orderDetail(id));
  }));
  // Edit an item. Draft/held items change silently; a sent item produces an AMENDMENT ticket for its stations.
  api.patch('/orders/:id/items/:itemId', need('order.edit'), h((req, res) => {
    const id = Number(req.params.id), itemId = Number(req.params.itemId);
    mutateOrder(req, id, (o) => {
      const item = db.get('SELECT * FROM order_items WHERE id=? AND order_id=?', itemId, id);
      if (!item || item.state === 'voided') fail(404, 'Item not found');
      const upd = {};
      for (const k of ['seat', 'course', 'spice', 'dietary', 'allergy', 'notes']) if (k in req.body) upd[k] = req.body[k] === '' ? null : req.body[k];
      if ('qty' in req.body) upd.qty = Math.max(1, Math.min(99, Number(req.body.qty) || 1));
      if ('modifier_ids' in req.body) upd.modifiers = buildItem(id, { menu_item_id: item.menu_item_id, modifier_ids: req.body.modifier_ids }).modifiers;
      if (item.state !== 'sent') { db.update('order_items', itemId, upd); invalidateUnpaidSplit(req, o); return; }
      if ('course' in upd && upd.course !== item.course) fail(409, 'Course cannot change after an item is sent');
      const kitchenFields = ['qty', 'modifiers', 'spice', 'dietary', 'allergy', 'notes'].filter((k) => k in upd && String(upd[k] ?? '') !== String(item[k] ?? ''));
      let approver = null;
      if (upd.qty != null && upd.qty < item.qty) approver = approve(req, 'item.void');
      db.update('order_items', itemId, upd);
      invalidateUnpaidSplit(req, o);
      if (!kitchenFields.length) return;
      const updated = db.get('SELECT * FROM order_items WHERE id=?', itemId);
      db.run(`UPDATE item_preps SET status='superseded', updated_at=? WHERE order_item_id=? AND status NOT IN ('voided','superseded') AND line_kind!='VOID'`, now(), itemId);
      db.all(`SELECT DISTINCT ticket_id FROM item_preps WHERE order_item_id=?`, itemId).forEach((r) => refreshTicketCompletion(r.ticket_id));
      dispatch(req, o, [updated], 'AMENDMENT', null, { extraDetail: () => ({ was: describeItem(item) }) });
      event(req, id, 'amended', { item: item.name, was: describeItem(item), now: describeItem(updated) });
      if (approver) audit(req, 'item.qty_reduced', 'order_item', itemId, { order: o.number, was: item.qty, now: upd.qty }, approver);
    });
    res.json(orderDetail(id));
  }));
  // Remove a draft item, or VOID a sent item (manager approval + VOID ticket + audit).
  api.post('/orders/:id/items/:itemId/void', need('order.edit'), h((req, res) => {
    const id = Number(req.params.id), itemId = Number(req.params.itemId);
    mutateOrder(req, id, (o) => {
      const item = db.get('SELECT * FROM order_items WHERE id=? AND order_id=?', itemId, id);
      if (!item || item.state === 'voided') fail(404, 'Item not found');
      if (item.state !== 'sent') { db.run('DELETE FROM order_items WHERE id=?', itemId); invalidateUnpaidSplit(req, o); event(req, id, 'item_removed', { item: item.name }); return; }
      const approver = approve(req, 'item.void');
      const reason = String(req.body.reason || '').slice(0, 200) || 'No reason given';
      db.update('order_items', itemId, { state: 'voided', void_reason: reason });
      db.run(`UPDATE item_preps SET status='voided', updated_at=? WHERE order_item_id=? AND status!='superseded'`, now(), itemId);
      db.all(`SELECT DISTINCT ticket_id FROM item_preps WHERE order_item_id=?`, itemId).forEach((r) => refreshTicketCompletion(r.ticket_id));
      dispatch(req, o, [item], 'VOID', `Reason: ${reason}`, { lineKind: 'VOID' });
      invalidateUnpaidSplit(req, o);
      event(req, id, 'item_voided', { item: describeItem(item), reason });
      audit(req, 'item.void', 'order_item', itemId, { order: o.number, item: describeItem(item), value_cents: lineTotal(item), reason }, approver);
    });
    res.json(orderDetail(id));
  }));
  // Send: fires every draft item that is not in a held course. Only new items are printed.
  api.post('/orders/:id/send', need('order.send'), h((req, res) => {
    const id = Number(req.params.id);
    const sentCount = mutateOrder(req, id, (o) => {
      const held = J(o.held_courses, []);
      const drafts = db.all(`SELECT * FROM order_items WHERE order_id=? AND state='draft' ORDER BY course, id`, id);
      const toSend = drafts.filter((i) => !held.includes(i.course)), toHold = drafts.filter((i) => held.includes(i.course));
      if (!drafts.length) fail(400, 'Nothing new to send');
      toHold.forEach((i) => db.update('order_items', i.id, { state: 'held' }));
      if (toSend.length) {
        const kind = o.first_sent_at ? 'ADDITION' : 'NEW';
        dispatch(req, o, toSend, kind, null);
        const t = now();
        toSend.forEach((i) => db.update('order_items', i.id, { state: 'sent', sent_at: t }));
        if (!o.first_sent_at) db.update('orders', id, { first_sent_at: t });
        if (o.expo_status === 'served' || o.expo_status === 'ready') db.update('orders', id, { expo_status: null });
        event(req, id, 'sent', { kind, items: toSend.map(describeItem), held: toHold.map(describeItem) });
      } else event(req, id, 'held', { items: toHold.map(describeItem) });
      return toSend.length;
    });
    res.json({ ...orderDetail(id), sent_count: sentCount });
  }));
  // Release (fire) a held course.
  api.post('/orders/:id/release', need('order.send'), h((req, res) => {
    const id = Number(req.params.id), course = Number(req.body.course);
    mutateOrder(req, id, (o) => {
      db.update('orders', id, { held_courses: JSON.stringify(J(o.held_courses, []).filter((c) => c !== course)) });
      const items = db.all(`SELECT * FROM order_items WHERE order_id=? AND state='held' AND course=? ORDER BY id`, id, course);
      if (items.length) {
        const kind = o.first_sent_at ? 'ADDITION' : 'NEW';
        dispatch(req, o, items, kind, `COURSE RELEASED: ${courseName(course).toUpperCase()}`);
        const t = now();
        items.forEach((i) => db.update('order_items', i.id, { state: 'sent', sent_at: t }));
        if (!o.first_sent_at) db.update('orders', id, { first_sent_at: t });
        if (o.expo_status) db.update('orders', id, { expo_status: null });
      }
      event(req, id, 'course_released', { course: courseName(course), items: items.map(describeItem) });
    });
    res.json(orderDetail(id));
  }));
  api.post('/orders/:id/transfer', need('order.transfer'), h((req, res) => {
    const id = Number(req.params.id);
    mutateOrder(req, id, (o) => {
      if (o.type !== 'dine_in') fail(400, 'Only dine-in orders have tables');
      const to = db.get('SELECT * FROM tables WHERE id=? AND active=1', req.body.table_id);
      if (!to) fail(400, 'Target table not found');
      const busy = db.all(`SELECT * FROM orders WHERE status='open' AND type='dine_in' AND id!=?`, id).find((x) => x.table_id === to.id || J(x.joined_table_ids, []).includes(to.id));
      if (busy) fail(409, `Table ${to.number} already has an open order`, { code: 'TABLE_OCCUPIED' });
      const from = db.get('SELECT * FROM tables WHERE id=?', o.table_id);
      db.update('orders', id, { table_id: to.id, joined_table_ids: JSON.stringify(J(o.joined_table_ids, []).filter((t) => t !== to.id)) });
      db.update('tables', to.id, { needs_reset: 0 });
      if (from) db.update('tables', from.id, { needs_reset: 1 });
      event(req, id, 'transferred', { from: from?.number, to: to.number });
      audit(req, 'order.transfer', 'order', id, { order: o.number, from: from?.number, to: to.number });
    });
    res.json(orderDetail(id));
  }));
  api.post('/orders/:id/join', need('order.transfer'), h((req, res) => {
    const id = Number(req.params.id);
    mutateOrder(req, id, (o) => {
      const tb = db.get('SELECT * FROM tables WHERE id=? AND active=1', req.body.table_id);
      if (!tb || tb.id === o.table_id) fail(400, 'Choose another table');
      const busy = db.all(`SELECT * FROM orders WHERE status='open' AND type='dine_in' AND id!=?`, id).find((x) => x.table_id === tb.id || J(x.joined_table_ids, []).includes(tb.id));
      if (busy) fail(409, `Table ${tb.number} has its own open order. Settle or transfer it first.`, { code: 'TABLE_OCCUPIED' });
      const joined = [...new Set([...J(o.joined_table_ids, []), tb.id])];
      db.update('orders', id, { joined_table_ids: JSON.stringify(joined) });
      db.update('tables', tb.id, { needs_reset: 0 });
      event(req, id, 'joined', { table: tb.number });
    });
    res.json(orderDetail(id));
  }));
  api.post('/orders/:id/unjoin', need('order.transfer'), h((req, res) => {
    const id = Number(req.params.id);
    mutateOrder(req, id, (o) => {
      const tid = Number(req.body.table_id);
      db.update('orders', id, { joined_table_ids: JSON.stringify(J(o.joined_table_ids, []).filter((t) => t !== tid)) });
      db.update('tables', tid, { needs_reset: 1 });
      event(req, id, 'unjoined', { table: db.get('SELECT number FROM tables WHERE id=?', tid)?.number });
    });
    res.json(orderDetail(id));
  }));
  api.post('/orders/:id/cancel', need('order.edit', 'floor.seat'), h((req, res) => {
    const id = Number(req.params.id);
    mutateOrder(req, id, (o) => {
      if (db.get(`SELECT 1 FROM order_items WHERE order_id=? AND state IN ('sent')`, id)) fail(409, 'Items have been sent – void them first (manager approval)');
      if (db.get(`SELECT 1 FROM payments WHERE order_id=?`, id)) fail(409, 'Order has payments');
      db.update('orders', id, { status: 'cancelled', closed_at: now() });
      event(req, id, 'cancelled', {});
    });
    res.json(orderDetail(id));
  }));
  api.post('/orders/:id/discount', need('order.edit'), h((req, res) => {
    const id = Number(req.params.id);
    mutateOrder(req, id, (o) => {
      if (db.get(`SELECT 1 FROM payments WHERE order_id=?`, id)) fail(409, 'Discounts must be applied before payment');
      const approver = approve(req, 'order.discount');
      const sub = totals(o).subtotal;
      let cents = req.body.percent != null ? Math.round(sub * Math.min(100, Math.max(0, Number(req.body.percent))) / 100) : Math.max(0, Math.round(Number(req.body.amount_cents) || 0));
      cents = Math.min(cents, sub);
      db.update('orders', id, { discount_cents: cents, discount_note: String(req.body.note || '').slice(0, 120) });
      invalidateUnpaidSplit(req, o);
      event(req, id, 'discount', { cents, note: req.body.note });
      audit(req, 'order.discount', 'order', id, { order: o.number, cents, percent: req.body.percent, note: req.body.note }, approver);
    });
    res.json(orderDetail(id));
  }));

  // ---- splitting -------------------------------------------------------------
  function allocate(total, weights) { // largest-remainder allocation, sums exactly to total
    const W = weights.reduce((a, b) => a + b, 0) || weights.length;
    const raw = weights.map((w) => (W ? (total * (w || (W === weights.length ? 1 : 0))) / W : 0));
    const out = raw.map(Math.floor); let rem = total - out.reduce((a, b) => a + b, 0);
    raw.map((r, i) => [r - Math.floor(r), i]).sort((a, b) => b[0] - a[0]).forEach(([, i]) => { if (rem > 0) { out[i]++; rem--; } });
    return out;
  }
  api.post('/orders/:id/split', need('order.edit', 'payment.take'), h((req, res) => {
    const id = Number(req.params.id);
    mutateOrder(req, id, (o) => {
      if (db.get(`SELECT 1 FROM payments WHERE order_id=? AND status IN ('approved','pending','refund')`, id)) fail(409, 'Payments already taken – the split can no longer be changed');
      db.run('DELETE FROM checks WHERE order_id=?', id);
      const mode = req.body.mode;
      if (mode === 'none') { event(req, id, 'split_cleared', {}); return; }
      const t = totals(o), items = activeItems(id);
      let checks = [];
      if (mode === 'seat') {
        const seats = [...new Set(items.filter((i) => i.seat > 0).map((i) => i.seat))].sort((a, b) => a - b);
        if (!seats.length) fail(400, 'No items are assigned to seats');
        const shared = items.filter((i) => !(i.seat > 0));
        const sharedTotal = shared.reduce((a, i) => a + lineTotal(i), 0);
        const sharedParts = allocate(sharedTotal, seats.map(() => 1));
        const weights = seats.map((s, k) => items.filter((i) => i.seat === s).reduce((a, i) => a + lineTotal(i), 0) + sharedParts[k]);
        const amounts = allocate(t.total, weights);
        checks = seats.map((s, k) => ({ label: `Seat ${s}`, amount: amounts[k], items: [...items.filter((i) => i.seat === s).map((i) => ({ qty: i.qty, name: i.name, total: lineTotal(i) })), ...shared.map((i) => ({ qty: i.qty, name: `${i.name} (shared 1/${seats.length})`, total: Math.round(lineTotal(i) / seats.length) }))] }));
      } else if (mode === 'item') {
        const n = Math.max(2, Math.min(20, Number(req.body.count) || 2)), asg = req.body.assignments || {};
        const groups = Array.from({ length: n }, () => []);
        for (const i of items) { const k = Number(asg[i.id]); if (!(k >= 0 && k < n)) fail(400, `Assign every item ("${i.name}") to a bill`); groups[k].push(i); }
        const amounts = allocate(t.total, groups.map((g) => g.reduce((a, i) => a + lineTotal(i), 0)));
        checks = groups.map((g, k) => ({ label: `Bill ${k + 1}`, amount: amounts[k], items: g.map((i) => ({ qty: i.qty, name: i.name, total: lineTotal(i) })) }));
      } else if (mode === 'equal') {
        const n = Math.max(2, Math.min(30, Number(req.body.count) || 2));
        checks = allocate(t.total, Array(n).fill(1)).map((a, k) => ({ label: `Share ${k + 1} of ${n}`, amount: a, items: [] }));
      } else if (mode === 'custom') {
        const amounts = (req.body.amounts || []).map((a) => Math.round(Number(a))).filter((a) => a > 0);
        const sum = amounts.reduce((a, b) => a + b, 0);
        if (!amounts.length || sum > t.total) fail(400, `Custom amounts must be positive and total no more than ${R.money(t.total)}`);
        if (sum < t.total) amounts.push(t.total - sum);
        checks = amounts.map((a, k) => ({ label: `Part ${k + 1}`, amount: a, items: [] }));
      } else fail(400, 'Unknown split mode');
      checks.forEach((c) => db.insert('checks', { order_id: id, label: c.label, amount_cents: c.amount, items: JSON.stringify(c.items), mode }));
      event(req, id, 'split', { mode, checks: checks.map((c) => `${c.label} ${R.money(c.amount)}`) });
    });
    res.json(orderDetail(id));
  }));

  // ---- bills, payments, receipts ---------------------------------------------------
  api.post('/orders/:id/bill', need('bill.print'), h((req, res) => {
    const id = Number(req.params.id), o = db.get('SELECT * FROM orders WHERE id=?', id);
    if (!o) fail(404, 'Order not found');
    const printer = receiptPrinter(req.device, o);
    if (!printer) fail(400, 'This screen has no printer assigned');
    const checks = checksWithPaid(id);
    const check = req.body.check_id ? checks.find((c) => c.id === Number(req.body.check_id)) : null;
    const key = idem(req);
    const prior = db.get(`SELECT COUNT(*) c FROM print_jobs WHERE doc_type='bill' AND ref_id=? AND title=?`, id, `Bill #${o.number}${check ? ' ' + check.label : ''}`).c;
    const job = print.enqueue({ idemKey: `bill:${id}:${key}`, printerId: printer.id, docType: 'bill', refType: 'order', refId: id, title: `Bill #${o.number}${check ? ' ' + check.label : ''}`,
      content: R.bill({ width: printer.paper_width, order: o, ref: orderRef(o), lines: billLines(id), totals: totals(o), check: check && { ...check, paid: check.paid }, settings: venueSettings(), tz: tz(), reprint: prior ? 'Bill copy' : false }), deviceId: req.device.id, staffId: req.staff.id });
    if (o.status === 'open' && !o.bill_requested) db.tx(() => { db.run('UPDATE orders SET bill_requested=1, version=version+1 WHERE id=?', id); event(req, id, 'bill_printed', { printer: printer.name }); });
    notify(['orders', 'floor', 'print']);
    res.json({ job, order: orderDetail(id) });
  }));

  function closeIfSettled(req, orderId) {
    const o = db.get('SELECT * FROM orders WHERE id=?', orderId);
    const t = totals(o);
    if (o.status === 'open' && t.total > 0 && t.balance <= 0 && t.pending === 0) {
      db.update('orders', orderId, { status: 'paid', closed_at: now() });
      db.run('UPDATE orders SET version=version+1 WHERE id=?', orderId);
      if (o.type === 'dine_in') for (const tid of [o.table_id, ...J(o.joined_table_ids, [])]) if (tid) db.update('tables', tid, { needs_reset: 1 });
      event(req, orderId, 'closed', { total: t.total });
      const r = db.get(`SELECT id FROM reservations WHERE order_id=?`, orderId);
      if (r) db.update('reservations', r.id, { status: 'completed' });
    }
  }
  api.post('/orders/:id/payments', need('payment.take'), h(async (req, res) => {
    const id = Number(req.params.id);
    if (!PAYMENT_DEVICE_ROLES.includes(req.device.role) && !(req.device.role === 'server_pos' && S('servers_can_take_payment', false))) fail(403, 'This screen is not set up to take payments');
    const method = req.body.method;
    if (!['cash', 'card'].includes(method)) fail(400, 'Payment method must be cash or card');
    const key = idem(req);
    // Phase 1 (atomic): validate against the live balance and reserve the amount.
    const reserved = db.tx(() => {
      const existing = db.get('SELECT * FROM payments WHERE idempotency_key=?', key);
      if (existing) return { existing };
      const o = db.get('SELECT * FROM orders WHERE id=?', id);
      if (!o) fail(404, 'Order not found');
      if (o.status !== 'open') fail(409, `Order is already ${o.status}`, { code: 'ALREADY_SETTLED' });
      const t = totals(o);
      let target = t.balance, check = null;
      if (req.body.check_id) {
        check = checksWithPaid(id).find((c) => c.id === Number(req.body.check_id));
        if (!check) fail(400, 'Bill not found');
        target = Math.min(check.balance, t.balance);
      }
      if (target <= 0) fail(409, check ? `${check.label} is already settled` : 'Nothing left to pay', { code: 'ALREADY_SETTLED' });
      const p = { order_id: id, check_id: check?.id, method, idempotency_key: key, staff_id: req.staff.id, device_id: req.device.id, business_date: businessDate(), created_at: now() };
      if (method === 'card') {
        const amount = req.body.amount_cents != null ? Math.round(Number(req.body.amount_cents)) : target;
        if (!(amount > 0)) fail(400, 'Enter an amount');
        if (amount > target) fail(409, `Amount exceeds the outstanding balance of ${R.money(target)}`, { code: 'OVERPAY' });
        Object.assign(p, { amount_cents: amount, status: 'pending', provider: payments.name });
      } else {
        const apply = req.body.amount_cents != null ? Math.min(Math.round(Number(req.body.amount_cents)), target) : target;
        if (!(apply > 0)) fail(400, 'Enter an amount');
        const tendered = req.body.tendered_cents != null ? Math.round(Number(req.body.tendered_cents)) : apply;
        let due = apply, rounding = 0;
        if (S('cash_rounding', true) && apply === t.balance) { due = Math.round(apply / 5) * 5; rounding = due - apply; }
        if (tendered < due) fail(400, `Tendered ${R.money(tendered)} is less than ${R.money(due)} due`);
        Object.assign(p, { amount_cents: apply, rounding_cents: rounding, tendered_cents: tendered, change_cents: tendered - due, status: 'approved' });
      }
      const pid = db.insert('payments', p);
      event(req, id, 'payment', { method, amount: p.amount_cents, check: check?.label, status: p.status });
      return { pid, p };
    });
    if (reserved.existing) return res.json({ payment: reserved.existing, order: orderDetail(id), duplicate: true });
    let payment = db.get('SELECT * FROM payments WHERE id=?', reserved.pid);
    // Phase 2: card authorisation through the payment adapter (mock in demo mode). Never sees raw card data.
    if (payment.status === 'pending') {
      let result;
      try { result = await payments.charge({ amount_cents: payment.amount_cents, currency: 'AUD', idempotency_key: key, reference: `order-${id}` }); }
      catch (e) { result = { approved: false, message: e.message }; }
      db.tx(() => {
        db.update('payments', payment.id, result.approved ? { status: 'approved', provider_ref: result.ref, card_last4: result.last4 } : { status: 'declined', provider_ref: result.ref });
        event(req, id, result.approved ? 'card_approved' : 'card_declined', { amount: payment.amount_cents, message: result.message });
      });
      payment = db.get('SELECT * FROM payments WHERE id=?', payment.id);
    }
    db.tx(() => closeIfSettled(req, id));
    notify(['orders', 'floor', 'shift']);
    if (payment.status === 'declined') return res.status(402).json({ error: 'Card declined', payment, order: orderDetail(id) });
    res.json({ payment, order: orderDetail(id) });
  }));
  api.post('/payments/:id/refund', need('payment.take'), h(async (req, res) => {
    const pay = db.get('SELECT * FROM payments WHERE id=?', Number(req.params.id));
    if (!pay || pay.status !== 'approved') fail(404, 'Payment not found or not refundable');
    const approver = approve(req, 'payment.refund');
    const key = idem(req);
    const dup = db.get('SELECT * FROM payments WHERE idempotency_key=?', key);
    if (dup) return res.json({ refund: dup, order: orderDetail(pay.order_id), duplicate: true });
    const already = -db.get(`SELECT COALESCE(SUM(amount_cents),0) s FROM payments WHERE refund_of=?`, pay.id).s;
    const amount = req.body.amount_cents != null ? Math.round(Number(req.body.amount_cents)) : pay.amount_cents - already;
    if (!(amount > 0) || amount > pay.amount_cents - already) fail(400, `Refund must be between $0.01 and ${R.money(pay.amount_cents - already)}`);
    let ref = null;
    if (pay.method === 'card') { const r = await payments.refund({ amount_cents: amount, original_ref: pay.provider_ref, idempotency_key: key }); if (!r.approved) fail(402, 'Refund declined by provider'); ref = r.ref; }
    const rid = db.tx(() => {
      const rid = db.insert('payments', { order_id: pay.order_id, check_id: pay.check_id, method: pay.method, amount_cents: -amount, status: 'refund', provider: pay.provider, provider_ref: ref, refund_of: pay.id, idempotency_key: key, staff_id: req.staff.id, approver_id: approver, device_id: req.device.id, business_date: businessDate(), created_at: now() });
      event(req, pay.order_id, 'refund', { amount, method: pay.method, reason: req.body.reason });
      audit(req, 'payment.refund', 'payment', pay.id, { amount, method: pay.method, reason: req.body.reason }, approver);
      return rid;
    });
    notify(['orders', 'shift']);
    res.json({ refund: db.get('SELECT * FROM payments WHERE id=?', rid), order: orderDetail(pay.order_id) });
  }));
  api.post('/orders/:id/receipt', need('payment.take', 'bill.print'), h((req, res) => {
    const id = Number(req.params.id), o = db.get('SELECT * FROM orders WHERE id=?', id);
    if (!o) fail(404, 'Order not found');
    const printer = receiptPrinter(req.device, o);
    if (!printer) fail(400, 'This screen has no printer assigned');
    const checks = checksWithPaid(id);
    const check = req.body.check_id ? checks.find((c) => c.id === Number(req.body.check_id)) : null;
    const pays = db.all(`SELECT * FROM payments WHERE order_id=? AND status IN ('approved','refund') ${check ? 'AND check_id=' + check.id : ''} ORDER BY id`, id);
    if (!pays.length) fail(400, 'No payments to print a receipt for');
    const title = `Receipt #${o.number}${check ? ' ' + check.label : ''}`;
    const prior = db.get(`SELECT COUNT(*) c FROM print_jobs WHERE doc_type='receipt' AND ref_id=? AND title=?`, id, title).c;
    const job = print.enqueue({ idemKey: `receipt:${id}:${idem(req)}`, printerId: printer.id, docType: 'receipt', refType: 'order', refId: id, title, isReprint: prior ? 1 : 0,
      content: R.receipt({ width: printer.paper_width, order: o, ref: orderRef(o), lines: billLines(id), totals: totals(o), payment: pays[pays.length - 1], payments: pays, check: check && { ...check, lines: check.items }, settings: venueSettings(), tz: tz(), reprint: !!prior }), deviceId: req.device.id, staffId: req.staff.id });
    if (prior) audit(req, 'print.receipt_copy', 'order', id, { title });
    notify(['print']);
    res.json({ job, printer: printer.name });
  }));
  api.get('/shift', need('shift.view'), (req, res) => {
    const d = String(req.query.date || businessDate());
    const pays = db.all(`SELECT method, status, SUM(amount_cents) amt, SUM(rounding_cents) rnd, COUNT(*) n FROM payments WHERE business_date=? AND status IN ('approved','refund') GROUP BY method, status`, d);
    const closed = db.all(`SELECT * FROM orders WHERE business_date=? AND status='paid'`, d);
    const open = db.all(`SELECT * FROM orders WHERE status='open'`);
    const sum = (m, s) => pays.filter((p) => p.method === m && p.status === s).reduce((a, p) => a + p.amt, 0);
    res.json({
      business_date: d, orders_closed: closed.length, covers: closed.reduce((a, o) => a + (o.guest_count || 0), 0), sales: closed.reduce((a, o) => a + totals(o).total, 0),
      cash: sum('cash', 'approved') + sum('cash', 'refund'), cash_rounding: pays.filter((p) => p.method === 'cash').reduce((a, p) => a + (p.rnd || 0), 0), card: sum('card', 'approved') + sum('card', 'refund'),
      refunds: sum('cash', 'refund') + sum('card', 'refund'), open_orders: open.length, outstanding: open.reduce((a, o) => a + totals(o).balance, 0),
    });
  });

  // ---- kitchen displays & expo -------------------------------------------------
  function ticketView(t) {
    const o = db.get('SELECT * FROM orders WHERE id=?', t.order_id);
    const job = db.get(`SELECT id, status, error, printer_id FROM print_jobs WHERE idem_key=?`, `ticket:${t.id}`);
    return {
      ...t, order: { id: o.id, number: o.number, type: o.type, ref: orderRef(o), guest_count: o.guest_count, status: o.status, moved_from: movedFrom(o.id), customer_name: o.customer_name },
      table_changed: t.header_snapshot !== orderRef(o),
      preps: db.all('SELECT * FROM item_preps WHERE ticket_id=? ORDER BY id', t.id).map((p) => ({ ...p, detail: J(p.detail, {}) })),
      print_job: job || null,
    };
  }
  api.get('/kds/:stationId', need('kds.view'), (req, res) => {
    const sid = Number(req.params.stationId);
    const active = db.all('SELECT * FROM tickets WHERE station_id=? AND completed_at IS NULL ORDER BY created_at, id', sid);
    const recent = db.all(`SELECT * FROM tickets WHERE station_id=? AND completed_at IS NOT NULL AND completed_at > ? ORDER BY completed_at DESC LIMIT 12`, sid, new Date(Date.now() - 2 * 3600e3).toISOString());
    res.json({ station: db.get('SELECT * FROM stations WHERE id=?', sid), active: active.map(ticketView), recent: recent.map(ticketView) });
  });
  function stationGuard(req, prep) {
    if (req.device.role === 'kds' && !can(req, '*') && req.device.station_id && prep.station_id !== req.device.station_id) fail(403, 'This display can only update its own station');
  }
  api.post('/preps/:id/status', need('kds.update'), h((req, res) => {
    const status = req.body.status;
    if (!['queued', 'preparing', 'ready'].includes(status)) fail(400, 'Bad status');
    db.tx(() => {
      const p = db.get('SELECT * FROM item_preps WHERE id=?', Number(req.params.id));
      if (!p) fail(404, 'Not found');
      stationGuard(req, p);
      if (['voided', 'superseded'].includes(p.status)) fail(409, 'This line was changed – see the newer ticket');
      db.update('item_preps', p.id, { status, updated_at: now(), ready_at: status === 'ready' ? now() : null });
      refreshTicketCompletion(p.ticket_id);
    });
    notify(['kds', 'orders', 'floor']); res.json({ ok: true });
  }));
  api.post('/tickets/:id/bump', need('kds.update'), h((req, res) => {
    db.tx(() => {
      const t = db.get('SELECT * FROM tickets WHERE id=?', Number(req.params.id));
      if (!t) fail(404, 'Not found');
      stationGuard(req, t);
      db.run(`UPDATE item_preps SET status='ready', ready_at=?, updated_at=? WHERE ticket_id=? AND status IN ('queued','preparing')`, now(), now(), t.id);
      refreshTicketCompletion(t.id);
    });
    notify(['kds', 'orders', 'floor']); res.json({ ok: true });
  }));
  api.post('/tickets/:id/recall', need('kds.update'), h((req, res) => {
    db.tx(() => {
      const t = db.get('SELECT * FROM tickets WHERE id=?', Number(req.params.id));
      if (!t) fail(404, 'Not found');
      stationGuard(req, t);
      db.run(`UPDATE item_preps SET status='preparing', ready_at=NULL, updated_at=? WHERE ticket_id=? AND status='ready' AND line_kind!='VOID'`, now(), t.id);
      db.run(`UPDATE item_preps SET status='queued', updated_at=? WHERE ticket_id=? AND status='ready' AND line_kind='VOID'`, now(), t.id);
      db.update('tickets', t.id, { completed_at: null, recalled_at: now() });
      const o = db.get('SELECT * FROM orders WHERE id=?', t.order_id);
      if (o.expo_status === 'ready') db.update('orders', o.id, { expo_status: null });
      event(req, t.order_id, 'ticket_recalled', { station: db.get('SELECT name FROM stations WHERE id=?', t.station_id).name });
    });
    notify(['kds', 'orders', 'floor']); res.json({ ok: true });
  }));
  api.get('/expo', need('kds.view'), (req, res) => {
    const orders = db.all(`SELECT * FROM orders WHERE first_sent_at IS NOT NULL AND (status='open' OR (closed_at > ? AND expo_status IS NULL AND type!='dine_in')) ORDER BY first_sent_at`, new Date(Date.now() - 3 * 3600e3).toISOString());
    const stations = db.all('SELECT * FROM stations ORDER BY is_expo, sort');
    res.json(orders.map((o) => {
      const preps = db.all(`SELECT p.*, i.seat, i.allergy, i.name item_name FROM item_preps p JOIN order_items i ON i.id=p.order_item_id WHERE i.order_id=? AND p.status NOT IN ('superseded','voided') AND p.line_kind!='VOID' ORDER BY p.id`, o.id);
      const progress = stations.map((s) => { const ps = preps.filter((p) => p.station_id === s.id); return { station_id: s.id, name: s.is_expo ? 'Counter (expo)' : s.name, color: s.color, total: ps.length, ready: ps.filter((p) => p.status === 'ready').length, preparing: ps.filter((p) => p.status === 'preparing').length }; }).filter((p) => p.total);
      return { id: o.id, number: o.number, type: o.type, ref: orderRef(o), moved_from: movedFrom(o.id), guest_count: o.guest_count, customer_name: o.customer_name, pickup_time: o.pickup_time, first_sent_at: o.first_sent_at, expo_status: o.expo_status, status: o.status, version: o.version,
        progress, all_ready: preps.length > 0 && preps.every((p) => p.status === 'ready'), lines: preps.map((p) => { const st = stations.find((s) => s.id === p.station_id); return { id: p.id, label: p.label, qty: p.qty, status: p.status, station: st?.is_expo ? 'Counter (pick at expo)' : st?.name, at_expo: !!st?.is_expo, seat: p.seat, allergy: p.allergy }; }) };
    }).filter((o) => !['served', 'packed'].includes(o.expo_status)));
  });
  api.post('/orders/:id/expo', need('expo.update'), h((req, res) => {
    const id = Number(req.params.id), status = req.body.status || null;
    if (![null, 'ready', 'served', 'packed'].includes(status)) fail(400, 'Bad status');
    db.tx(() => {
      const o = db.get('SELECT * FROM orders WHERE id=?', id);
      if (!o) fail(404, 'Order not found');
      db.run('UPDATE orders SET expo_status=?, version=version+1 WHERE id=?', status, id);
      event(req, id, 'expo', { status });
    });
    notify(['orders', 'floor', 'kds']); res.json(orderDetail(id));
  }));
  api.post('/orders/:id/packing-slip', need('print.packing', 'order.edit'), h((req, res) => {
    const id = Number(req.params.id), o = db.get('SELECT * FROM orders WHERE id=?', id);
    const expo = expoStation(); const printer = expo?.printer_id && db.get('SELECT * FROM printers WHERE id=?', expo.printer_id);
    if (!o || !printer) fail(400, 'No expo printer configured');
    const prior = db.get(`SELECT COUNT(*) c FROM print_jobs WHERE doc_type='packing' AND ref_id=?`, id).c;
    const job = print.enqueue({ idemKey: `packing-manual:${id}:${idem(req)}`, printerId: printer.id, docType: 'packing', refType: 'order', refId: id, title: `Packing #${o.number}`, isReprint: prior ? 1 : 0,
      content: R.packing({ width: printer.paper_width, order: o, ref: orderRef(o), items: activeItems(id).filter((i) => i.state === 'sent'), tz: tz(), reprint: !!prior }), deviceId: req.device.id, staffId: req.staff.id });
    if (prior) audit(req, 'print.reprint', 'order', id, { doc: 'packing' });
    notify(['print']); res.json({ job });
  }));

  // ---- host: reservations, waitlist ----------------------------------------------
  api.get('/reservations', need('host.view', 'floor.details'), (req, res) => {
    const d = String(req.query.date || businessDate());
    const rows = db.all(`SELECT r.*, t.number table_number FROM reservations r LEFT JOIN tables t ON t.id=r.table_id ORDER BY r.at`)
      .filter((r) => new Date(r.at).toLocaleDateString('en-CA', { timeZone: tz() }) === d || (req.query.upcoming && new Date(r.at) > new Date()));
    res.json(rows);
  });
  const resvFields = (b) => { const o = {}; for (const k of ['name', 'phone', 'party_size', 'at', 'duration_min', 'table_id', 'status', 'notes']) if (k in b) o[k] = b[k] === '' ? null : b[k]; return o; };
  api.post('/reservations', need('host.manage', 'floor.edit'), h((req, res) => {
    const b = resvFields(req.body);
    if (!b.name || !(b.party_size > 0) || !b.at || isNaN(new Date(b.at))) fail(400, 'Name, party size and time are required');
    const id = db.insert('reservations', { ...b, at: new Date(b.at).toISOString(), status: 'booked', created_at: now() });
    notify(['host', 'floor']); res.json(db.get('SELECT * FROM reservations WHERE id=?', id));
  }));
  api.patch('/reservations/:id', need('host.manage', 'floor.edit'), h((req, res) => {
    const b = resvFields(req.body); if (b.at) b.at = new Date(b.at).toISOString();
    db.update('reservations', Number(req.params.id), b);
    notify(['host', 'floor']); res.json(db.get('SELECT * FROM reservations WHERE id=?', Number(req.params.id)));
  }));
  api.post('/reservations/:id/seat', need('host.manage', 'floor.seat'), h((req, res) => {
    const r = db.get('SELECT * FROM reservations WHERE id=?', Number(req.params.id));
    if (!r || r.status !== 'booked') fail(400, 'Reservation is not waiting to be seated');
    const id = createOrder(req, { type: 'dine_in', table_id: req.body.table_id || r.table_id, guest_count: r.party_size });
    db.update('reservations', r.id, { status: 'seated', order_id: id, table_id: req.body.table_id || r.table_id });
    notify(['host', 'floor', 'orders']); res.json(orderDetail(id));
  }));
  api.get('/waitlist', need('host.view', 'floor.details'), (req, res) => res.json(db.all(`SELECT * FROM waitlist WHERE status='waiting' OR (seated_at > ?) ORDER BY created_at`, new Date(Date.now() - 3 * 3600e3).toISOString())));
  api.post('/waitlist', need('host.manage'), h((req, res) => {
    const { name, phone, party_size, quoted_min, notes } = req.body;
    if (!name || !(party_size > 0)) fail(400, 'Name and party size required');
    const id = db.insert('waitlist', { name, phone, party_size, quoted_min, notes, created_at: now() });
    notify(['host']); res.json(db.get('SELECT * FROM waitlist WHERE id=?', id));
  }));
  api.patch('/waitlist/:id', need('host.manage'), h((req, res) => {
    const o = {}; for (const k of ['name', 'phone', 'party_size', 'quoted_min', 'notes', 'status']) if (k in req.body) o[k] = req.body[k];
    db.update('waitlist', Number(req.params.id), o); notify(['host']); res.json({ ok: true });
  }));
  api.post('/waitlist/:id/seat', need('host.manage', 'floor.seat'), h((req, res) => {
    const w = db.get('SELECT * FROM waitlist WHERE id=?', Number(req.params.id));
    if (!w || w.status !== 'waiting') fail(400, 'Not on the waitlist');
    const id = createOrder(req, { type: 'dine_in', table_id: req.body.table_id, guest_count: w.party_size });
    db.update('waitlist', w.id, { status: 'seated', seated_at: now() });
    notify(['host', 'floor', 'orders']); res.json(orderDetail(id));
  }));
  api.post('/:kind(reservations|waitlist)/:id/print', need('print.slip', 'host.manage'), h((req, res) => {
    const kind = req.params.kind === 'reservations' ? 'reservation' : 'waitlist';
    const data = kind === 'reservation' ? db.get('SELECT r.*, t.number table_number FROM reservations r LEFT JOIN tables t ON t.id=r.table_id WHERE r.id=?', Number(req.params.id)) : db.get('SELECT * FROM waitlist WHERE id=?', Number(req.params.id));
    if (!data) fail(404, 'Not found');
    const printer = req.device.printer_id && db.get('SELECT * FROM printers WHERE id=?', req.device.printer_id);
    if (!printer) fail(400, 'This screen has no printer assigned');
    const job = print.enqueue({ idemKey: `slip:${kind}:${data.id}:${idem(req)}`, printerId: printer.id, docType: 'slip', refType: kind, refId: data.id, title: `${kind} slip: ${data.name}`, content: R.slip({ width: printer.paper_width, kind, data, tz: tz(), venue: S('venue', {}).name }), deviceId: req.device.id, staffId: req.staff.id });
    notify(['print']); res.json({ job });
  }));

  // ---- print queue -------------------------------------------------------------------
  api.get('/print-jobs', need('print.view'), (req, res) => {
    const where = [], p = [];
    if (req.query.status) { where.push('j.status=?'); p.push(req.query.status); }
    if (req.query.printer_id) { where.push('j.printer_id=?'); p.push(Number(req.query.printer_id)); }
    const rows = db.all(`SELECT j.id, j.idem_key, j.printer_id, pr.name printer, j.original_printer_id, j.doc_type, j.ref_type, j.ref_id, j.title, j.status, j.attempts, j.error, j.is_reprint, j.created_at, j.updated_at
      FROM print_jobs j JOIN printers pr ON pr.id=j.printer_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY j.id DESC LIMIT ?`, ...p, Math.min(500, Number(req.query.limit) || 150));
    res.json(rows);
  });
  api.get('/print-jobs/:id', need('print.view'), (req, res) => res.json(db.get('SELECT * FROM print_jobs WHERE id=?', Number(req.params.id)) || {}));
  api.post('/print-jobs/:id/retry', need('print.retry'), h((req, res) => {
    const job = print.retry(Number(req.params.id));
    audit(req, 'print.retry', 'print_job', job.id, { title: job.title });
    notify(['print']); res.json(job);
  }));
  api.post('/print-jobs/:id/reroute', need('print.retry'), h((req, res) => {
    const to = db.get('SELECT * FROM printers WHERE id=?', Number(req.body.printer_id));
    if (!to) fail(400, 'Choose a printer');
    const job = print.reroute(Number(req.params.id), to.id);
    audit(req, 'print.reroute', 'print_job', job.id, { title: job.title, to: to.name });
    notify(['print']); res.json(job);
  }));
  function reprintJob(req, orig) {
    const content = `      *** MANUAL REPRINT ***\n   by ${req.staff.name} at ${new Date().toLocaleTimeString('en-AU', { timeZone: tz() })}\n` + orig.content;
    const job = print.enqueue({ idemKey: `reprint:${orig.id}:${idem(req)}`, printerId: Number(req.body.printer_id) || orig.printer_id, docType: orig.doc_type, refType: orig.ref_type, refId: orig.ref_id, title: `REPRINT ${orig.title}`, content, isReprint: 1, deviceId: req.device.id, staffId: req.staff.id });
    audit(req, 'print.reprint', 'print_job', orig.id, { title: orig.title, new_job: job.id });
    notify(['print']);
    return job;
  }
  api.post('/print-jobs/:id/reprint', need('print.reprint'), h((req, res) => {
    const orig = db.get('SELECT * FROM print_jobs WHERE id=?', Number(req.params.id));
    if (!orig) fail(404, 'Job not found');
    res.json(reprintJob(req, orig));
  }));
  api.post('/tickets/:id/reprint', need('print.reprint'), h((req, res) => {
    const orig = db.get('SELECT * FROM print_jobs WHERE idem_key=?', `ticket:${Number(req.params.id)}`);
    if (!orig) fail(404, 'No print job for this ticket (station has no printer)');
    res.json(reprintJob(req, orig));
  }));
  function testPrint(req, printer, device) {
    const job = print.enqueue({ idemKey: `test:${printer.id}:${idem(req)}`, printerId: printer.id, docType: 'test', refType: 'printer', refId: printer.id, title: `Test print ${printer.name}`, content: R.testPage({ width: printer.paper_width, printer, device, tz: tz() }), deviceId: req.device.id, staffId: req.staff.id });
    notify(['print']); return job;
  }
  api.post('/printers/:id/test', need('*', 'print.retry'), h((req, res) => {
    const p = db.get('SELECT * FROM printers WHERE id=?', Number(req.params.id)); if (!p) fail(404, 'Printer not found');
    res.json(testPrint(req, p));
  }));
  api.post('/devices/:id/test-print', need('*'), h((req, res) => {
    const d = db.get('SELECT * FROM devices WHERE id=?', Number(req.params.id));
    const p = d?.printer_id && db.get('SELECT * FROM printers WHERE id=?', d.printer_id);
    if (!p) fail(400, 'This screen has no printer assigned');
    res.json(testPrint(req, p, d));
  }));
  api.post('/my-printer/test', h((req, res) => {
    const p = req.device.printer_id && db.get('SELECT * FROM printers WHERE id=?', req.device.printer_id);
    if (!p) fail(400, 'This screen has no printer assigned');
    res.json(testPrint(req, p, req.device));
  }));
  // Simulate unplugging / reconnecting a printer (demo + support tool).
  api.post('/printers/:id/online', need('*'), h((req, res) => {
    const id = Number(req.params.id);
    db.update('printers', id, { online: req.body.online ? 1 : 0, last_error: req.body.online ? null : 'Marked offline' });
    audit(req, req.body.online ? 'printer.online' : 'printer.offline', 'printer', id, {});
    notify(['print', 'config']); res.json(db.get('SELECT * FROM printers WHERE id=?', id));
  }));

  // ---- manager: configuration CRUD ---------------------------------------------------
  const ENTITIES = {
    areas: ['name', 'sort'],
    tables: ['area_id', 'number', 'shape', 'x', 'y', 'w', 'h', 'seats', 'active'],
    printers: ['name', 'model', 'driver', 'address', 'port', 'paper_width', 'doc_types', 'fallback_printer_id', 'auto_fallback', 'supports_confirmation'],
    stations: ['name', 'code', 'printer_id', 'is_expo', 'color', 'sort', 'active'],
    categories: ['name', 'sort', 'default_course'],
    menu_items: ['category_id', 'name', 'short_name', 'code', 'description', 'price_cents', 'course', 'is_combo', 'has_spice', 'sold_out', 'active', 'sort'],
    modifier_groups: ['name', 'min_select', 'max_select'],
    staff: ['name', 'role', 'active'],
    devices: ['name', 'code', 'role', 'station_id', 'printer_id', 'active'],
  };
  const SOFT_DELETE = ['tables', 'menu_items', 'staff', 'devices', 'stations'];
  function saveRelations(entity, id, b) {
    if (entity === 'menu_items') {
      if (b.station_ids) { db.run('DELETE FROM item_stations WHERE item_id=?', id); b.station_ids.forEach((s) => db.insert('item_stations', { item_id: id, station_id: Number(s) })); }
      if (b.modifier_group_ids) { db.run('DELETE FROM item_modifier_groups WHERE item_id=?', id); b.modifier_group_ids.forEach((g) => db.insert('item_modifier_groups', { item_id: id, group_id: Number(g) })); }
      if (b.components) { db.run('DELETE FROM combo_components WHERE combo_item_id=?', id); b.components.filter((c) => c.name).forEach((c) => db.insert('combo_components', { combo_item_id: id, name: c.name, station_id: Number(c.station_id) || null, qty: Number(c.qty) || 1 })); }
    }
    if (entity === 'modifier_groups' && b.modifiers) {
      const keep = b.modifiers.filter((m) => m.id).map((m) => Number(m.id));
      db.all('SELECT id FROM modifiers WHERE group_id=?', id).filter((m) => !keep.includes(m.id)).forEach((m) => db.run('DELETE FROM modifiers WHERE id=?', m.id));
      b.modifiers.filter((m) => m.name).forEach((m) => (m.id ? db.update('modifiers', Number(m.id), { name: m.name, price_cents: Math.round(Number(m.price_cents) || 0) }) : db.insert('modifiers', { group_id: id, name: m.name, price_cents: Math.round(Number(m.price_cents) || 0) })));
    }
    if (entity === 'staff' && b.pin) {
      if (!/^\d{4,8}$/.test(String(b.pin))) fail(400, 'PIN must be 4–8 digits');
      const clash = db.all('SELECT * FROM staff WHERE active=1 AND id!=?', id).find((s) => checkPin(b.pin, s.pin_hash));
      if (clash) fail(409, 'That PIN is already used by another staff member');
      db.update('staff', id, { pin_hash: hashPin(b.pin) });
    }
    if (entity === 'devices' && b.area_printers) {
      db.run('DELETE FROM device_area_printers WHERE device_id=?', id);
      b.area_printers.filter((a) => a.printer_id).forEach((a) => db.insert('device_area_printers', { device_id: id, area_id: Number(a.area_id), printer_id: Number(a.printer_id) }));
    }
  }
  const pick = (entity, b) => { const o = {}; for (const k of ENTITIES[entity]) if (k in b) o[k] = b[k] === '' ? null : typeof b[k] === 'object' && b[k] !== null ? JSON.stringify(b[k]) : b[k]; return o; };
  api.post('/admin/:entity', need('*'), h((req, res) => {
    const e = req.params.entity; if (!ENTITIES[e]) fail(404, 'Unknown entity');
    const id = db.tx(() => {
      const row = pick(e, req.body);
      if (e === 'staff') { if (!req.body.pin) fail(400, 'PIN required'); row.pin_hash = 'pending:x'; if (!STAFF_ROLES.includes(row.role)) fail(400, 'Bad role'); }
      if (e === 'devices') { row.code = String(row.code || '').toUpperCase().replace(/[^A-Z0-9-]/g, ''); if (!row.code) fail(400, 'Code required'); if (!DEVICE_ROLES.includes(row.role)) fail(400, 'Bad role'); }
      const id = db.insert(e, row);
      saveRelations(e, id, req.body);
      audit(req, `config.create`, e, id, { name: row.name || row.number });
      return id;
    });
    notify(['config', 'floor']); res.json(db.get(`SELECT * FROM ${e} WHERE id=?`, id));
  }));
  api.patch('/admin/:entity/:id', need('*'), h((req, res) => {
    const e = req.params.entity, id = Number(req.params.id); if (!ENTITIES[e]) fail(404, 'Unknown entity');
    db.tx(() => {
      const before = db.get(`SELECT * FROM ${e} WHERE id=?`, id); if (!before) fail(404, 'Not found');
      const row = pick(e, req.body);
      if (e === 'devices' && row.code) row.code = String(row.code).toUpperCase();
      db.update(e, id, row);
      saveRelations(e, id, req.body);
      if (e === 'menu_items' && 'price_cents' in row && row.price_cents !== before.price_cents) audit(req, 'menu.price_change', e, id, { name: before.name, from: before.price_cents, to: row.price_cents });
      else audit(req, 'config.update', e, id, { fields: Object.keys(row) });
    });
    notify(['config', 'floor']); res.json(db.get(`SELECT * FROM ${e} WHERE id=?`, id));
  }));
  api.delete('/admin/:entity/:id', need('*'), h((req, res) => {
    const e = req.params.entity, id = Number(req.params.id); if (!ENTITIES[e]) fail(404, 'Unknown entity');
    if (SOFT_DELETE.includes(e)) db.update(e, id, { active: 0 });
    else {
      try {
        db.tx(() => {
          if (e === 'modifier_groups') { db.run('DELETE FROM modifiers WHERE group_id=?', id); db.run('DELETE FROM item_modifier_groups WHERE group_id=?', id); }
          if (e === 'areas' && db.get('SELECT 1 FROM tables WHERE area_id=? AND active=1', id)) fail(409, 'Move or remove the tables in this area first');
          if (e === 'printers' && db.get('SELECT 1 FROM print_jobs WHERE printer_id=?', id)) fail(409, 'Printer has print history; rename it instead');
          db.run(`DELETE FROM ${e} WHERE id=?`, id);
        });
      } catch (err) { if (err.http) throw err; fail(409, 'In use – cannot delete'); }
    }
    audit(req, 'config.delete', e, id, {});
    notify(['config', 'floor']); res.json({ ok: true });
  }));
  api.put('/admin/layout', need('*'), h((req, res) => {
    db.tx(() => (req.body.tables || []).forEach((t) => db.update('tables', Number(t.id), { x: Math.round(t.x), y: Math.round(t.y), w: Math.round(t.w), h: Math.round(t.h) })));
    notify(['config', 'floor']); res.json({ ok: true });
  }));
  api.post('/admin/devices/:id/unpair', need('*'), h((req, res) => {
    const id = Number(req.params.id);
    db.update('devices', id, { token: null }); db.run('DELETE FROM sessions WHERE device_id=?', id);
    audit(req, 'device.unpaired', 'device', id, {});
    notify(['config']); res.json({ ok: true });
  }));
  const SETTING_KEYS = ['tagline', 'opening_hours', 'pickup_base_min', 'venue', 'gst_rate', 'prices_include_gst', 'cash_rounding', 'receipt_header', 'receipt_footer', 'expo_print', 'reservation_hold_min', 'servers_can_take_payment', 'course_names', 'spice_levels', 'dietary_options', 'allergy_options', 'timezone'];
  api.put('/admin/settings', need('*'), h((req, res) => {
    const changed = {};
    for (const k of SETTING_KEYS) if (k in req.body) { db.setSetting(k, req.body[k]); changed[k] = req.body[k]; }
    audit(req, 'settings.update', 'settings', null, changed);
    notify(['config']); res.json({ ok: true });
  }));
  api.get('/audit', need('*'), (req, res) => res.json(db.all(`SELECT a.*, s.name staff_name, m.name approver_name, d.name device_name FROM audit a LEFT JOIN staff s ON s.id=a.staff_id LEFT JOIN staff m ON m.id=a.approver_id LEFT JOIN devices d ON d.id=a.device_id ORDER BY a.id DESC LIMIT ?`, Math.min(1000, Number(req.query.limit) || 300)).map((a) => ({ ...a, detail: J(a.detail, {}) }))));

  // Mark an item out of stock ("86") or back in stock. Kitchen, cashier and managers can do this during service.
  api.post('/menu/:id/sold-out', need('*', 'kds.update', 'payment.take'), h((req, res) => {
    const id = Number(req.params.id), mi = db.get('SELECT * FROM menu_items WHERE id=?', id);
    if (!mi) fail(404, 'Item not found');
    db.update('menu_items', id, { sold_out: req.body.sold_out ? 1 : 0 });
    audit(req, req.body.sold_out ? 'menu.sold_out' : 'menu.back_in_stock', 'menu_item', id, { name: mi.name });
    notify(['config']); res.json({ ok: true });
  }));
  // Rough pickup estimate based on how busy the kitchen is right now.
  api.get('/pickup-estimate', (req, res) => {
    const open = db.get(`SELECT COUNT(*) c FROM tickets WHERE completed_at IS NULL`).c;
    const base = S('pickup_base_min', 15);
    res.json({ minutes: base + Math.min(40, open * 2), open_tickets: open });
  });

  // ---- reports --------------------------------------------------------------------------
  api.get('/reports', need('*'), (req, res) => {
    const d = String(req.query.date || businessDate());
    const orders = db.all(`SELECT * FROM orders WHERE business_date=? AND status='paid'`, d);
    const tt = orders.map(totals);
    const sum = (k) => tt.reduce((a, t) => a + t[k], 0);
    const pay = db.all(`SELECT method, status, COUNT(*) n, SUM(amount_cents) amount, SUM(rounding_cents) rounding FROM payments WHERE business_date=? AND status IN ('approved','refund') GROUP BY method, status`, d);
    const popular = db.all(`SELECT i.name, SUM(i.qty) qty, SUM(i.qty * i.unit_price_cents) revenue FROM order_items i JOIN orders o ON o.id=i.order_id WHERE o.business_date=? AND o.status!='cancelled' AND i.state='sent' GROUP BY i.name ORDER BY qty DESC LIMIT 20`, d);
    const tickets = db.all(`SELECT s.name station, t.created_at, t.completed_at FROM tickets t JOIN stations s ON s.id=t.station_id JOIN orders o ON o.id=t.order_id WHERE o.business_date=? AND t.kind IN ('NEW','ADDITION') AND t.completed_at IS NOT NULL`, d);
    const byStation = {};
    for (const t of tickets) (byStation[t.station] ||= []).push((new Date(t.completed_at) - new Date(t.created_at)) / 60000);
    const ticketTimes = Object.entries(byStation).map(([station, mins]) => { mins.sort((a, b) => a - b); return { station, tickets: mins.length, avg_min: +(mins.reduce((a, b) => a + b, 0) / mins.length).toFixed(1), median_min: +mins[Math.floor(mins.length / 2)].toFixed(1), max_min: +mins[mins.length - 1].toFixed(1) }; });
    const voids = db.get(`SELECT COUNT(*) n, COALESCE(SUM(i.qty*i.unit_price_cents),0) value FROM order_items i JOIN orders o ON o.id=i.order_id WHERE o.business_date=? AND i.state='voided'`, d);
    const hours = {};
    for (const o of orders) { const hh = new Date(o.created_at).toLocaleTimeString('en-AU', { hour: '2-digit', hour12: false, timeZone: tz() }); hours[hh] = (hours[hh] || 0) + totals(o).total; }
    res.json({ business_date: d, sales: { orders: orders.length, covers: orders.reduce((a, o) => a + (o.guest_count || 0), 0), gross: sum('subtotal'), discounts: sum('discount'), net: sum('total'), gst: sum('gst'), dine_in: orders.filter((o) => o.type === 'dine_in').length, takeaway: orders.filter((o) => o.type !== 'dine_in').length }, payments: pay, popular, ticket_times: ticketTimes, voids, by_hour: hours });
  });
  api.get('/devices/status', need('*'), (req, res) => res.json(db.all('SELECT id, name, role, last_seen FROM devices WHERE active=1').map((d) => ({ ...d, online: onlineDevices().has(d.id) }))));

  // ---- static UI ------------------------------------------------------------------------
  app.use(express.static(path.join(__dirname, '..', 'public')));
  app.get(/^\/(?!api|ws).*/, (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));

  // ---- errors -----------------------------------------------------------------------------
  app.use((err, req, res, next) => {
    const status = err.http || 500;
    if (status === 500) console.error(err);
    res.status(status).json({ error: status === 500 ? 'Server error: ' + err.message : err.message, ...(err.extra || {}) });
  });

  // ---- websocket --------------------------------------------------------------------------
  function onlineDevices() { const s = new Set(); for (const ws of sockets) if (ws.readyState === 1) s.add(ws.deviceId); return s; }
  function attach(server) {
    const wss = new WebSocketServer({ server, path: '/ws' });
    wss.on('connection', (ws, req) => {
      const token = new URL(req.url, 'http://x').searchParams.get('token');
      const device = token && db.get('SELECT * FROM devices WHERE token=? AND active=1', token);
      if (!device) { ws.close(4001, 'unregistered'); return; }
      ws.deviceId = device.id; ws.isAlive = true;
      sockets.add(ws);
      ws.on('pong', () => { ws.isAlive = true; });
      ws.on('message', (m) => { if (String(m) === 'ping') ws.send(JSON.stringify({ type: 'pong', at: now() })); });
      ws.on('close', () => { sockets.delete(ws); notify(['devices']); });
      ws.send(JSON.stringify({ type: 'hello', at: now() }));
      notify(['devices']);
    });
    const iv = setInterval(() => { for (const ws of sockets) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; ws.ping(); } }, 10000);
    iv.unref();
    wss.on('close', () => clearInterval(iv));
    return wss;
  }

  print.start();
  return { app, attach, print, notify };
}

module.exports = { createApp, ROLE_PERMS };
