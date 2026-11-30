// Live seating map, shared by every screen. Editing rights are decided by the caller + server.
import { h, clear, fill, state, GET, on, money, mins, fmtTime, STATUS_LABEL } from './core.js';

let currentArea = Number(sessionStorage.getItem('pos.area')) || null;

export function floorView({ onTap, title, compact = false, extra } = {}) {
  const root = h('div.floor-view');
  let tables = [];
  async function load() { try { tables = await GET('/floor'); draw(); } catch (e) { fill(root, h('p.error', e.message)); } }
  function draw() {
    const areas = state.config.areas;
    if (!areas.find((a) => a.id === currentArea)) currentArea = areas[0]?.id;
    clear(root);
    const counts = {}; tables.forEach((t) => (counts[t.status] = (counts[t.status] || 0) + 1));
    root.append(h('div.floor-head',
      h('div.tabs', areas.map((a) => h('button.tab' + (a.id === currentArea ? '.on' : ''), { onclick: () => { currentArea = a.id; sessionStorage.setItem('pos.area', a.id); draw(); } }, a.name,
        h('span.count', tables.filter((t) => t.area_id === a.id && t.order_id).length + '/' + tables.filter((t) => t.area_id === a.id).length)))),
      extra || null,
      h('div.legend', Object.entries(STATUS_LABEL).map(([k, l]) => h('span.legend-item.st-' + k, l, counts[k] ? ` ${counts[k]}` : '')))));
    const inArea = tables.filter((t) => t.area_id === currentArea);
    const W = Math.max(1000, ...inArea.map((t) => t.x + t.w + 40)), H = Math.max(560, ...inArea.map((t) => t.y + t.h + 40));
    const canvas = h('div.floor-canvas', { style: { aspectRatio: `${W} / ${H}` } });
    for (const t of inArea) {
      const el = h('button.table.shape-' + t.shape + '.st-' + t.status, {
        style: { left: (t.x / W) * 100 + '%', top: (t.y / H) * 100 + '%', width: (t.w / W) * 100 + '%', height: (t.h / H) * 100 + '%' },
        onclick: () => onTap && onTap(t, load), 'aria-label': `Table ${t.number}, ${STATUS_LABEL[t.status]}`,
      },
      h('span.t-num', t.joined || t.number),
      h('span.t-status', STATUS_LABEL[t.status]),
      t.order_id ? h('span.t-meta', [t.guests ? `${t.guests} guests` : null, t.seated_at ? `${mins(t.seated_at)}m` : null, t.progress?.preps_total ? `${t.progress.preps_ready}/${t.progress.preps_total} ready` : null].filter(Boolean).join(' · ')) : h('span.t-meta', `${t.seats} seats`),
      !compact && t.balance != null ? h('span.t-money', money(t.balance)) : null,
      t.next_reservation && t.status !== 'reserved' ? h('span.t-next', `Booked ${fmtTime(t.next_reservation.at)}`) : null,
      t.status === 'reserved' && t.next_reservation ? h('span.t-next', `${t.next_reservation.name} ${fmtTime(t.next_reservation.at)}`) : null);
      canvas.append(el);
    }
    root.append(h('div.floor-wrap', canvas));
  }
  const offs = ['floor', 'orders', 'configReady'].map((s) => on(s, load));
  root.destroy = () => offs.forEach((f) => f());
  root.reload = load;
  load();
  return root;
}
