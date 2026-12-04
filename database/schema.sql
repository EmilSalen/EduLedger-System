-- ==========================================================================
-- EduLedger — MySQL 8 schema (InnoDB, utf8mb4)
-- Applied by the main process at first run (or manually via mysql CLI).
-- Requires: MySQL 8.0+ (CHECK constraints, reversed ticks not needed)
-- Charset:  utf8mb4 for the peso sign and full names.
--
-- Privacy invariants baked in:
--   * events.entity_type has NO 'beneficiary' value — a child record can
--     never become a ledger event.
--   * distribution_beneficiaries is local-only; never hashed or anchored.
--   * Beneficiaries hold real (non-anonymized) data only with recorded
--     consent (consent_given + consent_date + consent_recorded_by,
--     enforced by trg_beneficiaries_consent[_insert]).
--
-- Audit invariants baked in:
--   * events   — append-only; transitions Local→Anchored→Verified validated
--                by trigger incl. hash-format and immutability rules.
--                Every row enters as Local (no bootstrap Anchored/Verified
--                inserts); created_at is frozen after insert.
--   * event_snapshots — append-only byte-exact copies of what was hashed;
--                verification hashes the snapshot, never current rows.
--   * anchor_batches — one row per on-chain anchoring of a batch of events.
--   * inventory_movements — append-only (corrections = new Adjustment rows).
--   * distributions — Completed rows frozen (no update, no delete).
--   * donations — approved/rejected rows cannot be deleted.
-- ==========================================================================

-- ---------------------------------------------------------------- users ---
CREATE TABLE users (
  user_id       INT UNSIGNED     NOT NULL AUTO_INCREMENT,
  username      VARCHAR(50)      NOT NULL,
  password_hash VARCHAR(255)     NOT NULL,
  full_name     VARCHAR(120)     NOT NULL,
  role          ENUM('admin','staff','viewer') NOT NULL DEFAULT 'staff',
  is_active     TINYINT(1)       NOT NULL DEFAULT 1,
  created_at    DATETIME         NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id),
  UNIQUE KEY uq_users_username (username)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- --------------------------------------------------------------- donors ---
CREATE TABLE donors (
  donor_id       INT UNSIGNED  NOT NULL AUTO_INCREMENT,
  donor_code     VARCHAR(20)   NOT NULL,
  name           VARCHAR(160)  NOT NULL,
  donor_type     ENUM('Individual','Business','Corporate','Organization') NOT NULL,
  contact_person VARCHAR(120)  NULL,
  email          VARCHAR(160)  NULL,
  phone          VARCHAR(40)   NULL,
  address        VARCHAR(255)  NULL,
  status         ENUM('Active','Inactive') NOT NULL DEFAULT 'Active',
  notes          VARCHAR(500)  NULL,
  created_at     DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at     DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP
                                 ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (donor_id),
  UNIQUE KEY uq_donors_code (donor_code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ----------------------------------------------------------- categories ---
CREATE TABLE categories (
  category_id SMALLINT UNSIGNED NOT NULL AUTO_INCREMENT,
  name        VARCHAR(60)       NOT NULL,
  PRIMARY KEY (category_id),
  UNIQUE KEY uq_categories_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ------------------------------------------------------------ donations ---
CREATE TABLE donations (
  donation_id      INT UNSIGNED  NOT NULL AUTO_INCREMENT,
  donation_code    VARCHAR(20)   NOT NULL,
  donor_id         INT UNSIGNED  NOT NULL,
  donation_type    ENUM('Monetary','Physical') NOT NULL,
  amount           DECIMAL(12,2) NULL,
  payment_method   ENUM('Cash','Bank transfer','GCash','Other') NULL,
  donation_date    DATE          NOT NULL,
  status           ENUM('Pending','Approved','Rejected') NOT NULL DEFAULT 'Pending',
  rejection_reason VARCHAR(255)  NULL,
  received_by      INT UNSIGNED  NULL,
  reviewed_by      INT UNSIGNED  NULL,
  reviewed_at      DATETIME      NULL,
  created_at       DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at       DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP
                                 ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (donation_id),
  UNIQUE KEY uq_donations_code (donation_code),
  KEY ix_donations_donor (donor_id),
  KEY ix_donations_status (status),
  KEY ix_donations_date (donation_date),
  CONSTRAINT fk_donations_donor FOREIGN KEY (donor_id)
    REFERENCES donors (donor_id) ON DELETE RESTRICT,
  CONSTRAINT fk_donations_received_by FOREIGN KEY (received_by)
    REFERENCES users (user_id) ON DELETE SET NULL,
  CONSTRAINT fk_donations_reviewed_by FOREIGN KEY (reviewed_by)
    REFERENCES users (user_id) ON DELETE SET NULL,
  CONSTRAINT chk_donation_monetary CHECK (
    donation_type <> 'Monetary'
    OR (amount IS NOT NULL AND amount > 0 AND payment_method IS NOT NULL)
  ),
  CONSTRAINT chk_donation_physical CHECK (
    donation_type <> 'Physical' OR (amount IS NULL AND payment_method IS NULL)
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ------------------------------------------------------- donation_items ---
CREATE TABLE donation_items (
  donation_item_id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  donation_id      INT UNSIGNED NOT NULL,
  description      VARCHAR(160) NOT NULL,
  category_id      SMALLINT UNSIGNED NULL,
  quantity         INT UNSIGNED NOT NULL,
  unit             VARCHAR(20)  NOT NULL,
  PRIMARY KEY (donation_item_id),
  KEY ix_donation_items_donation (donation_id),
  KEY ix_donation_items_category (category_id),
  CONSTRAINT fk_di_donation FOREIGN KEY (donation_id)
    REFERENCES donations (donation_id) ON DELETE CASCADE,
  CONSTRAINT fk_di_category FOREIGN KEY (category_id)
    REFERENCES categories (category_id) ON DELETE SET NULL,
  CONSTRAINT chk_di_qty CHECK (quantity > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ------------------------------------------------------- inventory_items ---
CREATE TABLE inventory_items (
  inventory_id            INT UNSIGNED NOT NULL AUTO_INCREMENT,
  sku                     VARCHAR(20)  NOT NULL,
  item_name               VARCHAR(120) NOT NULL,
  category_id             SMALLINT UNSIGNED NULL,
  source_donation_item_id INT UNSIGNED NULL,
  quantity_on_hand        INT          NOT NULL DEFAULT 0,
  unit                    VARCHAR(20)  NOT NULL,
  item_condition          ENUM('New','Good','Fair','Damaged') NOT NULL DEFAULT 'Good',
  low_stock_threshold     INT          NOT NULL DEFAULT 20,
  created_at              DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at              DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP
                                       ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (inventory_id),
  UNIQUE KEY uq_inventory_sku (sku),
  KEY ix_inventory_category (category_id),
  KEY ix_inventory_source_item (source_donation_item_id),
  CONSTRAINT fk_inv_category FOREIGN KEY (category_id)
    REFERENCES categories (category_id) ON DELETE SET NULL,
  CONSTRAINT fk_inv_source_item FOREIGN KEY (source_donation_item_id)
    REFERENCES donation_items (donation_item_id) ON DELETE RESTRICT,
  CONSTRAINT chk_inv_qty CHECK (quantity_on_hand >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- -------------------------------------------------------- distributions ---
CREATE TABLE distributions (
  distribution_id   INT UNSIGNED NOT NULL AUTO_INCREMENT,
  distribution_code VARCHAR(20)  NOT NULL,
  title             VARCHAR(160) NOT NULL,
  distribution_date DATE         NOT NULL,
  status            ENUM('Planned','Completed','Cancelled') NOT NULL DEFAULT 'Planned',
  recorded_by       INT UNSIGNED NOT NULL,
  completed_at      DATETIME     NULL,
  completed_by      INT UNSIGNED NULL,
  notes             VARCHAR(500) NULL,
  created_at        DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at        DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP
                                 ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (distribution_id),
  UNIQUE KEY uq_distributions_code (distribution_code),
  KEY ix_distributions_status (status),
  KEY ix_distributions_date (distribution_date),
  CONSTRAINT fk_dist_recorded_by FOREIGN KEY (recorded_by)
    REFERENCES users (user_id) ON DELETE RESTRICT,
  CONSTRAINT fk_dist_completed_by FOREIGN KEY (completed_by)
    REFERENCES users (user_id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- --------------------------------------------------- inventory_movements ---
CREATE TABLE inventory_movements (
  movement_id     BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  inventory_id    INT UNSIGNED    NOT NULL,
  movement_type   ENUM('Intake','Distribution','Adjustment') NOT NULL,
  quantity_delta  INT             NOT NULL,
  reason          VARCHAR(255)    NULL,
  donation_id     INT UNSIGNED    NULL,
  distribution_id INT UNSIGNED    NULL,
  user_id         INT UNSIGNED    NULL,
  created_at      DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (movement_id),
  KEY ix_movements_inventory (inventory_id),
  KEY ix_movements_donation (donation_id),
  KEY ix_movements_distribution (distribution_id),
  CONSTRAINT fk_mv_inventory FOREIGN KEY (inventory_id)
    REFERENCES inventory_items (inventory_id) ON DELETE RESTRICT,
  CONSTRAINT fk_mv_donation FOREIGN KEY (donation_id)
    REFERENCES donations (donation_id) ON DELETE RESTRICT,
  CONSTRAINT fk_mv_distribution FOREIGN KEY (distribution_id)
    REFERENCES distributions (distribution_id) ON DELETE RESTRICT,
  CONSTRAINT fk_mv_user FOREIGN KEY (user_id)
    REFERENCES users (user_id) ON DELETE SET NULL,
  CONSTRAINT chk_mv_delta CHECK (quantity_delta <> 0),
  CONSTRAINT chk_mv_reason CHECK (
    movement_type <> 'Adjustment'
    OR (reason IS NOT NULL AND reason <> '')
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- -------------------------------------------------------- beneficiaries ---
CREATE TABLE beneficiaries (
  beneficiary_id    INT UNSIGNED NOT NULL AUTO_INCREMENT,
  beneficiary_code  VARCHAR(20)  NOT NULL,
  child_name        VARCHAR(120) NOT NULL,
  birthdate         DATE         NULL,
  guardian_name     VARCHAR(120) NULL,
  section           VARCHAR(40)  NULL,
  status            ENUM('Active','Inactive','Pending') NOT NULL DEFAULT 'Active',
  enrolled_on       DATE         NULL,
  consent_given     TINYINT(1)   NOT NULL DEFAULT 0,
  consent_date      DATETIME     NULL,
  consent_recorded_by INT UNSIGNED NULL,
  is_anonymized     TINYINT(1)   NOT NULL DEFAULT 0,
  created_at        DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at        DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP
                                 ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (beneficiary_id),
  UNIQUE KEY uq_beneficiaries_code (beneficiary_code),
  KEY ix_beneficiaries_section (section),
  KEY ix_beneficiaries_status (status),
  CONSTRAINT fk_ben_consent_recorder FOREIGN KEY (consent_recorded_by)
    REFERENCES users (user_id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
-- Consent coupling (anonymized rows carry no consent bookkeeping; future
-- consent_date rule) is completed by trg_beneficiaries_consent[_insert].

-- --------------------------------------------------- distribution_items ---
CREATE TABLE distribution_items (
  id              INT UNSIGNED NOT NULL AUTO_INCREMENT,
  distribution_id INT UNSIGNED NOT NULL,
  inventory_id    INT UNSIGNED NOT NULL,
  quantity        INT UNSIGNED NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_dist_items (distribution_id, inventory_id),
  KEY ix_dist_items_inventory (inventory_id),
  CONSTRAINT fk_distitems_dist FOREIGN KEY (distribution_id)
    REFERENCES distributions (distribution_id) ON DELETE CASCADE,
  CONSTRAINT fk_distitems_inventory FOREIGN KEY (inventory_id)
    REFERENCES inventory_items (inventory_id) ON DELETE RESTRICT,
  CONSTRAINT chk_dist_qty CHECK (quantity > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- -------------------------------------------- distribution_beneficiaries ---
CREATE TABLE distribution_beneficiaries (
  id              INT UNSIGNED NOT NULL AUTO_INCREMENT,
  distribution_id INT UNSIGNED NOT NULL,
  beneficiary_id  INT UNSIGNED NOT NULL,
  received_on     DATETIME     NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_dist_bens (distribution_id, beneficiary_id),
  KEY ix_dist_bens_beneficiary (beneficiary_id),
  CONSTRAINT fk_distbens_dist FOREIGN KEY (distribution_id)
    REFERENCES distributions (distribution_id) ON DELETE CASCADE,
  CONSTRAINT fk_distbens_beneficiary FOREIGN KEY (beneficiary_id)
    REFERENCES beneficiaries (beneficiary_id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
-- LOCAL ONLY: this table is never an input to events or any hash.

-- --------------------------------------------------------- anchor_batches ---
-- One row per batch of events anchored on-chain. root_hash is the Merkle
-- root over all member events' payload hashes; anchor_tx_hash records the
-- on-chain transaction. Created before events (events.batch_id FK).
CREATE TABLE anchor_batches (
  batch_id       BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  root_hash      CHAR(64)     NOT NULL,
  leaf_count     INT UNSIGNED NOT NULL,
  first_event_id BIGINT UNSIGNED NOT NULL,
  last_event_id  BIGINT UNSIGNED NOT NULL,
  anchor_tx_hash CHAR(66)     NULL,
  block_number   BIGINT UNSIGNED NULL,
  block_time     DATETIME     NULL,
  network        VARCHAR(40)  NOT NULL,
  contract_address CHAR(42)   NULL,
  status         ENUM('Pending','Submitted','Confirmed','Failed') NOT NULL DEFAULT 'Pending',
  submit_attempts INT UNSIGNED NOT NULL DEFAULT 0,
  last_attempt_at DATETIME    NULL,
  created_at     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP
                              ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (batch_id),
  UNIQUE KEY uq_batches_root (root_hash),
  KEY ix_batches_status (status),
  CONSTRAINT chk_batches_leafs CHECK (leaf_count > 0),
  CONSTRAINT chk_batches_range CHECK (last_event_id >= first_event_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
-- After insert only anchoring-lifecycle columns may change: status,
-- anchor_tx_hash, block_number, block_time, submit_attempts,
-- last_attempt_at (root, leaf count, event range, network frozen) —
-- trg_batches_before_update. Rows whose events were anchored
-- (status Confirmed) become frozen — trg_batches_no_delete_when_confirmed.

-- ---------------------------------------------------------------- events ---
CREATE TABLE events (
  event_id       BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  event_type     VARCHAR(50)  NOT NULL,
  entity_type    ENUM('donation','inventory','distribution','donor') NOT NULL,
  entity_id      INT UNSIGNED NULL,
  summary        VARCHAR(255) NOT NULL,
  actor_user_id  INT UNSIGNED NULL,
  payload_hash   CHAR(64)     NULL,
  previous_hash  CHAR(64)     NULL,
  anchor_tx_hash CHAR(66)     NULL,
  status         ENUM('Local','Anchored','Verified') NOT NULL DEFAULT 'Local',
  batch_id       BIGINT UNSIGNED NULL,
  created_at     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (event_id),
  KEY ix_events_entity (entity_type, entity_id),
  KEY ix_events_status (status),
  KEY ix_events_created (created_at),
  KEY ix_events_batch (batch_id),
  CONSTRAINT fk_events_actor FOREIGN KEY (actor_user_id)
    REFERENCES users (user_id) ON DELETE SET NULL,
  CONSTRAINT fk_events_batch FOREIGN KEY (batch_id)
    REFERENCES anchor_batches (batch_id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ------------------------------------------------------- event_snapshots ---
-- Byte-exact copy of the canonical payload each event was hashed against.
-- Written in the SAME transaction as the event row, never modified after.
-- Verification recomputes hashes from THIS table, so old events stay
-- verifiable even when current business rows change later.
CREATE TABLE event_snapshots (
  event_id     BIGINT UNSIGNED NOT NULL,
  payload      MEDIUMTEXT      NOT NULL,
  payload_hash CHAR(64)        NOT NULL,
  created_at   DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (event_id),
  CONSTRAINT fk_snap_event FOREIGN KEY (event_id)
    REFERENCES events (event_id) ON DELETE RESTRICT,
  CONSTRAINT chk_snap_hash CHECK (payload_hash REGEXP '^[0-9a-f]{64}$')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
-- Append-only: trg_snapshots_no_update / _no_delete.

-- -------------------------------------------------------------- reports ---
CREATE TABLE reports (
  report_id     INT UNSIGNED NOT NULL AUTO_INCREMENT,
  report_code   VARCHAR(20)  NOT NULL,
  report_name   VARCHAR(120) NOT NULL,
  period_label  VARCHAR(60)  NULL,
  period_start  DATE         NULL,
  period_end    DATE         NULL,
  format        ENUM('PDF','XLSX','CSV') NOT NULL,
  file_path     VARCHAR(255) NULL,
  generated_by  INT UNSIGNED NULL,
  generated_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (report_id),
  UNIQUE KEY uq_reports_code (report_code),
  CONSTRAINT fk_reports_generated_by FOREIGN KEY (generated_by)
    REFERENCES users (user_id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- --------------------------------------------------------- organization ---
CREATE TABLE organization (
  id             TINYINT UNSIGNED NOT NULL,
  name           VARCHAR(160) NOT NULL,
  address        VARCHAR(255) NULL,
  contact_number VARCHAR(40)  NULL,
  updated_at     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP
                              ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  CONSTRAINT chk_org_singleton CHECK (id = 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ------------------------------------------------------- app_preferences ---
CREATE TABLE app_preferences (
  pref_key   VARCHAR(60) NOT NULL,
  pref_value TEXT        NULL,
  updated_at DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP
                          ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (pref_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
-- NEVER store credentials here [req 4]: secrets live ONLY in
-- %APPDATA%\EduLedger\mysql.json, read by the Electron main process.

-- ==========================================================================
-- TRIGGERS — audit and integrity enforcement
-- ==========================================================================

DELIMITER $$

-- inventory_movements: fully append-only -------------------------------
CREATE TRIGGER trg_movements_no_update
BEFORE UPDATE ON inventory_movements
FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000'
    SET MESSAGE_TEXT = 'inventory_movements is append-only: UPDATE rejected';
END$$

CREATE TRIGGER trg_movements_no_delete
BEFORE DELETE ON inventory_movements
FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000'
    SET MESSAGE_TEXT = 'inventory_movements is append-only: DELETE rejected';
END$$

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
  SIGNAL SQLSTATE '45000'
    SET MESSAGE_TEXT = 'events is append-only: DELETE rejected';
END$$

CREATE TRIGGER trg_events_before_update
BEFORE UPDATE ON events
FOR EACH ROW
BEGIN
  DECLARE v_error TEXT DEFAULT '';

  -- Rule 1: base columns frozen (incl. created_at — insert-time truth
  -- must not be rewritten; batch link set only via legal transitions)
  IF NEW.event_type <> OLD.event_type
     OR NEW.entity_type <> OLD.entity_type
     OR NOT (NEW.entity_id <=> OLD.entity_id)
     OR NEW.summary <> OLD.summary
     OR NOT (NEW.actor_user_id <=> OLD.actor_user_id)
     OR NEW.created_at <> OLD.created_at
  THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'events: immutable base columns changed';
  END IF;

  -- Rule 1b: batch link may only be set once, and never cleared
  IF NOT (NEW.batch_id <=> OLD.batch_id)
     AND (OLD.batch_id IS NOT NULL OR NEW.batch_id IS NULL)
  THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'events: batch_id can only be set once, never changed or cleared';
  END IF;

  -- Rule 2: hash immutability (once non-NULL, never changes)
  IF OLD.payload_hash IS NOT NULL AND (NEW.payload_hash IS NULL
     OR NEW.payload_hash <> OLD.payload_hash)
  THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'events: payload_hash is immutable once set';
  END IF;
  IF OLD.previous_hash IS NOT NULL AND (NEW.previous_hash IS NULL
     OR NEW.previous_hash <> OLD.previous_hash)
  THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'events: previous_hash is immutable once set';
  END IF;
  IF OLD.anchor_tx_hash IS NOT NULL AND (NEW.anchor_tx_hash IS NULL
     OR NEW.anchor_tx_hash <> OLD.anchor_tx_hash)
  THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'events: anchor_tx_hash is immutable once set';
  END IF;

  -- Rule 3: transition matrix — exhaustive, with terminal ELSE
  IF OLD.status = 'Verified' AND NEW.status <> 'Verified' THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'events: Verified is terminal';
  ELSEIF OLD.status = 'Verified' AND NEW.status = 'Verified' THEN
    -- terminal no-op: all columns already frozen by Rules 1/2
    SET v_error = v_error;
  ELSEIF OLD.status = 'Local' AND NEW.status = 'Anchored' THEN
    -- must bring all hashes in the same update (hashes are computed at
    -- anchor time) and link the batch
    IF NEW.previous_hash IS NULL OR NEW.anchor_tx_hash IS NULL
       OR NEW.payload_hash IS NULL OR NEW.batch_id IS NULL
    THEN
      SIGNAL SQLSTATE '45000'
        SET MESSAGE_TEXT = 'events: anchoring requires payload_hash, previous_hash, anchor_tx_hash, batch_id';
    END IF;
  ELSEIF OLD.status = 'Local' AND NEW.status = 'Verified' THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'events: cannot skip Anchored state';
  ELSEIF OLD.status = 'Anchored' AND NEW.status = 'Verified' THEN
    -- verify never rewrites the anchor; hashes must stay present
    IF NEW.anchor_tx_hash IS NULL OR NEW.payload_hash IS NULL
       OR NEW.previous_hash IS NULL
    THEN
      SIGNAL SQLSTATE '45000'
        SET MESSAGE_TEXT = 'events: verification requires intact hashes';
    END IF;
  ELSEIF OLD.status = 'Local' AND NEW.status = 'Local' THEN
    -- no-op status, but hash fields may NOT appear on a Local row
    IF NEW.payload_hash IS NOT NULL OR NEW.previous_hash IS NOT NULL
       OR NEW.anchor_tx_hash IS NOT NULL
    THEN
      SIGNAL SQLSTATE '45000'
        SET MESSAGE_TEXT = 'events: Local row cannot carry hash fields';
    END IF;
  ELSEIF OLD.status = 'Anchored' AND NEW.status = 'Anchored' THEN
    -- anchor hash frozen in Rule 2; payload/previous hashes must stay set
    IF NEW.payload_hash IS NULL OR NEW.previous_hash IS NULL
       OR NEW.anchor_tx_hash IS NULL
    THEN
      SIGNAL SQLSTATE '45000'
        SET MESSAGE_TEXT = 'events: Anchored row must keep all hashes';
    END IF;
  ELSE
    -- covers Anchored→Local and every other unlisted transition
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'events: illegal status transition';
  END IF;

  -- Rule 4: hash format validation (64 hex for sha-256 twin hashes;
  -- 0x-prefixed 64-hex for tx hash). Only enforced where non-NULL.
  IF NEW.payload_hash IS NOT NULL
     AND NEW.payload_hash NOT REGEXP '^[0-9a-f]{64}$'
  THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'events: payload_hash must be 64 hex chars';
  END IF;
  IF NEW.previous_hash IS NOT NULL
     AND NEW.previous_hash NOT REGEXP '^[0-9a-f]{64}$'
  THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'events: previous_hash must be 64 hex chars';
  END IF;
  IF NEW.anchor_tx_hash IS NOT NULL
     AND NEW.anchor_tx_hash NOT REGEXP '^0x[0-9a-f]{64}$'
  THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'events: anchor_tx_hash must be 0x + 64 hex chars';
  END IF;

  SET v_error = v_error;  -- reserved for future multi-error accumulation
END$$

CREATE TRIGGER trg_events_before_insert
BEFORE INSERT ON events
FOR EACH ROW
BEGIN
  -- EVERY row enters as Local and bare of hashes/batch (no bootstrap
  -- path: fabricated Anchored/Verified rows with invented hashes are
  -- structurally impossible; hashes/batch arrive only via legal updates).
  IF NEW.status <> 'Local'
     OR NEW.payload_hash IS NOT NULL OR NEW.previous_hash IS NOT NULL
     OR NEW.anchor_tx_hash IS NOT NULL OR NEW.batch_id IS NOT NULL
  THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'events: inserts must be Local with no hashes and no batch';
  END IF;
END$$

-- distributions: Completed rows are frozen ------------------------------
CREATE TRIGGER trg_distributions_no_update_when_completed
BEFORE UPDATE ON distributions
FOR EACH ROW
BEGIN
  IF OLD.status = 'Completed' THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'distributions: Completed rows are frozen';
  END IF;
  IF NEW.status = 'Completed'
     AND (NEW.completed_at IS NULL OR NEW.completed_by IS NULL)
  THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'distributions: completion requires completed_at and completed_by';
  END IF;
END$$

CREATE TRIGGER trg_distributions_no_delete_when_completed
BEFORE DELETE ON distributions
FOR EACH ROW
BEGIN
  IF OLD.status = 'Completed' THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'distributions: Completed rows cannot be deleted';
  END IF;
END$$

-- donations: approved/rejected rows cannot be erased --------------------
CREATE TRIGGER trg_donations_no_delete_when_final
BEFORE DELETE ON donations
FOR EACH ROW
BEGIN
  IF OLD.status <> 'Pending' THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'donations: only Pending rows can be deleted';
  END IF;
END$$

-- beneficiaries: consent bookkeeping coupling ---------------------------
-- (CHECK constraint replaced by triggers: MySQL 8 forbids CHECK on a
-- column used in a FK constraint. Same rules, full enforcement, plus
-- future-date validation.)
CREATE TRIGGER trg_beneficiaries_consent
BEFORE UPDATE ON beneficiaries
FOR EACH ROW
BEGIN
  IF NEW.is_anonymized = 1
     AND (NEW.consent_given = 1 OR NEW.consent_date IS NOT NULL
          OR NEW.consent_recorded_by IS NOT NULL)
  THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'beneficiaries: anonymized rows cannot carry consent';
  END IF;

  IF NEW.is_anonymized = 0
     AND (NEW.consent_given = 0
          OR NEW.consent_date IS NULL
          OR NEW.consent_recorded_by IS NULL)
  THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'beneficiaries: non-anonymized rows require consent_given + consent_date + consent_recorded_by';
  END IF;

  -- consent flag on ⇒ consent date required (covers anonymized→0 coupling)
  IF NEW.consent_given = 1 AND NEW.consent_date IS NULL THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'beneficiaries: consent_given=1 requires consent_date';
  END IF;

  -- Consent date must not be in the future (consent_date <= creation time)
  IF NEW.consent_date IS NOT NULL AND NEW.consent_date > NOW() THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'beneficiaries: consent_date cannot be in the future';
  END IF;
END$$

CREATE TRIGGER trg_beneficiaries_consent_insert
BEFORE INSERT ON beneficiaries
FOR EACH ROW
BEGIN
  IF NEW.is_anonymized = 1
     AND (NEW.consent_given = 1 OR NEW.consent_date IS NOT NULL
          OR NEW.consent_recorded_by IS NOT NULL)
  THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'beneficiaries: anonymized rows cannot carry consent';
  END IF;
  IF NEW.is_anonymized = 0
     AND (NEW.consent_given = 0
          OR NEW.consent_date IS NULL
          OR NEW.consent_recorded_by IS NULL)
  THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'beneficiaries: non-anonymized rows require consent_given + consent_date + consent_recorded_by';
  END IF;
  IF NEW.consent_date IS NOT NULL AND NEW.consent_date > NOW() THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'beneficiaries: consent_date cannot be in the future';
  END IF;
END$$

-- event_snapshots: fully append-only ------------------------------------
-- Snapshots are the bytes that were hashed; mutating them would make the
-- stored payload_hash unverifiable, deleting them breaks old verification.
CREATE TRIGGER trg_snapshots_no_update
BEFORE UPDATE ON event_snapshots
FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000'
    SET MESSAGE_TEXT = 'event_snapshots is append-only: UPDATE rejected';
END$$

CREATE TRIGGER trg_snapshots_no_delete
BEFORE DELETE ON event_snapshots
FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000'
    SET MESSAGE_TEXT = 'event_snapshots is append-only: DELETE rejected';
END$$

-- anchor_batches: lifecycle-only updates + freeze when Confirmed --------
-- The anchoring service may move a batch along its lifecycle
-- (Pending→Submitted→Confirmed/Failed, retry counters), but identity
-- columns (root, leaf count, event range, network) are frozen at insert
-- and Confirmed rows are locked down entirely.
CREATE TRIGGER trg_batches_before_update
BEFORE UPDATE ON anchor_batches
FOR EACH ROW
BEGIN
  -- identity columns frozen
  IF NEW.root_hash <> OLD.root_hash
     OR NEW.leaf_count <> OLD.leaf_count
     OR NEW.first_event_id <> OLD.first_event_id
     OR NEW.last_event_id <> OLD.last_event_id
     OR NEW.network <> OLD.network
  THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'anchor_batches: identity columns are immutable';
  END IF;

  -- lifecycle: status may not regress or resurrect after terminal
  IF OLD.status = 'Confirmed' AND NEW.status <> 'Confirmed' THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'anchor_batches: Confirmed is terminal';
  END IF;

  -- Confirmed rows must keep their anchor evidence
  IF OLD.status = 'Confirmed'
     AND (NEW.anchor_tx_hash IS NULL OR NEW.block_number IS NULL
          OR NOT (NEW.block_time <=> OLD.block_time))
  THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'anchor_batches: Confirmed rows must keep tx hash, block, and time';
  END IF;

  -- reaching Confirmed requires the on-chain evidence in place
  IF OLD.status <> 'Confirmed' AND NEW.status = 'Confirmed'
     AND (NEW.anchor_tx_hash IS NULL OR NEW.block_number IS NULL)
  THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'anchor_batches: confirming requires anchor_tx_hash and block_number';
  END IF;

  -- tx hash immutable once set (same rule shape as events)
  IF OLD.anchor_tx_hash IS NOT NULL AND (NEW.anchor_tx_hash IS NULL
     OR NEW.anchor_tx_hash <> OLD.anchor_tx_hash)
  THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'anchor_batches: anchor_tx_hash is immutable once set';
  END IF;

  -- Submitted/Confirmed rows must carry a tx hash
  IF NEW.status IN ('Submitted','Confirmed')
     AND NEW.anchor_tx_hash IS NULL
  THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'anchor_batches: Submitted/Confirmed rows require anchor_tx_hash';
  END IF;

  -- format validation mirroring events
  IF NEW.root_hash IS NOT NULL
     AND NEW.root_hash NOT REGEXP '^[0-9a-f]{64}$'
  THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'anchor_batches: root_hash must be 64 hex chars';
  END IF;
  IF NEW.anchor_tx_hash IS NOT NULL
     AND NEW.anchor_tx_hash NOT REGEXP '^0x[0-9a-f]{64}$'
  THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'anchor_batches: anchor_tx_hash must be 0x + 64 hex chars';
  END IF;
  IF NEW.contract_address IS NOT NULL
     AND NEW.contract_address NOT REGEXP '^0x[0-9a-fA-F]{40}$'
  THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'anchor_batches: contract_address must be 0x + 40 hex chars';
  END IF;
END$$

CREATE TRIGGER trg_batches_before_insert
BEFORE INSERT ON anchor_batches
FOR EACH ROW
BEGIN
  -- New batches start Pending, unsubmitted, well-formed
  IF NEW.status <> 'Pending'
     OR NEW.anchor_tx_hash IS NOT NULL OR NEW.block_number IS NOT NULL
     OR NEW.block_time IS NOT NULL
  THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'anchor_batches: inserts must be Pending with no anchor evidence';
  END IF;
  IF NEW.root_hash NOT REGEXP '^[0-9a-f]{64}$'
  THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'anchor_batches: root_hash must be 64 hex chars';
  END IF;
  IF NEW.contract_address IS NOT NULL
     AND NEW.contract_address NOT REGEXP '^0x[0-9a-fA-F]{40}$'
  THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'anchor_batches: contract_address must be 0x + 40 hex chars';
  END IF;
END$$

CREATE TRIGGER trg_batches_no_delete_when_confirmed
BEFORE DELETE ON anchor_batches
FOR EACH ROW
BEGIN
  IF OLD.status IN ('Submitted','Confirmed') THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'anchor_batches: batches that reached the chain cannot be deleted';
  END IF;
END$$

DELIMITER ;
