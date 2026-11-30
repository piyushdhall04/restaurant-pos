// SQLite persistence layer (Node's built-in node:sqlite, no native build needed).
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS areas (id INTEGER PRIMARY KEY, name TEXT NOT NULL, sort INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS tables (
  id INTEGER PRIMARY KEY, area_id INTEGER NOT NULL REFERENCES areas(id),
  number TEXT NOT NULL, shape TEXT DEFAULT 'square', x INTEGER DEFAULT 40, y INTEGER DEFAULT 40,
  w INTEGER DEFAULT 90, h INTEGER DEFAULT 90, seats INTEGER DEFAULT 4,
  needs_reset INTEGER DEFAULT 0, active INTEGER DEFAULT 1);

CREATE TABLE IF NOT EXISTS printers (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, model TEXT, driver TEXT DEFAULT 'simulated',
  address TEXT, port INTEGER, paper_width INTEGER DEFAULT 80,
  doc_types TEXT DEFAULT '["prep","receipt","bill","slip","packing","test"]',
  fallback_printer_id INTEGER, auto_fallback INTEGER DEFAULT 0,
  online INTEGER DEFAULT 1, supports_confirmation INTEGER DEFAULT 1, last_error TEXT);

CREATE TABLE IF NOT EXISTS stations (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, code TEXT, printer_id INTEGER REFERENCES printers(id),
  is_expo INTEGER DEFAULT 0, color TEXT DEFAULT '#e0e0e0', sort INTEGER DEFAULT 0, active INTEGER DEFAULT 1);

CREATE TABLE IF NOT EXISTS categories (id INTEGER PRIMARY KEY, name TEXT NOT NULL, sort INTEGER DEFAULT 0, default_course INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS menu_items (
  id INTEGER PRIMARY KEY, category_id INTEGER REFERENCES categories(id), name TEXT NOT NULL,
  short_name TEXT, price_cents INTEGER NOT NULL DEFAULT 0, course INTEGER DEFAULT 1,
  is_combo INTEGER DEFAULT 0, has_spice INTEGER DEFAULT 0, active INTEGER DEFAULT 1, sort INTEGER DEFAULT 0,
  code TEXT, sold_out INTEGER DEFAULT 0, description TEXT);
CREATE TABLE IF NOT EXISTS item_stations (item_id INTEGER NOT NULL, station_id INTEGER NOT NULL, PRIMARY KEY(item_id, station_id));
CREATE TABLE IF NOT EXISTS combo_components (
  id INTEGER PRIMARY KEY, combo_item_id INTEGER NOT NULL, name TEXT NOT NULL, station_id INTEGER, qty INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS modifier_groups (id INTEGER PRIMARY KEY, name TEXT NOT NULL, min_select INTEGER DEFAULT 0, max_select INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS modifiers (id INTEGER PRIMARY KEY, group_id INTEGER NOT NULL, name TEXT NOT NULL, price_cents INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS item_modifier_groups (item_id INTEGER NOT NULL, group_id INTEGER NOT NULL, PRIMARY KEY(item_id, group_id));

CREATE TABLE IF NOT EXISTS staff (id INTEGER PRIMARY KEY, name TEXT NOT NULL, pin_hash TEXT NOT NULL, role TEXT NOT NULL, active INTEGER DEFAULT 1);

CREATE TABLE IF NOT EXISTS devices (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, code TEXT UNIQUE NOT NULL, role TEXT NOT NULL,
  station_id INTEGER, printer_id INTEGER, token TEXT UNIQUE, last_seen TEXT, active INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS device_area_printers (device_id INTEGER, area_id INTEGER, printer_id INTEGER, PRIMARY KEY(device_id, area_id));
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, staff_id INTEGER NOT NULL, device_id INTEGER NOT NULL, created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY, number INTEGER NOT NULL, type TEXT NOT NULL DEFAULT 'dine_in',
  table_id INTEGER, joined_table_ids TEXT DEFAULT '[]', guest_count INTEGER DEFAULT 0,
  server_id INTEGER, customer_name TEXT, customer_phone TEXT, pickup_time TEXT,
  status TEXT NOT NULL DEFAULT 'open', held_courses TEXT DEFAULT '[]',
  bill_requested INTEGER DEFAULT 0, expo_status TEXT, discount_cents INTEGER DEFAULT 0, discount_note TEXT,
  first_sent_at TEXT, business_date TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, closed_at TEXT);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);

CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), menu_item_id INTEGER,
  name TEXT NOT NULL, qty INTEGER NOT NULL DEFAULT 1, unit_price_cents INTEGER NOT NULL,
  seat INTEGER DEFAULT 0, course INTEGER DEFAULT 1, modifiers TEXT DEFAULT '[]',
  spice TEXT, dietary TEXT, allergy TEXT, notes TEXT,
  state TEXT NOT NULL DEFAULT 'draft', sent_at TEXT, void_reason TEXT, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_items_order ON order_items(order_id);

CREATE TABLE IF NOT EXISTS tickets (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL, station_id INTEGER NOT NULL, kind TEXT NOT NULL,
  course INTEGER, note TEXT, created_at TEXT NOT NULL, completed_at TEXT, recalled_at TEXT, header_snapshot TEXT);
CREATE INDEX IF NOT EXISTS idx_tickets_station ON tickets(station_id, completed_at);
CREATE TABLE IF NOT EXISTS item_preps (
  id INTEGER PRIMARY KEY, ticket_id INTEGER NOT NULL, order_item_id INTEGER NOT NULL, station_id INTEGER NOT NULL,
  label TEXT NOT NULL, qty INTEGER NOT NULL, detail TEXT, line_kind TEXT NOT NULL DEFAULT 'NEW',
  status TEXT NOT NULL DEFAULT 'queued', updated_at TEXT, ready_at TEXT);
CREATE INDEX IF NOT EXISTS idx_preps_item ON item_preps(order_item_id);

CREATE TABLE IF NOT EXISTS order_events (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL, at TEXT NOT NULL, staff_id INTEGER, device_id INTEGER, type TEXT NOT NULL, detail TEXT);

CREATE TABLE IF NOT EXISTS checks (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL, label TEXT NOT NULL, amount_cents INTEGER NOT NULL, items TEXT DEFAULT '[]', mode TEXT);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL, check_id INTEGER, method TEXT NOT NULL,
  amount_cents INTEGER NOT NULL, tendered_cents INTEGER, change_cents INTEGER DEFAULT 0, rounding_cents INTEGER DEFAULT 0,
  status TEXT NOT NULL, provider TEXT, provider_ref TEXT, card_last4 TEXT, idempotency_key TEXT UNIQUE,
  refund_of INTEGER, staff_id INTEGER, approver_id INTEGER, device_id INTEGER, business_date TEXT, created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS reservations (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT, party_size INTEGER NOT NULL, at TEXT NOT NULL,
  duration_min INTEGER DEFAULT 90, table_id INTEGER, status TEXT DEFAULT 'booked', notes TEXT, order_id INTEGER, created_at TEXT);
CREATE TABLE IF NOT EXISTS waitlist (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT, party_size INTEGER NOT NULL, quoted_min INTEGER,
  status TEXT DEFAULT 'waiting', notes TEXT, created_at TEXT NOT NULL, seated_at TEXT);

CREATE TABLE IF NOT EXISTS print_jobs (
  id INTEGER PRIMARY KEY, idem_key TEXT UNIQUE NOT NULL, printer_id INTEGER NOT NULL, original_printer_id INTEGER,
  doc_type TEXT NOT NULL, ref_type TEXT, ref_id INTEGER, title TEXT, content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER DEFAULT 0, error TEXT, is_reprint INTEGER DEFAULT 0,
  device_id INTEGER, staff_id INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON print_jobs(status);

CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY, at TEXT NOT NULL, staff_id INTEGER, approver_id INTEGER, device_id INTEGER,
  action TEXT NOT NULL, entity TEXT, entity_id INTEGER, detail TEXT);
`;

function open(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const raw = new DatabaseSync(file);
  raw.exec(SCHEMA);
  // Lightweight migrations for databases created by earlier versions.
  for (const sql of ['ALTER TABLE menu_items ADD COLUMN code TEXT', 'ALTER TABLE menu_items ADD COLUMN sold_out INTEGER DEFAULT 0', 'ALTER TABLE menu_items ADD COLUMN description TEXT']) {
    try { raw.exec(sql); } catch { /* column already exists */ }
  }
  const norm = (p) => p.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v));
  const cache = new Map();
  const stmt = (sql) => { let s = cache.get(sql); if (!s) { s = raw.prepare(sql); cache.set(sql, s); } return s; };
  let depth = 0;
  const db = {
    raw,
    all: (sql, ...p) => stmt(sql).all(...norm(p)),
    get: (sql, ...p) => stmt(sql).get(...norm(p)),
    run: (sql, ...p) => stmt(sql).run(...norm(p)),
    insert: (table, obj) => {
      const keys = Object.keys(obj);
      const r = stmt(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...norm(keys.map((k) => obj[k])));
      return Number(r.lastInsertRowid);
    },
    update: (table, id, obj) => {
      const keys = Object.keys(obj);
      if (!keys.length) return;
      stmt(`UPDATE ${table} SET ${keys.map((k) => `${k}=?`).join(',')} WHERE id=?`).run(...norm(keys.map((k) => obj[k])), id);
    },
    // Serialised write transaction. node:sqlite is synchronous, so a transaction
    // body cannot interleave with another request inside this process.
    tx: (fn) => {
      if (depth > 0) return fn();
      raw.exec('BEGIN IMMEDIATE'); depth++;
      try { const r = fn(); depth--; raw.exec('COMMIT'); return r; }
      catch (e) { depth--; raw.exec('ROLLBACK'); throw e; }
    },
    setting: (key, fallback) => { const r = stmt('SELECT value FROM settings WHERE key=?').get(key); return r ? JSON.parse(r.value) : fallback; },
    setSetting: (key, value) => stmt('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value)),
  };
  return db;
}

module.exports = { open };
