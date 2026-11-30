// Host stand: reservations, walk-ins, waitlist and seating.
import { h, clear, fill, state, GET, POST, PATCH, on, fmtTime, mins, can, uid, modal, stepper, toast, showError, act, STATUS_LABEL } from './core.js';
import { floorView } from './floor.js';

export function hostView() {
  const root = h('div.host');
  const left = h('div.host-left'), right = h('div.host-right');
  let seating = null; // { kind: 'reservation'|'waitlist'|'walkin', item }
  const banner = h('div.seat-banner');
  const floor = floorView({ compact: true, onTap: (t) => tapTable(t) });
  right.append(banner, floor);
  root.append(left, right);
  let resv = [], wait = [], date = null;

  async function load() {
    try {
      const d = date || new Date().toLocaleDateString('en-CA', { timeZone: state.config.settings.timezone });
      [resv, wait] = await Promise.all([GET(`/reservations?date=${d}`), GET('/waitlist')]);
      draw();
    } catch (e) { showError(e); }
  }
  function setSeating(s) {
    seating = s; clear(banner);
    if (s) banner.append(h('div.notice', `Choose a table for ${s.label}`, h('button.btn.small', { onclick: () => setSeating(null) }, 'Cancel')));
  }
  async function tapTable(t) {
    if (seating) {
      if (t.order_id) return toast(`Table ${t.number} is occupied`, 'warn');
      if (t.seats < seating.party && !(await modal({ title: 'Small table', body: h('p', `Table ${t.number} has ${t.seats} seats for a party of ${seating.party}.`), actions: [{ label: 'Choose another', value: false }, { label: 'Seat anyway', kind: 'primary', value: true }] }))) return;
      const s = seating; setSeating(null);
      if (s.kind === 'reservation') await act(() => POST(`/reservations/${s.item.id}/seat`, { table_id: t.id }), `${s.item.name} seated at table ${t.number}`);
      else if (s.kind === 'waitlist') await act(() => POST(`/waitlist/${s.item.id}/seat`, { table_id: t.id }), `${s.item.name} seated at table ${t.number}`);
      else await act(() => POST('/orders', { type: 'dine_in', table_id: t.id, guest_count: s.party }), `Walk-in seated at table ${t.number}`);
      return;
    }
    const actions = [];
    if (t.status === 'needs_reset') actions.push({ label: 'Mark reset', value: 'reset' });
    if (!t.order_id) actions.push({ label: 'Seat walk-in here', kind: 'primary', value: 'walkin' });
    const c = await modal({ title: `Table ${t.number} – ${STATUS_LABEL[t.status]}`, body: h('div.kv',
      [h('b', 'Seats'), h('span', t.seats)], t.guests ? [h('b', 'Guests'), h('span', t.guests)] : null, t.server ? [h('b', 'Server'), h('span', t.server)] : null,
      t.seated_at ? [h('b', 'Seated'), h('span', `${mins(t.seated_at)} min ago`)] : null, t.progress ? [h('b', 'Kitchen'), h('span', `${t.progress.preps_ready}/${t.progress.preps_total} ready`)] : null,
      t.bill_requested ? [h('b', 'Bill'), h('span', 'Requested')] : null,
      t.next_reservation ? [h('b', 'Next booking'), h('span', `${t.next_reservation.name} (${t.next_reservation.party_size}) at ${fmtTime(t.next_reservation.at)}`)] : null), actions });
    if (c === 'reset') act(() => POST(`/tables/${t.id}/reset`), 'Table reset');
    if (c === 'walkin') { let g = Math.min(2, t.seats); if (await modal({ title: `Walk-in at table ${t.number}`, body: h('div.center', stepper(g, 1, 40, (v) => (g = v))), actions: [{ label: 'Seat', kind: 'primary', value: true }] })) act(() => POST('/orders', { type: 'dine_in', table_id: t.id, guest_count: g }), 'Seated'); }
  }
  async function editReservation(r = {}) {
    const f = { name: r.name || '', phone: r.phone || '', party_size: r.party_size || 2, at: r.at ? toLocalInput(r.at) : toLocalInput(new Date(Date.now() + 3600e3).toISOString()), table_id: r.table_id || '', notes: r.notes || '' };
    const tables = state.config.tables;
    const ok = await modal({ title: r.id ? 'Edit reservation' : 'New reservation', body: h('div.form',
      h('label', 'Name', h('input', { value: f.name, oninput: (e) => (f.name = e.target.value) })),
      h('label', 'Phone', h('input', { type: 'tel', value: f.phone, oninput: (e) => (f.phone = e.target.value) })),
      h('label', 'Party size'), stepper(f.party_size, 1, 40, (v) => (f.party_size = v)),
      h('label', 'Date & time', h('input', { type: 'datetime-local', value: f.at, oninput: (e) => (f.at = e.target.value) })),
      h('label', 'Table', h('select', { onchange: (e) => (f.table_id = e.target.value) }, h('option', { value: '' }, 'Assign later'), tables.map((t) => h('option', { value: t.id, selected: t.id === f.table_id }, `Table ${t.number} (${t.seats}) – ${state.config.areas.find((a) => a.id === t.area_id)?.name}`)))),
      h('label', 'Notes', h('input', { value: f.notes, oninput: (e) => (f.notes = e.target.value) }))),
    actions: [{ label: 'Cancel', value: false }, { label: 'Save', kind: 'primary', value: true }] });
    if (!ok) return;
    const body = { ...f, at: new Date(f.at).toISOString(), table_id: f.table_id ? Number(f.table_id) : null };
    await act(() => (r.id ? PATCH(`/reservations/${r.id}`, body) : POST('/reservations', body)), 'Reservation saved');
  }
  async function addWait() {
    const f = { name: '', phone: '', party_size: 2, quoted_min: 15 };
    const ok = await modal({ title: 'Add to waitlist', body: h('div.form', h('label', 'Name', h('input', { oninput: (e) => (f.name = e.target.value) })), h('label', 'Phone', h('input', { type: 'tel', oninput: (e) => (f.phone = e.target.value) })), h('label', 'Party size'), stepper(2, 1, 40, (v) => (f.party_size = v)), h('label', 'Quoted wait (min)'), stepper(15, 0, 180, (v) => (f.quoted_min = v))), actions: [{ label: 'Add', kind: 'primary', value: true }] });
    if (ok) act(() => POST('/waitlist', f), 'Added to waitlist');
  }
  function draw() {
    const manage = can('host.manage');
    fill(left, 
      h('div.page-head', h('h2', 'Reservations'), h('input', { type: 'date', value: date || new Date().toLocaleDateString('en-CA', { timeZone: state.config.settings.timezone }), onchange: (e) => { date = e.target.value; load(); } }), manage ? h('button.btn.primary', { onclick: () => editReservation() }, '+ Booking') : null),
      h('div.list', resv.length ? resv.map((r) => h('div.list-row.r-' + r.status,
        h('div.lr-main', h('b', `${fmtTime(r.at)}  ${r.name}`), h('span', ` · ${r.party_size} guests · ${r.table_number ? 'Table ' + r.table_number : 'no table'}`), r.notes ? h('div.small.muted', r.notes) : null, h('div.small', r.status.toUpperCase(), r.phone ? ` · ${r.phone}` : '')),
        manage && r.status === 'booked' ? h('div.lr-act',
          h('button.btn.small.primary', { onclick: () => (r.table_id ? act(() => POST(`/reservations/${r.id}/seat`, {}), `${r.name} seated`).then((x) => !x && setSeating({ kind: 'reservation', item: r, party: r.party_size, label: r.name })) : setSeating({ kind: 'reservation', item: r, party: r.party_size, label: r.name })) }, 'Seat'),
          h('button.btn.small', { onclick: () => editReservation(r) }, 'Edit'),
          h('button.btn.small', { onclick: () => act(() => POST(`/reservations/${r.id}/print`, { idem: uid() }), 'Slip printed') }, 'Slip'),
          h('button.btn.small', { onclick: () => act(() => PATCH(`/reservations/${r.id}`, { status: 'no_show' })) }, 'No-show'),
          h('button.btn.small.danger', { onclick: () => act(() => PATCH(`/reservations/${r.id}`, { status: 'cancelled' })) }, 'Cancel')) : null)) : h('p.muted', 'No reservations for this day.')),
      h('div.page-head', h('h2', 'Waitlist'), manage ? h('button.btn', { onclick: addWait }, '+ Waitlist') : null, manage ? h('button.btn', { onclick: async () => { let g = 2; if (await modal({ title: 'Walk-in party', body: h('div.center', stepper(g, 1, 40, (v) => (g = v))), actions: [{ label: 'Choose table', kind: 'primary', value: true }] })) setSeating({ kind: 'walkin', party: g, label: `walk-in of ${g}` }); } }, 'Seat walk-in') : null),
      h('div.list', wait.filter((w) => w.status === 'waiting').map((w) => h('div.list-row',
        h('div.lr-main', h('b', w.name), h('span', ` · ${w.party_size} guests · waiting ${mins(w.created_at)} min (quoted ${w.quoted_min || '?'})`), w.phone ? h('div.small.muted', w.phone) : null),
        manage ? h('div.lr-act', h('button.btn.small.primary', { onclick: () => setSeating({ kind: 'waitlist', item: w, party: w.party_size, label: w.name }) }, 'Seat'),
          h('button.btn.small', { onclick: () => act(() => POST(`/waitlist/${w.id}/print`, { idem: uid() }), 'Slip printed') }, 'Slip'),
          h('button.btn.small.danger', { onclick: () => act(() => PATCH(`/waitlist/${w.id}`, { status: 'left' })) }, 'Remove')) : null)), !wait.some((w) => w.status === 'waiting') ? h('p.muted', 'Nobody waiting.') : null));
  }
  const toLocalInput = (iso) => { const d = new Date(iso); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; };
  const offs = ['host', 'floor', 'reconcile'].map((s) => on(s, load));
  root.destroy = () => { offs.forEach((f) => f()); floor.destroy(); };
  load();
  return root;
}
