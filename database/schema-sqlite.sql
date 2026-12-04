-- ==========================================================================
-- EduLedger — SQLite schema (school deployment, Stage: SQLite migration)
-- Applied ONCE at first run by src/main/database/index.js into a fresh
-- %APPDATA%\EduLedger\eduledger.db. The school database starts EMPTY:
-- no historical MySQL rows are ever imported [deployment decision 4].
--
-- Ported 1:1 from database/schema.sql (MySQL 8). Type mapping per the
-- approved plan:
--   INT UNSIGNED AUTO_INCREMENT PK -> INTEGER PRIMARY KEY (rowid alias)
--   VARCHAR(n) -> TEXT            DECIMAL(12,2) -> TEXT (string money)
--   ENUM -> TEXT + CHECK          TINYINT(1) -> INTEGER + CHECK (0/1)
--   DATETIME/DATE -> TEXT ('YYYY-MM-DD HH:MM:SS' UTC / 'YYYY-MM-DD')
--   ON UPDATE CURRENT_TIMESTAMP -> explicit SET updated_at in services
--   nullable ON DELETE SET NULL / RESTRICT / CASCADE preserved verbatim
--
-- Privacy invariants baked in (identical to MySQL schema):
--   * events.entity_type has NO 'beneficiary' value — a child record can
--     never become a ledger event.
--   * distribution_beneficiaries is local-only; never hashed or anchored.
--   * Beneficiaries hold real (non-anonymized) data only with recorded
--     consent (consent_given + consent_date + consent_recorded_by,
--     enforced by trg_beneficiaries_consent[_insert]).
--
-- Audit invariants baked in (identical to MySQL schema):
--   * events — append-only; Local→Anchored→Verified transition matrix incl.
--                hash-format and immutability rules. Every row enters as
--                Local; created_at frozen after insert.
--   * event_snapshots — append-only byte-exact copies of what was hashed.
--   * anchor_batches — lifecycle-only updates; identity columns frozen.
--   * inventory_movements — append-only (corrections = new Adjustment rows).
--   * distributions — Completed rows frozen (no update, no delete).
--   * donations — approved/rejected rows cannot be deleted.
--
-- NO users seed row: the first administrator is created through the
-- one-time auth:setup flow (scrypt hash; no default credentials exist
-- anywhere in the application) [plan §7].
-- ==========================================================================

PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------- users ---
CREATE TABLE users (
  user_id       INTEGER PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  full_name     TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'staff'
                CHECK (role IN ('admin','staff','viewer')),
  is_active     INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- --------------------------------------------------------------- donors ---
CREATE TABLE donors (
  donor_id       INTEGER PRIMARY KEY,
  donor_code     TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL,
  donor_type     TEXT NOT NULL
                 CHECK (donor_type IN ('Individual','Business','Corporate','Organization')),
  contact_person TEXT NULL,
  email          TEXT NULL,
  phone          TEXT NULL,
  address        TEXT NULL,
  status         TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active','Inactive')),
  notes          TEXT NULL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ----------------------------------------------------------- categories ---
CREATE TABLE categories (
  category_id INTEGER PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE
);

-- ------------------------------------------------------------ donations ---
CREATE TABLE donations (
  donation_id      INTEGER PRIMARY KEY,
  donation_code    TEXT NOT NULL UNIQUE,
  donor_id         INTEGER NOT NULL,
  donation_type    TEXT NOT NULL CHECK (donation_type IN ('Monetary','Physical')),
  -- DECIMAL(12,2) storage grammar: canonical unsigned d{1,10}.dd exactly
  -- (matches MySQL 8 strict-mode storage + services' canonicalMoney output).
  -- Zero is grammatically valid here and rejected for Monetary rows by the
  -- table CHECK below (mirrors chk_donation_monetary amount > 0).
  amount           TEXT NULL CHECK (amount IS NULL OR (
                     length(amount) BETWEEN 4 AND 13
                     AND amount NOT GLOB '*[^0-9.]*'
                     AND amount NOT GLOB '*.*.*'
                     AND amount NOT GLOB '0[0-9]*'
                     AND amount GLOB '[0-9]*.[0-9][0-9]'
                   )),
  payment_method   TEXT NULL CHECK (payment_method IS NULL OR payment_method IN ('Cash','Bank transfer','GCash','Other')),
  donation_date    TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'Pending'
                   CHECK (status IN ('Pending','Approved','Rejected')),
  rejection_reason TEXT NULL,
  received_by      INTEGER NULL,
  reviewed_by      INTEGER NULL,
  reviewed_at      TEXT NULL,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at       TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (
    donation_type <> 'Monetary'
    OR (amount IS NOT NULL AND CAST(amount AS NUMERIC) > 0 AND payment_method IS NOT NULL)
  ),
  CHECK (
    donation_type <> 'Physical' OR (amount IS NULL AND payment_method IS NULL)
  ),
  FOREIGN KEY (donor_id) REFERENCES donors (donor_id) ON DELETE RESTRICT,
  FOREIGN KEY (received_by) REFERENCES users (user_id) ON DELETE SET NULL,
  FOREIGN KEY (reviewed_by) REFERENCES users (user_id) ON DELETE SET NULL
);
CREATE INDEX ix_donations_donor ON donations (donor_id);
CREATE INDEX ix_donations_status ON donations (status);
CREATE INDEX ix_donations_date ON donations (donation_date);

-- ------------------------------------------------------- donation_items ---
CREATE TABLE donation_items (
  donation_item_id INTEGER PRIMARY KEY,
  donation_id      INTEGER NOT NULL,
  description      TEXT NOT NULL,
  category_id      INTEGER NULL,
  quantity         INTEGER NOT NULL CHECK (quantity > 0),
  unit             TEXT NOT NULL,
  FOREIGN KEY (donation_id) REFERENCES donations (donation_id) ON DELETE CASCADE,
  FOREIGN KEY (category_id) REFERENCES categories (category_id) ON DELETE SET NULL
);
CREATE INDEX ix_donation_items_donation ON donation_items (donation_id);
CREATE INDEX ix_donation_items_category ON donation_items (category_id);

-- ------------------------------------------------------- inventory_items ---
CREATE TABLE inventory_items (
  inventory_id            INTEGER PRIMARY KEY,
  sku                     TEXT NOT NULL UNIQUE,
  item_name               TEXT NOT NULL,
  category_id             INTEGER NULL,
  source_donation_item_id INTEGER NULL,
  quantity_on_hand        INTEGER NOT NULL DEFAULT 0 CHECK (quantity_on_hand >= 0),
  unit                    TEXT NOT NULL,
  item_condition          TEXT NOT NULL DEFAULT 'Good'
                          CHECK (item_condition IN ('New','Good','Fair','Damaged')),
  low_stock_threshold     INTEGER NOT NULL DEFAULT 20,
  created_at              TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at              TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (category_id) REFERENCES categories (category_id) ON DELETE SET NULL,
  FOREIGN KEY (source_donation_item_id) REFERENCES donation_items (donation_item_id) ON DELETE RESTRICT
);
CREATE INDEX ix_inventory_category ON inventory_items (category_id);
CREATE INDEX ix_inventory_source_item ON inventory_items (source_donation_item_id);

-- -------------------------------------------------------- distributions ---
CREATE TABLE distributions (
  distribution_id   INTEGER PRIMARY KEY,
  distribution_code TEXT NOT NULL UNIQUE,
  title             TEXT NOT NULL,
  distribution_date TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'Planned'
                    CHECK (status IN ('Planned','Completed','Cancelled')),
  recorded_by       INTEGER NOT NULL,
  completed_at      TEXT NULL,
  completed_by      INTEGER NULL,
  notes             TEXT NULL,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (recorded_by) REFERENCES users (user_id) ON DELETE RESTRICT,
  FOREIGN KEY (completed_by) REFERENCES users (user_id) ON DELETE SET NULL
);
CREATE INDEX ix_distributions_status ON distributions (status);
CREATE INDEX ix_distributions_date ON distributions (distribution_date);

-- --------------------------------------------------- inventory_movements ---
CREATE TABLE inventory_movements (
  movement_id     INTEGER PRIMARY KEY,
  inventory_id    INTEGER NOT NULL,
  movement_type   TEXT NOT NULL CHECK (movement_type IN ('Intake','Distribution','Adjustment')),
  quantity_delta  INTEGER NOT NULL CHECK (quantity_delta <> 0),
  reason          TEXT NULL,
  donation_id     INTEGER NULL,
  distribution_id INTEGER NULL,
  user_id         INTEGER NULL,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (
    movement_type <> 'Adjustment'
    OR (reason IS NOT NULL AND reason <> '')
  ),
  FOREIGN KEY (inventory_id) REFERENCES inventory_items (inventory_id) ON DELETE RESTRICT,
  FOREIGN KEY (donation_id) REFERENCES donations (donation_id) ON DELETE RESTRICT,
  FOREIGN KEY (distribution_id) REFERENCES distributions (distribution_id) ON DELETE RESTRICT,
  FOREIGN KEY (user_id) REFERENCES users (user_id) ON DELETE SET NULL
);
CREATE INDEX ix_movements_inventory ON inventory_movements (inventory_id);
CREATE INDEX ix_movements_donation ON inventory_movements (donation_id);
CREATE INDEX ix_movements_distribution ON inventory_movements (distribution_id);

-- -------------------------------------------------------- beneficiaries ---
CREATE TABLE beneficiaries (
  beneficiary_id      INTEGER PRIMARY KEY,
  beneficiary_code    TEXT NOT NULL UNIQUE,
  child_name          TEXT NOT NULL,
  birthdate           TEXT NULL,
  guardian_name       TEXT NULL,
  section             TEXT NULL,
  status              TEXT NOT NULL DEFAULT 'Active'
                      CHECK (status IN ('Active','Inactive','Pending')),
  enrolled_on         TEXT NULL,
  consent_given       INTEGER NOT NULL DEFAULT 0 CHECK (consent_given IN (0,1)),
  consent_date        TEXT NULL,
  -- Single-user design: consent_recorded_by holds the staff NAME as free
  -- text (who witnessed consent). No users-table lookup or FK — it is
  -- informational, not an account reference.
  consent_recorded_by TEXT NULL,
  is_anonymized       INTEGER NOT NULL DEFAULT 0 CHECK (is_anonymized IN (0,1)),
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX ix_beneficiaries_section ON beneficiaries (section);
CREATE INDEX ix_beneficiaries_status ON beneficiaries (status);
-- Consent coupling (anonymized rows carry no consent bookkeeping; future
-- consent_date rule) is completed by trg_beneficiaries_consent[_insert].

-- --------------------------------------------------- distribution_items ---
CREATE TABLE distribution_items (
  id              INTEGER PRIMARY KEY,
  distribution_id INTEGER NOT NULL,
  inventory_id    INTEGER NOT NULL,
  quantity        INTEGER NOT NULL CHECK (quantity > 0),
  UNIQUE (distribution_id, inventory_id),
  FOREIGN KEY (distribution_id) REFERENCES distributions (distribution_id) ON DELETE CASCADE,
  FOREIGN KEY (inventory_id) REFERENCES inventory_items (inventory_id) ON DELETE RESTRICT
);
CREATE INDEX ix_dist_items_inventory ON distribution_items (inventory_id);

-- -------------------------------------------- distribution_beneficiaries ---
CREATE TABLE distribution_beneficiaries (
  id              INTEGER PRIMARY KEY,
  distribution_id INTEGER NOT NULL,
  beneficiary_id  INTEGER NOT NULL,
  received_on     TEXT NULL,
  UNIQUE (distribution_id, beneficiary_id),
  FOREIGN KEY (distribution_id) REFERENCES distributions (distribution_id) ON DELETE CASCADE,
  FOREIGN KEY (beneficiary_id) REFERENCES beneficiaries (beneficiary_id) ON DELETE RESTRICT
);
CREATE INDEX ix_dist_bens_beneficiary ON distribution_beneficiaries (beneficiary_id);
-- LOCAL ONLY: this table is never an input to events or any hash.

-- --------------------------------------------------------- anchor_batches ---
-- One row per batch of events anchored on-chain. root_hash is the Merkle
-- root over all member events' payload hashes; anchor_tx_hash records the
-- on-chain transaction. Created before events (events.batch_id FK).
CREATE TABLE anchor_batches (
  batch_id         INTEGER PRIMARY KEY,
  root_hash        TEXT NOT NULL UNIQUE,
  leaf_count       INTEGER NOT NULL CHECK (leaf_count > 0),
  first_event_id   INTEGER NOT NULL,
  last_event_id    INTEGER NOT NULL CHECK (last_event_id >= first_event_id),
  anchor_tx_hash   TEXT NULL,
  block_number     INTEGER NULL,
  block_time       TEXT NULL,
  network          TEXT NOT NULL,
  contract_address TEXT NULL,
  status           TEXT NOT NULL DEFAULT 'Pending'
                   CHECK (status IN ('Pending','Submitted','Confirmed','Failed')),
  submit_attempts  INTEGER NOT NULL DEFAULT 0,
  last_attempt_at  TEXT NULL,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX ix_batches_status ON anchor_batches (status);

-- ---------------------------------------------------------------- events ---
CREATE TABLE events (
  event_id       INTEGER PRIMARY KEY,
  event_type     TEXT NOT NULL,
  entity_type    TEXT NOT NULL
                 CHECK (entity_type IN ('donation','inventory','distribution','donor')),
  entity_id      INTEGER NULL,
  summary        TEXT NOT NULL,
  actor_user_id  INTEGER NULL,
  payload_hash   TEXT NULL,
  previous_hash  TEXT NULL,
  anchor_tx_hash TEXT NULL,
  status         TEXT NOT NULL DEFAULT 'Local'
                 CHECK (status IN ('Local','Anchored','Verified')),
  batch_id       INTEGER NULL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (actor_user_id) REFERENCES users (user_id) ON DELETE SET NULL,
  FOREIGN KEY (batch_id) REFERENCES anchor_batches (batch_id) ON DELETE RESTRICT
);
CREATE INDEX ix_events_entity ON events (entity_type, entity_id);
CREATE INDEX ix_events_status ON events (status);
CREATE INDEX ix_events_created ON events (created_at);
CREATE INDEX ix_events_batch ON events (batch_id);

-- ------------------------------------------------------- event_snapshots ---
-- Byte-exact copy of the canonical payload each event was hashed against.
-- Written in the SAME transaction as the event row, never modified after.
-- Verification recomputes hashes from THIS table, so old events stay
-- verifiable even when current business rows change later.
CREATE TABLE event_snapshots (
  event_id     INTEGER PRIMARY KEY,
  payload      TEXT NOT NULL,
  payload_hash TEXT NOT NULL CHECK (length(payload_hash) = 64 AND payload_hash GLOB '*[^0-9a-f]*' = 0 AND payload_hash <> ''),
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (event_id) REFERENCES events (event_id) ON DELETE RESTRICT
);
-- Append-only: trg_snapshots_no_update / _no_delete.

-- -------------------------------------------------------------- reports ---
CREATE TABLE reports (
  report_id    INTEGER PRIMARY KEY,
  report_code  TEXT NOT NULL UNIQUE,
  report_name  TEXT NOT NULL,
  period_label TEXT NULL,
  period_start TEXT NULL,
  period_end   TEXT NULL,
  format       TEXT NOT NULL CHECK (format IN ('PDF','XLSX','CSV')),
  file_path    TEXT NULL,
  generated_by INTEGER NULL,
  generated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (generated_by) REFERENCES users (user_id) ON DELETE SET NULL
);

-- --------------------------------------------------------- organization ---
CREATE TABLE organization (
  id             INTEGER NOT NULL CHECK (id = 1),
  name           TEXT NOT NULL,
  address        TEXT NULL,
  contact_number TEXT NULL,
  updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (id)
);

-- ------------------------------------------------------- app_preferences ---
CREATE TABLE app_preferences (
  pref_key   TEXT NOT NULL PRIMARY KEY,
  pref_value TEXT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- NEVER store credentials here [req 4]: wallet secrets live ONLY in
-- safeStorage-encrypted wallet-store files read by the Electron main process.

-- ==========================================================================
-- TRIGGERS — audit and integrity enforcement.
-- 15 definitions, 1:1 with the MySQL triggers. SIGNAL → RAISE(ABORT).
-- Null-safe compare  NOT (a <=> b)  →  NOT (a IS b)
-- Format checks      NOT REGEXP ... →  length() + GLOB character-class negation
-- ==========================================================================

-- inventory_movements: fully append-only -------------------------------
CREATE TRIGGER trg_movements_no_update
BEFORE UPDATE ON inventory_movements
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'inventory_movements is append-only: UPDATE rejected');
END;

CREATE TRIGGER trg_movements_no_delete
BEFORE DELETE ON inventory_movements
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'inventory_movements is append-only: DELETE rejected');
END;

-- events: append-only + transition matrix ------------------------------
-- Allowed transitions (status):
--   Local→Local (no-op, hashes stay NULL), Local→Anchored (all three
--   hashes + batch required), Anchored→Anchored (no-op, hashes intact),
--   Anchored→Verified (hashes intact), Verified→Verified (no-op).
--   Everything else rejected by the terminal ELSE. Hash columns immutable
--   once set. Base columns and created_at frozen.
CREATE TRIGGER trg_events_no_delete
BEFORE DELETE ON events
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'events is append-only: DELETE rejected');
END;

CREATE TRIGGER trg_events_before_update
BEFORE UPDATE ON events
FOR EACH ROW
WHEN
  -- Rule 1: base columns frozen (incl. created_at — insert-time truth
  -- must not be rewritten). Skip this trigger's own UPDATE inside
  -- RAISE-free paths by evaluating all rules; aborts stop everything.
  1
BEGIN
  -- Rule 1: base columns frozen
  SELECT RAISE(ABORT, 'events: immutable base columns changed')
  WHERE NEW.event_type <> OLD.event_type
     OR NEW.entity_type <> OLD.entity_type
     OR NOT (NEW.entity_id IS OLD.entity_id)
     OR NEW.summary <> OLD.summary
     OR NOT (NEW.actor_user_id IS OLD.actor_user_id)
     OR NEW.created_at <> OLD.created_at;

  -- Rule 1b: batch link may only be set once, and never cleared
  SELECT RAISE(ABORT, 'events: batch_id can only be set once, never changed or cleared')
  WHERE NOT (NEW.batch_id IS OLD.batch_id)
    AND (OLD.batch_id IS NOT NULL OR NEW.batch_id IS NULL);

  -- Rule 2: hash immutability (once non-NULL, never changes)
  SELECT RAISE(ABORT, 'events: payload_hash is immutable once set')
  WHERE OLD.payload_hash IS NOT NULL
    AND (NEW.payload_hash IS NULL OR NEW.payload_hash <> OLD.payload_hash);

  SELECT RAISE(ABORT, 'events: previous_hash is immutable once set')
  WHERE OLD.previous_hash IS NOT NULL
    AND (NEW.previous_hash IS NULL OR NEW.previous_hash <> OLD.previous_hash);

  SELECT RAISE(ABORT, 'events: anchor_tx_hash is immutable once set')
  WHERE OLD.anchor_tx_hash IS NOT NULL
    AND (NEW.anchor_tx_hash IS NULL OR NEW.anchor_tx_hash <> OLD.anchor_tx_hash);

  -- Rule 3: transition matrix — one abort per illegal shape
  -- Verified is terminal
  SELECT RAISE(ABORT, 'events: Verified is terminal')
  WHERE OLD.status = 'Verified' AND NEW.status <> 'Verified';

  -- Local→Anchored requires all three hashes + batch
  SELECT RAISE(ABORT, 'events: anchoring requires payload_hash, previous_hash, anchor_tx_hash, batch_id')
  WHERE OLD.status = 'Local' AND NEW.status = 'Anchored'
    AND (NEW.previous_hash IS NULL OR NEW.anchor_tx_hash IS NULL
         OR NEW.payload_hash IS NULL OR NEW.batch_id IS NULL);

  -- cannot skip Anchored
  SELECT RAISE(ABORT, 'events: cannot skip Anchored state')
  WHERE OLD.status = 'Local' AND NEW.status = 'Verified';

  -- Anchored→Verified requires intact hashes
  SELECT RAISE(ABORT, 'events: verification requires intact hashes')
  WHERE OLD.status = 'Anchored' AND NEW.status = 'Verified'
    AND (NEW.anchor_tx_hash IS NULL OR NEW.payload_hash IS NULL
         OR NEW.previous_hash IS NULL);

  -- Local rows may not grow hash fields
  SELECT RAISE(ABORT, 'events: Local row cannot carry hash fields')
  WHERE OLD.status = 'Local' AND NEW.status = 'Local'
    AND (NEW.payload_hash IS NOT NULL OR NEW.previous_hash IS NOT NULL
         OR NEW.anchor_tx_hash IS NOT NULL);

  -- Anchored rows must keep all hashes
  SELECT RAISE(ABORT, 'events: Anchored row must keep all hashes')
  WHERE OLD.status = 'Anchored' AND NEW.status = 'Anchored'
    AND (NEW.payload_hash IS NULL OR NEW.previous_hash IS NULL
         OR NEW.anchor_tx_hash IS NULL);

  -- everything else (Anchored→Local and unlisted shapes) is illegal
  SELECT RAISE(ABORT, 'events: illegal status transition')
  WHERE NOT (
       (OLD.status = 'Verified'  AND NEW.status = 'Verified')
    OR (OLD.status = 'Local'     AND NEW.status = 'Local')
    OR (OLD.status = 'Local'     AND NEW.status = 'Anchored')
    OR (OLD.status = 'Anchored'  AND NEW.status = 'Anchored')
    OR (OLD.status = 'Anchored'  AND NEW.status = 'Verified')
  );

  -- Rule 4: hash format validation (only enforced where non-NULL)
  SELECT RAISE(ABORT, 'events: payload_hash must be 64 hex chars')
  WHERE NEW.payload_hash IS NOT NULL
    AND (length(NEW.payload_hash) <> 64 OR NEW.payload_hash GLOB '*[^0-9a-f]*');

  SELECT RAISE(ABORT, 'events: previous_hash must be 64 hex chars')
  WHERE NEW.previous_hash IS NOT NULL
    AND (length(NEW.previous_hash) <> 64 OR NEW.previous_hash GLOB '*[^0-9a-f]*');

  SELECT RAISE(ABORT, 'events: anchor_tx_hash must be 0x + 64 hex chars')
  WHERE NEW.anchor_tx_hash IS NOT NULL
    AND (length(NEW.anchor_tx_hash) <> 66
         OR substr(NEW.anchor_tx_hash, 1, 2) <> '0x'
         OR substr(NEW.anchor_tx_hash, 3) GLOB '*[^0-9a-f]*');
END;

CREATE TRIGGER trg_events_before_insert
BEFORE INSERT ON events
FOR EACH ROW
BEGIN
  -- EVERY row enters as Local and bare of hashes/batch (no bootstrap
  -- path: fabricated Anchored/Verified rows with invented hashes are
  -- structurally impossible; hashes/batch arrive only via legal updates).
  SELECT RAISE(ABORT, 'events: inserts must be Local with no hashes and no batch')
  WHERE NEW.status <> 'Local'
     OR NEW.payload_hash IS NOT NULL OR NEW.previous_hash IS NOT NULL
     OR NEW.anchor_tx_hash IS NOT NULL OR NEW.batch_id IS NOT NULL;
END;

-- distributions: Completed rows are frozen ------------------------------
CREATE TRIGGER trg_distributions_no_update_when_completed
BEFORE UPDATE ON distributions
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'distributions: Completed rows are frozen')
  WHERE OLD.status = 'Completed';

  SELECT RAISE(ABORT, 'distributions: completion requires completed_at and completed_by')
  WHERE NEW.status = 'Completed'
    AND (NEW.completed_at IS NULL OR NEW.completed_by IS NULL);
END;

CREATE TRIGGER trg_distributions_no_delete_when_completed
BEFORE DELETE ON distributions
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'distributions: Completed rows cannot be deleted')
  WHERE OLD.status = 'Completed';
END;

-- donations: approved/rejected rows cannot be erased --------------------
CREATE TRIGGER trg_donations_no_delete_when_final
BEFORE DELETE ON donations
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'donations: only Pending rows can be deleted')
  WHERE OLD.status <> 'Pending';
END;

-- beneficiaries: consent bookkeeping coupling ---------------------------
CREATE TRIGGER trg_beneficiaries_consent
BEFORE UPDATE ON beneficiaries
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'beneficiaries: anonymized rows cannot carry consent')
  WHERE NEW.is_anonymized = 1
    AND (NEW.consent_given = 1 OR NEW.consent_date IS NOT NULL
         OR NEW.consent_recorded_by IS NOT NULL);

  SELECT RAISE(ABORT, 'beneficiaries: non-anonymized rows require consent_given + consent_date + consent_recorded_by')
  WHERE NEW.is_anonymized = 0
    AND (NEW.consent_given = 0
         OR NEW.consent_date IS NULL
         OR NEW.consent_recorded_by IS NULL);

  -- consent flag on ⇒ consent date required
  SELECT RAISE(ABORT, 'beneficiaries: consent_given=1 requires consent_date')
  WHERE NEW.consent_given = 1 AND NEW.consent_date IS NULL;

  -- Consent date must not be in the future (school-local day handled by
  -- services; the DB rule is calendar-only, same as the MySQL version).
  SELECT RAISE(ABORT, 'beneficiaries: consent_date cannot be in the future')
  WHERE NEW.consent_date IS NOT NULL
    AND date(NEW.consent_date) > date('now');
END;

CREATE TRIGGER trg_beneficiaries_consent_insert
BEFORE INSERT ON beneficiaries
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'beneficiaries: anonymized rows cannot carry consent')
  WHERE NEW.is_anonymized = 1
    AND (NEW.consent_given = 1 OR NEW.consent_date IS NOT NULL
         OR NEW.consent_recorded_by IS NOT NULL);

  SELECT RAISE(ABORT, 'beneficiaries: non-anonymized rows require consent_given + consent_date + consent_recorded_by')
  WHERE NEW.is_anonymized = 0
    AND (NEW.consent_given = 0
         OR NEW.consent_date IS NULL
         OR NEW.consent_recorded_by IS NULL);

  SELECT RAISE(ABORT, 'beneficiaries: consent_date cannot be in the future')
  WHERE NEW.consent_date IS NOT NULL
    AND date(NEW.consent_date) > date('now');
END;

-- event_snapshots: fully append-only ------------------------------------
-- Snapshots are the bytes that were hashed; mutating them would make the
-- stored payload_hash unverifiable, deleting them breaks old verification.
CREATE TRIGGER trg_snapshots_no_update
BEFORE UPDATE ON event_snapshots
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'event_snapshots is append-only: UPDATE rejected');
END;

CREATE TRIGGER trg_snapshots_no_delete
BEFORE DELETE ON event_snapshots
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'event_snapshots is append-only: DELETE rejected');
END;

-- anchor_batches: lifecycle-only updates + freeze when Confirmed --------
CREATE TRIGGER trg_batches_before_update
BEFORE UPDATE ON anchor_batches
FOR EACH ROW
BEGIN
  -- identity columns frozen
  SELECT RAISE(ABORT, 'anchor_batches: identity columns are immutable')
  WHERE NEW.root_hash <> OLD.root_hash
     OR NEW.leaf_count <> OLD.leaf_count
     OR NEW.first_event_id <> OLD.first_event_id
     OR NEW.last_event_id <> OLD.last_event_id
     OR NEW.network <> OLD.network;

  -- Confirmed is terminal
  SELECT RAISE(ABORT, 'anchor_batches: Confirmed is terminal')
  WHERE OLD.status = 'Confirmed' AND NEW.status <> 'Confirmed';

  -- Confirmed rows must keep their anchor evidence
  SELECT RAISE(ABORT, 'anchor_batches: Confirmed rows must keep tx hash, block, and time')
  WHERE OLD.status = 'Confirmed'
    AND (NEW.anchor_tx_hash IS NULL OR NEW.block_number IS NULL
         OR NOT (NEW.block_time IS OLD.block_time));

  -- reaching Confirmed requires the on-chain evidence in place
  SELECT RAISE(ABORT, 'anchor_batches: confirming requires anchor_tx_hash and block_number')
  WHERE OLD.status <> 'Confirmed' AND NEW.status = 'Confirmed'
    AND (NEW.anchor_tx_hash IS NULL OR NEW.block_number IS NULL);

  -- tx hash immutable once set
  SELECT RAISE(ABORT, 'anchor_batches: anchor_tx_hash is immutable once set')
  WHERE OLD.anchor_tx_hash IS NOT NULL
    AND (NEW.anchor_tx_hash IS NULL OR NEW.anchor_tx_hash <> OLD.anchor_tx_hash);

  -- Submitted/Confirmed rows must carry a tx hash
  SELECT RAISE(ABORT, 'anchor_batches: Submitted/Confirmed rows require anchor_tx_hash')
  WHERE NEW.status IN ('Submitted','Confirmed')
    AND NEW.anchor_tx_hash IS NULL;

  -- format validation mirroring events
  SELECT RAISE(ABORT, 'anchor_batches: root_hash must be 64 hex chars')
  WHERE NEW.root_hash IS NOT NULL
    AND (length(NEW.root_hash) <> 64 OR NEW.root_hash GLOB '*[^0-9a-f]*');

  SELECT RAISE(ABORT, 'anchor_batches: anchor_tx_hash must be 0x + 64 hex chars')
  WHERE NEW.anchor_tx_hash IS NOT NULL
    AND (length(NEW.anchor_tx_hash) <> 66
         OR substr(NEW.anchor_tx_hash, 1, 2) <> '0x'
         OR substr(NEW.anchor_tx_hash, 3) GLOB '*[^0-9a-f]*');

  SELECT RAISE(ABORT, 'anchor_batches: contract_address must be 0x + 40 hex chars')
  WHERE NEW.contract_address IS NOT NULL
    AND (length(NEW.contract_address) <> 42
         OR substr(NEW.contract_address, 1, 2) <> '0x'
         OR substr(NEW.contract_address, 3) GLOB '*[^0-9a-fA-F]*');
END;

CREATE TRIGGER trg_batches_before_insert
BEFORE INSERT ON anchor_batches
FOR EACH ROW
BEGIN
  -- New batches start Pending, unsubmitted, well-formed
  SELECT RAISE(ABORT, 'anchor_batches: inserts must be Pending with no anchor evidence')
  WHERE NEW.status <> 'Pending'
     OR NEW.anchor_tx_hash IS NOT NULL OR NEW.block_number IS NOT NULL
     OR NEW.block_time IS NOT NULL;

  SELECT RAISE(ABORT, 'anchor_batches: root_hash must be 64 hex chars')
  WHERE NEW.root_hash IS NOT NULL
    AND (length(NEW.root_hash) <> 64 OR NEW.root_hash GLOB '*[^0-9a-f]*');

  SELECT RAISE(ABORT, 'anchor_batches: contract_address must be 0x + 40 hex chars')
  WHERE NEW.contract_address IS NOT NULL
    AND (length(NEW.contract_address) <> 42
         OR substr(NEW.contract_address, 1, 2) <> '0x'
         OR substr(NEW.contract_address, 3) GLOB '*[^0-9a-fA-F]*');
END;

CREATE TRIGGER trg_batches_no_delete_when_confirmed
BEFORE DELETE ON anchor_batches
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'anchor_batches: batches that reached the chain cannot be deleted')
  WHERE OLD.status IN ('Submitted','Confirmed');
END;
