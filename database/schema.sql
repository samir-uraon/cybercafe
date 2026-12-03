CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('admin','cashier')),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- One row per kind of system (Gaming Desktop, Corporate PC ...). Every system of a type shares its price.
CREATE TABLE IF NOT EXISTS system_types (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL UNIQUE COLLATE NOCASE,
  hourly_rate REAL NOT NULL CHECK (hourly_rate >= 0)
);

CREATE TABLE IF NOT EXISTS computers (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL UNIQUE,
  hourly_rate REAL NOT NULL CHECK (hourly_rate >= 0),
  type_id     INTEGER REFERENCES system_types(id),
  status      TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available','busy','reserved')),
  last_seen   TEXT,
  last_active TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS memberships (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  name             TEXT NOT NULL UNIQUE,
  discount_percent REAL NOT NULL CHECK (discount_percent >= 0 AND discount_percent <= 100)
);

CREATE TABLE IF NOT EXISTS customers (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  phone         TEXT NOT NULL DEFAULT '',
  password_hash TEXT,
  balance       REAL NOT NULL DEFAULT 0 CHECK (balance >= 0),
  membership_id INTEGER REFERENCES memberships(id) ON DELETE SET NULL,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (name, phone)
);

CREATE TABLE IF NOT EXISTS wallet_transactions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  amount      REAL NOT NULL,
  type        TEXT NOT NULL CHECK (type IN ('topup','payment')),
  note        TEXT NOT NULL DEFAULT '',
  user_id     INTEGER,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS packages (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  name    TEXT NOT NULL UNIQUE,
  minutes INTEGER NOT NULL CHECK (minutes > 0),
  price   REAL NOT NULL CHECK (price >= 0),
  active  INTEGER NOT NULL DEFAULT 1
);

-- kind 'walkin'  = started by staff (start time typed in), billed when ended (used minutes typed in)
-- kind 'booking' = booked by the customer online (chosen start time + typed duration), paid up front for a fixed time
-- status 'scheduled' = paid booking that starts later; the system is given to the customer when the start time arrives
CREATE TABLE IF NOT EXISTS sessions (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  kind             TEXT NOT NULL DEFAULT 'walkin' CHECK (kind IN ('walkin','booking')),
  computer_id      INTEGER NOT NULL REFERENCES computers(id),
  customer_id      INTEGER NOT NULL REFERENCES customers(id),
  hourly_rate      REAL NOT NULL,
  package_name     TEXT,
  package_minutes  INTEGER,
  package_price    REAL,
  booked_minutes   INTEGER,
  start_time       TEXT NOT NULL,
  ends_at          TEXT,
  end_time         TEXT,
  hold_until       TEXT,
  pc_charge        REAL NOT NULL DEFAULT 0,
  discount_percent REAL NOT NULL DEFAULT 0,
  discount_amount  REAL NOT NULL DEFAULT 0,
  extra_charge     REAL NOT NULL DEFAULT 0,
  total            REAL NOT NULL DEFAULT 0,
  payment_method   TEXT CHECK (payment_method IN ('cash','wallet','upi','card')),
  active_seconds   INTEGER NOT NULL DEFAULT 0,
  used_minutes     INTEGER,
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('pending','scheduled','active','completed','cancelled')),
  started_by       INTEGER,
  ended_by         INTEGER
);

CREATE TABLE IF NOT EXISTS payments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  session_id  INTEGER REFERENCES sessions(id),
  purpose     TEXT NOT NULL CHECK (purpose IN ('session','topup')),
  method      TEXT NOT NULL CHECK (method IN ('wallet','upi','card','counter')),
  amount      REAL NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('paid','pending','cancelled')),
  reference   TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS services (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  quantity   INTEGER NOT NULL CHECK (quantity > 0),
  unit_price REAL NOT NULL CHECK (unit_price >= 0),
  amount     REAL NOT NULL,
  created_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_sessions_status   ON sessions(status);
CREATE INDEX IF NOT EXISTS idx_sessions_end      ON sessions(end_time);
CREATE INDEX IF NOT EXISTS idx_sessions_customer ON sessions(customer_id);
CREATE INDEX IF NOT EXISTS idx_customers_phone   ON customers(phone);
CREATE INDEX IF NOT EXISTS idx_services_date     ON services(created_at);
CREATE INDEX IF NOT EXISTS idx_payments_date     ON payments(created_at);
