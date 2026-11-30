// Durable print queue + printer drivers.
// Jobs are rows in print_jobs with a UNIQUE idempotency key, so a retried HTTP request
// or a repeated event can never create a second job for the same document.
const net = require('net');

const now = () => new Date().toISOString();

// ---- Drivers -------------------------------------------------------------
// Each driver resolves { status: 'printed' | 'sent' } or throws an Error with .status = 'failed' | 'unknown'.
const drivers = {
  // In-process simulated printer for development and demos. Honours the printer's
  // `online` flag so a disconnect can be simulated from the manager dashboard.
  async simulated(printer, job) {
    await new Promise((r) => setTimeout(r, 120));
    if (!printer.online) { const e = new Error('Printer offline (simulated disconnect)'); e.status = 'failed'; throw e; }
    return { status: 'printed' }; // simulated hardware "confirms" the print
  },
  // Raw ESC/POS over TCP (port 9100) – works with most Epson TM / Star / Bixolon network printers.
  // TCP acceptance is NOT physical confirmation, so success is reported as 'sent'.
  async escpos_tcp(printer, job) {
    const ESC = '\x1b', GS = '\x1d';
    const payload = Buffer.concat([
      Buffer.from(ESC + '@'), Buffer.from(job.content.replace(/[^\x0a\x20-\x7e]/g, '?') + '\n\n\n\n', 'ascii'), Buffer.from(GS + 'V' + '\x41' + '\x03'),
    ]);
    return new Promise((resolve, reject) => {
      let wrote = false;
      const sock = net.connect({ host: printer.address, port: printer.port || 9100 });
      sock.setTimeout(5000);
      sock.on('connect', () => { sock.write(payload, () => { wrote = true; sock.end(); }); });
      sock.on('timeout', () => { const e = new Error(wrote ? 'Timed out after sending; print state unknown' : 'Connection timed out'); e.status = wrote ? 'unknown' : 'failed'; sock.destroy(); reject(e); });
      sock.on('error', (err) => { const e = new Error(err.message); e.status = wrote ? 'unknown' : 'failed'; reject(e); });
      sock.on('close', (hadErr) => { if (!hadErr && wrote) resolve({ status: 'sent' }); });
    });
  },
  // Placeholder for a local print agent (e.g. a USB printer exposed by a small service on the terminal).
  async local_agent(printer, job) {
    const url = `http://${printer.address || '127.0.0.1'}:${printer.port || 9101}/print`;
    let res;
    try { res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ job_id: job.id, idem_key: job.idem_key, content: job.content }), signal: AbortSignal.timeout(5000) }); }
    catch (err) { const e = new Error('Local print agent unreachable: ' + err.message); e.status = 'failed'; throw e; }
    if (!res.ok) { const e = new Error('Agent returned ' + res.status); e.status = 'failed'; throw e; }
    const body = await res.json().catch(() => ({}));
    return { status: body.printed ? 'printed' : 'sent' };
  },
};

function createPrintService(db, notify) {
  const inFlight = new Set();
  let timer = null;

  function enqueue({ idemKey, printerId, docType, refType, refId, title, content, isReprint = 0, deviceId, staffId }) {
    if (!printerId) throw Object.assign(new Error('No printer assigned for this document'), { http: 400 });
    const t = now();
    db.run(`INSERT OR IGNORE INTO print_jobs (idem_key, printer_id, original_printer_id, doc_type, ref_type, ref_id, title, content, status, is_reprint, device_id, staff_id, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?, 'pending', ?,?,?,?,?)`, idemKey, printerId, printerId, docType, refType, refId, title, content, isReprint ? 1 : 0, deviceId, staffId, t, t);
    const job = db.get('SELECT * FROM print_jobs WHERE idem_key=?', idemKey);
    kick();
    return job;
  }

  async function processJob(job) {
    inFlight.add(job.id);
    const printer = db.get('SELECT * FROM printers WHERE id=?', job.printer_id);
    db.run(`UPDATE print_jobs SET attempts=attempts+1, updated_at=? WHERE id=?`, now(), job.id);
    try {
      const driver = drivers[printer.driver] || drivers.simulated;
      const r = await driver(printer, job);
      db.run(`UPDATE print_jobs SET status=?, error=NULL, updated_at=? WHERE id=?`, r.status, now(), job.id);
      if (printer.last_error) db.run('UPDATE printers SET last_error=NULL WHERE id=?', printer.id);
    } catch (e) {
      const status = e.status === 'unknown' ? 'unknown' : 'failed';
      db.run(`UPDATE print_jobs SET status=?, error=?, updated_at=? WHERE id=?`, status, e.message, now(), job.id);
      db.run('UPDATE printers SET last_error=? WHERE id=?', e.message, printer.id);
      // Optional automatic reroute to the configured fallback printer.
      if (status === 'failed' && printer.auto_fallback && printer.fallback_printer_id) {
        const fb = db.get('SELECT * FROM printers WHERE id=?', printer.fallback_printer_id);
        if (fb && fb.online) db.run(`UPDATE print_jobs SET printer_id=?, status='pending', error=?, updated_at=? WHERE id=?`, fb.id, `Auto-rerouted from ${printer.name}: ${e.message}`, now(), job.id);
      }
    } finally {
      inFlight.delete(job.id);
      notify(['print']);
      kick();
    }
  }

  function tick() {
    timer = null;
    const pending = db.all(`SELECT * FROM print_jobs WHERE status='pending' ORDER BY id LIMIT 50`);
    const busyPrinters = new Set(db.all(`SELECT printer_id FROM print_jobs WHERE id IN (${[...inFlight].join(',') || 0})`).map((r) => r.printer_id));
    for (const job of pending) {
      if (inFlight.has(job.id) || busyPrinters.has(job.printer_id)) continue; // one job at a time per printer, in order
      busyPrinters.add(job.printer_id);
      processJob(job);
    }
  }
  function kick() { if (!timer) timer = setTimeout(tick, 10); }

  // Retry re-queues the SAME job (no duplicate). It is a no-op for jobs that are already pending or printed.
  function retry(jobId) {
    const job = db.get('SELECT * FROM print_jobs WHERE id=?', jobId);
    if (!job) throw Object.assign(new Error('Job not found'), { http: 404 });
    if (['failed', 'unknown', 'sent'].includes(job.status)) {
      db.run(`UPDATE print_jobs SET status='pending', error=NULL, updated_at=? WHERE id=?`, now(), jobId);
      kick();
    }
    return db.get('SELECT * FROM print_jobs WHERE id=?', jobId);
  }
  function reroute(jobId, printerId) {
    const job = db.get('SELECT * FROM print_jobs WHERE id=?', jobId);
    if (!job) throw Object.assign(new Error('Job not found'), { http: 404 });
    if (job.status === 'printed') throw Object.assign(new Error('Job already printed; use Reprint instead'), { http: 409 });
    db.run(`UPDATE print_jobs SET printer_id=?, status='pending', error=NULL, updated_at=? WHERE id=?`, printerId, now(), jobId);
    kick();
    return db.get('SELECT * FROM print_jobs WHERE id=?', jobId);
  }
  function start() { kick(); }
  function stop() { if (timer) clearTimeout(timer); timer = null; }
  const idle = () => inFlight.size === 0 && !db.get(`SELECT 1 FROM print_jobs WHERE status='pending' LIMIT 1`);
  return { enqueue, retry, reroute, start, stop, idle, drivers: Object.keys(drivers) };
}

module.exports = { createPrintService };
