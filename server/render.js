// Plain-text renderers for thermal printers (80mm = 48 cols, 58mm = 32 cols).
const money = (c) => (c < 0 ? '-' : '') + '$' + (Math.abs(c) / 100).toFixed(2);
const cols = (width) => (width && width <= 58 ? 32 : 48);
const line = (w, ch = '-') => ch.repeat(w);
const center = (w, s) => { s = String(s); const p = Math.max(0, Math.floor((w - s.length) / 2)); return ' '.repeat(p) + s; };
const lr = (w, l, r) => { l = String(l); r = String(r); const gap = w - l.length - r.length; return gap >= 1 ? l + ' '.repeat(gap) + r : l.slice(0, w - r.length - 1) + ' ' + r; };
const wrap = (w, s, indent = '') => {
  const out = []; let cur = '';
  for (const word of String(s).split(/\s+/)) {
    if ((cur + ' ' + word).trim().length > w - indent.length) { if (cur) out.push(indent + cur); cur = word; }
    else cur = (cur + ' ' + word).trim();
  }
  if (cur) out.push(indent + cur);
  return out;
};
const fmtTime = (iso, tz) => new Date(iso).toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit', timeZone: tz });
const fmtDateTime = (iso, tz) => new Date(iso).toLocaleString('en-AU', { dateStyle: 'short', timeStyle: 'short', timeZone: tz });

function header(w, { reprint, title }) {
  const out = [];
  if (reprint) out.push(center(w, '*** REPRINT ***'), center(w, reprint === true ? '' : reprint));
  if (title) out.push(center(w, title));
  return out.filter((l) => l.trim() !== '' || !reprint);
}

// Kitchen / bar prep ticket.
function prepTicket({ width, station, ticket, order, ref, preps, tz, courseNames, reprint }) {
  const w = cols(width), out = [];
  if (reprint) out.push(center(w, '*** REPRINT ***'), center(w, reprint === true ? '' : reprint));
  const kindBanner = { NEW: 'NEW ORDER', ADDITION: '+++ ADDITION +++', AMENDMENT: '~~~ AMENDMENT ~~~', VOID: 'XXX VOID XXX' }[ticket.kind] || ticket.kind;
  out.push(center(w, station.name.toUpperCase()), center(w, kindBanner), line(w, '='));
  out.push(lr(w, `#${order.number}  ${ref}`, fmtTime(ticket.created_at, tz)));
  if (order.guest_count) out.push(`Guests: ${order.guest_count}`);
  if (ticket.note) out.push(...wrap(w, ticket.note));
  out.push(line(w));
  let lastCourse = null;
  for (const p of preps) {
    const d = p.detailObj || {};
    if (d.course !== lastCourse) { out.push(`-- ${courseNames[d.course] || 'Course ' + d.course} --`); lastCourse = d.course; }
    const prefix = p.line_kind === 'VOID' ? 'VOID ' : p.line_kind === 'AMENDMENT' ? 'NOW ' : '';
    out.push(...wrap(w, `${prefix}${p.qty} x ${p.label}${d.seat ? `  [S${d.seat}]` : ''}`));
    if (d.was) out.push(...wrap(w, `WAS: ${d.was}`, '   '));
    for (const m of d.mods || []) out.push(...wrap(w, `+ ${m}`, '   '));
    if (d.spice) out.push(`   Spice: ${d.spice}`);
    if (d.dietary) out.push(...wrap(w, `Diet: ${d.dietary}`, '   '));
    if (d.notes) out.push(...wrap(w, `Note: ${d.notes}`, '   '));
    if (d.allergy) out.push(line(w, '!'), ...wrap(w, `ALLERGY: ${String(d.allergy).toUpperCase()}`, '!! '), line(w, '!'));
  }
  out.push(line(w, '='), '');
  return out.join('\n');
}

function totalsBlock(w, t, settings) {
  const out = [];
  out.push(lr(w, 'Subtotal', money(t.subtotal)));
  if (t.discount) out.push(lr(w, 'Discount', money(-t.discount)));
  if (!settings.prices_include_gst) out.push(lr(w, `GST ${settings.gst_rate}%`, money(t.gst)));
  out.push(lr(w, 'TOTAL', money(t.total)));
  if (settings.prices_include_gst) out.push(lr(w, `Includes GST (${settings.gst_rate}%)`, money(t.gst)));
  return out;
}

function venueHeader(w, s) {
  const v = s.venue || {};
  const out = [center(w, v.name || 'Restaurant')];
  for (const l of [v.address, v.phone, v.abn ? `ABN ${v.abn}` : '', ...(String(s.receipt_header || '').split('\n'))]) if (l) out.push(center(w, l));
  return out;
}

function bill({ width, order, ref, lines, totals, check, settings, tz, reprint }) {
  const w = cols(width), out = [];
  if (reprint) out.push(center(w, '*** REPRINT ***'));
  out.push(...venueHeader(w, settings), line(w));
  out.push(center(w, check ? `BILL - ${check.label}` : 'BILL'), lr(w, `Order #${order.number}`, ref), fmtDateTime(new Date().toISOString(), tz), line(w));
  for (const l of lines) {
    out.push(lr(w, `${l.qty} x ${l.name}`.slice(0, w - 10), money(l.total)));
    for (const m of l.mods || []) out.push(`   + ${m}`);
  }
  out.push(line(w));
  if (check) { out.push(lr(w, 'This bill', money(check.amount_cents))); if (check.paid) out.push(lr(w, 'Paid', money(-check.paid))); out.push(lr(w, 'AMOUNT DUE', money(check.amount_cents - (check.paid || 0)))); }
  else { out.push(...totalsBlock(w, totals, settings)); if (totals.paid) out.push(lr(w, 'Paid', money(-totals.paid))); out.push(lr(w, 'AMOUNT DUE', money(totals.balance))); }
  out.push(line(w), center(w, 'Not a tax invoice until paid'), '');
  return out.join('\n');
}

function receipt({ width, order, ref, lines, totals, payment, payments, check, settings, tz, reprint }) {
  const w = cols(width), out = [];
  if (reprint) out.push(center(w, '*** REPRINT / COPY ***'));
  out.push(...venueHeader(w, settings), line(w), center(w, 'TAX INVOICE'));
  out.push(lr(w, `Order #${order.number}`, ref), fmtDateTime(payment.created_at, tz), line(w));
  if (check) {
    out.push(center(w, check.label));
    for (const l of check.lines || []) out.push(lr(w, `${l.qty} x ${l.name}`.slice(0, w - 10), money(l.total)));
    out.push(line(w), lr(w, 'Bill total', money(check.amount_cents)));
    const gst = Math.round(check.amount_cents * settings.gst_rate / (100 + settings.gst_rate));
    out.push(lr(w, `Includes GST`, money(gst)));
  } else {
    for (const l of lines) out.push(lr(w, `${l.qty} x ${l.name}`.slice(0, w - 10), money(l.total)));
    out.push(line(w), ...totalsBlock(w, totals, settings));
  }
  out.push(line(w));
  for (const p of payments) {
    const label = p.method === 'cash' ? 'Cash' : `Card${p.card_last4 ? ' ****' + p.card_last4 : ''}`;
    out.push(lr(w, p.status === 'refund' ? `REFUND ${label}` : label, money(p.amount_cents)));
    if (p.rounding_cents) out.push(lr(w, '  Cash rounding', money(p.rounding_cents)));
    if (p.tendered_cents) out.push(lr(w, '  Tendered', money(p.tendered_cents)), lr(w, '  Change', money(p.change_cents)));
    if (p.provider === 'mock') out.push('  (DEMO card - mock adapter)');
  }
  out.push(lr(w, 'Balance', money(totals.balance)), line(w));
  for (const l of String(settings.receipt_footer || 'Thank you!').split('\n')) out.push(center(w, l));
  out.push('');
  return out.join('\n');
}

function packing({ width, order, ref, items, tz, reprint }) {
  const w = cols(width), out = [];
  if (reprint) out.push(center(w, '*** REPRINT ***'));
  out.push(center(w, order.type === 'dine_in' ? 'ORDER COPY (EXPO)' : 'PACKING SLIP'), line(w, '='));
  out.push(lr(w, `#${order.number}  ${ref}`, fmtTime(new Date().toISOString(), tz)));
  if (order.customer_phone) out.push(`Ph: ${order.customer_phone}`);
  if (order.pickup_time) out.push(`Pickup: ${order.pickup_time}`);
  out.push(line(w));
  for (const i of items) {
    out.push(`[ ] ${i.qty} x ${i.name}${i.seat ? ` [S${i.seat}]` : ''}`);
    if (i.allergy) out.push(`    ALLERGY: ${String(i.allergy).toUpperCase()}`);
  }
  out.push(line(w, '='), '');
  return out.join('\n');
}

function slip({ width, kind, data, tz, venue }) {
  const w = cols(width), out = [center(w, venue || ''), center(w, kind === 'reservation' ? 'RESERVATION' : 'WAITLIST'), line(w)];
  out.push(`Name:  ${data.name}`, `Party: ${data.party_size}`);
  if (data.phone) out.push(`Phone: ${data.phone}`);
  if (kind === 'reservation') out.push(`Time:  ${fmtDateTime(data.at, tz)}`, `Table: ${data.table_number || 'TBA'}`);
  else out.push(`Added: ${fmtTime(data.created_at, tz)}`, `Quote: ~${data.quoted_min || '?'} min`);
  if (data.notes) out.push(...wrap(w, `Notes: ${data.notes}`));
  out.push(line(w), '');
  return out.join('\n');
}

function testPage({ width, printer, device, tz }) {
  const w = cols(width);
  return [center(w, 'TEST PRINT'), line(w), `Printer: ${printer.name}`, `Model:   ${printer.model || '-'}`, `Driver:  ${printer.driver}`,
    `Paper:   ${printer.paper_width}mm (${w} cols)`, device ? `Device:  ${device.name}` : '', `Time:    ${fmtDateTime(new Date().toISOString(), tz)}`,
    line(w), '0123456789'.repeat(5).slice(0, w), line(w), ''].filter((l) => l !== '').join('\n');
}

module.exports = { prepTicket, bill, receipt, packing, slip, testPage, money };
