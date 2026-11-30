// Manager dashboard: configuration, floor-plan editor, printers, devices, staff, settings, print queue, reports, audit.
import { h, clear, fill, state, GET, POST, PATCH, PUT, DEL, on, emit, money, fmtDT, fmtTime, courseName, can, uid, modal, confirmBox, toast, showError, act, chips } from './core.js';

// ---------- generic form ----------
function field(f, value, set) {
  const T = f.type || 'text';
  if (T === 'bool') return h('label.check', h('input', { type: 'checkbox', checked: !!value, onchange: (e) => set(e.target.checked ? 1 : 0) }), f.label);
  let input;
  if (T === 'select') input = h('select', { onchange: (e) => set(e.target.value === '' ? null : isNaN(e.target.value) ? e.target.value : Number(e.target.value)) }, f.optional ? h('option', { value: '' }, '— none —') : null, f.options().map((o) => h('option', { value: o.value, selected: String(o.value) === String(value) }, o.label)));
  else if (T === 'multi') input = chips(f.options(), value || [], { multi: true, onChange: set });
  else if (T === 'money') input = h('input', { type: 'number', step: '0.01', value: value != null ? (value / 100).toFixed(2) : '', oninput: (e) => set(Math.round(Number(e.target.value) * 100)) });
  else if (T === 'number') input = h('input', { type: 'number', value: value ?? '', oninput: (e) => set(e.target.value === '' ? null : Number(e.target.value)) });
  else if (T === 'color') input = h('input', { type: 'color', value: value || '#cccccc', oninput: (e) => set(e.target.value) });
  else if (T === 'textarea') input = h('textarea', { rows: 3, value: value || '', oninput: (e) => set(e.target.value) });
  else if (T === 'list') input = h('input', { value: (value || []).join(', '), oninput: (e) => set(e.target.value.split(',').map((x) => x.trim()).filter(Boolean)) });
  else if (T === 'custom') input = f.render(value, set);
  else input = h('input', { type: T === 'password' ? 'password' : 'text', inputMode: f.inputMode, value: value ?? '', placeholder: f.placeholder || '', oninput: (e) => set(e.target.value) });
  return h('label.field', h('span', f.label), input, f.help ? h('small.muted', f.help) : null);
}
async function formModal(title, fields, initial, { onDelete, wide = true } = {}) {
  const v = { ...initial };
  const body = h('div.form.grid-form', fields.map((f) => field(f, v[f.key], (x) => (v[f.key] = x))));
  const actions = [];
  if (onDelete) actions.push({ label: 'Delete', kind: 'danger', onClick: async (close) => { if (await confirmBox('Delete?', 'This cannot be undone.', 'Delete', 'danger')) { await onDelete(); close('deleted'); } return false; } });
  actions.push({ label: 'Cancel', value: null }, { label: 'Save', kind: 'primary', onClick: () => v });
  return modal({ title, body, actions, wide });
}
function rowsEditor(cols) {
  return (value, set) => {
    let rows = (value || []).map((r) => ({ ...r }));
    const wrap = h('div.rows-editor');
    const draw = () => { fill(wrap, rows.map((r, i) => h('div.re-row', cols.map((c) => field({ ...c, label: c.label }, r[c.key], (x) => { r[c.key] = x; set(rows); })), h('button.btn.small.danger', { onclick: () => { rows.splice(i, 1); set(rows); draw(); } }, '✕'))), h('button.btn.small', { onclick: () => { rows.push({}); set(rows); draw(); } }, '+ Add row')); };
    draw(); return wrap;
  };
}
const opts = {
  stations: () => state.config.stations.filter((s) => s.active).map((s) => ({ value: s.id, label: s.name })),
  printers: () => state.config.printers.map((p) => ({ value: p.id, label: p.name })),
  categories: () => state.config.categories.map((c) => ({ value: c.id, label: c.name })),
  courses: () => Object.entries(state.config.settings.course_names).map(([k, l]) => ({ value: Number(k), label: l })),
  groups: () => state.config.modifier_groups.map((g) => ({ value: g.id, label: g.name })),
  areas: () => state.config.areas.map((a) => ({ value: a.id, label: a.name })),
};
async function save(entity, id, body) { const r = id ? await PATCH(`/admin/${entity}/${id}`, body) : await POST(`/admin/${entity}`, body); toast('Saved', 'ok'); return r; }

// ---------- sections ----------
const SECTIONS = {
  menu: { label: 'Menu', render: menuSection },
  modifiers: { label: 'Modifiers', render: modifiersSection },
  routing: { label: 'Stations & routing', render: stationsSection },
  floor: { label: 'Floor plan', render: floorEditor },
  printers: { label: 'Printers', render: printersSection },
  devices: { label: 'Screens', render: devicesSection },
  staff: { label: 'Staff', render: staffSection },
  settings: { label: 'Venue settings', render: settingsSection },
  printq: { label: 'Print queue', render: printQueueView },
  reports: { label: 'Reports', render: reportsSection },
  audit: { label: 'Audit trail', render: auditSection },
};
let section = sessionStorage.getItem('pos.mgr') || 'menu';
export function managerView() {
  const root = h('div.manager');
  const nav = h('nav.mgr-nav'), main = h('div.mgr-main');
  root.append(nav, main);
  let current;
  function draw() {
    fill(nav, Object.entries(SECTIONS).map(([k, s]) => h('button.mgr-link' + (k === section ? '.on' : ''), { onclick: () => { section = k; sessionStorage.setItem('pos.mgr', k); draw(); } }, s.label)));
    current?.destroy?.();
    current = SECTIONS[section].render();
    fill(main, current);
  }
  const off = on('configReady', () => current?.reload?.());
  root.destroy = () => { off(); current?.destroy?.(); };
  draw();
  return root;
}
function section_(title, actions, build) {
  const root = h('div.page');
  const draw = () => { fill(root, h('div.page-head', h('h1', title), actions?.()), build()); };
  root.reload = draw; draw();
  return root;
}

function menuSection() {
  let cat = 'all';
  const itemFields = [
    { key: 'code', label: 'Item code (e.g. G11)' }, { key: 'name', label: 'Name' }, { key: 'price_cents', label: 'Price (AUD, incl. GST)', type: 'money' },
    { key: 'category_id', label: 'Category', type: 'select', options: opts.categories }, { key: 'course', label: 'Course', type: 'select', options: opts.courses },
    { key: 'station_ids', label: 'Prep stations (item may go to several)', type: 'multi', options: opts.stations },
    { key: 'modifier_group_ids', label: 'Modifier groups', type: 'multi', options: opts.groups },
    { key: 'has_spice', label: 'Ask spice level', type: 'bool' }, { key: 'active', label: 'On the menu', type: 'bool' }, { key: 'sold_out', label: 'Out of stock today', type: 'bool' },
    { key: 'is_combo', label: 'Combo / thali (components route individually)', type: 'bool' },
    { key: 'components', label: 'Combo components', type: 'custom', render: rowsEditor([{ key: 'name', label: 'Component' }, { key: 'station_id', label: 'Station', type: 'select', options: opts.stations }, { key: 'qty', label: 'Qty', type: 'number' }]) },
    { key: 'sort', label: 'Sort order', type: 'number' },
  ];
  const edit = async (it) => {
    const v = await formModal(it ? `Edit ${it.name}` : 'New menu item', itemFields, it || { active: 1, course: 2, category_id: state.config.categories[0]?.id, station_ids: [], modifier_group_ids: [], components: [] }, { onDelete: it && (() => DEL(`/admin/menu_items/${it.id}`)) });
    if (v && v !== 'deleted') await act(() => save('menu_items', it?.id, v));
  };
  const editCat = async (c) => { const v = await formModal(c ? 'Edit category' : 'New category', [{ key: 'name', label: 'Name' }, { key: 'default_course', label: 'Default course', type: 'select', options: opts.courses }, { key: 'sort', label: 'Sort', type: 'number' }], c || { default_course: 1 }, { onDelete: c && (() => DEL(`/admin/categories/${c.id}`)) }); if (v && v !== 'deleted') act(() => save('categories', c?.id, v)); };
  const st = (id) => state.config.stations.find((s) => s.id === id);
  return section_('Menu', () => [h('button.btn', { onclick: () => editCat() }, '+ Category'), h('button.btn.primary', { onclick: () => edit() }, '+ Item')], () => h('div',
    h('div.chips', [{ value: 'all', label: 'All' }, ...opts.categories()].map((c) => h('button.chip' + (cat === c.value ? '.on' : ''), { onclick: (e) => { cat = c.value; e.target.closest('.page').reload(); }, ondblclick: () => c.value !== 'all' && editCat(state.config.categories.find((x) => x.id === c.value)) }, c.label))),
    h('p.small.muted', 'Double-tap a category to edit it.'),
    h('table.grid', h('thead', h('tr', ['Item', 'Price', 'Course', 'Routes to', 'Modifiers', 'Status', ''].map((x) => h('th', x)))),
      h('tbody', state.config.items.filter((i) => cat === 'all' || i.category_id === cat).map((i) => h('tr' + (i.active ? '' : '.inactive'),
        h('td', i.code ? h('span.mi-code', i.code) : null, ' ', h('b', i.name), i.is_combo ? h('span.badge', 'combo') : null), h('td', money(i.price_cents)), h('td', courseName(i.course)),
        h('td', (i.is_combo ? i.components.map((c) => `${c.name} → ${st(c.station_id)?.name || '?'}`) : i.station_ids.map((s) => st(s)?.name)).map((x) => h('div.small', x))),
        h('td.small', i.modifier_group_ids.map((g) => state.config.modifier_groups.find((x) => x.id === g)?.name).join(', ')),
        h('td', !i.active ? 'Hidden' : i.sold_out ? h('span.badge.bad', 'Out of stock') : 'Available'), h('td', h('button.btn.small', { onclick: () => edit(i) }, 'Edit'))))))));
}
function modifiersSection() {
  const fields = [{ key: 'name', label: 'Group name' }, { key: 'min_select', label: 'Min choices (1 = required)', type: 'number' }, { key: 'max_select', label: 'Max choices', type: 'number' },
    { key: 'modifiers', label: 'Options', type: 'custom', render: rowsEditor([{ key: 'name', label: 'Option' }, { key: 'price_cents', label: 'Extra $', type: 'money' }]) }];
  const edit = async (g) => { const v = await formModal(g ? `Edit ${g.name}` : 'New modifier group', fields, g || { min_select: 0, max_select: 1, modifiers: [] }, { onDelete: g && (() => DEL(`/admin/modifier_groups/${g.id}`)) }); if (v && v !== 'deleted') act(() => save('modifier_groups', g?.id, v)); };
  return section_('Modifier groups', () => h('button.btn.primary', { onclick: () => edit() }, '+ Group'), () => h('div.card-grid', state.config.modifier_groups.map((g) => h('button.cfg-card', { onclick: () => edit(g) }, h('b', g.name), h('div.small.muted', `choose ${g.min_select}–${g.max_select}`), h('div.small', g.modifiers.map((m) => m.name + (m.price_cents ? ` (+${money(m.price_cents)})` : '')).join(', '))))));
}
function stationsSection() {
  const fields = [{ key: 'name', label: 'Station name' }, { key: 'code', label: 'Short code' }, { key: 'printer_id', label: 'Dedicated printer', type: 'select', options: opts.printers, optional: true }, { key: 'color', label: 'Colour', type: 'color' }, { key: 'is_expo', label: 'This is the Expo / packing station', type: 'bool' }, { key: 'active', label: 'Active', type: 'bool' }, { key: 'sort', label: 'Sort', type: 'number' }];
  const edit = async (s) => { const v = await formModal(s ? `Edit ${s.name}` : 'New station', fields, s || { active: 1, color: '#dddddd' }, { onDelete: s && (() => DEL(`/admin/stations/${s.id}`)) }); if (v && v !== 'deleted') act(() => save('stations', s?.id, v)); };
  return section_('Stations & routing', () => h('button.btn.primary', { onclick: () => edit() }, '+ Station'), () => h('div', h('p.muted', 'Each item routes to its stations (set on the Menu page). Each station has its own display and printer. Combos route each component separately.'),
    h('div.card-grid', state.config.stations.map((s) => {
      const items = state.config.items.filter((i) => i.active && (i.station_ids.includes(s.id) || i.components.some((c) => c.station_id === s.id)));
      const dev = state.config.devices.filter((d) => d.station_id === s.id && d.active);
      return h('button.cfg-card' + (s.active ? '' : '.inactive'), { onclick: () => edit(s), style: { borderTop: `6px solid ${s.color}` } }, h('b', s.name, s.is_expo ? ' (Expo)' : ''),
        h('div.small', `🖨 ${state.config.printers.find((p) => p.id === s.printer_id)?.name || 'no printer'}`), h('div.small', `🖥 ${dev.map((d) => d.name).join(', ') || 'no display'}`),
        h('div.small.muted', items.map((i) => i.name).join(', ') || (s.is_expo ? 'Sees every order' : 'No items routed')));
    }))));
}
function floorEditor() {
  const root = h('div.page');
  let area = state.config.areas[0]?.id, selected = null, dirty = new Map();
  const tables = () => state.config.tables.filter((t) => t.area_id === area);
  function draw() {
    const W = 1000, H = 640;
    const canvas = h('div.floor-canvas.editor', { style: { aspectRatio: `${W} / ${H}` } });
    for (const t0 of tables()) {
      const t = { ...t0, ...(dirty.get(t0.id) || {}) };
      const el = h('div.table.shape-' + t.shape + (selected === t.id ? '.sel' : ''), { style: { left: (t.x / W) * 100 + '%', top: (t.y / H) * 100 + '%', width: (t.w / W) * 100 + '%', height: (t.h / H) * 100 + '%' } }, h('span.t-num', t.number), h('span.t-meta', `${t.seats} seats`));
      el.addEventListener('pointerdown', (e) => {
        e.preventDefault(); selected = t.id; el.setPointerCapture(e.pointerId);
        const rect = canvas.getBoundingClientRect(), sx = e.clientX, sy = e.clientY, ox = t.x, oy = t.y;
        const move = (ev) => { const nx = Math.max(0, Math.min(W - t.w, Math.round((ox + ((ev.clientX - sx) / rect.width) * W) / 10) * 10)), ny = Math.max(0, Math.min(H - t.h, Math.round((oy + ((ev.clientY - sy) / rect.height) * H) / 10) * 10)); el.style.left = (nx / W) * 100 + '%'; el.style.top = (ny / H) * 100 + '%'; dirty.set(t.id, { ...(dirty.get(t.id) || {}), x: nx, y: ny }); };
        const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); draw(); };
        el.addEventListener('pointermove', move); el.addEventListener('pointerup', up);
      });
      canvas.append(el);
    }
    const sel = state.config.tables.find((t) => t.id === selected);
    fill(root, h('div.page-head', h('h1', 'Floor plan editor'),
      h('button.btn', { onclick: async () => { const v = await formModal('New area', [{ key: 'name', label: 'Area name' }, { key: 'sort', label: 'Sort', type: 'number' }], { sort: state.config.areas.length }); if (v) act(() => save('areas', null, v)); } }, '+ Area'),
      h('button.btn', { onclick: () => editTable() }, '+ Table'),
      h('button.btn.primary', { disabled: !dirty.size, onclick: async () => { const list = [...dirty].map(([id, p]) => ({ id, ...state.config.tables.find((t) => t.id === id), ...p })); if (await act(() => PUT('/admin/layout', { tables: list }), 'Layout saved')) dirty.clear(); } }, dirty.size ? `Save layout (${dirty.size})` : 'Layout saved')),
      h('div.tabs', state.config.areas.map((a) => h('button.tab' + (a.id === area ? '.on' : ''), { onclick: () => { area = a.id; selected = null; draw(); }, ondblclick: async () => { const v = await formModal('Edit area', [{ key: 'name', label: 'Area name' }, { key: 'sort', label: 'Sort', type: 'number' }], a, { onDelete: () => DEL(`/admin/areas/${a.id}`) }); if (v && v !== 'deleted') act(() => save('areas', a.id, v)); } }, a.name))),
      h('p.small.muted', 'Drag tables to position them (snaps to grid), then Save layout. Double-tap an area tab to rename it.'),
      h('div.editor-wrap', h('div.floor-wrap', canvas), sel ? h('div.side-panel', h('h3', `Table ${sel.number}`), h('p', `${sel.shape}, ${sel.seats} seats`), h('button.btn.block', { onclick: () => editTable(sel) }, 'Edit table'), h('button.btn.block.danger', { onclick: async () => { if (await confirmBox('Remove table?', `Table ${sel.number} will be hidden from the map.`, 'Remove', 'danger')) { act(() => DEL(`/admin/tables/${sel.id}`)); selected = null; } } }, 'Remove table')) : null));
  }
  async function editTable(t) {
    const v = await formModal(t ? `Table ${t.number}` : 'New table', [{ key: 'number', label: 'Table number' }, { key: 'area_id', label: 'Area', type: 'select', options: opts.areas }, { key: 'seats', label: 'Seats', type: 'number' },
      { key: 'shape', label: 'Shape', type: 'select', options: () => ['square', 'round', 'rect'].map((s) => ({ value: s, label: s })) }, { key: 'w', label: 'Width', type: 'number' }, { key: 'h', label: 'Height', type: 'number' }],
    t || { area_id: area, seats: 4, shape: 'square', w: 96, h: 96, x: 20, y: 20 });
    if (v) act(() => save('tables', t?.id, { ...v, x: v.x ?? 20, y: v.y ?? 20 }));
  }
  root.reload = draw; draw();
  return root;
}
function printersSection() {
  const fields = [{ key: 'name', label: 'Name' }, { key: 'model', label: 'Model' },
    { key: 'driver', label: 'Connection', type: 'select', options: () => [{ value: 'simulated', label: 'Simulated (demo)' }, { value: 'escpos_tcp', label: 'Network ESC/POS (TCP 9100)' }, { value: 'local_agent', label: 'Local print agent (HTTP)' }] },
    { key: 'address', label: 'IP address / host', placeholder: '192.168.1.50' }, { key: 'port', label: 'Port', type: 'number' },
    { key: 'paper_width', label: 'Paper width', type: 'select', options: () => [{ value: 80, label: '80 mm' }, { value: 58, label: '58 mm' }] },
    { key: 'doc_types', label: 'Supported documents', type: 'multi', options: () => ['prep', 'bill', 'receipt', 'slip', 'packing', 'test'].map((d) => ({ value: d, label: d })) },
    { key: 'fallback_printer_id', label: 'Fallback printer', type: 'select', options: opts.printers, optional: true },
    { key: 'auto_fallback', label: 'Automatically reroute failed jobs to fallback', type: 'bool' },
    { key: 'supports_confirmation', label: 'Hardware reports physical print confirmation', type: 'bool', help: 'Only tick this if the printer/agent actually confirms paper output. Otherwise jobs show "sent", not "printed".' }];
  const edit = async (p) => { const v = await formModal(p ? `Edit ${p.name}` : 'New printer', fields, p ? { ...p, doc_types: JSON.parse(p.doc_types || '[]') } : { driver: 'simulated', paper_width: 80, port: 9100, doc_types: ['prep', 'bill', 'receipt', 'slip', 'packing', 'test'], supports_confirmation: 0 }, { onDelete: p && (() => DEL(`/admin/printers/${p.id}`)) }); if (v && v !== 'deleted') act(() => save('printers', p?.id, v)); };
  const usedBy = (p) => [...state.config.stations.filter((s) => s.printer_id === p.id).map((s) => `Station: ${s.name}`), ...state.config.devices.filter((d) => d.printer_id === p.id).map((d) => `Screen: ${d.name}`)];
  return section_('Printers', () => h('button.btn.primary', { onclick: () => edit() }, '+ Printer'), () => h('table.grid', h('thead', h('tr', ['Printer', 'Connection', 'Status', 'Used by', ''].map((x) => h('th', x)))), h('tbody', state.config.printers.map((p) => h('tr',
    h('td', h('b', p.name), h('div.small.muted', `${p.model || ''} · ${p.paper_width}mm`)),
    h('td.small', p.driver === 'simulated' ? h('span.badge', 'SIMULATED') : `${p.driver} ${p.address || ''}:${p.port || ''}`),
    h('td', p.online ? (p.last_error ? h('span.badge.warn', p.last_error) : h('span.badge.ready', 'Online')) : h('span.badge.bad', 'OFFLINE')),
    h('td.small', usedBy(p).map((u) => h('div', u))),
    h('td.row', h('button.btn.small', { onclick: () => act(() => POST(`/printers/${p.id}/test`, { idem: uid() }), 'Test page sent') }, 'Test print'),
      h('button.btn.small' + (p.online ? '.warn' : ''), { onclick: () => act(() => POST(`/printers/${p.id}/online`, { online: !p.online }), p.online ? 'Printer marked offline (simulated disconnect)' : 'Printer back online') }, p.online ? 'Simulate disconnect' : 'Reconnect'),
      h('button.btn.small', { onclick: () => edit(p) }, 'Edit')))))));
}
function devicesSection() {
  const fields = [{ key: 'name', label: 'Screen name' }, { key: 'code', label: 'Registration code', help: 'Typed on the tablet when registering it.' },
    { key: 'role', label: 'Screen role', type: 'select', options: () => [['main_pos', 'Main POS (cashier terminal)'], ['server_pos', 'Server POS'], ['cashier', 'Secondary cashier'], ['host', 'Host screen'], ['kds', 'Kitchen / bar display'], ['expo', 'Expo screen'], ['manager', 'Manager / back office']].map(([value, label]) => ({ value, label })) },
    { key: 'station_id', label: 'Station (kitchen displays)', type: 'select', options: opts.stations, optional: true },
    { key: 'printer_id', label: 'Default printer', type: 'select', options: opts.printers, optional: true },
    { key: 'area_printers', label: 'Bill/receipt printer per dining area (optional overrides)', type: 'custom', render: rowsEditor([{ key: 'area_id', label: 'Area', type: 'select', options: opts.areas }, { key: 'printer_id', label: 'Printer', type: 'select', options: opts.printers }]) }];
  const edit = async (d) => { const v = await formModal(d ? `Edit ${d.name}` : 'Register a new screen', fields, d || { role: 'server_pos', area_printers: [] }, { onDelete: d && (() => DEL(`/admin/devices/${d.id}`)) }); if (v && v !== 'deleted') act(() => save('devices', d?.id, v)); };
  const ROLE = { main_pos: 'Main POS', server_pos: 'Server POS', cashier: 'Cashier', host: 'Host', kds: 'Kitchen display', expo: 'Expo', manager: 'Manager' };
  return section_('Screens & devices', () => h('button.btn.primary', { onclick: () => edit() }, '+ Register screen'), () => h('div',
    h('p.muted', `To add a tablet: create it here, then open ${location.origin} on the tablet, enter its registration code and a manager PIN.`),
    h('table.grid', h('thead', h('tr', ['Screen', 'Role', 'Station', 'Printer', 'Status', ''].map((x) => h('th', x)))), h('tbody', state.config.devices.filter((d) => d.active).map((d) => h('tr',
      h('td', h('b', d.name), h('div.small.muted', d.code)), h('td', ROLE[d.role]), h('td', state.config.stations.find((s) => s.id === d.station_id)?.name || ''),
      h('td.small', state.config.printers.find((p) => p.id === d.printer_id)?.name || '—', d.area_printers.map((a) => h('div.muted', `${state.config.areas.find((x) => x.id === a.area_id)?.name}: ${state.config.printers.find((p) => p.id === a.printer_id)?.name}`))),
      h('td', d.online ? h('span.badge.ready', 'Connected') : d.paired ? h('span.badge.warn', `Offline${d.last_seen ? ' · seen ' + fmtTime(d.last_seen) : ''}`) : h('span.badge', 'Not paired')),
      h('td.row', h('button.btn.small', { onclick: () => act(() => POST(`/devices/${d.id}/test-print`, { idem: uid() }), 'Test page sent') }, 'Test print'), h('button.btn.small', { onclick: () => edit(d) }, 'Edit'), d.paired ? h('button.btn.small', { onclick: async () => { if (await confirmBox('Unpair screen?', `${d.name} will need to be registered again.`, 'Unpair', 'danger')) act(() => POST(`/admin/devices/${d.id}/unpair`), 'Unpaired'); } }, 'Unpair') : null)))))));
}
function staffSection() {
  const fields = [{ key: 'name', label: 'Name' }, { key: 'role', label: 'Role', type: 'select', options: () => state.config.roles.staff.map((r) => ({ value: r, label: r[0].toUpperCase() + r.slice(1) })) }, { key: 'pin', label: 'New PIN (4–8 digits)', type: 'password', inputMode: 'numeric', help: 'Leave blank to keep the current PIN.' }, { key: 'active', label: 'Active', type: 'bool' }];
  const edit = async (s) => { const v = await formModal(s ? `Edit ${s.name}` : 'New staff member', fields, s ? { ...s, pin: '' } : { role: 'server', active: 1 }); if (v) { if (!v.pin) delete v.pin; act(() => save('staff', s?.id, v)); } };
  return section_('Staff & permissions', () => h('button.btn.primary', { onclick: () => edit() }, '+ Staff'), () => h('div',
    h('table.grid', h('thead', h('tr', h('th', 'Name'), h('th', 'Role'), h('th', 'Status'), h('th', ''))), h('tbody', state.config.staff.map((s) => h('tr' + (s.active ? '' : '.inactive'), h('td', s.name), h('td', s.role), h('td', s.active ? 'Active' : 'Inactive'), h('td', h('button.btn.small', { onclick: () => edit(s) }, 'Edit')))))),
    h('h2', 'Role permissions (enforced by the server)'),
    h('table.grid.small', h('tbody', Object.entries(state.config.roles.perms).map(([r, p]) => h('tr', h('td', h('b', r)), h('td', p.includes('*') ? 'Everything, including approvals for voids, refunds and discounts' : p.join(', ')))))),
    h('p.small.muted', 'Voids of sent items, refunds and discounts need a manager. Other roles are prompted for a manager PIN at the point of action. Payments can only be taken on Main POS, Cashier or Manager screens (and Server POS if enabled in Venue settings).')));
}
function settingsSection() {
  const S = state.config.settings;
  const v = { ...S, venue: { ...S.venue } };
  const F = (f) => field(f, f.get ? f.get() : v[f.key], f.set || ((x) => (v[f.key] = x)));
  return section_('Venue settings', () => h('button.btn.primary', { onclick: () => act(() => PUT('/admin/settings', v), 'Settings saved') }, 'Save settings'), () => h('div.form.grid-form',
    ['name', 'address', 'phone', 'abn'].map((k) => F({ label: { name: 'Venue name', address: 'Address', phone: 'Phone', abn: 'ABN' }[k], get: () => v.venue[k], set: (x) => (v.venue[k] = x) })),
    F({ key: 'tagline', label: 'Tagline (sign-in screen, receipts)' }), F({ key: 'opening_hours', label: 'Opening hours' }), F({ key: 'pickup_base_min', label: 'Base pickup time (min)', type: 'number' }),
    F({ key: 'gst_rate', label: 'GST rate (%)', type: 'number' }), F({ key: 'prices_include_gst', label: 'Menu prices include GST', type: 'bool' }),
    F({ key: 'cash_rounding', label: 'Round cash totals to 5c', type: 'bool' }),
    F({ key: 'receipt_header', label: 'Receipt header', type: 'textarea' }), F({ key: 'receipt_footer', label: 'Receipt footer', type: 'textarea' }),
    F({ key: 'expo_print', label: 'Expo printing', type: 'select', options: () => [{ value: 'none', label: 'Never print at expo' }, { value: 'takeaway', label: 'Packing slips for takeaway/pickup' }, { value: 'all', label: 'Consolidated copy of every order' }] }),
    F({ key: 'reservation_hold_min', label: 'Show table as Reserved this many minutes before a booking', type: 'number' }),
    F({ key: 'servers_can_take_payment', label: 'Servers may take payments on Server POS', type: 'bool' }),
    F({ key: 'course_names', label: 'Course names (Drinks, Entrée, Main, Dessert…)', type: 'list', get: () => Object.values(v.course_names), set: (x) => (v.course_names = Object.fromEntries(x.map((n, i) => [i, n]))) }),
    F({ key: 'spice_levels', label: 'Spice levels', type: 'list' }), F({ key: 'dietary_options', label: 'Dietary requests', type: 'list' }), F({ key: 'allergy_options', label: 'Allergy quick picks', type: 'list' }),
    F({ key: 'timezone', label: 'Time zone' }),
    h('p.notice', `Card payments: ${S.card_provider === 'mock' ? 'DEMO mock adapter – no real money moves. See README → Live payments.' : S.card_provider}`)));
}
export function printQueueView() {
  const root = h('div.page');
  let filter = '', jobs = [];
  async function load() { jobs = await GET('/print-jobs' + (filter ? `?status=${filter}` : '')).catch(showError) || []; draw(); }
  async function view(j) { const full = await GET(`/print-jobs/${j.id}`); modal({ title: j.title, body: h('pre.paper', full.content), actions: can('print.reprint') ? [{ label: 'Reprint (labelled)', onClick: () => act(() => POST(`/print-jobs/${j.id}/reprint`, { idem: uid() }), 'Reprint queued') }] : [] }); }
  async function reroute(j) { const p = await modal({ title: 'Reroute to…', body: h('p', j.title), actions: state.config.printers.filter((p) => p.id !== j.printer_id).map((p) => ({ label: p.name + (p.online ? '' : ' (offline)'), value: p.id })) }); if (p) act(() => POST(`/print-jobs/${j.id}/reroute`, { printer_id: p }), 'Rerouted'); }
  function draw() {
    const failed = jobs.filter((j) => ['failed', 'unknown'].includes(j.status)).length;
    fill(root, h('div.page-head', h('h1', 'Print queue'), failed ? h('span.badge.bad', `${failed} need attention`) : null,
      chips([{ value: '', label: 'All' }, ...['pending', 'sent', 'printed', 'failed', 'unknown'].map((s) => ({ value: s, label: s }))], filter, { onChange: (x) => { filter = x || ''; load(); } })),
    h('p.small.muted', '"printed" = hardware confirmed. "sent" = delivered to the printer without confirmation. "unknown" = connection dropped mid-send; check the paper before retrying.'),
    h('table.grid', h('thead', h('tr', ['#', 'Time', 'Document', 'Printer', 'Status', 'Tries', ''].map((x) => h('th', x)))), h('tbody', jobs.map((j) => h('tr.job-' + j.status,
      h('td', j.id), h('td', fmtTime(j.created_at)), h('td', j.is_reprint ? h('span.badge.warn', 'REPRINT') : null, ' ', j.title),
      h('td', j.printer, j.original_printer_id !== j.printer_id ? h('div.small.muted', 'rerouted') : null), h('td', h('span.jstatus.' + j.status, j.status), j.error ? h('div.small.error', j.error) : null), h('td', j.attempts),
      h('td.row', h('button.btn.small', { onclick: () => view(j) }, 'View'), can('print.retry') && ['failed', 'unknown'].includes(j.status) ? [h('button.btn.small.primary', { onclick: () => act(() => POST(`/print-jobs/${j.id}/retry`), 'Retrying') }, 'Retry'), h('button.btn.small', { onclick: () => reroute(j) }, 'Reroute')] : null))))));
  }
  const offs = ['print', 'reconcile'].map((s) => on(s, load));
  root.destroy = () => offs.forEach((f) => f());
  load(); return root;
}
function reportsSection() {
  const root = h('div.page');
  let date = new Date().toLocaleDateString('en-CA', { timeZone: state.config.settings.timezone });
  async function load() {
    const r = await GET(`/reports?date=${date}`).catch(showError); if (!r) return;
    const s = r.sales;
    const pay = (m, st) => r.payments.filter((p) => p.method === m && p.status === st).reduce((a, p) => a + p.amount, 0);
    fill(root, h('div.page-head', h('h1', 'Reports'), h('input', { type: 'date', value: date, onchange: (e) => { date = e.target.value; load(); } })),
      h('h2', 'Daily sales'), h('div.stat-grid', [['Net sales', money(s.net)], ['GST', money(s.gst)], ['Gross (before discounts)', money(s.gross)], ['Discounts', money(s.discounts)], ['Orders', s.orders], ['Covers', s.covers], ['Avg per cover', s.covers ? money(Math.round(s.net / s.covers)) : '—'], ['Dine-in / takeaway', `${s.dine_in} / ${s.takeaway}`], ['Voids', `${r.voids.n} (${money(r.voids.value)})`]].map(([l, v]) => h('div.stat', h('span', l), h('b', v)))),
      h('h2', 'Payment totals'), h('div.stat-grid', [['Cash', money(pay('cash', 'approved'))], ['Card', money(pay('card', 'approved'))], ['Cash refunds', money(pay('cash', 'refund'))], ['Card refunds', money(pay('card', 'refund'))], ['Net takings', money(r.payments.reduce((a, p) => a + p.amount, 0))]].map(([l, v]) => h('div.stat', h('span', l), h('b', v)))),
      h('div.two-col',
        h('div', h('h2', 'Popular items'), h('table.grid', h('thead', h('tr', h('th', 'Item'), h('th', 'Qty'), h('th', 'Revenue'))), h('tbody', r.popular.map((p) => h('tr', h('td', p.name), h('td', p.qty), h('td', money(p.revenue))))))),
        h('div', h('h2', 'Kitchen ticket times'), h('table.grid', h('thead', h('tr', h('th', 'Station'), h('th', 'Tickets'), h('th', 'Avg min'), h('th', 'Median'), h('th', 'Max'))), h('tbody', r.ticket_times.map((t) => h('tr', h('td', t.station), h('td', t.tickets), h('td', t.avg_min), h('td', t.median_min), h('td', t.max_min))))),
          h('p.small.muted', 'Time from ticket sent to all items marked ready.'))));
  }
  root.reload = load; load(); return root;
}
function auditSection() {
  const root = h('div.page');
  async function load() {
    const rows = await GET('/audit').catch(showError) || [];
    fill(root, h('h1', 'Audit trail'), h('p.muted', 'Discounts, voids, refunds, payment changes, reprints, transfers and configuration changes.'), h('table.grid', h('thead', h('tr', ['Time', 'Action', 'By', 'Approved by', 'Screen', 'Detail'].map((x) => h('th', x)))), h('tbody', rows.map((a) => h('tr', h('td', fmtDT(a.at)), h('td', h('b', a.action)), h('td', a.staff_name || ''), h('td', a.approver_name || ''), h('td.small', a.device_name || ''), h('td.small', Object.entries(a.detail).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : k.endsWith('cents') || k === 'amount' || k === 'cents' ? money(v) : v}`).join(' | ')))))));
  }
  root.reload = load; load(); return root;
}
