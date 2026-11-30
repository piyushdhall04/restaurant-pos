// Shared client core: API calls, live sync, DOM helpers, dialogs.
export const state = {
  deviceToken: localStorage.getItem('pos.device') || null,
  session: sessionStorage.getItem('pos.session') || null,
  device: null, staff: null, perms: [], config: null, online: false,
};

export const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'x' + Date.now().toString(36) + Math.random().toString(36).slice(2));
export const money = (c) => (c < 0 ? '-' : '') + '$' + (Math.abs(c || 0) / 100).toFixed(2);
export const can = (p) => state.perms.includes('*') || state.perms.includes(p);
export const tz = () => state.config?.settings?.timezone || 'Australia/Sydney';
export const fmtTime = (iso) => (iso ? new Date(iso).toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit', timeZone: tz() }) : '');
export const fmtDT = (iso) => (iso ? new Date(iso).toLocaleString('en-AU', { dateStyle: 'medium', timeStyle: 'short', timeZone: tz() }) : '');
export const mins = (iso) => Math.max(0, Math.floor((Date.now() - new Date(iso)) / 60000));
export const elapsed = (iso) => { const s = Math.max(0, Math.floor((Date.now() - new Date(iso)) / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
export const courseName = (c) => state.config?.settings?.course_names?.[c] || `Course ${c}`;
export const STATUS_LABEL = { available: 'Available', reserved: 'Reserved', seated: 'Seated', ordered: 'Ordered', food_ready: 'Food Ready', bill_requested: 'Bill Requested', needs_reset: 'Needs Reset' };

// ---- DOM helper: h('div.cls#id', {attrs}, ...children)
export function h(sel, attrs, ...kids) {
  const [tag, ...rest] = sel.split(/(?=[.#])/);
  const el = document.createElement(tag || 'div');
  for (const r of rest) r[0] === '.' ? el.classList.add(r.slice(1)) : (el.id = r.slice(1));
  if (attrs != null && attrs !== false && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) { kids.unshift(attrs); attrs = null; }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'class') el.className += ' ' + v;
    else if (k in el && k !== 'list') el[k] = v; else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat(Infinity)) if (k != null && k !== false) el.append(k instanceof Node ? k : String(k));
  return el;
}
export const clear = (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; };
// Replace an element's children, flattening arrays and skipping null/false.
export const fill = (el, ...kids) => { clear(el); for (const k of kids.flat(Infinity)) if (k != null && k !== false) el.append(k instanceof Node ? k : String(k)); return el; };

// ---- events bus (live updates)
const listeners = new Map();
export const on = (scope, fn) => { if (!listeners.has(scope)) listeners.set(scope, new Set()); listeners.get(scope).add(fn); return () => listeners.get(scope).delete(fn); };
export const emit = (scope, data) => { for (const fn of listeners.get(scope) || []) fn(data); for (const fn of listeners.get('*') || []) fn(scope, data); };

// ---- API
export class ApiError extends Error { constructor(status, body) { super(body?.error || `HTTP ${status}`); this.status = status; this.body = body || {}; this.code = body?.code; } }
export async function api(method, path, body) {
  let res;
  try {
    res = await fetch('/api' + path, { method, headers: { 'content-type': 'application/json', ...(state.deviceToken ? { 'x-device-token': state.deviceToken } : {}), ...(state.session ? { authorization: 'Bearer ' + state.session } : {}) }, body: body ? JSON.stringify(body) : undefined });
  } catch (e) { throw new ApiError(0, { error: 'Cannot reach the server. Check the network connection.', code: 'OFFLINE' }); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new ApiError(res.status, data);
    if (data.code === 'NO_SESSION' || data.code === 'NO_DEVICE') emit('auth', data.code);
    throw err;
  }
  return data;
}
export const GET = (p) => api('GET', p), POST = (p, b = {}) => api('POST', p, b), PATCH = (p, b) => api('PATCH', p, b), PUT = (p, b) => api('PUT', p, b), DEL = (p) => api('DELETE', p);

// Run an action; if the server asks for manager approval, prompt for a manager PIN and retry.
export async function withApproval(fn, reasonLabel) {
  try { return await fn({}); }
  catch (e) {
    if (e.code !== 'APPROVAL_REQUIRED') throw e;
    const pin = await pinPrompt({ title: 'Manager approval', subtitle: reasonLabel || 'A manager PIN is required for this action.' });
    if (!pin) return null;
    return fn({ approval_pin: pin });
  }
}
// Standard error display. Version conflicts refresh the view.
export function showError(e) {
  if (e?.code === 'VERSION_CONFLICT') { toast(e.message, 'warn', 5000); emit('orders'); return; }
  toast(e?.message || String(e), 'error', 5000);
}
export async function act(fn, okMsg) { try { const r = await fn(); if (okMsg) toast(okMsg, 'ok'); return r; } catch (e) { showError(e); return null; } }

// ---- live sync over WebSocket, with reconnect + reconcile
let ws, retry = 0, hb;
export function connectLive() {
  if (!state.deviceToken) return;
  if (ws && ws.readyState <= 1) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws?token=${state.deviceToken}`);
  ws.onopen = () => {
    const wasOffline = !state.online; state.online = true; retry = 0; emit('connection', true);
    if (wasOffline) emit('reconcile'); // refetch everything after a disconnect
    clearInterval(hb); let last = Date.now();
    ws.onmessage = (m) => { last = Date.now(); const d = JSON.parse(m.data); if (d.type === 'changed') d.scopes.forEach((s) => emit(s)); };
    hb = setInterval(() => { if (ws.readyState === 1) ws.send('ping'); if (Date.now() - last > 25000) ws.close(); }, 8000);
  };
  ws.onclose = () => { clearInterval(hb); if (state.online) { state.online = false; emit('connection', false); } setTimeout(connectLive, Math.min(8000, 500 * 2 ** retry++)); };
  ws.onerror = () => ws.close();
}
window.addEventListener('online', () => connectLive());

// ---- toasts & dialogs
export function toast(msg, kind = 'info', ms = 2600) {
  let host = document.getElementById('toasts');
  if (!host) { host = h('div#toasts'); document.body.append(host); }
  const t = h('div.toast.' + kind, msg); host.append(t);
  setTimeout(() => t.classList.add('out'), ms); setTimeout(() => t.remove(), ms + 400);
}
export function modal({ title, body, actions = [], wide = false, onClose }) {
  return new Promise((resolve) => {
    const close = (v) => { back.remove(); onClose?.(); resolve(v); };
    const box = h('div.modal' + (wide ? '.wide' : ''),
      h('div.modal-head', h('h2', title), h('button.icon-btn', { onclick: () => close(null), 'aria-label': 'Close' }, '✕')),
      h('div.modal-body', typeof body === 'function' ? body(close) : body),
      actions.length ? h('div.modal-actions', actions.map((a) => h('button.btn' + (a.kind ? '.' + a.kind : ''), { onclick: async () => { const r = a.onClick ? await a.onClick(close) : a.value; if (r !== false && !a.keepOpen) close(r ?? a.value); } }, a.label))) : null);
    const back = h('div.backdrop', { onclick: (e) => { if (e.target === back) close(null); } }, box);
    document.body.append(back);
    box.querySelector('input,select,textarea')?.focus();
  });
}
export const confirmBox = (title, text, okLabel = 'Confirm', kind = 'primary') => modal({ title, body: h('p', text), actions: [{ label: 'Cancel', value: false }, { label: okLabel, kind, value: true }] });

export function pinPad({ length = 8, onSubmit, submitLabel = 'Enter' }) {
  let val = '';
  const dots = h('div.pin-dots');
  const draw = () => { clear(dots); for (let i = 0; i < Math.max(4, val.length); i++) dots.append(h('span.dot' + (i < val.length ? '.on' : ''))); };
  const press = (k) => { if (k === 'C') val = ''; else if (k === '⌫') val = val.slice(0, -1); else if (val.length < length) val += k; draw(); };
  const submit = () => { if (val.length >= 4) { const v = val; val = ''; draw(); onSubmit(v); } };
  const pad = h('div.pin-pad', ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '⌫'].map((k) => h('button.key', { onclick: () => press(k) }, k)));
  const wrap = h('div.pin-wrap', dots, pad, h('button.btn.primary.big', { onclick: submit }, submitLabel));
  wrap.tabIndex = 0;
  wrap.addEventListener('keydown', (e) => { if (/^\d$/.test(e.key)) press(e.key); else if (e.key === 'Backspace') press('⌫'); else if (e.key === 'Enter') submit(); });
  draw(); setTimeout(() => wrap.focus(), 50);
  return wrap;
}
export const pinPrompt = ({ title, subtitle }) => modal({ title, body: (close) => h('div', subtitle ? h('p.muted', subtitle) : null, pinPad({ onSubmit: (v) => close(v), submitLabel: 'Approve' })) });

export function numberPrompt({ title, value = '', label, money: isMoney = false, quick = [] }) {
  return modal({ title, body: (close) => {
    const input = h('input.big-input', { type: 'number', step: isMoney ? '0.01' : '1', value, inputMode: 'decimal' });
    const done = () => { const n = Number(input.value); close(isNaN(n) ? null : isMoney ? Math.round(n * 100) : n); };
    input.addEventListener('keydown', (e) => e.key === 'Enter' && done());
    return h('div', label ? h('label', label) : null, input, quick.length ? h('div.chips', quick.map((q) => h('button.chip', { onclick: () => { input.value = q.value; done(); } }, q.label))) : null, h('div.modal-actions', h('button.btn.primary.big', { onclick: done }, 'OK')));
  } });
}
export function stepper(value, min, max, onChange) {
  const v = h('span.step-val', value);
  const set = (n) => { value = Math.max(min, Math.min(max, n)); v.textContent = value; onChange(value); };
  return h('div.stepper', h('button.key', { onclick: () => set(value - 1) }, '−'), v, h('button.key', { onclick: () => set(value + 1) }, '+'));
}
export function chips(options, selected, { multi = false, onChange } = {}) {
  let sel = multi ? new Set(selected || []) : selected;
  const wrap = h('div.chips');
  const draw = () => { clear(wrap); for (const o of options) { const v = typeof o === 'object' ? o.value : o, l = typeof o === 'object' ? o.label : o; const on = multi ? sel.has(v) : sel === v; wrap.append(h('button.chip' + (on ? '.on' : ''), { onclick: () => { if (multi) { sel.has(v) ? sel.delete(v) : sel.add(v); } else sel = sel === v ? null : v; draw(); onChange?.(multi ? [...sel] : sel); } }, l)); } };
  draw(); return wrap;
}
export function printJobToast(job, printerName) {
  if (!job) return;
  toast(`Sent to ${printerName || 'printer'}${job.status === 'failed' ? ' – FAILED' : ''}`, 'ok');
}
