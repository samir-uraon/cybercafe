const crypto = require('crypto');
const db = require('./database');

let SECRET = process.env.AUTH_SECRET;
if (!SECRET || SECRET.startsWith('change-this')) {
  SECRET = crypto.randomBytes(32).toString('hex');
  console.warn('[auth] AUTH_SECRET is not set. Using a temporary secret: everyone is signed out on restart.');
}
const TOKEN_HOURS = 12;

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(pw, salt, 64).toString('hex')}`;
}

function verifyPassword(pw, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const a = Buffer.from(hash, 'hex');
  const b = crypto.scryptSync(pw, salt, 64);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const sign = (body) => crypto.createHmac('sha256', SECRET).update(body).digest('base64url');

function signToken(user, type = 's') {
  const body = Buffer.from(JSON.stringify({ id: user.id, t: type, exp: Date.now() + TOKEN_HOURS * 3600000 })).toString('base64url');
  return `${body}.${sign(body)}`;
}

function readToken(token) {
  try {
    const [body, sig] = String(token || '').split('.');
    if (!body || !sig) return null;
    const a = Buffer.from(sig), b = Buffer.from(sign(body));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    return payload.exp > Date.now() ? payload : null;
  } catch {
    return null;
  }
}

function requireAuth(req, res, next) {
  const header = req.get('authorization') || '';
  const payload = readToken(header.startsWith('Bearer ') ? header.slice(7) : '');
  const user = payload && payload.t === 's' && db.prepare('SELECT id, username, role FROM users WHERE id=?').get(payload.id);
  if (!user) return res.status(401).json({ error: 'Please sign in.' });
  req.user = user;
  next();
}

function requireCustomer(req, res, next) {
  const header = req.get('authorization') || '';
  const payload = readToken(header.startsWith('Bearer ') ? header.slice(7) : '');
  const c = payload && payload.t === 'c' &&
    db.prepare('SELECT id, name, phone FROM customers WHERE id=? AND password_hash IS NOT NULL').get(payload.id);
  if (!c) return res.status(401).json({ error: 'Please sign in.' });
  req.customer = c;
  next();
}

const requireRole = (...roles) => (req, res, next) =>
  roles.includes(req.user.role) ? next() : res.status(403).json({ error: 'Only an admin can do this.' });

module.exports = { hashPassword, verifyPassword, signToken, requireAuth, requireCustomer, requireRole };
