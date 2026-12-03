const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const root = path.resolve(__dirname, '..');
const dbFile = path.resolve(root, process.env.DB_FILE || 'database/cybercafe.db');
fs.mkdirSync(path.dirname(dbFile), { recursive: true });

const db = new Database(dbFile);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(fs.readFileSync(path.join(root, 'database', 'schema.sql'), 'utf8'));

/* Upgrade older database files: add the new columns once, then the index that needs them. */
const hasColumn = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((r) => r.name === col);
if (!hasColumn('computers', 'type_id')) db.exec('ALTER TABLE computers ADD COLUMN type_id INTEGER REFERENCES system_types(id)');
if (!hasColumn('sessions', 'used_minutes')) db.exec('ALTER TABLE sessions ADD COLUMN used_minutes INTEGER');

/* Older databases have CHECK lists without 'scheduled' (session status) and 'card' (payment method).
   SQLite cannot change a CHECK in place, so the table is rebuilt once with the wider list. */
function widen(table, pairs) {
  const old = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table).sql;
  let next = old;
  for (const [from, to] of pairs) if (!next.includes(to)) next = next.replace(from, to);
  if (next === old) return;
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name).join(', ');
  db.pragma('foreign_keys = OFF');
  db.transaction(() => {
    db.exec(next.replace(/^CREATE TABLE\s+(IF NOT EXISTS\s+)?["`]?\w+["`]?/i, `CREATE TABLE ${table}_new`));
    db.exec(`INSERT INTO ${table}_new (${cols}) SELECT ${cols} FROM ${table}`);
    db.exec(`DROP TABLE ${table}`);
    db.exec(`ALTER TABLE ${table}_new RENAME TO ${table}`);
  })();
  db.pragma('foreign_keys = ON');
}
widen('sessions', [
  ["'pending','active','completed','cancelled'", "'pending','scheduled','active','completed','cancelled'"],
  ["'cash','wallet','upi'", "'cash','wallet','upi','card'"],
]);
widen('payments', [["'wallet','upi','counter'", "'wallet','upi','card','counter'"]]);

/* run the schema again: re-creates the indexes (also the ones dropped by a rebuild) */
db.exec(fs.readFileSync(path.join(root, 'database', 'schema.sql'), 'utf8'));
db.exec('CREATE INDEX IF NOT EXISTS idx_computers_type ON computers(type_id)');

module.exports = db;
