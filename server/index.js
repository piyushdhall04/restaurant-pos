// Entry point: `npm start`
const http = require('http');
const path = require('path');
const os = require('os');
const { open } = require('./db');
const { seed } = require('./seed');
const { createApp } = require('./app');

const DB_FILE = process.env.DB_FILE || path.join(__dirname, '..', 'data', 'restaurant.db');
const PORT = Number(process.env.PORT || 3000);

const db = open(DB_FILE);
if (seed(db)) console.log('First run: seeded the demo restaurant "Masala Street Kitchen".');
const { app, attach } = createApp(db);
const server = http.createServer(app);
attach(server);
server.listen(PORT, '0.0.0.0', () => {
  const ips = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
  console.log(`\nRestaurant POS running.\n  This computer:  http://localhost:${PORT}`);
  for (const ip of ips) console.log(`  Other screens:  http://${ip}:${PORT}`);
  console.log(`  Database:       ${DB_FILE}\n`);
});
