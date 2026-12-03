const db = require('./database');

const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });
const fail = (msg, code = 400) => Object.assign(new Error(msg), { code });

const wrap = (fn) => (req, res) => {
  try {
    fn(req, res);
  } catch (e) {
    if (typeof e.code === 'number') return bad(res, e.message, e.code);
    if (String(e.code).startsWith('SQLITE_CONSTRAINT_UNIQUE')) return bad(res, 'That name already exists.', 409);
    if (String(e.code).startsWith('SQLITE_CONSTRAINT')) return bad(res, 'Those values are not allowed.', 400);
    console.error(e);
    bad(res, 'Something went wrong on the server.', 500);
  }
};

const num = (v) => (v === '' || v === null || v === undefined ? NaN : Number(v));

const SESSION_SQL = `
  SELECT s.*, c.name AS customer_name, c.phone AS customer_phone, c.balance AS customer_balance,
         pc.name AS computer_name
  FROM sessions s
  JOIN customers c ON c.id = s.customer_id
  JOIN computers pc ON pc.id = s.computer_id`;

const getDiscount = (customerId) =>
  db.prepare(
    'SELECT COALESCE(m.discount_percent,0) d FROM customers c LEFT JOIN memberships m ON m.id=c.membership_id WHERE c.id=?'
  ).get(customerId)?.d || 0;

/* Another booking or running session on this computer that overlaps [startISO, endISO).
   An hourly session with no end time is assumed to need the computer for one more hour. */
function conflict(computerId, startISO, endISO, exceptId = 0) {
  return db.prepare(`
    SELECT s.id, s.start_time, cu.name AS customer_name
    FROM sessions s JOIN customers cu ON cu.id = s.customer_id
    WHERE s.computer_id = ? AND s.id <> ? AND s.status IN ('pending','scheduled','active')
      AND julianday(s.start_time) < julianday(?)
      AND CASE
            WHEN s.kind = 'walkin' AND (s.ends_at IS NULL OR julianday(s.ends_at) <= julianday('now')) THEN julianday('now') + 60 / 1440.0
            ELSE COALESCE(julianday(s.ends_at), julianday(s.start_time) + COALESCE(s.booked_minutes, 60) / 1440.0)
          END > julianday(?)
    LIMIT 1`).get(computerId, exceptId, endISO, startISO);
}

/* Systems of one type that are free for the whole time window. */
const freeComputers = (typeId, startISO, endISO, exceptId = 0) =>
  db.prepare('SELECT * FROM computers WHERE type_id=? ORDER BY id').all(typeId).filter((c) => !conflict(c.id, startISO, endISO, exceptId));

const cafe = () => ({
  name: process.env.CAFE_NAME || 'Cyber Cafe',
  address: process.env.CAFE_ADDRESS || '',
  phone: process.env.CAFE_PHONE || '',
});

module.exports = { bad, fail, wrap, num, SESSION_SQL, getDiscount, cafe, conflict, freeComputers };
