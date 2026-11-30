// Seeds a fictional demo venue, "Masala Street Kitchen" (sample data – edit everything from the manager dashboard).
const crypto = require('crypto');

const SCRYPT = { N: 2048 };
function hashPin(pin) {
  const salt = crypto.randomBytes(8).toString('hex');
  return salt + ':' + crypto.scryptSync(String(pin), salt, 32, SCRYPT).toString('hex');
}

function seed(db) {
  if (db.get('SELECT 1 FROM staff LIMIT 1')) return false;
  db.tx(() => {
    const S = (k, v) => db.setSetting(k, v);
    // Fictional demo venue. Change everything in Manager → Venue settings.
    S('venue', { name: 'Masala Street Kitchen', address: '1 Example Lane, Canberra ACT 2600', phone: '(02) 6000 0000', abn: '00 000 000 000' });
    S('tagline', 'Indian street food, served with spice');
    S('opening_hours', 'Tue–Sun 11am–9:30pm · Mon 5pm–9:30pm');
    S('timezone', 'Australia/Sydney');
    S('currency', 'AUD');
    S('gst_rate', 10);
    S('prices_include_gst', true);
    S('cash_rounding', true);
    S('receipt_header', 'Indian Street Food\nGST-inclusive prices');
    S('receipt_footer', 'Thank you for dining with us!');
    S('expo_print', 'takeaway'); // none | takeaway | all
    S('reservation_hold_min', 60);
    S('pickup_base_min', 15);
    S('servers_can_take_payment', false);
    S('course_names', { 0: 'Drinks', 1: 'Starters', 2: 'Mains', 3: 'Desserts' });
    S('spice_levels', ['Mild', 'Medium', 'Spicy', 'Extra Spicy']);
    S('dietary_options', ['Jain (no onion/garlic)', 'Vegan', 'No onion', 'No garlic', 'Gluten-free', 'Less oil']);
    S('allergy_options', ['Nuts', 'Peanuts', 'Cashew', 'Dairy', 'Gluten', 'Ginger', 'Sesame', 'Mustard', 'Soy']);
    S('demo_mode', true);
    S('card_provider', 'mock');
    S('order_seq', 100);

    const P = (name, extra = {}) => db.insert('printers', { name, model: 'Simulated 80mm thermal', driver: 'simulated', paper_width: 80, ...extra });
    const pr = {
      front: P('Front Counter Printer'), floor: P('Floor Tablet Printer'), cashier: P('Cashier 2 Printer'), patio: P('Outdoor Service Printer'),
      host: P('Host Stand Printer', { paper_width: 58, model: 'Simulated 58mm thermal' }), office: P('Office Printer'),
      tandoor: P('Tandoor Printer'), curry: P('Curry Line Printer'), rice: P('Rice & Biryani Printer'), chaat: P('Cold Prep Printer'),
      dosa: P('Dosa Station Printer'), wok: P('Chinese & Grill Printer'),
      bar: P('Bar Printer'), dessert: P('Dessert Printer'), expo: P('Expo & Packing Printer'),
    };
    db.update('printers', pr.tandoor, { fallback_printer_id: pr.expo });
    db.update('printers', pr.curry, { fallback_printer_id: pr.expo });

    const st = {};
    [['tandoor', 'Tandoor', 'TANDOOR', '#f4a261'], ['curry', 'Curry & Hot Line', 'CURRY', '#d9480f'], ['rice', 'Rice & Biryani', 'RICE', '#e9c46a'],
      ['chaat', 'Chaat & Cold Prep', 'CHAAT', '#8ecae6'], ['dosa', 'Dosa & South Indian', 'DOSA', '#c9a227'], ['wok', 'Bombay Chinese & Grill', 'WOK', '#7b5ea7'],
      ['bar', 'Bar & Beverages', 'BAR', '#2f6b3f'], ['dessert', 'Desserts', 'DESSERT', '#e07aa5'],
      ['expo', 'Expo & Packing', 'EXPO', '#1f2d44']].forEach(([k, name, code, color], i) => {
      st[k] = db.insert('stations', { name, code, color, printer_id: pr[k], is_expo: k === 'expo' ? 1 : 0, sort: i });
    });

    const main = db.insert('areas', { name: 'Main Dining', sort: 0 });
    const patio = db.insert('areas', { name: 'Outdoor', sort: 1 });
    for (let n = 1; n <= 12; n++) {
      const r = Math.floor((n - 1) / 4), c = (n - 1) % 4;
      const big = n === 9 || n === 10;
      db.insert('tables', { area_id: main, number: String(n), shape: n % 3 === 0 ? 'round' : big ? 'rect' : 'square', x: 40 + c * 170, y: 40 + r * 160, w: big ? 140 : 96, h: 96, seats: big ? 6 : n % 3 === 0 ? 2 : 4 });
    }
    for (let n = 20; n <= 25; n++) {
      const i = n - 20;
      db.insert('tables', { area_id: patio, number: String(n), shape: 'round', x: 40 + (i % 3) * 180, y: 40 + Math.floor(i / 3) * 170, w: 96, h: 96, seats: n === 25 ? 6 : 4 });
    }

    const G = (name, min, max, mods) => { const g = db.insert('modifier_groups', { name, min_select: min, max_select: max }); mods.forEach(([n, p]) => db.insert('modifiers', { group_id: g, name: n, price_cents: p })); return g; };
    const mg = {
      prep: G('Preparation', 0, 3, [['Make it Jain (no onion/garlic)', 0], ['Less oil', 0], ['No coriander', 0], ['Extra chutney', 0]]),
      dosa: G('Dosa options', 0, 3, [['Extra crispy', 0], ['Make it Jain', 0], ['Chutney on side', 0], ['Extra butter', 0]]),
      bread: G('Bread options', 0, 2, [['Extra butter', 0], ['Well done', 0], ['Cut in pieces', 0]]),
      drink: G('Drink options', 0, 2, [['Less sugar', 0], ['No ice', 0], ['Less ice', 0]]),
      tea: G('Tea / coffee options', 0, 2, [['Less sugar', 0], ['No sugar', 0], ['Extra strong', 0]]),
    };

    // Demo menu: [code, name, price, stations, flags ('s' = ask spice level), options]
    const MENU = [
      ['Street Chaat', 1, [
        ['CH1', 'Pani Puri (6 pcs)', 10.50, ['chaat'], 's'], ['CH2', 'Dahi Puri', 13.50, ['chaat'], 's'], ['CH3', 'Sev Puri', 13.00, ['chaat'], 's'],
        ['CH4', 'Papdi Chaat', 13.50, ['chaat'], 's'], ['CH5', 'Samosa Chaat', 14.50, ['chaat', 'curry'], 's'], ['CH6', 'Aloo Tikki Chaat', 14.50, ['chaat', 'curry'], 's'],
        ['CH7', 'Dahi Bhalla', 13.50, ['chaat']], ['CH8', 'Bhel Puri', 12.00, ['chaat'], 's']]],
      ['Mumbai Snacks', 1, [
        ['MB1', 'Pav Bhaji', 18.00, ['curry'], 's'], ['MB2', 'Cheese Pav Bhaji', 19.50, ['curry'], 's'], ['MB3', 'Vada Pav', 8.50, ['curry'], 's'],
        ['MB4', 'Butter Masala Vada Pav', 9.50, ['curry'], 's'], ['MB5', 'Samosa (2 pcs)', 7.50, ['curry']], ['MB6', 'Dabeli', 9.00, ['curry'], 's'],
        ['MB7', 'Misal Pav', 17.50, ['curry'], 's'], ['MB8', 'Tawa Pulao', 18.00, ['curry'], 's']]],
      ['Small Plates', 1, [
        ['SP1', 'Khaman Dhokla', 9.50, ['chaat']], ['SP2', 'Onion Bhaji', 11.50, ['curry']], ['SP3', 'Paneer Pakora', 14.00, ['curry']],
        ['SP4', 'Tandoori Paneer Tikka', 19.50, ['tandoor'], 's'], ['SP5', 'Tandoori Soya Chaap', 21.00, ['tandoor'], 's'], ['SP6', 'Hara Bhara Kebab', 16.50, ['tandoor'], '', { sold_out: 1 }]]],
      ['Dosa & South Indian', 2, [
        ['DS1', 'Plain Dosa', 13.00], ['DS2', 'Masala Dosa', 16.50], ['DS3', 'Mysore Masala Dosa', 18.50], ['DS4', 'Cheese Dosa', 16.50], ['DS5', 'Paneer Dosa', 19.00],
        ['DS6', 'Rava Onion Dosa', 18.00], ['DS7', 'Podi Dosa', 16.50], ['DS8', 'Idli Sambhar (2 pcs)', 13.50], ['DS9', 'Medu Vada Sambhar (2 pcs)', 14.50], ['DS10', 'Onion Uttapam', 17.00],
      ].map(([c, n, p]) => [c, n, p, ['dosa'], 's', { groups: ['dosa'] }])],
      ['Curries', 2, [
        ['CU1', 'Paneer Butter Masala', 24.90], ['CU2', 'Palak Paneer', 24.90], ['CU3', 'Kadai Paneer', 24.90], ['CU4', 'Malai Kofta', 24.90], ['CU5', 'Chana Masala', 22.50],
        ['CU6', 'Dal Makhani', 21.50], ['CU7', 'Dal Tadka', 19.50], ['CU8', 'Mixed Veg Kolhapuri', 23.50], ['CU9', 'Bhindi Masala', 24.50],
      ].map(([c, n, p]) => [c, n, p, ['curry'], 's', { groups: ['prep'] }])],
      ['Breads', 2, [
        ['BR1', 'Tandoori Roti', 4.50], ['BR2', 'Butter Tandoori Roti', 5.50], ['BR3', 'Garlic Naan', 6.50], ['BR4', 'Plain Naan', 4.50], ['BR5', 'Butter Naan', 5.90],
        ['BR6', 'Cheese Naan', 6.90], ['BR7', 'Chilli Cheese Naan', 7.50], ['BR8', 'Lachha Paratha', 6.50], ['BR9', 'Aloo Paratha', 15.50],
      ].map(([c, n, p]) => [c, n, p, ['tandoor'], '', { groups: ['bread'] }])],
      ['Rice & Biryani', 2, [
        ['RC1', 'Veg Dum Biryani', 19.50, ['rice'], 's'], ['RC2', 'Paneer Biryani', 21.00, ['rice'], 's'], ['RC3', 'Steamed Basmati', 6.50, ['rice']], ['RC4', 'Jeera Rice', 8.00, ['rice']]]],
      ['Classic Meals', 2, [
        ['ML1', 'Chhole Bhature', 20.50, ['curry'], 's'], ['ML2', 'Puri Bhaji', 18.50, ['curry']],
        // Kulcha from the tandoor, chhole from the curry line: one item, two stations.
        ['ML3', 'Amritsari Kulcha with Chhole', 21.50, ['tandoor', 'curry'], 's'],
        // Combo: each component routes to its own station.
        ['ML4', 'Street Thali', 27.50, [], '', { combo: [['Dal of the day', 'curry'], ['Paneer curry', 'curry'], ['Jeera rice', 'rice'], ['Butter roti', 'tandoor', 2], ['Raita & salad', 'chaat'], ['Gulab jamun', 'dessert']] }],
        ['ML5', 'Mango Shrikhand Puri with Chaas', 19.50, [], '', { combo: [['Mango shrikhand', 'dessert'], ['Puri', 'curry', 3], ['Chaas', 'bar']] }]]],
      ['Indo-Chinese', 2, [
        ['IC1', 'Veg Manchow Soup', 9.50], ['IC2', 'Hakka Noodles', 18.00], ['IC3', 'Schezwan Noodles', 19.00], ['IC4', 'Veg Fried Rice', 18.00], ['IC5', 'Schezwan Fried Rice', 19.00],
        ['IC6', 'Gobi Manchurian (Dry)', 16.50], ['IC7', 'Chilli Paneer (Dry)', 17.50], ['IC8', 'Veg Manchurian (Gravy)', 18.50],
      ].map(([c, n, p]) => [c, n, p, ['wok'], 's', { groups: ['prep'] }])],
      ['Sandwiches & Wraps', 1, [
        ['SW1', 'Bombay Grilled Sandwich', 15.50, ['wok']], ['SW2', 'Paneer Tikka Toastie', 17.50, ['wok']], ['SW3', 'Aloo Tikki Wrap', 13.50, ['wok'], 's'],
        ['SW4', 'Chilli Paneer Wrap', 15.00, ['wok'], 's'], ['SW5', 'Masala Fries', 9.50, ['wok']]]],
      ['Kids', 2, [
        ['KD1', 'Kids Cheese Dosa', 12.50, ['dosa']], ['KD2', 'Kids Noodles', 12.50, ['wok']], ['KD3', 'Kids Butter Paneer & Rice', 14.50, ['curry', 'rice']]]],
      ['Hot Drinks', 0, [['HD1', 'Masala Tea', 5.50], ['HD2', 'South Indian Filter Coffee', 5.90], ['HD3', 'Ginger Tea', 5.50]].map(([c, n, p]) => [c, n, p, ['bar'], '', { groups: ['tea'] }])],
      ['Cold Drinks', 0, [
        ['DR1', 'Mango Lassi', 7.50], ['DR2', 'Sweet Lassi', 7.00], ['DR3', 'Salted Lassi', 6.50], ['DR4', 'Masala Chaas', 6.00], ['DR5', 'Nimbu Soda', 6.00],
        ['DR6', 'Jaljeera', 6.00], ['DR7', 'Rose Falooda', 12.00], ['DR8', 'Cold Coffee', 9.50], ['DR9', 'Mango Milkshake', 10.50], ['DR10', 'Soft Drink (can)', 3.80],
        ['DR11', 'Sparkling Water', 4.50], ['DR12', 'Mint Mojito (mocktail)', 9.90],
      ].map(([c, n, p]) => [c, n, p, ['bar'], '', { groups: ['drink'] }])],
      ['Desserts', 3, [
        ['DE1', 'Gulab Jamun', 8.90], ['DE2', 'Rasmalai', 10.50], ['DE3', 'Gajar Halwa', 9.50], ['DE4', 'Mango Kulfi', 6.50], ['DE5', 'Pistachio Kulfi', 6.50],
        ['DE6', 'Kulfi Falooda', 12.50], ['DE7', 'Sizzling Brownie with Ice Cream', 14.50],
      ].map(([c, n, p]) => [c, n, p, ['dessert']])],
      // Pre-packed counter sweets are picked at expo, not cooked.
      ['Sweet Counter', 3, [
        ['SC1', 'Kaju Katli 250g', 9.50], ['SC2', 'Mixed Sweets 250g', 9.00], ['SC3', 'Mixed Sweets 500g', 18.00], ['SC4', 'Motichoor Ladoo 3 pcs', 9.00],
        ['SC5', 'Milk Cake 250g', 9.50], ['SC6', 'Jalebi 250g', 8.50], ['SC7', 'Namkeen Mix 200g', 6.50],
      ].map(([c, n, p]) => [c, n, p, ['expo']])],
      ['Extras', 2, [
        ['EX1', 'Papad', 2.00, ['chaat']], ['EX2', 'Masala Papad', 7.00, ['chaat']], ['EX3', 'Raita', 4.00, ['chaat']], ['EX4', 'Onion Salad', 6.50, ['chaat']],
        ['EX5', 'Extra Pav', 2.00, ['curry']], ['EX6', 'Extra Sambhar', 5.00, ['dosa']], ['EX7', 'Extra Bhatura', 6.00, ['curry']]]],
    ];
    let sort = 0;
    MENU.forEach(([catName, course, items], ci) => {
      const catId = db.insert('categories', { name: catName, sort: ci, default_course: course });
      for (const [code, name, price, stations, flags = '', o = {}] of items) {
        const id = db.insert('menu_items', { category_id: catId, code, name, price_cents: Math.round(price * 100), course: o.course ?? course, has_spice: flags.includes('s') ? 1 : 0, is_combo: o.combo ? 1 : 0, sold_out: o.sold_out || 0, sort: sort++ });
        stations.forEach((s) => db.insert('item_stations', { item_id: id, station_id: st[s] }));
        (o.groups || []).forEach((g) => db.insert('item_modifier_groups', { item_id: id, group_id: mg[g] }));
        (o.combo || []).forEach(([n, s, q = 1]) => db.insert('combo_components', { combo_item_id: id, name: n, station_id: st[s], qty: q }));
      }
    });

    const staff = [['Anika (Manager)', '1111', 'manager'], ['Ben (Cashier)', '2222', 'cashier'], ['Priya (Server)', '3333', 'server'],
      ['Sam (Host)', '4444', 'host'], ['Ravi (Kitchen)', '5555', 'kitchen'], ['Mei (Expo)', '6666', 'expo']];
    staff.forEach(([name, pin, role]) => db.insert('staff', { name, pin_hash: hashPin(pin), role }));

    const D = (name, code, role, printer, station) => db.insert('devices', { name, code, role, printer_id: printer, station_id: station });
    D('Main POS (front counter)', 'POS-MAIN', 'main_pos', pr.front);
    const floorDev = D('Server POS (floor tablet)', 'POS-FLOOR', 'server_pos', pr.floor);
    db.insert('device_area_printers', { device_id: floorDev, area_id: patio, printer_id: pr.patio });
    D('Secondary Cashier', 'CASHIER-2', 'cashier', pr.cashier);
    D('Host Stand', 'HOST', 'host', pr.host);
    D('Tandoor Display', 'KDS-TANDOOR', 'kds', pr.tandoor, st.tandoor);
    D('Curry Line Display', 'KDS-CURRY', 'kds', pr.curry, st.curry);
    D('Rice & Biryani Display', 'KDS-RICE', 'kds', pr.rice, st.rice);
    D('Cold Prep Display', 'KDS-CHAAT', 'kds', pr.chaat, st.chaat);
    D('Dosa Display', 'KDS-DOSA', 'kds', pr.dosa, st.dosa);
    D('Chinese & Grill Display', 'KDS-WOK', 'kds', pr.wok, st.wok);
    D('Bar Display', 'KDS-BAR', 'kds', pr.bar, st.bar);
    D('Dessert Display', 'KDS-DESSERT', 'kds', pr.dessert, st.dessert);
    D('Expo & Packing', 'EXPO', 'expo', pr.expo, st.expo);
    D('Manager Office', 'OFFICE', 'manager', pr.office);

    // Reservations relative to seed time: Table 5 soon (shows Reserved), Table 8 later tonight (stays Available now).
    const at = (min) => new Date(Date.now() + min * 60000).toISOString();
    const tableId = (n) => db.get('SELECT id FROM tables WHERE number=?', String(n)).id;
    db.insert('reservations', { name: 'Sharma', phone: '0400 111 222', party_size: 4, at: at(30), table_id: tableId(5), notes: 'Anniversary', created_at: at(0) });
    db.insert('reservations', { name: 'Nguyen', phone: '0400 333 444', party_size: 2, at: at(180), table_id: tableId(8), created_at: at(0) });
    db.insert('reservations', { name: 'Patel family', phone: '0400 555 666', party_size: 6, at: at(60 * 24), table_id: tableId(9), notes: 'High chair', created_at: at(0) });
    db.insert('waitlist', { name: 'Walk-in: Lee', phone: '0400 777 888', party_size: 3, quoted_min: 15, created_at: at(-5) });
  });
  return true;
}

function checkPin(pin, stored) {
  const [salt, hash] = String(stored).split(':');
  const h = crypto.scryptSync(String(pin), salt, 32, SCRYPT);
  return crypto.timingSafeEqual(h, Buffer.from(hash, 'hex'));
}

module.exports = { seed, hashPin, checkPin };

if (require.main === module) {
  const fs = require('fs');
  const file = process.env.DB_FILE || require('path').join(__dirname, '..', 'data', 'restaurant.db');
  if (process.argv.includes('--reset')) for (const f of [file, file + '-wal', file + '-shm']) fs.rmSync(f, { force: true });
  const db = require('./db').open(file);
  console.log(seed(db) ? `Seeded demo data into ${file}` : `Database ${file} already has data (use --reset to wipe)`);
}
