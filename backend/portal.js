/* Customer portal API: register / login, choose a system TYPE, choose date + time, type the duration, pay. */
const express = require('express');
const crypto = require('crypto');
const db = require('./database');
const { hashPassword, verifyPassword, signToken, requireCustomer } = require('./auth');
const { round2 } = require('./billing');
const { fail, wrap, num, SESSION_SQL, getDiscount, cafe, freeComputers } = require('./common');

const router = express.Router();
const MIN = 15, MAX = 480;              // session length limits (minutes)
const HOLD_MIN = 15;                    // how long a "pay at counter" booking holds the computer
const GRACE_MIN = 15;                   // a paid booking that cannot get a system within this time is refunded to the wallet
const ref = (p) => `${p}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
const normPhone = (p) => String(p || '').replace(/[\s-]/g, '');

/* Every 10 seconds: finishes bookings whose time is up, starts paid bookings whose start time has come,
   and releases unpaid counter holds. */
function sweep() {
  const now = new Date().toISOString();
  db.transaction(() => {
    for (const s of db.prepare("SELECT id, computer_id, ends_at FROM sessions WHERE kind='booking' AND status='active' AND ends_at <= ?").all(now)) {
      db.prepare("UPDATE sessions SET status='completed', end_time=? WHERE id=?").run(s.ends_at, s.id);
      db.prepare("UPDATE computers SET status='available' WHERE id=?").run(s.computer_id);
    }
    for (const s of db.prepare("SELECT * FROM sessions WHERE status='scheduled' AND start_time <= ? ORDER BY start_time").all(now)) {
      let pc = db.prepare('SELECT * FROM computers WHERE id=?').get(s.computer_id);
      if (pc.status !== 'available') {   // still in use: give the customer another free system of the same type
        const alt = freeComputers(pc.type_id, s.start_time, s.ends_at, s.id).find((c) => c.status === 'available');
        if (alt) pc = alt;
      }
      if (pc.status === 'available') {
        db.prepare("UPDATE sessions SET status='active', computer_id=? WHERE id=?").run(pc.id, s.id);
        db.prepare("UPDATE computers SET status='busy' WHERE id=?").run(pc.id);
      } else if (Date.parse(now) - Date.parse(s.start_time) > GRACE_MIN * 60000) {   // cafe could not provide a system: refund
        db.prepare("UPDATE sessions SET status='cancelled' WHERE id=?").run(s.id);
        db.prepare('UPDATE customers SET balance = balance + ? WHERE id=?').run(s.total, s.customer_id);
        db.prepare("INSERT INTO wallet_transactions (customer_id, amount, type, note) VALUES (?,?,'payment',?)")
          .run(s.customer_id, s.total, `Refund: booking #${s.id} (no system was free)`);
        db.prepare("UPDATE payments SET status='cancelled' WHERE session_id=? AND status='paid'").run(s.id);
      }
    }
    for (const s of db.prepare("SELECT id, computer_id FROM sessions WHERE status='pending' AND hold_until <= ?").all(now)) {
      db.prepare("UPDATE sessions SET status='cancelled', hold_until=NULL WHERE id=?").run(s.id);
      db.prepare("UPDATE computers SET status='available' WHERE id=? AND status='reserved'").run(s.computer_id);
      db.prepare("UPDATE payments SET status='cancelled' WHERE session_id=? AND status='pending'").run(s.id);
    }
  })();
}

const profile = (id) => db.prepare(`
  SELECT c.id, c.name, c.phone, c.balance, m.name AS membership_name, COALESCE(m.discount_percent,0) AS discount_percent
  FROM customers c LEFT JOIN memberships m ON m.id = c.membership_id WHERE c.id=?`).get(id);

/* Start (date + time) and typed duration of a booking. A start within a minute of now means "start now". */
function parseWindow(body) {
  const minutes = Number(body.minutes);
  if (body.minutes === '' || body.minutes === undefined || !Number.isInteger(minutes) || minutes < MIN || minutes > MAX)
    throw fail(`Enter a session time between ${MIN} minutes and ${MAX / 60} hours.`);
  let start = new Date(body.start_time);
  if (!body.start_time || Number.isNaN(start.getTime())) throw fail('Choose the start date and time.');
  const now = Date.now();
  if (start.getTime() < now - 300000) throw fail('Start time cannot be in the past.');
  if (start.getTime() > now + 14 * 86400000) throw fail('You can book up to 14 days ahead.');
  const immediate = start.getTime() <= now + 60000;
  if (immediate) start = new Date(now);
  return { minutes, start, end: new Date(start.getTime() + minutes * 60000), immediate };
}

function priceFor(type, minutes, customerId) {
  const price = round2((type.hourly_rate * minutes) / 60);
  const pct = getDiscount(customerId);
  const discount = round2((price * pct) / 100);
  return { minutes, label: type.name, price, discount_percent: pct, discount_amount: discount, total: round2(price - discount) };
}

/* ---------- public ---------- */
/* Customers see system TYPES only (never single computers): name, price, how many systems, how many are free now. */
router.get('/types', wrap((req, res) => {
  const from = new Date(), to = new Date(from.getTime() + MIN * 60000);
  res.json(db.prepare(`SELECT t.id, t.name, t.hourly_rate, COUNT(c.id) AS total
      FROM system_types t LEFT JOIN computers c ON c.type_id = t.id GROUP BY t.id ORDER BY t.id`).all()
    .map((t) => ({ ...t, available_now: freeComputers(t.id, from.toISOString(), to.toISOString()).length })));
}));

router.get('/options', wrap((req, res) => {
  res.json({ min: MIN, max: MAX, hold_minutes: HOLD_MIN });
}));

/* How many systems of a type are free for the chosen date, time and duration */
router.get('/availability', wrap((req, res) => {
  const type = db.prepare('SELECT id FROM system_types WHERE id=?').get(Number(req.query.type_id));
  if (!type) throw fail('System type not found.', 404);
  const w = parseWindow(req.query);
  res.json({ available: freeComputers(type.id, w.start.toISOString(), w.end.toISOString()).length });
}));

/* ---------- accounts ---------- */
const attempts = new Map();

router.post('/register', wrap((req, res) => {
  const name = String(req.body.name || '').trim();
  const phone = normPhone(req.body.phone);
  const password = String(req.body.password || '');
  if (name.length < 2 || name.length > 60) throw fail('Enter your name (2-60 characters).');
  if (!/^\+?\d{7,15}$/.test(phone)) throw fail('Enter a valid phone number (7-15 digits).');
  if (password.length < 6) throw fail('Password must be at least 6 characters.');
  if (db.prepare('SELECT 1 FROM customers WHERE phone=?').get(phone))
    throw fail('This phone number is already registered. Sign in, or ask the counter to set your password.', 409);
  const r = db.prepare('INSERT INTO customers (name, phone, password_hash) VALUES (?,?,?)').run(name, phone, hashPassword(password));
  res.status(201).json({ token: signToken({ id: r.lastInsertRowid }, 'c'), customer: profile(r.lastInsertRowid) });
}));

router.post('/login', wrap((req, res) => {
  const phone = normPhone(req.body.phone);
  const key = `${req.ip}|${phone}`;
  const a = attempts.get(key) || { n: 0, t: Date.now() };
  if (Date.now() - a.t > 15 * 60000) { a.n = 0; a.t = Date.now(); }
  if (a.n >= 8) throw fail('Too many attempts. Try again in a few minutes.', 429);
  const c = db.prepare("SELECT * FROM customers WHERE password_hash IS NOT NULL AND REPLACE(REPLACE(phone,' ',''),'-','')=?").get(phone);
  if (!c || !verifyPassword(String(req.body.password || ''), c.password_hash)) {
    a.n++; attempts.set(key, a);
    throw fail('Wrong phone number or password.', 401);
  }
  attempts.delete(key);
  res.json({ token: signToken(c, 'c'), customer: profile(c.id) });
}));

/* ---------- signed-in customer ---------- */
router.get('/me', requireCustomer, wrap((req, res) => {
  const current = db.prepare(`${SESSION_SQL} WHERE s.customer_id=? AND s.status IN ('active','pending') ORDER BY s.id DESC LIMIT 1`).get(req.customer.id) || null;
  res.json({ customer: profile(req.customer.id), current, server_time: new Date().toISOString() });
}));

router.get('/bookings', requireCustomer, wrap((req, res) => {
  res.json(db.prepare(`${SESSION_SQL} WHERE s.customer_id=? ORDER BY s.id DESC LIMIT 50`).all(req.customer.id));
}));

router.post('/book', requireCustomer, wrap((req, res) => {
  const method = ['wallet', 'upi', 'card', 'counter'].includes(req.body.method) ? req.body.method : null;
  if (!method) throw fail('Choose a payment method.');
  if (req.body.agree !== true) throw fail('Please accept the terms: money paid is not refundable.');
  const cid = req.customer.id;

  const id = db.transaction(() => {
    const type = db.prepare('SELECT * FROM system_types WHERE id=?').get(Number(req.body.type_id));
    if (!type) throw fail('System type not found.', 404);
    const w = parseWindow(req.body);
    const startISO = w.start.toISOString(), endISO = w.end.toISOString();

    if (db.prepare(`SELECT 1 FROM sessions WHERE customer_id=? AND status IN ('pending','scheduled','active')
        AND (ends_at IS NULL OR (julianday(start_time) < julianday(?) AND julianday(ends_at) > julianday(?)))`).get(cid, endISO, startISO))
      throw fail('You already have a booking or running session at that time.', 409);

    const pc = freeComputers(type.id, startISO, endISO)[0];   // a system that is not booked for this time
    if (!pc) throw fail('Sorry, no system of this type is free for that time. Change the time or choose another type.', 409);

    const q = priceFor(type, w.minutes, cid);
    const paid = method !== 'counter';
    if (method === 'wallet') {
      const bal = db.prepare('SELECT balance FROM customers WHERE id=?').get(cid).balance;
      if (bal < q.total) throw fail(`Your wallet balance (₹${bal}) is less than the total (₹${q.total}). Add money or choose another payment method.`, 409);
      db.prepare('UPDATE customers SET balance = balance - ? WHERE id=?').run(q.total, cid);
    }
    const status = !paid ? 'pending' : w.immediate ? 'active' : 'scheduled';
    const hold = new Date(Date.now() + HOLD_MIN * 60000).toISOString();
    const s = db.prepare(`INSERT INTO sessions
      (kind, computer_id, customer_id, hourly_rate, package_name, package_minutes, package_price, booked_minutes,
       start_time, ends_at, pc_charge, discount_percent, discount_amount, total, payment_method, status, hold_until)
      VALUES ('booking',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(pc.id, cid, type.hourly_rate, q.label, q.minutes, q.price, q.minutes, startISO, endISO,
        q.price, q.discount_percent, q.discount_amount, q.total, paid ? method : null, status, paid ? null : hold);
    if (status === 'active') db.prepare("UPDATE computers SET status='busy' WHERE id=?").run(pc.id);
    if (status === 'pending' && w.immediate) db.prepare("UPDATE computers SET status='reserved' WHERE id=?").run(pc.id);
    db.prepare("INSERT INTO payments (customer_id, session_id, purpose, method, amount, status, reference) VALUES (?,?,'session',?,?,?,?)")
      .run(cid, s.lastInsertRowid, method, q.total, paid ? 'paid' : 'pending', ref({ wallet: 'WAL', upi: 'UPI', card: 'CRD', counter: 'CTR' }[method]));
    if (method === 'wallet') {
      db.prepare("INSERT INTO wallet_transactions (customer_id, amount, type, note) VALUES (?,?, 'payment', ?)")
        .run(cid, -q.total, `Booking #${s.lastInsertRowid}`);
    }
    return s.lastInsertRowid;
  })();

  res.status(201).json(db.prepare(`${SESSION_SQL} WHERE s.id=?`).get(id));
}));

router.post('/bookings/:id/cancel', requireCustomer, wrap((req, res) => {
  db.transaction(() => {
    const s = db.prepare("SELECT * FROM sessions WHERE id=? AND customer_id=? AND status='pending'").get(req.params.id, req.customer.id);
    if (!s) throw fail('Only a booking that is waiting for payment can be cancelled.', 404);
    db.prepare("UPDATE sessions SET status='cancelled', hold_until=NULL WHERE id=?").run(s.id);
    db.prepare("UPDATE computers SET status='available' WHERE id=? AND status='reserved'").run(s.computer_id);
    db.prepare("UPDATE payments SET status='cancelled' WHERE session_id=? AND status='pending'").run(s.id);
  })();
  res.json({ ok: true });
}));

/* Demo wallet top-up. Replace with a real payment gateway callback before going live. */
router.post('/topup', requireCustomer, wrap((req, res) => {
  const amount = round2(num(req.body.amount));
  if (!Number.isFinite(amount) || amount < 10 || amount > 10000) throw fail('Enter an amount between ₹10 and ₹10,000.');
  db.transaction(() => {
    db.prepare('UPDATE customers SET balance = balance + ? WHERE id=?').run(amount, req.customer.id);
    db.prepare("INSERT INTO wallet_transactions (customer_id, amount, type, note) VALUES (?,?, 'topup', 'Online top-up (UPI demo)')").run(req.customer.id, amount);
    db.prepare("INSERT INTO payments (customer_id, purpose, method, amount, status, reference) VALUES (?, 'topup', 'upi', ?, 'paid', ?)")
      .run(req.customer.id, amount, ref('TOP'));
  })();
  res.json(profile(req.customer.id));
}));

router.get('/receipts/:id', requireCustomer, wrap((req, res) => {
  const s = db.prepare(`${SESSION_SQL} WHERE s.id=? AND s.customer_id=? AND s.status IN ('scheduled','active','completed') AND s.payment_method IS NOT NULL`)
    .get(req.params.id, req.customer.id);
  if (!s) throw fail('Receipt not available.', 404);
  res.json({ cafe: cafe(), receipt_no: `S-${String(s.id).padStart(6, '0')}`, session: s });
}));

module.exports = { router, sweep };
