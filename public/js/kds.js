// Kitchen / bar station displays and the Expo screen.
import { h, clear, fill, state, GET, POST, on, money, elapsed, mins, fmtTime, courseName, can, uid, modal, toast, showError, act } from './core.js';

const NEXT = { queued: 'preparing', preparing: 'ready', ready: 'queued' };
const KIND_LABEL = { NEW: 'NEW', ADDITION: 'ADDITION', AMENDMENT: 'AMENDMENT', VOID: 'VOID' };

function printBadge(job) {
  if (!job) return null;
  if (job.status === 'printed' || job.status === 'sent') return h('span.pbadge.ok', job.status === 'printed' ? '🖨 printed' : '🖨 sent');
  if (job.status === 'pending') return h('span.pbadge', '🖨 queued');
  return h('span.pbadge.bad', `🖨 ${job.status.toUpperCase()}`);
}
async function printProblem(job, reload) {
  const printers = state.config.printers;
  const choice = await modal({ title: 'Ticket did not print', body: h('div', h('p', job.error || 'Printer problem'), h('p.muted', 'The ticket stays on this screen. Retry sends the same job again (no duplicate). Reroute sends it to another printer.')),
    actions: [{ label: 'Retry', kind: 'primary', value: 'retry' }, ...printers.filter((p) => p.id !== job.printer_id && p.online).slice(0, 4).map((p) => ({ label: `Send to ${p.name}`, value: 'p' + p.id }))] });
  if (choice === 'retry') await act(() => POST(`/print-jobs/${job.id}/retry`), 'Retrying print');
  else if (choice) await act(() => POST(`/print-jobs/${job.id}/reroute`, { printer_id: Number(choice.slice(1)) }), 'Rerouted');
  reload();
}

export function kdsView({ stationId }) {
  const root = h('div.kds');
  let data = null, showRecent = false, timer;
  async function load() { try { data = await GET(`/kds/${stationId}`); draw(); } catch (e) { showError(e); } }
  function card(t, recent) {
    const age = mins(t.created_at);
    const lines = t.preps;
    return h('div.ticket.kind-' + t.kind + (age >= 20 ? '.late' : age >= 10 ? '.warn' : '') + (recent ? '.done' : ''),
      h('div.tkt-head',
        h('div.tkt-ref', h('b', t.order.ref), t.table_changed || t.order.moved_from ? h('span.moved', `MOVED from ${t.order.moved_from}`) : null),
        h('div.tkt-meta', h('span.kind', KIND_LABEL[t.kind]), h('span', `#${t.order.number}`), h('span.timer', { 'data-since': t.created_at }, elapsed(t.created_at)))),
      t.note ? h('div.tkt-note', t.note) : null,
      h('div.tkt-lines', lines.map((p) => {
        const d = p.detail; const dead = ['voided', 'superseded'].includes(p.status);
        return h('button.tkt-line.s-' + p.status + (p.line_kind === 'VOID' ? '.void' : ''), { disabled: dead || recent || !can('kds.update'), onclick: () => act(() => POST(`/preps/${p.id}/status`, { status: NEXT[p.status] })) },
          h('div.tl-main', h('span.tl-qty', p.qty), h('span.tl-label', p.line_kind === 'VOID' ? `VOID ${p.label}` : p.label), d.seat ? h('span.seat-tag', `S${d.seat}`) : null, h('span.tl-status', dead ? (p.status === 'superseded' ? 'CHANGED' : 'VOIDED') : p.line_kind === 'VOID' ? (p.status === 'ready' ? 'ACK' : 'TAP TO ACK') : p.status.toUpperCase())),
          d.was ? h('div.tl-sub', `WAS: ${d.was}`) : null,
          [...(d.mods || []), d.spice && `Spice: ${d.spice}`, d.dietary && `Diet: ${d.dietary}`].filter(Boolean).length ? h('div.tl-sub', [...(d.mods || []), d.spice && `Spice: ${d.spice}`, d.dietary && `Diet: ${d.dietary}`].filter(Boolean).join(' · ')) : null,
          d.notes ? h('div.tl-note', `Note: ${d.notes}`) : null,
          d.allergy ? h('div.tl-allergy', `⚠ ALLERGY: ${d.allergy}`) : null,
          h('div.tl-course', courseName(d.course)));
      })),
      h('div.tkt-foot',
        t.print_job && !['printed', 'sent', 'pending'].includes(t.print_job.status) ? h('button.pbadge.bad', { onclick: () => printProblem(t.print_job, load) }, `🖨 ${t.print_job.status.toUpperCase()} – fix`) : printBadge(t.print_job),
        recent ? h('button.btn.small', { onclick: () => act(() => POST(`/tickets/${t.id}/recall`), 'Ticket recalled') }, 'Recall')
          : h('span.row', can('print.reprint') ? h('button.btn.small', { onclick: () => act(() => POST(`/tickets/${t.id}/reprint`, { idem: uid() }), 'Reprint sent (labelled REPRINT)') }, 'Reprint') : null,
            lines.some((p) => p.status === 'queued' && p.line_kind !== 'VOID') ? h('button.btn.small', { onclick: () => Promise.all(lines.filter((p) => p.status === 'queued' && p.line_kind !== 'VOID').map((p) => POST(`/preps/${p.id}/status`, { status: 'preparing' }))).catch(showError) }, 'Start all') : null,
            h('button.btn.small.primary', { onclick: () => act(() => POST(`/tickets/${t.id}/bump`)) }, 'All ready ✓'))));
  }
  function draw() {
    const st = data.station;
    fill(root, 
      h('div.kds-head', { style: { borderColor: st.color } }, h('h1', st.name), h('span.muted', `${data.active.length} active`),
        h('button.btn' + (showRecent ? '.on' : ''), { onclick: () => { showRecent = !showRecent; draw(); } }, showRecent ? 'Hide completed' : `Recall (${data.recent.length})`)),
      showRecent ? h('div.kds-recent', data.recent.length ? data.recent.map((t) => card(t, true)) : h('p.muted', 'No recently completed tickets.')) : null,
      h('div.kds-grid', data.active.length ? data.active.map((t) => card(t, false)) : h('div.kds-empty', 'All clear ✓')));
  }
  timer = setInterval(() => root.querySelectorAll('.timer').forEach((el) => (el.textContent = elapsed(el.dataset.since))), 1000);
  const offs = ['kds', 'print', 'reconcile', 'orders'].map((s) => on(s, load));
  root.destroy = () => { clearInterval(timer); offs.forEach((f) => f()); };
  load();
  return root;
}

export function expoView() {
  const root = h('div.kds.expo');
  let orders = [], timer;
  async function load() { try { orders = await GET('/expo'); draw(); } catch (e) { showError(e); } }
  function draw() {
    fill(root, h('div.kds-head', h('h1', 'Expo – all orders'), h('span.muted', `${orders.length} in progress`)),
      h('div.kds-grid', !orders.length ? h('div.kds-empty', 'No orders in progress') : orders.map((o) => h('div.ticket.expo-card' + (o.all_ready ? '.allready' : '') + (o.expo_status === 'ready' ? '.called' : ''),
        h('div.tkt-head', h('div.tkt-ref', h('b', o.ref), o.moved_from ? h('span.moved', `MOVED from ${o.moved_from}`) : null), h('div.tkt-meta', h('span', `#${o.number}`), o.type !== 'dine_in' && o.pickup_time ? h('span', `pickup ${o.pickup_time}`) : null, h('span.timer', { 'data-since': o.first_sent_at }, elapsed(o.first_sent_at)))),
        h('div.progress', o.progress.map((p) => h('div.prog-row', h('span.prog-name', p.name), h('div.prog-bar', h('i', { style: { width: (p.ready / p.total) * 100 + '%', background: p.color } })), h('span.prog-n', `${p.ready}/${p.total}`)))),
        h('div.tkt-lines', o.lines.map((l) => h((l.at_expo && can('kds.update') ? 'button' : 'div') + '.tkt-line.s-' + l.status + (l.at_expo ? '.at-expo' : ''), l.at_expo && can('kds.update') ? { onclick: () => act(() => POST(`/preps/${l.id}/status`, { status: l.status === 'ready' ? 'queued' : 'ready' })) } : null, h('div.tl-main', h('span.tl-qty', l.qty), h('span.tl-label', l.label), l.seat ? h('span.seat-tag', `S${l.seat}`) : null, h('span.tl-status', l.status.toUpperCase())), h('div.tl-sub', l.station, l.at_expo && l.status !== 'ready' ? ' · tap when picked' : ''), l.allergy ? h('div.tl-allergy', `⚠ ALLERGY: ${l.allergy}`) : null))),
        h('div.tkt-foot', o.expo_status === 'ready' ? h('span.badge.ready', 'CALLED – READY TO SERVE') : null,
          can('expo.update') ? (o.type === 'dine_in'
            ? [o.expo_status !== 'ready' ? h('button.btn.small.primary', { onclick: () => act(() => POST(`/orders/${o.id}/expo`, { status: 'ready' }), 'Marked ready to serve') }, 'Ready to serve') : null, h('button.btn.small', { onclick: () => act(() => POST(`/orders/${o.id}/expo`, { status: 'served' }), 'Served') }, 'Served')]
            : [h('button.btn.small', { onclick: () => act(() => POST(`/orders/${o.id}/packing-slip`, { idem: uid() }), 'Packing slip printed') }, 'Packing slip'), h('button.btn.small.primary', { onclick: () => act(() => POST(`/orders/${o.id}/expo`, { status: 'packed' }), 'Packed') }, 'Packed ✓')]) : null)))));
  }
  timer = setInterval(() => root.querySelectorAll('.timer').forEach((el) => (el.textContent = elapsed(el.dataset.since))), 1000);
  const offs = ['kds', 'orders', 'reconcile'].map((s) => on(s, load));
  root.destroy = () => { clearInterval(timer); offs.forEach((f) => f()); };
  load();
  return root;
}
