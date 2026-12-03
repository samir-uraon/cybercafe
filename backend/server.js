require('dotenv').config();
const path = require('path');
const express = require('express');
const db = require('./database');
const { hashPassword, verifyPassword, signToken, requireAuth, requireRole } = require('./auth');
const { round2, computeBill } = require('./billing');

const app = express();
const PORT = process.env.PORT || 3000;
const STATION_KEY = process.env.STATION_KEY || 'station123';
const admin = requireRole('admin');

app.use(express.json());
/* "/" is the customer website, "/admin" is the staff dashboard, "/client" is the station monitor */
app.use('/admin', express.static(path.join(__dirname, '..', 'frontend', 'admin')));
app.use('/client', express.static(path.join(__dirname, '..', 'client')));
app.use(express.static(path.join(__dirname, '..', 'frontend', 'customer')));

const { bad, fail, wrap, num, SESSION_SQL, getDiscount, cafe, conflict } = require('./common');
const portal = require('./portal');

function clientState(c) {
  const t = Date.now();
  const seen = c.last_seen ? t - new Date(c.last_seen) : Infinity;
  const act = c.last_active ? t - new Date(c.last_active) : Infinity;
  return { ...c, client_state: seen > 45000 ? 'offline' : act < 90000 ? 'active' : 'idle' };
}

/* ---------- first-run seed ---------- */
if (!db.prepare('SELECT 1 FROM users').get()) {
  const u = process.env.ADMIN_USERNAME || 'admin';
  const p = process.env.ADMIN_PASSWORD || 'admin123';
  db.prepare('INSERT INTO users (username, password_hash, role) VALUES (?,?,?)').run(u, hashPassword(p), 'admin');
  console.log(`Created default admin "${u}". Change the password after signing in.`);
}
if (!db.prepare('SELECT 1 FROM memberships').get()) {
  db.prepare('INSERT INTO memberships (name, discount_percent) VALUES (?,?)').run('Silver', 5);
  db.prepare('INSERT INTO memberships (name, discount_percent) VALUES (?,?)').run('Gold', 10);
}

/* Adds one system to a type. If no name is given it is named "<type> 1", "<type> 2" ... */
function addSystem(type, name) {
  let label = name;
  if (!label) {
    let n = 1;
    while (db.prepare('SELECT 1 FROM computers WHERE name=?').get(`${type.name} ${n}`)) n++;
    label = `${type.name} ${n}`;
  }
  return db.prepare('INSERT INTO computers (name, hourly_rate, type_id) VALUES (?,?,?)').run(label, type.hourly_rate, type.id).lastInsertRowid;
}

/* First run only: Gaming Desktop (2 systems) and Corporate PC (7 systems). Change prices in Admin > Computers. */
if (db.pragma('user_version', { simple: true }) === 0) {
  db.transaction(() => {
    const mk = (name, rate) => ({ id: db.prepare('INSERT INTO system_types (name, hourly_rate) VALUES (?,?)').run(name, rate).lastInsertRowid, name, hourly_rate: rate });
    const gaming = mk('Gaming Desktop', 60);
    const corporate = mk('Corporate PC', 30);
    /* computers from an older database go into a type too */
    db.prepare("UPDATE computers SET type_id=? WHERE type_id IS NULL AND name LIKE '%gam%'").run(gaming.id);
    db.prepare('UPDATE computers SET type_id=? WHERE type_id IS NULL').run(corporate.id);
    db.prepare('UPDATE computers SET hourly_rate=? WHERE type_id=?').run(gaming.hourly_rate, gaming.id);
    db.prepare('UPDATE computers SET hourly_rate=? WHERE type_id=?').run(corporate.hourly_rate, corporate.id);
    for (const [type, want] of [[gaming, 2], [corporate, 7]]) {
      for (let have = db.prepare('SELECT COUNT(*) n FROM computers WHERE type_id=?').get(type.id).n; have < want; have++) addSystem(type);
    }
    db.pragma('user_version = 1');
  })();
}

/* ---------- login ---------- */
const attempts = new Map();
app.post('/api/auth/login', wrap((req, res) => {
  const a = attempts.get(req.ip) || { n: 0, t: Date.now() };
  if (Date.now() - a.t > 15 * 60000) { a.n = 0; a.t = Date.now(); }
  if (a.n >= 10) throw fail('Too many attempts. Try again in a few minutes.', 429);
  const user = db.prepare('SELECT * FROM users WHERE username=?').get(String(req.body.username || '').trim());
  if (!user || !verifyPassword(String(req.body.password || ''), user.password_hash)) {
    a.n++; attempts.set(req.ip, a);
    throw fail('Wrong username or password.', 401);
  }
  attempts.delete(req.ip);
  res.json({ token: signToken(user), user: { id: user.id, username: user.username, role: user.role } });
}));

app.use('/api/portal', portal.router);

/* ---------- station client (public, limited data) ---------- */
app.get('/api/client/computers', wrap((req, res) => {
  res.json(db.prepare('SELECT id, name, status FROM computers ORDER BY name COLLATE NOCASE').all());
}));

app.get('/api/client/station/:id', wrap((req, res) => {
  const pc = db.prepare('SELECT id, name, status, hourly_rate FROM computers WHERE id=?').get(req.params.id);
  if (!pc) throw fail('Computer not found.', 404);
  const s = db.prepare(`${SESSION_SQL} WHERE s.computer_id=? AND s.status='active'`).get(pc.id);
  let session = null;
  if (s) {
    const disc = getDiscount(s.customer_id);
    session = {
      customer: s.customer_name.split(' ')[0],
      start_time: s.start_time > new Date().toISOString() ? new Date().toISOString() : s.start_time, ends_at: s.ends_at,
      package_name: s.package_name, package_minutes: s.package_minutes, package_price: s.package_price,
      hourly_rate: s.hourly_rate, extra_charge: s.extra_charge, discount_percent: disc,
      running_total: computeBill(s, new Date(), disc).total,
    };
  }
  res.json({ computer: pc, session, server_time: new Date().toISOString() });
}));

app.post('/api/client/heartbeat/:id', wrap((req, res) => {
  if (req.get('x-station-key') !== STATION_KEY) throw fail('Invalid station key.', 401);
  const pc = db.prepare('SELECT * FROM computers WHERE id=?').get(req.params.id);
  if (!pc) throw fail('Computer not found.', 404);
  const now = new Date();
  const iso = now.toISOString();
  const gap = pc.last_seen ? now - new Date(pc.last_seen) : 15000;
  const active = !!req.body.active;
  db.prepare('UPDATE computers SET last_seen=?, last_active=CASE WHEN ? THEN ? ELSE last_active END WHERE id=?')
    .run(iso, active ? 1 : 0, iso, pc.id);
  if (active) {
    db.prepare("UPDATE sessions SET active_seconds = active_seconds + ? WHERE computer_id=? AND status='active'")
      .run(Math.round(Math.min(Math.max(gap, 0), 30000) / 1000), pc.id);
  }
  res.json({ ok: true });
}));

/* ---------- everything below needs a signed-in staff member ---------- */
app.use('/api', requireAuth);

app.get('/api/auth/me', (req, res) => res.json(req.user));

/* ---------- dashboard ---------- */
app.get('/api/dashboard', wrap((req, res) => {
  const q = (sql) => db.prepare(sql).get().n;
  const sessionIncome = q("SELECT COALESCE(SUM(total),0) n FROM sessions WHERE status='completed' AND date(end_time,'localtime')=date('now','localtime')");
  const serviceIncome = q("SELECT COALESCE(SUM(amount),0) n FROM services WHERE date(created_at,'localtime')=date('now','localtime')");
  const online = db.prepare('SELECT * FROM computers').all().map(clientState).filter((c) => c.client_state !== 'offline').length;
  res.json({
    total: q('SELECT COUNT(*) n FROM computers'),
    available: q("SELECT COUNT(*) n FROM computers WHERE status='available'"),
    active: q("SELECT COUNT(*) n FROM sessions WHERE status='active'"),
    income: round2(sessionIncome + serviceIncome),
    online,
    pending: q("SELECT COUNT(*) n FROM sessions WHERE status='pending'"),
  });
}));

/* ---------- computers ---------- */
app.get('/api/computers', wrap((req, res) => {
  res.json(db.prepare(`SELECT c.*, t.name AS type_name FROM computers c LEFT JOIN system_types t ON t.id = c.type_id
    ORDER BY c.name COLLATE NOCASE`).all().map(clientState));
}));

/* Add one system to a type. Its price always comes from the type. Name is optional (automatic if empty). */
app.post('/api/computers', admin, wrap((req, res) => {
  const type = db.prepare('SELECT * FROM system_types WHERE id=?').get(Number(req.body.type_id));
  if (!type) throw fail('Choose a system type.');
  const name = String(req.body.name || '').trim();
  if (name.length > 40) throw fail('System name is too long (max 40 characters).');
  const id = addSystem(type, name);
  res.status(201).json(db.prepare('SELECT * FROM computers WHERE id=?').get(id));
}));

app.delete('/api/computers/:id', admin, wrap((req, res) => {
  const pc = db.prepare('SELECT * FROM computers WHERE id=?').get(req.params.id);
  if (!pc) throw fail('Computer not found.', 404);
  if (pc.status !== 'available') throw fail('End the running session before removing this computer.', 409);
  if (db.prepare('SELECT COUNT(*) n FROM sessions WHERE computer_id=?').get(pc.id).n)
    throw fail('This computer has session history and cannot be removed.', 409);
  db.prepare('DELETE FROM computers WHERE id=?').run(pc.id);
  res.json({ ok: true });
}));

/* ---------- system types (one row of the admin matrix = one type, one price) ---------- */
function parseType(body) {
  const name = String(body.name || '').trim();
  const rate = num(body.hourly_rate);
  if (!name || name.length > 40) throw fail('Type name is required (max 40 characters).');
  if (!Number.isFinite(rate) || rate < 0) throw fail('Enter a valid hourly price.');
  return { name, rate: round2(rate) };
}

app.get('/api/system-types', wrap((req, res) => {
  res.json(db.prepare('SELECT id, name, hourly_rate FROM system_types ORDER BY id').all());
}));

app.post('/api/system-types', admin, wrap((req, res) => {
  const v = parseType(req.body);
  const count = req.body.count === undefined || req.body.count === '' ? 0 : parseInt(req.body.count, 10);
  if (!Number.isInteger(count) || count < 0 || count > 50) throw fail('Number of systems must be between 0 and 50.');
  const id = db.transaction(() => {
    const type = { id: db.prepare('INSERT INTO system_types (name, hourly_rate) VALUES (?,?)').run(v.name, v.rate).lastInsertRowid, name: v.name, hourly_rate: v.rate };
    for (let i = 0; i < count; i++) addSystem(type);
    return type.id;
  })();
  res.status(201).json(db.prepare('SELECT id, name, hourly_rate FROM system_types WHERE id=?').get(id));
}));

app.put('/api/system-types/:id', admin, wrap((req, res) => {
  const v = parseType(req.body);
  db.transaction(() => {
    const r = db.prepare('UPDATE system_types SET name=?, hourly_rate=? WHERE id=?').run(v.name, v.rate, req.params.id);
    if (!r.changes) throw fail('System type not found.', 404);
    db.prepare('UPDATE computers SET hourly_rate=? WHERE type_id=?').run(v.rate, req.params.id);   // new price for every system of this type
  })();
  res.json(db.prepare('SELECT id, name, hourly_rate FROM system_types WHERE id=?').get(req.params.id));
}));

app.delete('/api/system-types/:id', admin, wrap((req, res) => {
  if (db.prepare('SELECT 1 FROM computers WHERE type_id=?').get(req.params.id))
    throw fail('Remove all systems of this type first.', 409);
  const r = db.prepare('DELETE FROM system_types WHERE id=?').run(req.params.id);
  if (!r.changes) throw fail('System type not found.', 404);
  res.json({ ok: true });
}));

/* ---------- packages (fixed-time plans) ---------- */
app.get('/api/packages', wrap((req, res) => {
  res.json(db.prepare('SELECT * FROM packages WHERE active=1 ORDER BY minutes').all());
}));

app.post('/api/packages', admin, wrap((req, res) => {
  const name = String(req.body.name || '').trim();
  const minutes = parseInt(req.body.minutes, 10);
  const price = num(req.body.price);
  if (!name) throw fail('Package name is required.');
  if (!Number.isInteger(minutes) || minutes < 1) throw fail('Minutes must be at least 1.');
  if (!Number.isFinite(price) || price < 0) throw fail('Enter a valid price.');
  const r = db.prepare('INSERT INTO packages (name, minutes, price) VALUES (?,?,?)').run(name, minutes, price);
  res.status(201).json(db.prepare('SELECT * FROM packages WHERE id=?').get(r.lastInsertRowid));
}));

app.delete('/api/packages/:id', admin, wrap((req, res) => {
  db.prepare('UPDATE packages SET active=0 WHERE id=?').run(req.params.id);
  res.json({ ok: true });
}));

/* ---------- memberships ---------- */
app.get('/api/memberships', wrap((req, res) => {
  res.json(db.prepare('SELECT * FROM memberships ORDER BY discount_percent').all());
}));

app.post('/api/memberships', admin, wrap((req, res) => {
  const name = String(req.body.name || '').trim();
  const pct = num(req.body.discount_percent);
  if (!name) throw fail('Membership name is required.');
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) throw fail('Discount must be between 0 and 100.');
  const r = db.prepare('INSERT INTO memberships (name, discount_percent) VALUES (?,?)').run(name, pct);
  res.status(201).json(db.prepare('SELECT * FROM memberships WHERE id=?').get(r.lastInsertRowid));
}));

app.delete('/api/memberships/:id', admin, wrap((req, res) => {
  db.prepare('DELETE FROM memberships WHERE id=?').run(req.params.id);
  res.json({ ok: true });
}));

/* ---------- customers & wallet ---------- */
const CUSTOMER_SQL = `
  SELECT c.id, c.name, c.phone, c.balance, c.membership_id, c.created_at, (c.password_hash IS NOT NULL) AS has_account, m.name AS membership_name, m.discount_percent
  FROM customers c LEFT JOIN memberships m ON m.id = c.membership_id`;

app.get('/api/customers', wrap((req, res) => {
  res.json(db.prepare(`${CUSTOMER_SQL} ORDER BY c.id DESC`).all());
}));

app.post('/api/customers', wrap((req, res) => {
  const name = String(req.body.name || '').trim();
  const phone = String(req.body.phone || '').trim();
  const mem = req.body.membership_id ? Number(req.body.membership_id) : null;
  if (!name) throw fail('Customer name is required.');
  const r = db.prepare('INSERT INTO customers (name, phone, membership_id) VALUES (?,?,?)').run(name, phone, mem);
  res.status(201).json(db.prepare(`${CUSTOMER_SQL} WHERE c.id=?`).get(r.lastInsertRowid));
}));

app.put('/api/customers/:id', wrap((req, res) => {
  const mem = req.body.membership_id ? Number(req.body.membership_id) : null;
  const r = db.prepare('UPDATE customers SET membership_id=? WHERE id=?').run(mem, req.params.id);
  if (!r.changes) throw fail('Customer not found.', 404);
  res.json(db.prepare(`${CUSTOMER_SQL} WHERE c.id=?`).get(req.params.id));
}));

app.post('/api/customers/:id/topup', wrap((req, res) => {
  const amount = round2(num(req.body.amount));
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100000) throw fail('Enter an amount between 0.01 and 100000.');
  db.transaction(() => {
    const r = db.prepare('UPDATE customers SET balance = balance + ? WHERE id=?').run(amount, req.params.id);
    if (!r.changes) throw fail('Customer not found.', 404);
    db.prepare("INSERT INTO wallet_transactions (customer_id, amount, type, note, user_id) VALUES (?,?,'topup','Wallet top-up',?)")
      .run(req.params.id, amount, req.user.id);
  })();
  res.json(db.prepare(`${CUSTOMER_SQL} WHERE c.id=?`).get(req.params.id));
}));

/* ---------- sessions ---------- */
app.get('/api/sessions', wrap((req, res) => {
  res.json(db.prepare(`${SESSION_SQL} ORDER BY s.id DESC LIMIT 100`).all());
}));

app.post('/api/sessions/start', wrap((req, res) => {
  const computerId = Number(req.body.computer_id);
  const name = String(req.body.customer_name || '').trim();
  const phone = String(req.body.phone || '').trim();
  const start = new Date(req.body.start_time);          // typed by staff, not "now"
  if (!computerId) throw fail('Select a computer.');
  if (!name) throw fail('Customer name is required.');
  if (!req.body.start_time || Number.isNaN(start.getTime())) throw fail('Enter the start time.');
  if (start.getTime() > Date.now() + 120000) throw fail('Start time cannot be in the future.');
  if (start.getTime() < Date.now() - 86400000) throw fail('Start time cannot be more than 24 hours ago.');

  const id = db.transaction(() => {
    const pc = db.prepare('SELECT * FROM computers WHERE id=?').get(computerId);
    if (!pc) throw fail('Computer not found.', 404);
    if (pc.status !== 'available') throw fail('This computer is not available.', 409);

    let pkg = null;
    if (req.body.package_id) {
      pkg = db.prepare('SELECT * FROM packages WHERE id=? AND active=1').get(req.body.package_id);
      if (!pkg) throw fail('That package is not available.', 404);
    }
    /* never start on a system that a customer has booked for this time */
    const until = pkg ? new Date(start.getTime() + pkg.minutes * 60000) : new Date(Math.max(start.getTime(), Date.now()) + 3600000);
    const taken = conflict(pc.id, start.toISOString(), until.toISOString());
    if (taken) throw fail(`This computer is already booked from ${new Date(taken.start_time).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })} by ${taken.customer_name}.`, 409);
    let cust = db.prepare('SELECT * FROM customers WHERE name=? AND phone=?').get(name, phone);
    if (!cust) {
      const r = db.prepare('INSERT INTO customers (name, phone) VALUES (?, ?)').run(name, phone);
      cust = { id: r.lastInsertRowid };
    }
    const endsAt = pkg ? new Date(start.getTime() + pkg.minutes * 60000).toISOString() : null;
    const s = db.prepare(`INSERT INTO sessions
      (computer_id, customer_id, hourly_rate, package_name, package_minutes, package_price, start_time, ends_at, started_by)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(pc.id, cust.id, pc.hourly_rate, pkg?.name ?? null, pkg?.minutes ?? null, pkg?.price ?? null,
        start.toISOString(), endsAt, req.user.id);
    db.prepare("UPDATE computers SET status='busy' WHERE id=?").run(pc.id);
    return s.lastInsertRowid;
  })();
  res.status(201).json(db.prepare(`${SESSION_SQL} WHERE s.id=?`).get(id));
}));

app.post('/api/sessions/:id/extra', wrap((req, res) => {
  const amount = num(req.body.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw fail('Enter an amount greater than 0.');
  const s = db.prepare("SELECT * FROM sessions WHERE id=? AND status='active'").get(req.params.id);
  if (!s) throw fail('Active session not found.', 404);
  db.prepare("UPDATE sessions SET extra_charge = extra_charge + ?, total = CASE WHEN kind='booking' THEN total + ? ELSE total END WHERE id=?").run(round2(amount), round2(amount), s.id);
  res.json(db.prepare(`${SESSION_SQL} WHERE s.id=?`).get(s.id));
}));

/* Used time is typed in minutes. End time = start time + used minutes. Returns null if the number is not valid. */
function endFromUsed(s, value) {
  const used = Number(value);
  if (value === '' || value === undefined || !Number.isInteger(used) || used < 1 || used > 1440) return null;
  return new Date(new Date(s.start_time).getTime() + used * 60000);
}

app.get('/api/sessions/:id/preview', wrap((req, res) => {
  const s = db.prepare(`${SESSION_SQL} WHERE s.id=? AND s.status='active'`).get(req.params.id);
  if (!s) throw fail('Active session not found.', 404);
  const bill = s.kind === 'booking'
    ? { minutes: round2((Date.now() - new Date(s.start_time)) / 60000), overtime_minutes: 0, pc_charge: s.pc_charge,
        discount_percent: s.discount_percent, discount_amount: s.discount_amount, extra_charge: s.extra_charge, total: s.total }
    : computeBill(s, endFromUsed(s, req.query.used_minutes) || new Date(s.start_time), getDiscount(s.customer_id));
  res.json({ session: s, bill });
}));

app.post('/api/sessions/:id/end', wrap((req, res) => {
  const method = req.body.payment_method === 'wallet' ? 'wallet' : 'cash';
  const id = db.transaction(() => {
    const s = db.prepare("SELECT * FROM sessions WHERE id=? AND status='active'").get(req.params.id);
    if (!s) throw fail('Active session not found.', 404);
    if (s.kind === 'booking') {   // already paid online: just finish early, no refund
      db.prepare("UPDATE sessions SET status='completed', end_time=?, ended_by=? WHERE id=?").run(new Date().toISOString(), req.user.id, s.id);
      db.prepare("UPDATE computers SET status='available' WHERE id=?").run(s.computer_id);
      return s.id;
    }
    const end = endFromUsed(s, req.body.used_minutes);   // used time is typed in, not taken from the clock
    if (!end) throw fail('Type the used time in minutes (1 to 1440).');
    const bill = computeBill(s, end, getDiscount(s.customer_id));
    if (method === 'wallet') {
      const cust = db.prepare('SELECT balance FROM customers WHERE id=?').get(s.customer_id);
      if (cust.balance < bill.total) throw fail(`Wallet balance (${cust.balance}) is less than the bill (${bill.total}).`, 409);
      db.prepare('UPDATE customers SET balance = balance - ? WHERE id=?').run(bill.total, s.customer_id);
      db.prepare("INSERT INTO wallet_transactions (customer_id, amount, type, note, user_id) VALUES (?,?,'payment',?,?)")
        .run(s.customer_id, -bill.total, `Session #${s.id}`, req.user.id);
    }
    db.prepare(`UPDATE sessions SET end_time=?, used_minutes=?, pc_charge=?, discount_percent=?, discount_amount=?, total=?,
                payment_method=?, status='completed', ended_by=? WHERE id=?`)
      .run(end.toISOString(), Number(req.body.used_minutes), bill.pc_charge, bill.discount_percent, bill.discount_amount, bill.total, method, req.user.id, s.id);
    db.prepare("INSERT INTO payments (customer_id, session_id, purpose, method, amount, status, reference) VALUES (?,?,'session',?,?,'paid',?)")
      .run(s.customer_id, s.id, method === 'wallet' ? 'wallet' : 'counter', bill.total, `${method === 'wallet' ? 'WAL' : 'CSH'}-${s.id}`);
    db.prepare("UPDATE computers SET status='available' WHERE id=?").run(s.computer_id);
    return s.id;
  })();
  res.json(db.prepare(`${SESSION_SQL} WHERE s.id=?`).get(id));
}));

/* ---------- services ---------- */
function parseService(body) {
  const name = String(body.name || '').trim();
  const qty = parseInt(body.quantity, 10);
  const price = num(body.unit_price);
  if (!name) throw fail('Service name is required.');
  if (!Number.isInteger(qty) || qty < 1) throw fail('Quantity must be at least 1.');
  if (!Number.isFinite(price) || price < 0) throw fail('Enter a valid price.');
  return { name, qty, price, amount: round2(qty * price) };
}

app.get('/api/services', wrap((req, res) => {
  res.json(db.prepare('SELECT * FROM services ORDER BY id DESC LIMIT 100').all());
}));

app.post('/api/services', wrap((req, res) => {
  const v = parseService(req.body);
  const r = db.prepare('INSERT INTO services (name, quantity, unit_price, amount, created_by) VALUES (?,?,?,?,?)')
    .run(v.name, v.qty, v.price, v.amount, req.user.id);
  res.status(201).json(db.prepare('SELECT * FROM services WHERE id=?').get(r.lastInsertRowid));
}));

app.put('/api/services/:id', admin, wrap((req, res) => {
  const v = parseService(req.body);
  const r = db.prepare('UPDATE services SET name=?, quantity=?, unit_price=?, amount=? WHERE id=?')
    .run(v.name, v.qty, v.price, v.amount, req.params.id);
  if (!r.changes) throw fail('Service not found.', 404);
  res.json(db.prepare('SELECT * FROM services WHERE id=?').get(req.params.id));
}));

app.delete('/api/services/:id', admin, wrap((req, res) => {
  const r = db.prepare('DELETE FROM services WHERE id=?').run(req.params.id);
  if (!r.changes) throw fail('Service not found.', 404);
  res.json({ ok: true });
}));

/* ---------- receipts ---------- */

app.get('/api/receipts/session/:id', wrap((req, res) => {
  const s = db.prepare(`${SESSION_SQL} WHERE s.id=? AND s.status='completed'`).get(req.params.id);
  if (!s) throw fail('Completed session not found.', 404);
  res.json({ cafe: cafe(), kind: 'session', receipt_no: `S-${String(s.id).padStart(6, '0')}`, session: s });
}));

app.get('/api/receipts/service/:id', wrap((req, res) => {
  const s = db.prepare('SELECT * FROM services WHERE id=?').get(req.params.id);
  if (!s) throw fail('Service not found.', 404);
  res.json({ cafe: cafe(), kind: 'service', receipt_no: `V-${String(s.id).padStart(6, '0')}`, service: s });
}));

/* ---------- reports (admin) ---------- */
function range(q) {
  const re = /^\d{4}-\d{2}-\d{2}$/;
  const d = db.prepare("SELECT date('now','localtime') t, date('now','localtime','-29 days') f").get();
  return { from: re.test(q.from) ? q.from : d.f, to: re.test(q.to) ? q.to : d.t };
}

const PERIODS = { daily: '%Y-%m-%d', weekly: '%Y-W%W', monthly: '%Y-%m' };

app.get('/api/reports/income', admin, wrap((req, res) => {
  const { from, to } = range(req.query);
  const period = PERIODS[req.query.period] ? req.query.period : 'daily';
  const fmt = PERIODS[period];
  const rows = db.prepare(`
    SELECT period, SUM(n) AS sessions_count, SUM(sess) AS sessions_income, SUM(svc) AS services_income
    FROM (
      SELECT strftime('${fmt}', end_time,'localtime') AS period, 1 AS n, total AS sess, 0 AS svc
        FROM sessions WHERE status='completed' AND date(end_time,'localtime') BETWEEN ? AND ?
      UNION ALL
      SELECT strftime('${fmt}', created_at,'localtime'), 0, 0, amount
        FROM services WHERE date(created_at,'localtime') BETWEEN ? AND ?
    ) GROUP BY period ORDER BY period`).all(from, to, from, to)
    .map((r) => ({ ...r, sessions_income: round2(r.sessions_income), services_income: round2(r.services_income),
      total: round2(r.sessions_income + r.services_income) }));
  const sum = (k) => round2(rows.reduce((a, r) => a + r[k], 0));
  const topups = db.prepare("SELECT COALESCE(SUM(amount),0) n FROM wallet_transactions WHERE type='topup' AND date(created_at,'localtime') BETWEEN ? AND ?")
    .get(from, to).n;
  res.json({
    from, to, period, rows,
    totals: { sessions: sum('sessions_income'), services: sum('services_income'), total: sum('total'),
      sessions_count: rows.reduce((a, r) => a + r.sessions_count, 0), topups: round2(topups) },
  });
}));

app.get('/api/reports/usage', admin, wrap((req, res) => {
  const { from, to } = range(req.query);
  const rows = db.prepare(`
    SELECT pc.id, pc.name, COUNT(s.id) AS sessions,
           COALESCE(SUM(COALESCE(s.used_minutes, (julianday(s.end_time) - julianday(s.start_time)) * 1440)), 0) AS minutes,
           COALESCE(SUM(s.active_seconds), 0) / 60.0 AS active_minutes,
           COALESCE(SUM(s.total), 0) AS revenue
    FROM computers pc
    LEFT JOIN sessions s ON s.computer_id = pc.id AND s.status='completed'
         AND date(s.end_time,'localtime') BETWEEN ? AND ?
    GROUP BY pc.id ORDER BY revenue DESC, pc.name`).all(from, to)
    .map((r) => ({ ...r, minutes: round2(r.minutes), active_minutes: round2(r.active_minutes), revenue: round2(r.revenue) }));
  res.json({ from, to, rows });
}));

app.get('/api/reports/services', admin, wrap((req, res) => {
  const { from, to } = range(req.query);
  const rows = db.prepare(`
    SELECT MIN(name) AS name, COUNT(*) AS entries, SUM(quantity) AS quantity, SUM(amount) AS revenue
    FROM services WHERE date(created_at,'localtime') BETWEEN ? AND ?
    GROUP BY lower(name) ORDER BY revenue DESC`).all(from, to)
    .map((r) => ({ ...r, revenue: round2(r.revenue) }));
  res.json({ from, to, rows });
}));

/* ---------- users (admin) ---------- */
app.get('/api/users', admin, wrap((req, res) => {
  res.json(db.prepare('SELECT id, username, role, created_at FROM users ORDER BY id').all());
}));

app.post('/api/users', admin, wrap((req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const role = req.body.role === 'admin' ? 'admin' : 'cashier';
  if (!/^[A-Za-z0-9_.-]{3,30}$/.test(username)) throw fail('Username: 3-30 letters, numbers, dot, dash or underscore.');
  if (password.length < 6) throw fail('Password must be at least 6 characters.');
  const r = db.prepare('INSERT INTO users (username, password_hash, role) VALUES (?,?,?)').run(username, hashPassword(password), role);
  res.status(201).json(db.prepare('SELECT id, username, role, created_at FROM users WHERE id=?').get(r.lastInsertRowid));
}));

app.put('/api/users/:id/password', admin, wrap((req, res) => {
  const password = String(req.body.password || '');
  if (password.length < 6) throw fail('Password must be at least 6 characters.');
  const r = db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hashPassword(password), req.params.id);
  if (!r.changes) throw fail('User not found.', 404);
  res.json({ ok: true });
}));

app.delete('/api/users/:id', admin, wrap((req, res) => {
  if (Number(req.params.id) === req.user.id) throw fail('You cannot delete your own account.', 409);
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id);
  if (!u) throw fail('User not found.', 404);
  if (u.role === 'admin' && db.prepare("SELECT COUNT(*) n FROM users WHERE role='admin'").get().n <= 1)
    throw fail('At least one admin must remain.', 409);
  db.prepare('DELETE FROM users WHERE id=?').run(u.id);
  res.json({ ok: true });
}));

/* ---------- online bookings & payments (staff) ---------- */
app.post('/api/bookings/:id/confirm', wrap((req, res) => {
  db.transaction(() => {
    const s = db.prepare("SELECT * FROM sessions WHERE id=? AND kind='booking' AND status='pending'").get(req.params.id);
    if (!s) throw fail('Pending booking not found. It may have expired.', 404);
    if (Date.parse(s.start_time) > Date.now() + 60000) {   // booked for later: keep the customer's date and time
      db.prepare("UPDATE sessions SET status='scheduled', payment_method='cash', hold_until=NULL, started_by=? WHERE id=?").run(req.user.id, s.id);
    } else {
      const start = new Date();
      db.prepare("UPDATE sessions SET status='active', start_time=?, ends_at=?, payment_method='cash', hold_until=NULL, started_by=? WHERE id=?")
        .run(start.toISOString(), new Date(start.getTime() + s.booked_minutes * 60000).toISOString(), req.user.id, s.id);
      db.prepare("UPDATE computers SET status='busy' WHERE id=?").run(s.computer_id);
    }
    db.prepare("UPDATE payments SET status='paid', reference=? WHERE session_id=? AND status='pending'").run(`CSH-${s.id}`, s.id);
  })();
  res.json(db.prepare(`${SESSION_SQL} WHERE s.id=?`).get(req.params.id));
}));

app.post('/api/bookings/:id/cancel', wrap((req, res) => {
  db.transaction(() => {
    const s = db.prepare("SELECT * FROM sessions WHERE id=? AND kind='booking' AND status='pending'").get(req.params.id);
    if (!s) throw fail('Pending booking not found. It may have expired.', 404);
    db.prepare("UPDATE sessions SET status='cancelled', hold_until=NULL WHERE id=?").run(s.id);
    db.prepare("UPDATE computers SET status='available' WHERE id=? AND status='reserved'").run(s.computer_id);
    db.prepare("UPDATE payments SET status='cancelled' WHERE session_id=? AND status='pending'").run(s.id);
  })();
  res.json({ ok: true });
}));

app.get('/api/payments', wrap((req, res) => {
  res.json(db.prepare(`SELECT p.*, c.name AS customer_name, c.phone AS customer_phone
    FROM payments p JOIN customers c ON c.id = p.customer_id ORDER BY p.id DESC LIMIT 100`).all());
}));

app.put('/api/customers/:id/password', wrap((req, res) => {
  const password = String(req.body.password || '');
  if (password.length < 6) throw fail('Password must be at least 6 characters.');
  const c = db.prepare('SELECT * FROM customers WHERE id=?').get(req.params.id);
  if (!c) throw fail('Customer not found.', 404);
  const phone = c.phone.replace(/[\s-]/g, '');
  if (!/^\+?\d{7,15}$/.test(phone)) throw fail('Add a valid phone number for this customer first. They sign in with it.');
  if (db.prepare("SELECT 1 FROM customers WHERE id<>? AND password_hash IS NOT NULL AND REPLACE(REPLACE(phone,' ',''),'-','')=?").get(c.id, phone))
    throw fail('Another online account already uses this phone number.', 409);
  db.prepare('UPDATE customers SET password_hash=? WHERE id=?').run(hashPassword(password), c.id);
  res.json({ ok: true });
}));

/* ---------- fallbacks ---------- */
app.use('/api', (req, res) => bad(res, 'Not found.', 404));
app.use((err, req, res, next) => {
  console.error(err);
  bad(res, err.type === 'entity.parse.failed' ? 'Invalid request body.' : 'Something went wrong on the server.', err.status || 500);
});

portal.sweep();
setInterval(portal.sweep, 10000);

app.listen(PORT, () => {
  console.log(`Customer website:       http://localhost:${PORT}/`);
  console.log(`Admin login:            http://localhost:${PORT}/admin/`);
  console.log(`Station client app:     http://localhost:${PORT}/client/`);
});
