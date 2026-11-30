// Main POS / Server POS / Cashier screens: floor, order entry, courses, splits, payments.
import { h, clear, fill, state, GET, POST, PATCH, on, money, mins, fmtTime, fmtDT, courseName, can, uid, modal, confirmBox, numberPrompt, stepper, chips, toast, showError, act, withApproval, STATUS_LABEL } from './core.js';
import { floorView } from './floor.js';

const KITCHEN_BADGE = { draft: 'NEW', held: 'HELD', sent: 'SENT', queued: 'QUEUED', preparing: 'PREPARING', ready: 'READY', voided: 'VOID' };
const canPayHere = () => can('payment.take') && (['main_pos', 'cashier', 'manager'].includes(state.device.role) || (state.device.role === 'server_pos' && state.config.settings.servers_can_take_payment));

// ---------------- Floor (POS) ----------------
export function posFloor() {
  return floorView({
    extra: can('order.edit') ? h('div.row', h('button.btn', { onclick: newTakeaway }, '+ Pickup / Takeaway')) : null,
    onTap: async (t, reload) => {
      if (t.order_id) { if (can('order.view')) return state.go('order', { id: t.order_id }); return tablePeek(t); }
      if (!can('order.edit') && !can('floor.seat')) return tablePeek(t);
      const choice = await modal({ title: `Table ${t.number}`, body: h('div', h('p', `${STATUS_LABEL[t.status]} · ${t.seats} seats`), t.next_reservation ? h('p.notice', `Next booking: ${t.next_reservation.name}, ${t.next_reservation.party_size} guests at ${fmtTime(t.next_reservation.at)}`) : null),
        actions: [t.status === 'needs_reset' ? { label: 'Mark table reset', value: 'reset' } : null, { label: 'Open table', kind: 'primary', value: 'open' }].filter(Boolean) });
      if (choice === 'reset') return act(() => POST(`/tables/${t.id}/reset`), `Table ${t.number} is available`);
      if (choice === 'open') openTable(t);
    },
  });
}
export async function openTable(t) {
  let guests = Math.min(2, t.seats);
  const ok = await modal({ title: `Open table ${t.number}`, body: h('div.center', h('label', 'Guests'), stepper(guests, 1, 40, (v) => (guests = v))), actions: [{ label: 'Cancel', value: false }, { label: 'Open table', kind: 'primary', value: true }] });
  if (!ok) return;
  try { const o = await POST('/orders', { type: 'dine_in', table_id: t.id, guest_count: guests }); state.go('order', { id: o.id }); }
  catch (e) { if (e.code === 'TABLE_OCCUPIED' && e.body.order_id) { toast('Table was just opened on another screen – showing that order', 'warn'); state.go('order', { id: e.body.order_id }); } else showError(e); }
}
function tablePeek(t) {
  modal({ title: `Table ${t.number} – ${STATUS_LABEL[t.status]}`, body: h('div.kv',
    t.guests ? [h('b', 'Guests'), h('span', t.guests)] : null, t.server ? [h('b', 'Server'), h('span', t.server)] : null,
    t.seated_at ? [h('b', 'Seated'), h('span', `${fmtTime(t.seated_at)} (${mins(t.seated_at)} min)`)] : null,
    t.progress ? [h('b', 'Kitchen'), h('span', `${t.progress.preps_ready}/${t.progress.preps_total} items ready`)] : null,
    t.bill_requested != null ? [h('b', 'Bill'), h('span', t.bill_requested ? 'Requested' : 'Not requested')] : null,
    t.next_reservation ? [h('b', 'Next booking'), h('span', `${t.next_reservation.name} (${t.next_reservation.party_size}) ${fmtTime(t.next_reservation.at)}`)] : null) });
}
async function newTakeaway() {
  const f = { type: 'takeaway', customer_name: '', customer_phone: '', pickup_time: '' };
  let when = 'asap', later = '';
  const est = await GET('/pickup-estimate').catch(() => ({ minutes: 15 }));
  const ready = new Date(Date.now() + est.minutes * 60000).toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' });
  const laterInput = h('input', { type: 'time', disabled: true, oninput: (e) => (later = e.target.value) });
  const ok = await modal({ title: 'New pickup order', body: h('div.form',
    h('label', 'How would you like to order today?'),
    chips([{ value: 'takeaway', label: 'Takeaway (walk-in)' }, { value: 'pickup', label: 'Phone / pickup' }], f.type, { onChange: (v) => (f.type = v || 'takeaway') }),
    h('label', 'When'),
    chips([{ value: 'asap', label: `ASAP · ready ~${ready}` }, { value: 'later', label: 'Later' }], when, { onChange: (v) => { when = v || 'asap'; laterInput.disabled = when !== 'later'; } }),
    laterInput,
    h('p.small.muted', `About ${est.minutes} min. This is an estimate based on how busy the kitchen is (${est.open_tickets ?? 0} open tickets) and the size of the order.`),
    h('label', 'Customer name', h('input', { oninput: (e) => (f.customer_name = e.target.value) })),
    h('label', 'Phone', h('input', { type: 'tel', oninput: (e) => (f.customer_phone = e.target.value) }))),
  actions: [{ label: 'Cancel', value: false }, { label: 'Start order', kind: 'primary', value: true }] });
  if (!ok) return;
  f.pickup_time = when === 'later' && later ? later : `ASAP (~${ready})`;
  const o = await act(() => POST('/orders', f));
  if (o) state.go('order', { id: o.id });
}

// ---------------- Open orders ----------------
export function ordersList() {
  const root = h('div.page');
  async function load() {
    const orders = await GET('/orders').catch(showError) || [];
    fill(root, h('div.page-head', h('h1', 'Open orders'), can('order.edit') ? h('button.btn.primary', { onclick: newTakeaway }, '+ Pickup / Takeaway') : null));
    if (!orders.length) root.append(h('p.muted', 'No open orders.'));
    root.append(h('div.card-grid', orders.map((o) => h('button.order-card', { onclick: () => state.go('order', { id: o.id }) },
      h('div.oc-top', h('b', o.ref), h('span.muted', `#${o.number}`)),
      h('div.oc-mid', h('span', `${o.guest_count || ''}${o.guest_count ? ' guests · ' : ''}${mins(o.created_at)} min`), o.server ? h('span.muted', o.server) : null),
      h('div.oc-tags', o.drafts ? h('span.badge.draft', `${o.drafts} unsent`) : null, o.held ? h('span.badge.held', `${o.held} held`) : null, o.bill_requested ? h('span.badge.bill', 'Bill requested') : null, o.expo_status ? h('span.badge.ready', o.expo_status) : null),
      h('div.oc-money', h('span', money(o.total)), o.balance !== o.total ? h('span.muted', `due ${money(o.balance)}`) : null)))));
  }
  const offs = ['orders', 'reconcile'].map((s) => on(s, load));
  root.destroy = () => offs.forEach((f) => f());
  load();
  return root;
}

// ---------------- Order entry ----------------
export function orderScreen({ id }) {
  const root = h('div.order-screen');
  let order = null, cat = null, seat = 0, course = null; // course null = item default
  const menuPane = h('div.menu-pane'), ticketPane = h('div.ticket-pane');
  root.append(menuPane, ticketPane);

  async function load() {
    try { order = await GET(`/orders/${id}`); draw(); }
    catch (e) { showError(e); state.go('floor'); }
  }
  const v = () => order.version;
  async function mutate(fn, msg) {
    try { order = await fn(); if (order?.order) order = order.order; draw(); if (msg) toast(msg, 'ok'); return true; }
    catch (e) { showError(e); if (e.code === 'VERSION_CONFLICT' && e.body.order) { order = e.body.order; draw(); } return false; }
  }

  // Menu: category tabs, search by item code or name ("G11", "dosa"), and a Stock mode to mark items out of stock.
  let search = '', stockMode = false;
  const searchInput = h('input.menu-search', { type: 'search', placeholder: 'Search code or name  (e.g. G11, dosa)', oninput: (e) => { search = e.target.value.trim().toLowerCase(); drawGrid(); } });
  const catBar = h('div.cat-tabs'), grid = h('div.menu-grid'), toolBar = h('div.menu-tools');
  menuPane.append(toolBar, h('div.menu-body', catBar, grid));
  const canStock = () => can('*') || can('kds.update') || can('payment.take');
  function drawMenu() {
    const cfg = state.config;
    if (!cat) cat = cfg.categories[0]?.id;
    fill(toolBar, searchInput, canStock() ? h('button.btn.small' + (stockMode ? '.warn' : ''), { onclick: () => { stockMode = !stockMode; drawMenu(); }, title: 'Tap items to mark them out of stock' }, stockMode ? 'Done (stock)' : 'Stock / 86') : null);
    fill(catBar, cfg.categories.map((c) => h('button.cat' + (c.id === cat && !search ? '.on' : ''), { onclick: () => { cat = c.id; search = ''; searchInput.value = ''; drawMenu(); } }, c.name)));
    drawGrid();
  }
  function drawGrid() {
    const cfg = state.config;
    const stColor = (sid) => cfg.stations.find((s) => s.id === sid)?.color;
    const items = cfg.items.filter((i) => i.active && (search ? `${i.code || ''} ${i.name}`.toLowerCase().includes(search) : i.category_id === cat));
    if (search) items.sort((a, b) => (String(b.code || '').toLowerCase() === search) - (String(a.code || '').toLowerCase() === search));
    fill(grid, stockMode ? h('p.notice.span-all', 'Stock mode: tap an item to mark it out of stock or back in stock. All screens update immediately.') : null,
      !items.length ? h('p.muted.span-all', 'No matching items.') : null,
      items.map((i) => h('button.menu-item' + (i.sold_out ? '.sold-out' : ''), {
        onclick: () => (stockMode ? toggleStock(i) : addItem(i)),
        disabled: !stockMode && (order.status !== 'open' || !can('order.edit') || !!i.sold_out),
      },
      h('span.mi-top', i.code ? h('span.mi-code', i.code) : null, h('span.mi-stations', (i.is_combo ? i.components.map((c) => c.station_id) : i.station_ids).filter((v, k, a) => a.indexOf(v) === k).map((sid) => h('i.dot', { style: { background: stColor(sid) } })))),
      h('span.mi-name', i.name), i.sold_out ? h('span.mi-out', 'OUT OF STOCK') : h('span.mi-price', money(i.price_cents)))));
  }
  async function toggleStock(i) {
    await act(() => POST(`/menu/${i.id}/sold-out`, { sold_out: !i.sold_out }), i.sold_out ? `${i.name} back in stock` : `${i.name} marked out of stock`);
  }
  async function addItem(mi) {
    const groups = state.config.modifier_groups.filter((g) => mi.modifier_group_ids.includes(g.id));
    const base = { menu_item_id: mi.id, qty: 1, seat, course: course ?? mi.course, modifier_ids: [] };
    if (groups.some((g) => g.min_select > 0)) { const r = await itemEditor(mi, base, { isNew: true }); if (!r) return; Object.assign(base, r); }
    mutate(() => POST(`/orders/${id}/items`, { version: v(), items: [base] }));
  }
  async function itemEditor(mi, it, { isNew = false, line = null } = {}) {
    const f = { qty: it.qty, seat: it.seat, course: it.course, modifier_ids: [...(it.modifier_ids || [])], spice: it.spice || null, dietary: it.dietary || '', allergy: it.allergy || '', notes: it.notes || '' };
    const S = state.config.settings;
    const groups = state.config.modifier_groups.filter((g) => mi?.modifier_group_ids.includes(g.id));
    const seats = [{ value: 0, label: 'Shared' }, ...Array.from({ length: Math.max(order.guest_count, f.seat || 0) }, (_, k) => ({ value: k + 1, label: `Seat ${k + 1}` }))];
    const sent = line && line.state === 'sent';
    const body = h('div.form.item-editor',
      sent ? h('p.notice', 'Already sent – changes print an AMENDMENT ticket. Reducing quantity needs manager approval.') : null,
      h('div.row', h('label', 'Qty'), stepper(f.qty, 1, 99, (x) => (f.qty = x))),
      order.type === 'dine_in' ? [h('label', 'Seat'), chips(seats, f.seat, { onChange: (x) => (f.seat = x ?? 0) })] : null,
      !sent ? [h('label', 'Course'), chips(Object.keys(S.course_names).map((c) => ({ value: Number(c), label: S.course_names[c] })), f.course, { onChange: (x) => (f.course = x ?? f.course) })] : null,
      groups.map((g) => [h('label', `${g.name}${g.min_select ? ' (required)' : ''}`), chips(g.modifiers.map((m) => ({ value: m.id, label: m.name + (m.price_cents ? ` +${money(m.price_cents)}` : '') })), g.max_select > 1 ? f.modifier_ids.filter((x) => g.modifiers.some((m) => m.id === x)) : f.modifier_ids.find((x) => g.modifiers.some((m) => m.id === x)), {
        multi: g.max_select > 1, onChange: (sel) => { f.modifier_ids = f.modifier_ids.filter((x) => !g.modifiers.some((m) => m.id === x)).concat(sel == null ? [] : [].concat(sel)); } })]),
      mi?.has_spice ? [h('label', 'Spice level'), chips(S.spice_levels, f.spice, { onChange: (x) => (f.spice = x) })] : null,
      h('label', 'Dietary'), chips(S.dietary_options, f.dietary ? f.dietary.split(', ') : [], { multi: true, onChange: (x) => (f.dietary = x.join(', ')) }),
      h('label.allergy-label', 'Allergies'), chips(S.allergy_options, (f.allergy || '').split(', ').filter((a) => S.allergy_options.includes(a)), { multi: true, onChange: (x) => { const other = (f.allergy || '').split(', ').filter((a) => a && !S.allergy_options.includes(a)); f.allergy = [...x, ...other].join(', '); } }),
      h('input', { placeholder: 'Other allergy (free text, e.g. cashew nuts)', value: (f.allergy || '').split(', ').filter((a) => a && !S.allergy_options.includes(a)).join(', '), oninput: (e) => { const known = (f.allergy || '').split(', ').filter((a) => S.allergy_options.includes(a)); f.allergy = [...known, ...(e.target.value ? [e.target.value] : [])].join(', '); } }),
      h('label', 'Kitchen note'), h('input', { value: f.notes, placeholder: 'e.g. no coriander', oninput: (e) => (f.notes = e.target.value) }));
    const actions = [];
    if (line) actions.push({ label: line.state === 'sent' ? 'Void item…' : 'Remove', kind: 'danger', onClick: async (close) => { close(null); voidLine(line); return false; } });
    actions.push({ label: 'Cancel', value: null }, { label: isNew ? 'Add' : 'Save', kind: 'primary', onClick: () => {
      const missing = groups.find((g) => g.min_select > 0 && !f.modifier_ids.some((x) => g.modifiers.some((m) => m.id === x)));
      if (missing) { toast(`Choose ${missing.name}`, 'warn'); return false; }
      return f;
    } });
    return modal({ title: `${isNew ? 'Add' : 'Edit'}: ${mi?.name || line?.name}`, body, actions, wide: true });
  }
  async function editLine(line) {
    if (line.state === 'voided' || order.status !== 'open' || !can('order.edit')) return;
    const mi = state.config.items.find((i) => i.id === line.menu_item_id);
    const r = await itemEditor(mi, { ...line, modifier_ids: line.modifiers.map((m) => m.id) }, { line });
    if (!r) return;
    const patch = {};
    for (const k of ['qty', 'seat', 'course', 'spice', 'dietary', 'allergy', 'notes']) if (String(r[k] ?? '') !== String(line[k] ?? '')) patch[k] = r[k];
    if (JSON.stringify([...r.modifier_ids].sort()) !== JSON.stringify(line.modifiers.map((m) => m.id).sort())) patch.modifier_ids = r.modifier_ids;
    if (!Object.keys(patch).length) return;
    try { order = await withApproval((ap) => PATCH(`/orders/${id}/items/${line.id}`, { version: v(), ...patch, ...ap }), 'Reducing a sent item needs a manager PIN'); if (order) { draw(); if (line.state === 'sent') toast('Amendment sent to kitchen', 'ok'); } }
    catch (e) { showError(e); load(); }
  }
  async function voidLine(line) {
    let reason = '';
    if (line.state === 'sent') {
      const ok = await modal({ title: `Void ${line.qty} x ${line.name}`, body: h('div.form', h('p', 'The kitchen will receive a VOID ticket. Manager approval required.'), chips(['Guest changed mind', 'Wrong item entered', 'Quality issue', 'Long wait'], null, { onChange: (x) => (reason = x || '') }), h('input', { placeholder: 'Other reason', oninput: (e) => (reason = e.target.value) })), actions: [{ label: 'Cancel', value: false }, { label: 'Void item', kind: 'danger', value: true }] });
      if (!ok) return;
    }
    try { const r = await withApproval((ap) => POST(`/orders/${id}/items/${line.id}/void`, { version: v(), reason, ...ap }), `Void ${line.name}`); if (r) { order = r; draw(); } }
    catch (e) { showError(e); load(); }
  }

  function drawTicket() {
    const o = order, S = state.config.settings, open = o.status === 'open';
    const drafts = o.items.filter((i) => i.state === 'draft');
    const held = o.held_courses;
    const sendable = drafts.filter((i) => !held.includes(i.course)).length;
    const courses = [...new Set(o.items.filter((i) => i.state !== 'voided').map((i) => i.course))].sort();
    const seatOpts = [{ value: 0, label: 'Shared' }, ...Array.from({ length: o.guest_count }, (_, k) => ({ value: k + 1, label: `S${k + 1}` }))];
    fill(ticketPane, 
      h('div.tk-head',
        h('button.btn.ghost', { onclick: () => state.go(state.device.role === 'host' ? 'host' : 'floor') }, '← Floor'),
        h('div.tk-title', h('b', o.ref), h('span.muted', ` #${o.number}`), o.moved_from ? h('span.badge', `moved from ${o.moved_from}`) : null, h('div.muted.small', `${o.server_name || ''} · opened ${fmtTime(o.created_at)}${o.status !== 'open' ? ' · ' + o.status.toUpperCase() : ''}`)),
        o.type === 'dine_in' ? h('button.btn', { onclick: changeGuests, disabled: !open }, `👥 ${o.guest_count}`) : h('span.badge', o.customer_phone || o.pickup_time || '')),
      open && can('order.edit') ? h('div.tk-bars',
        o.type === 'dine_in' ? h('div.bar', h('span.bar-l', 'Seat'), chips(seatOpts, seat, { onChange: (x) => (seat = x ?? 0) })) : null,
        h('div.bar', h('span.bar-l', 'Course'), chips([{ value: null, label: 'Auto' }, ...Object.keys(S.course_names).map((c) => ({ value: Number(c), label: S.course_names[c] }))], course, { onChange: (x) => (course = x) }))) : null,
      h('div.tk-lines', !o.items.length ? h('p.muted.pad', 'Tap menu items to add them.') : courses.map((c) => {
        const lines = o.items.filter((i) => i.course === c && i.state !== 'voided');
        const isHeld = held.includes(c), hasHeldItems = lines.some((i) => i.state === 'held');
        return h('div.course-block',
          h('div.course-head', h('span', courseName(c)), open && can('order.send') ? h('span.course-ctl',
            hasHeldItems ? h('button.btn.small.primary', { onclick: () => mutate(() => POST(`/orders/${id}/release`, { version: v(), course: c }), `${courseName(c)} released to kitchen`) }, `Release ${courseName(c)}`)
              : lines.some((i) => i.state === 'draft') ? h('button.btn.small' + (isHeld ? '.warn' : ''), { onclick: () => mutate(() => PATCH(`/orders/${id}`, { version: v(), held_courses: isHeld ? held.filter((x) => x !== c) : [...held, c] })) }, isHeld ? 'Held – tap to fire with send' : 'Hold course') : null) : null),
          lines.map((i) => h('button.line.k-' + i.kitchen_status, { onclick: () => editLine(i) },
            h('span.l-qty', i.qty), h('span.l-name', i.name, i.seat ? h('span.seat-tag', `S${i.seat}`) : h('span.seat-tag.shared', 'Shared'),
              i.modifiers.length || i.spice || i.dietary || i.notes ? h('span.l-sub', [...i.modifiers.map((m) => m.name), i.spice, i.dietary, i.notes].filter(Boolean).join(' · ')) : null,
              i.allergy ? h('span.l-allergy', `ALLERGY: ${i.allergy}`) : null),
            h('span.l-right', h('span.l-price', money(i.line_total)), h('span.kbadge.k-' + i.kitchen_status, KITCHEN_BADGE[i.kitchen_status] || i.kitchen_status)))));
      }), o.items.filter((i) => i.state === 'voided').map((i) => h('div.line.voided', h('span.l-qty', i.qty), h('span.l-name', i.name, h('span.l-sub', `VOID: ${i.void_reason || ''}`)), h('span.kbadge.k-voided', 'VOID')))),
      h('div.tk-totals',
        h('div', h('span', 'Subtotal'), h('span', money(o.totals.subtotal))),
        o.totals.discount ? h('div', h('span', `Discount ${o.discount_note ? '(' + o.discount_note + ')' : ''}`), h('span', money(-o.totals.discount))) : null,
        h('div.total', h('span', 'Total'), h('span', money(o.totals.total))),
        h('div.small.muted', h('span', S.prices_include_gst ? `Includes GST ${S.gst_rate}%` : `GST ${S.gst_rate}%`), h('span', money(o.totals.gst))),
        o.totals.paid ? h('div', h('span', 'Paid'), h('span', money(-o.totals.paid))) : null,
        o.totals.paid || o.totals.pending ? h('div.total', h('span', 'Balance'), h('span', money(o.totals.balance))) : null),
      h('div.tk-actions',
        open && can('order.send') ? h('button.btn.primary.big', { disabled: !drafts.length, onclick: send }, sendable ? `Send ${sendable} new` : drafts.length ? 'Hold items' : 'Send') : null,
        open && can('bill.print') ? h('button.btn.big', { onclick: printBill }, 'Print bill') : null,
        canPayHere() && open ? h('button.btn.pay.big', { onclick: () => payScreen(order, (o2) => { order = o2; draw(); }) }, `Pay ${money(o.totals.balance)}`) : null,
        canPayHere() && !open ? h('button.btn.big', { onclick: () => payScreen(order, (o2) => { order = o2; draw(); }) }, 'Payments & receipts') : null,
        h('button.btn.big', { onclick: moreMenu }, 'More…')));
  }
  async function send() {
    if (order.type !== 'dine_in') {
      const drafts = order.items.filter((i) => i.state === 'draft');
      const ok = await modal({ title: `Confirm ${order.type === 'pickup' ? 'pickup' : 'takeaway'} order`, body: h('div',
        h('p.muted', 'Please confirm the order details with the customer before sending.'),
        h('div.kv', h('b', 'Name'), h('span', order.customer_name || '—'), h('b', 'Phone'), h('span', order.customer_phone || '—'), h('b', 'Pickup'), h('span', order.pickup_time || 'ASAP')),
        h('ul.confirm-list', drafts.map((i) => h('li', `${i.qty} x ${i.name}`, i.modifiers.length || i.spice ? h('span.muted', ` (${[...i.modifiers.map((m) => m.name), i.spice].filter(Boolean).join(', ')})`) : null, i.allergy ? h('b.error', ` ALLERGY: ${i.allergy}`) : null))),
        h('p', h('b', `Total ${money(order.totals.total)}`))),
      actions: [{ label: 'Back', value: false }, { label: 'Confirm & send', kind: 'primary', value: true }] });
      if (!ok) return;
    }
    const r = await mutate(() => POST(`/orders/${id}/send`, { version: v() }));
    if (r) toast(order.sent_count ? `Sent ${order.sent_count} item(s) to the kitchen` : 'Items held for later course', 'ok');
  }
  async function printBill() {
    let checkId = null;
    if (order.checks.length) {
      checkId = await modal({ title: 'Print which bill?', body: h('p', 'This order is split.'), actions: [{ label: 'Whole order', value: 'all' }, ...order.checks.map((c) => ({ label: `${c.label} ${money(c.balance)}`, value: c.id }))] });
      if (!checkId) return;
      if (checkId === 'all') checkId = null;
    }
    const r = await act(() => POST(`/orders/${id}/bill`, { idem: uid(), check_id: checkId }));
    if (r) { order = r.order; draw(); toast(`Bill sent to ${state.config.printers.find((p) => p.id === r.job.printer_id)?.name}`, 'ok'); }
  }
  async function changeGuests() {
    let g = order.guest_count;
    const ok = await modal({ title: 'Guests', body: h('div.center', stepper(g, 1, 40, (x) => (g = x))), actions: [{ label: 'Save', kind: 'primary', value: true }] });
    if (ok) mutate(() => PATCH(`/orders/${id}`, { version: v(), guest_count: g }));
  }
  async function moreMenu() {
    const o = order, open = o.status === 'open';
    const choice = await modal({ title: `Order #${o.number}`, body: h('div.menu-list',
      [open && o.type === 'dine_in' && can('order.transfer') && ['transfer', 'Move to another table'],
        open && o.type === 'dine_in' && can('order.transfer') && ['join', 'Join another table'],
        open && o.joined_table_ids.length && can('order.transfer') && ['unjoin', 'Separate joined table'],
        open && can('order.edit') && ['discount', 'Discount (manager)'],
        open && (can('order.edit') || can('payment.take')) && ['split', 'Split bill'],
        ['history', 'Order history'],
        open && can('order.edit') && !o.items.some((i) => i.state === 'sent') && !o.payments.length && ['cancel', 'Cancel order'],
      ].filter(Boolean).map(([k, l]) => h('button.btn.big.block', { onclick: (e) => { e.target.closest('.backdrop').remove(); handle(k); } }, l))) });
    void choice;
  }
  async function handle(k) {
    if (k === 'transfer' || k === 'join') {
      const tables = await GET('/floor');
      const free = tables.filter((t) => !t.order_id);
      const tid = await modal({ title: k === 'transfer' ? 'Move order to…' : 'Join with…', wide: true, body: (close) => h('div', state.config.areas.map((a) => [h('h3', a.name), h('div.chips', free.filter((t) => t.area_id === a.id).map((t) => h('button.chip.big', { onclick: () => close(t.id) }, `Table ${t.number}`, h('small', ` ${STATUS_LABEL[t.status]}`))))])) });
      if (tid) mutate(() => POST(`/orders/${id}/${k}`, { version: v(), table_id: tid }), k === 'transfer' ? 'Order moved – kitchen displays updated' : 'Tables joined');
    }
    if (k === 'unjoin') {
      const tid = await modal({ title: 'Separate which table?', body: h('div'), actions: order.joined_table_ids.map((t) => ({ label: `Table ${state.config.tables.find((x) => x.id === t)?.number}`, value: t })) });
      if (tid) mutate(() => POST(`/orders/${id}/unjoin`, { version: v(), table_id: tid }));
    }
    if (k === 'discount') {
      let pct = null, amt = null, note = '';
      const ok = await modal({ title: 'Discount', body: h('div.form', h('label', 'Percent'), chips([5, 10, 15, 20, 50, 100].map((p) => ({ value: p, label: p + '%' })), null, { onChange: (x) => (pct = x) }), h('label', 'or amount ($)'), h('input', { type: 'number', step: '0.01', oninput: (e) => (amt = e.target.value) }), h('label', 'Reason'), h('input', { oninput: (e) => (note = e.target.value) }), h('p.muted', 'Set 0% to remove a discount.')), actions: [{ label: 'Cancel', value: false }, { label: 'Apply', kind: 'primary', value: true }] });
      if (!ok) return;
      try { const r = await withApproval((ap) => POST(`/orders/${id}/discount`, { version: v(), note, ...(amt ? { amount_cents: Math.round(amt * 100) } : { percent: pct ?? 0 }), ...ap }), 'Discounts need a manager PIN'); if (r) { order = r; draw(); } } catch (e) { showError(e); }
    }
    if (k === 'split') splitDialog(order, (o2) => { order = o2; draw(); });
    if (k === 'history') modal({ title: `History – order #${order.number}`, wide: true, body: h('table.grid', h('tbody', order.events.map((e) => h('tr', h('td', fmtDT(e.at)), h('td', e.staff_name || ''), h('td', h('b', e.type.replace(/_/g, ' '))), h('td.small', Object.entries(e.detail).map(([a, b]) => `${a}: ${Array.isArray(b) ? b.join('; ') : b}`).join(' | ')))))) });
    if (k === 'cancel' && await confirmBox('Cancel order?', 'Nothing has been sent to the kitchen. The table will be freed.', 'Cancel order', 'danger')) { if (await mutate(() => POST(`/orders/${id}/cancel`, { version: v() }))) state.go('floor'); }
  }
  function draw() { drawMenu(); drawTicket(); }
  const offs = ['orders', 'kds', 'reconcile'].map((s) => on(s, load));
  offs.push(on('configReady', () => order && drawMenu()));
  root.destroy = () => offs.forEach((f) => f());
  load();
  return root;
}

// ---------------- Split bill ----------------
export async function splitDialog(order, done) {
  const items = order.items.filter((i) => i.state !== 'voided');
  const mode = await modal({ title: 'Split bill', body: h('p', `Total ${money(order.totals.total)}`), actions: [{ label: 'By seat', value: 'seat' }, { label: 'By item', value: 'item' }, { label: 'Equal shares', value: 'equal' }, { label: 'Custom amounts', value: 'custom' }, order.checks.length ? { label: 'Remove split', kind: 'danger', value: 'none' } : null].filter(Boolean) });
  if (!mode) return;
  const body = { version: order.version, mode };
  if (mode === 'equal') { const n = await numberPrompt({ title: 'Split equally between', value: order.guest_count || 2 }); if (!n) return; body.count = n; }
  if (mode === 'custom') {
    const s = await modal({ title: 'Custom amounts', body: (close) => { const i = h('input.big-input', { placeholder: 'e.g. 50, 40.50' }); return h('div.form', h('p', `Enter amounts separated by commas. Any remainder of ${money(order.totals.total)} becomes the last part.`), i, h('button.btn.primary', { onclick: () => close(i.value) }, 'Split')); } });
    if (!s) return; body.amounts = s.split(',').map((x) => Math.round(Number(x.trim()) * 100)).filter((x) => x > 0);
  }
  if (mode === 'item') {
    let n = 2; const asg = {}; items.forEach((i) => (asg[i.id] = 0));
    const grid = h('div');
    const drawGrid = () => { fill(grid, items.map((i) => h('div.split-row', h('span', `${i.qty} x ${i.name} ${money(i.line_total)}`), chips(Array.from({ length: n }, (_, k) => ({ value: k, label: `Bill ${k + 1}` })), asg[i.id], { onChange: (x) => (asg[i.id] = x ?? 0) })))); };
    drawGrid();
    const ok = await modal({ title: 'Split by item', wide: true, body: h('div.form', h('div.row', h('label', 'Number of bills'), stepper(n, 2, 10, (x) => { n = x; Object.keys(asg).forEach((k) => (asg[k] = Math.min(asg[k], n - 1))); drawGrid(); })), grid), actions: [{ label: 'Cancel', value: false }, { label: 'Split', kind: 'primary', value: true }] });
    if (!ok) return; body.count = n; body.assignments = asg;
  }
  const r = await act(() => POST(`/orders/${order.id}/split`, body), mode === 'none' ? 'Split removed' : 'Bill split');
  if (r) done(r);
}

// ---------------- Payments ----------------
export function payScreen(order, done) {
  let o = order;
  const content = h('div.pay');
  const refresh = async () => { o = await GET(`/orders/${o.id}`); done(o); draw(); };
  function draw() {
    const open = o.status === 'open';
    fill(content, 
      h('div.pay-sum', h('div', h('span', 'Total'), h('b', money(o.totals.total))), h('div', h('span', 'Paid'), h('b', money(o.totals.paid))), h('div.due', h('span', 'Balance'), h('b', money(o.totals.balance)))),
      o.checks.length ? h('div.checks', o.checks.map((c) => h('div.check' + (c.balance <= 0 ? '.paid' : ''),
        h('div.check-h', h('b', c.label), h('span', money(c.amount_cents))),
        h('div.small.muted', c.items.map((i) => `${i.qty} x ${i.name}`).join(', ')),
        c.balance > 0 && open ? h('div.row', h('span', `Due ${money(c.balance)}`), h('button.btn.cash', { onclick: () => cash(c) }, 'Cash'), h('button.btn.card', { onclick: () => card(c) }, 'Card'), h('button.btn', { onclick: () => act(() => POST(`/orders/${o.id}/bill`, { idem: uid(), check_id: c.id }), 'Bill printed') }, 'Bill'))
          : h('div.row', h('span.badge.ready', 'PAID'), h('button.btn', { onclick: () => receipt(c.id) }, 'Print receipt'))))) : null,
      open ? h('div.row.wrap', h('button.btn', { onclick: () => splitDialog(o, (o2) => { o = o2; done(o2); draw(); }) }, o.checks.length ? 'Change split' : 'Split bill'),
        !o.checks.length || o.checks.every((c) => c.balance <= 0) || true ? [h('button.btn.cash.big', { onclick: () => cash(null) }, `Cash ${money(o.totals.balance)}`), h('button.btn.card.big', { onclick: () => card(null) }, `Card ${money(o.totals.balance)}`)] : null) : h('p.notice', `Order ${o.status}.`),
      o.payments.length ? h('table.grid', h('thead', h('tr', h('th', 'Time'), h('th', 'Method'), h('th', 'Bill'), h('th', 'Amount'), h('th', 'Status'), h('th', ''))), h('tbody', o.payments.map((p) => h('tr',
        h('td', fmtTime(p.created_at)), h('td', p.method + (p.card_last4 ? ` ****${p.card_last4}` : '') + (p.provider === 'mock' ? ' (DEMO)' : '')),
        h('td', o.checks.find((c) => c.id === p.check_id)?.label || 'Order'), h('td', money(p.amount_cents), p.change_cents ? h('div.small.muted', `change ${money(p.change_cents)}`) : null), h('td', p.status),
        h('td', p.status === 'approved' ? h('button.btn.small', { onclick: () => refund(p) }, 'Refund') : null))))) : null,
      o.payments.some((p) => p.status === 'approved') ? h('button.btn', { onclick: () => receipt(null) }, 'Print full receipt') : null);
  }
  async function cash(check) {
    const due = check ? Math.min(check.balance, o.totals.balance) : o.totals.balance;
    const rounded = state.config.settings.cash_rounding && due === o.totals.balance ? Math.round(due / 5) * 5 : due;
    const quick = [{ label: `Exact ${money(rounded)}`, value: (rounded / 100).toFixed(2) }, ...[20, 50, 100].filter((x) => x * 100 > rounded).map((x) => ({ label: `$${x}`, value: x }))];
    const tendered = await numberPrompt({ title: `Cash – ${check ? check.label : 'order'} – due ${money(rounded)}`, label: 'Amount tendered', money: true, quick });
    if (tendered == null) return;
    const r = await act(() => POST(`/orders/${o.id}/payments`, { method: 'cash', check_id: check?.id, amount_cents: due, tendered_cents: tendered, idempotency_key: uid() }));
    if (!r) return;
    await refresh();
    await modal({ title: 'Cash received', body: h('div.center', h('div.change', 'Change'), h('div.change-amt', money(r.payment.change_cents)), r.payment.rounding_cents ? h('p.muted', `Cash rounding ${money(r.payment.rounding_cents)}`) : null), actions: [{ label: 'No receipt', value: false }, { label: 'Print receipt', kind: 'primary', onClick: () => receipt(check?.id || null) }] });
  }
  async function card(check) {
    const due = check ? Math.min(check.balance, o.totals.balance) : o.totals.balance;
    const amt = await numberPrompt({ title: `Card – ${check ? check.label : 'order'}`, label: `Amount (max ${money(due)})`, value: (due / 100).toFixed(2), money: true });
    if (amt == null) return;
    toast(state.config.settings.card_provider === 'mock' ? 'DEMO card terminal: approving…' : 'Waiting for card terminal…', 'info');
    try {
      const r = await POST(`/orders/${o.id}/payments`, { method: 'card', check_id: check?.id, amount_cents: amt, idempotency_key: uid() });
      await refresh();
      await modal({ title: 'Card approved', body: h('p.center', `${money(r.payment.amount_cents)} · ****${r.payment.card_last4 || ''} ${r.payment.provider === 'mock' ? '(DEMO – no real charge)' : ''}`), actions: [{ label: 'No receipt', value: false }, { label: 'Print receipt', kind: 'primary', onClick: () => receipt(check?.id || null) }] });
    } catch (e) { showError(e); refresh(); }
  }
  async function receipt(checkId) { const r = await act(() => POST(`/orders/${o.id}/receipt`, { idem: uid(), check_id: checkId })); if (r) toast(`Receipt sent to ${r.printer}`, 'ok'); }
  async function refund(p) {
    const amt = await numberPrompt({ title: `Refund ${p.method} payment`, label: `Amount (max ${money(p.amount_cents)})`, value: (p.amount_cents / 100).toFixed(2), money: true });
    if (amt == null) return;
    let reason = '';
    const ok = await modal({ title: 'Refund reason', body: h('input', { oninput: (e) => (reason = e.target.value), placeholder: 'Reason (recorded in audit trail)' }), actions: [{ label: 'Refund', kind: 'danger', value: true }] });
    if (!ok) return;
    const key = uid();
    try { const r = await withApproval((ap) => POST(`/payments/${p.id}/refund`, { amount_cents: amt, reason, idempotency_key: key, ...ap }), 'Refunds need a manager PIN'); if (r) { toast(`Refunded ${money(amt)}`, 'ok'); refresh(); } } catch (e) { showError(e); }
  }
  draw();
  return modal({ title: `Payment – ${o.ref} #${o.number}`, body: content, wide: true });
}

// ---------------- Shift totals ----------------
export function shiftView() {
  const root = h('div.page');
  async function load() {
    const s = await GET('/shift').catch(showError); if (!s) return;
    fill(root, h('h1', `Shift totals – ${s.business_date}`), h('div.stat-grid',
      [['Sales (closed orders)', money(s.sales)], ['Orders closed', s.orders_closed], ['Covers', s.covers], ['Cash taken', money(s.cash)], ['Card taken', money(s.card)], ['Refunds', money(s.refunds)], ['Cash rounding', money(s.cash_rounding)], ['Open orders', s.open_orders], ['Outstanding balance', money(s.outstanding)]]
        .map(([l, v]) => h('div.stat', h('span', l), h('b', v)))));
  }
  const offs = ['orders', 'shift', 'reconcile'].map((s) => on(s, load));
  root.destroy = () => offs.forEach((f) => f());
  load(); return root;
}
