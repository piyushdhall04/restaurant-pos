// App shell: screen registration, PIN sign-in, role-based navigation, live connection status.
import { h, clear, fill, state, api, GET, POST, on, emit, can, connectLive, pinPad, toast, showError } from './core.js';
import { posFloor, ordersList, orderScreen, shiftView } from './pos.js';
import { floorView } from './floor.js';
import { kdsView, expoView } from './kds.js';
import { hostView } from './host.js';
import { managerView, printQueueView } from './manager.js';

const app = document.getElementById('app');
let connOff = null, boot = null, current = null, currentName = null, currentParams = null;

const ROLE_LABEL = { main_pos: 'Main POS', server_pos: 'Server POS', cashier: 'Cashier', host: 'Host', kds: 'Kitchen display', expo: 'Expo', manager: 'Manager' };
const DEMO_PINS = [['Anika', 'Manager', '1111'], ['Ben', 'Cashier', '2222'], ['Priya', 'Server', '3333'], ['Sam', 'Host', '4444'], ['Ravi', 'Kitchen', '5555'], ['Mei', 'Expo', '6666']];

async function start() {
  try { boot = await GET('/bootstrap'); } catch (e) { fill(app, h('div.center-screen', h('h1', 'Cannot reach the server'), h('p', e.message), h('button.btn.primary', { onclick: start }, 'Retry'))); return; }
  document.title = boot.venue || 'Restaurant POS';
  if (!boot.device) { state.deviceToken = null; localStorage.removeItem('pos.device'); return registerScreen(); }
  state.device = boot.device;
  connectLive();
  if (!state.session) return loginScreen();
  try {
    const me = await GET('/me');
    Object.assign(state, { staff: me.staff, perms: me.perms, device: me.device });
    state.config = await GET('/config');
    shell();
  } catch (e) { if (e.code !== 'NO_SESSION' && e.code !== 'NO_DEVICE') showError(e); }
}
on('auth', (code) => { state.session = null; sessionStorage.removeItem('pos.session'); if (code === 'NO_DEVICE') { state.deviceToken = null; localStorage.removeItem('pos.device'); } start(); });
on('config', async () => { if (!state.session) return; try { state.config = await GET('/config'); emit('configReady'); } catch {} });
on('reconcile', async () => { if (!state.session) return; try { state.config = await GET('/config'); emit('configReady'); ['orders', 'floor', 'kds', 'host', 'print', 'shift'].forEach((s) => emit(s)); } catch {} });

function registerScreen() {
  let code = new URLSearchParams(location.search).get('device') || '';
  const codeInput = h('input.big-input', { value: code, placeholder: 'e.g. POS-FLOOR', oninput: (e) => (code = e.target.value.toUpperCase()) });
  fill(app, h('div.center-screen',
    h('div.brand-hero', h('span.chilli', '🌶'), h('h1', boot.venue || 'Restaurant POS'), boot.tagline ? h('p.tagline', boot.tagline) : null), h('h2', 'Register this screen'),
    h('p.muted', 'Enter the registration code a manager created under Manager → Screens, then a manager PIN.'),
    boot.demo_mode ? h('div', h('p.notice', 'DEMO: tap a pre-configured screen. Manager PIN is 1111.'), h('div.chips.center', boot.devices.map((d) => h('button.chip', { onclick: () => { code = d.code; codeInput.value = d.code; } }, d.name, h('small', ` ${ROLE_LABEL[d.role]}`))))) : null,
    h('label', 'Screen code'), codeInput,
    h('label', 'Manager PIN'),
    pinPad({ submitLabel: 'Register screen', onSubmit: async (pin) => {
      try {
        const r = await POST('/devices/claim', { code, manager_pin: pin });
        state.deviceToken = r.token; localStorage.setItem('pos.device', r.token);
        history.replaceState(null, '', '/');
        toast(`This screen is now "${r.device.name}"`, 'ok'); start();
      } catch (e) { showError(e); }
    } })));
}
function loginScreen() {
  fill(app, h('div.center-screen',
    h('div.brand-hero', h('span.chilli', '🌶'), h('h1', boot.venue || 'Restaurant POS'), boot.tagline ? h('p.tagline', boot.tagline) : null),
    h('div.device-pill', `${state.device.name} · ${ROLE_LABEL[state.device.role]}`),
    h('h2', 'Enter your PIN'),
    pinPad({ submitLabel: 'Sign in', onSubmit: async (pin) => {
      try {
        const r = await POST('/login', { pin });
        state.session = r.token; sessionStorage.setItem('pos.session', r.token);
        start();
      } catch (e) { showError(e); }
    } }),
    boot.demo_mode ? h('div.demo-logins', h('b', 'Demo PINs: '), DEMO_PINS.map(([n, r, p]) => h('span', `${n} (${r}) ${p}`))) : null,
    h('button.btn.ghost', { onclick: () => { if (confirm('Forget this screen registration on this browser?')) { localStorage.removeItem('pos.device'); state.deviceToken = null; start(); } } }, 'Use this browser as a different screen')));
}

function tabsFor() {
  const role = state.device.role, t = [];
  const add = (name, label, cond = true) => cond && t.push([name, label]);
  if (['main_pos', 'server_pos', 'cashier'].includes(role)) { add('floor', 'Floor'); add('orders', 'Orders', can('order.view')); add('shift', 'Shift', can('shift.view')); add('printq', 'Printing', can('print.view')); }
  if (role === 'host') { add('host', 'Host stand'); add('floor', 'Floor'); }
  if (role === 'kds') { add('station', 'My station'); add('kfloor', 'Seating map'); add('printq', 'Printing', can('print.view')); }
  if (role === 'expo') { add('expo', 'Expo'); add('stations', 'Stations'); add('kfloor', 'Seating map'); add('printq', 'Printing', can('print.view')); }
  if (role === 'manager') { add('manager', 'Manager'); add('floor', 'Floor'); add('orders', 'Orders'); add('host', 'Host'); add('expo', 'Expo'); add('shift', 'Shift'); }
  else if (can('*')) add('manager', 'Manager');
  return t;
}
function shell() {
  const tabs = tabsFor();
  const conn = h('span.conn');
  const setConn = (okk) => { conn.className = 'conn ' + (okk ? 'on' : 'off'); conn.textContent = okk ? 'Live' : 'Offline – reconnecting…'; document.body.classList.toggle('offline', !okk); };
  setConn(state.online);
  connOff?.(); connOff = on('connection', setConn);
  const nav = h('nav.top-tabs', tabs.map(([k, l]) => h('button.top-tab', { 'data-k': k, onclick: () => go(k) }, l)));
  const main = h('main.app-main');
  fill(app, h('header.top',
    h('div.brand', h('span.chilli', '🌶'), boot.venue || 'POS', boot.demo_mode ? h('span.demo-tag', 'DEMO') : null),
    nav,
    h('div.who', conn, h('span.device', state.device.name), h('span.staff', state.staff.name),
      h('button.btn.small', { onclick: () => POST('/my-printer/test', { idem: crypto.randomUUID?.() || String(Date.now()) }).then(() => toast('Test page sent to this screen\'s printer', 'ok')).catch(showError), title: 'Test print' }, '🖨 Test'),
      h('button.btn.small', { onclick: logout }, 'Lock'))),
  h('div.offline-banner', 'This screen is offline. Changes are paused until the connection returns; it will refresh automatically.'), main);
  state.go = go;
  function go(name, params = {}) {
    current?.destroy?.();
    currentName = name; currentParams = params;
    nav.querySelectorAll('.top-tab').forEach((b) => b.classList.toggle('on', b.dataset.k === name || (name === 'order' && b.dataset.k === 'floor')));
    const views = {
      floor: () => posFloor(), orders: () => ordersList(), order: () => orderScreen(params), shift: () => shiftView(),
      host: () => hostView(), station: () => kdsView({ stationId: state.device.station_id }), expo: () => expoView(),
      stations: () => stationPicker(), kds: () => kdsView(params), kfloor: () => floorView({ compact: true, onTap: () => {} }),
      manager: () => managerView(), printq: () => printQueueView(),
    };
    current = (views[name] || views[tabs[0][0]])();
    fill(main, current);
  }
  go(tabs[0]?.[0] || 'floor');
}
function stationPicker() {
  const root = h('div.page', h('h1', 'Station displays'), h('div.card-grid', state.config.stations.filter((s) => s.active && !s.is_expo).map((s) => h('button.cfg-card', { style: { borderTop: `6px solid ${s.color}` }, onclick: () => state.go('kds', { stationId: s.id }) }, h('b', s.name)))));
  return root;
}
async function logout() {
  try { await POST('/logout'); } catch {}
  state.session = null; sessionStorage.removeItem('pos.session'); current?.destroy?.(); current = null;
  start();
}

start();
