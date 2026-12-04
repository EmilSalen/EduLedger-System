/* EduLedger — legacy v0 schema (the MySQL-era SQLite shape).

   This is the database shape that existed BEFORE the 17-table v2 rewrite.
   It is preserved here for one reason only: the v0 -> v2 migration path
   (src/main/database/migrate-v0.js) must be testable from a clean clone.

   The v0 file carries eight business tables plus app_settings, and it has
   no PRAGMA user_version marker (a v0 file reads user_version = 0).

   NOTE: this file holds SCHEMA ONLY. The rows used by the migration
   regression suite are generated at run time by scripts/make-v0-fixture.js
   from synthetic, invented records — no production donor, beneficiary or
   school record is stored in this repository. */

PRAGMA foreign_keys = ON;

CREATE TABLE app_settings (
  key         TEXT PRIMARY KEY,
  value       TEXT,
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE beneficiaries (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  group_name  TEXT,
  notes       TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE distributions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  beneficiary_id INTEGER REFERENCES beneficiaries(id) ON DELETE SET NULL,
  notes         TEXT,
  given_at      TEXT NOT NULL DEFAULT (datetime('now')),
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE donation_items (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  donation_id    INTEGER NOT NULL REFERENCES donations(id) ON DELETE CASCADE,
  item_name      TEXT NOT NULL,
  quantity       INTEGER NOT NULL,
  unit           TEXT NOT NULL DEFAULT 'pcs',
  item_condition TEXT NOT NULL DEFAULT 'New',
  notes          TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE donations (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  donor_id    INTEGER REFERENCES donors(id) ON DELETE SET NULL,
  notes       TEXT,
  received_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
, donation_code TEXT, donation_type TEXT NOT NULL DEFAULT 'Physical', status TEXT NOT NULL DEFAULT 'Pending', amount REAL, payment_method TEXT, reference_number TEXT, rejection_reason TEXT, reviewed_at TEXT);

CREATE TABLE donors (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  contact_email TEXT,
  contact_phone TEXT,
  organization  TEXT,
  notes       TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
, donor_type TEXT NOT NULL DEFAULT 'Individual', address TEXT);

CREATE TABLE inventory (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  unit        TEXT NOT NULL DEFAULT 'pcs',
  quantity    INTEGER NOT NULL DEFAULT 0,
  notes       TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
, item_condition TEXT NOT NULL DEFAULT 'New', donation_item_id INTEGER);

CREATE TABLE inventory_adjustments (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  inventory_id     INTEGER NOT NULL REFERENCES inventory(id) ON DELETE CASCADE,
  previous_quantity INTEGER NOT NULL,
  adjustment       INTEGER NOT NULL,
  resulting_quantity INTEGER NOT NULL,
  reason           TEXT NOT NULL,
  adjusted_by      TEXT,
  created_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_adjustments_created ON inventory_adjustments (created_at);
CREATE INDEX idx_adjustments_inventory ON inventory_adjustments (inventory_id);
CREATE INDEX idx_donation_items_donation ON donation_items (donation_id);
CREATE UNIQUE INDEX idx_donations_code ON donations (donation_code);
CREATE INDEX idx_donations_donor ON donations (donor_id);
CREATE INDEX idx_donations_status ON donations (status);
CREATE INDEX idx_inventory_condition ON inventory (item_condition);
CREATE UNIQUE INDEX idx_inventory_donation_item ON inventory (donation_item_id);
CREATE INDEX idx_inventory_name ON inventory (name);
