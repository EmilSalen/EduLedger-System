/* EduLedger — SQLite connection + bootstrap layer (Electron MAIN process
   only). better-sqlite3 over %APPDATA%\EduLedger\eduledger.db.

   Contract with services (unchanged from the MySQL layer):
     query(sql, params)      → Promise<rows|array> for SELECT; Promise<result>
                               { insertId, affectedRows, changes } for writes.
     withTransaction(fn)     → Promise<fn's return>. fn is SYNCHRONOUS
                               (tx, sql, params) => …; receives a txn-scoped
                               query function. BEGIN IMMEDIATE + COMMIT,
                               ROLLBACK on throw. Nested/async calls reject
                               loudly (plan Concern 1).
     ping() / close()        → kept for main.js + tests.

   The renderer never imports this module; it reaches it only through
   whitelisted IPC handlers. The historical MySQL layer is preserved
   untouched at database/mysql-legacy.js. */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { migrateV0toV2 } = require('./migrate-v0');

let db = null;

const SCHEMA_VERSION = 2;

/* ------------------------------------------------------------- migrations */

/* v1 → v2: beneficiaries.consent_recorded_by stopped being an INTEGER FK to
   users(user_id) and became free-text staff NAME (single-user design — the
   name just records who witnessed consent). Rebuilds the table preserving
   every row: integer recorder ids are converted to users.full_name; rows
   whose id no longer resolves keep the raw number as text so nothing is
   discarded. Runs inside a transaction; any failure aborts the open. */
function migrateV1toV2(database) {
  const fkOn = database.pragma('foreign_keys', { simple: true });
  database.pragma('foreign_keys = OFF');
  database.exec('BEGIN IMMEDIATE');
  try {
    const cols = database.prepare('PRAGMA table_info(beneficiaries)').all();
    const hasOldFk = cols.some((c) => c.name === 'consent_recorded_by')
      && Number(database.prepare(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='beneficiaries'"
      ).get().n) === 1
      && String(cols.find((c) => c.name === 'consent_recorded_by').type).toUpperCase() !== 'TEXT';
    if (hasOldFk) {
      database.exec(`
        CREATE TABLE beneficiaries_v2 (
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
          consent_recorded_by TEXT NULL,
          is_anonymized       INTEGER NOT NULL DEFAULT 0 CHECK (is_anonymized IN (0,1)),
          created_at          TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO beneficiaries_v2
          (beneficiary_id, beneficiary_code, child_name, birthdate, guardian_name,
           section, status, enrolled_on, consent_given, consent_date,
           consent_recorded_by, is_anonymized, created_at, updated_at)
        SELECT
          b.beneficiary_id, b.beneficiary_code, b.child_name, b.birthdate, b.guardian_name,
          b.section, b.status, b.enrolled_on, b.consent_given, b.consent_date,
          CAST(b.consent_recorded_by AS TEXT), b.is_anonymized, b.created_at, b.updated_at
        FROM beneficiaries b;
        DROP TABLE beneficiaries;
        ALTER TABLE beneficiaries_v2 RENAME TO beneficiaries;
        CREATE INDEX IF NOT EXISTS ix_beneficiaries_section ON beneficiaries (section);
        CREATE INDEX IF NOT EXISTS ix_beneficiaries_status ON beneficiaries (status);
        /* DROP TABLE removed the beneficiaries consent triggers with it —
           recreate them verbatim (names + logic from schema-sqlite.sql) so
           the anonymization/consent coupling stays enforced at DB level. */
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

          SELECT RAISE(ABORT, 'beneficiaries: consent_given=1 requires consent_date')
          WHERE NEW.consent_given = 1 AND NEW.consent_date IS NULL;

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
      `);
      /* best-effort label upgrade: numeric ids that still resolve in users
         become the staff full_name; unresolved ids remain as text */
      const hasUsers = Number(database.prepare(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='users'"
      ).get().n) === 1;
      if (hasUsers) {
        database.exec(`
          UPDATE beneficiaries
          SET consent_recorded_by = (
                SELECT u.full_name FROM users u
                WHERE u.user_id = CAST(beneficiaries.consent_recorded_by AS INTEGER)
              )
          WHERE beneficiaries.consent_recorded_by IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM users u
              WHERE u.user_id = CAST(beneficiaries.consent_recorded_by AS INTEGER)
            );
        `);
      }
    }
    database.exec(`PRAGMA user_version = 2;`);
    database.exec('COMMIT');
  } catch (err) {
    try { database.exec('ROLLBACK'); } catch { /* txn already aborted */ }
    throw err;
  } finally {
    database.pragma(`foreign_keys = ${fkOn ? 'ON' : 'OFF'}`);
  }
}

/* ---------------------------------------------------------------- paths */

function dataDir() {
  const base = process.env.APPDATA || path.join(process.env.USERPROFILE || '.', 'AppData', 'Roaming');
  return path.join(base, 'EduLedger');
}

/* Test-mode override (mirrors the old EDULEDGER_DB_NAME pattern): tests set
   EDULEDGER_DB_PATH to a temp directory before any module opens the
   database; normal runs never set it. */
function databasePath() {
  if (process.env.EDULEDGER_DB_PATH) {
    console.log(`EDULEDGER_DB_PATH override active → ${process.env.EDULEDGER_DB_PATH} (TEST MODE)`);
    return process.env.EDULEDGER_DB_PATH;
  }
  return path.join(dataDir(), 'eduledger.db');
}

function schemaPath() {
  /* Dev and packaged share the same layout depth:
     <root>/src/main/database/index.js  →  <root>/database/schema-sqlite.sql
     (in the packaged app <root> is the app.asar archive root). */
  const p = path.join(__dirname, '../../../database/schema-sqlite.sql');
  if (!fs.existsSync(p)) {
    throw new Error(`schema-sqlite.sql not found at ${p}`);
  }
  return p;
}

/* ------------------------------------------------------- bootstrap/init */

/* Fresh database creation. Writes to a .partial file first and renames
   only after integrity passes, so an existing database can never be
   truncated by a failed init (plan §5). */function createFreshDatabase(targetPath) {
  const partialPath = `${targetPath}.partial`;
  for (const suffix of ['', '-wal', '-shm']) {
    const p = `${partialPath}${suffix}`;
    if (fs.existsSync(p)) fs.rmSync(p);
  }

  let fresh = null;
  try {
    fresh = new Database(partialPath);
    fresh.pragma('journal_mode = WAL');
    fresh.pragma('foreign_keys = ON');
    fresh.pragma('user_version', { simple: true }); // ensure connection usable
    fresh.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);

    const schemaSql = fs.readFileSync(schemaPath(), 'utf8');
    fresh.exec(schemaSql);

    /* Seed the organization singleton row (the settings page expects it).
       Everything else — donors, donations, users — starts EMPTY.
       No users seed: first admin is created via auth:setup. */
    fresh.prepare(
      "INSERT INTO organization (id, name) VALUES (1, 'EduLedger School')"
    ).run();

    const fkProblems = fresh.pragma('foreign_key_check', { simple: false });
    if (fkProblems && fkProblems.length) {
      throw new Error(`foreign_key_check reported ${fkProblems.length} violation(s) after schema creation`);
    }
    const integrity = fresh.pragma('integrity_check', { simple: true });
    if (integrity !== 'ok') {
      throw new Error(`integrity_check after schema creation: ${integrity}`);
    }

    fresh.close();

    /* atomic swap into place */
    if (fs.existsSync(targetPath)) {
      throw new Error(`refusing to overwrite existing database at ${targetPath}`);
    }
    fs.renameSync(partialPath, targetPath);
  } catch (err) {
    if (fresh) { try { fresh.close(); } catch { /* already closed */ } }
    for (const suffix of ['', '-wal', '-shm']) {
      const p = `${partialPath}${suffix}`;
      if (fs.existsSync(p)) { try { fs.rmSync(p); } catch { /* best effort */ } }
    }
    throw new Error(`First-run database creation failed: ${err.message}`);
  }
}

function openDatabase() {
  const target = databasePath();
  const firstRun = !fs.existsSync(target);
  if (firstRun) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
  }

  if (firstRun) {
    createFreshDatabase(target);
  }

  db = new Database(target);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  const version = db.pragma('user_version', { simple: true });
  if (Number(version) === 0) {
    /* Legacy pre-SQLite database (MySQL-era 8-table schema). Approved
       migration path: crashes/failures roll back to the pristine v0 file;
       success commits atomically, then the normal v2 open continues
       (ensureSingleActor below seeds user 1). */
    migrateV0toV2(db);
    const v2check = db.pragma('user_version', { simple: true });
    if (Number(v2check) !== SCHEMA_VERSION) {
      db.close();
      db = null;
      throw new Error(`v0 migration did not reach schema version ${SCHEMA_VERSION} (got ${v2check})`);
    }
    console.log(`Migrated legacy database from schema version 0 to ${SCHEMA_VERSION} at ${target}`);
  } else if (Number(version) === 1 && SCHEMA_VERSION === 2) {
    migrateV1toV2(db);
  } else if (Number(version) !== SCHEMA_VERSION) {
    db.close();
    db = null;
    throw new Error(
      `Database schema version ${version} does not match application schema version ${SCHEMA_VERSION}. ` +
      'If this database predates the current app version, restore from a backup or contact support.'
    );
  }

  ensureSingleActor(db);

  if (firstRun) {
    console.log(`Created fresh EduLedger database at ${target}`);
  }
  return db;
}

/* Single-actor seed: the application is single-administrator and the IPC
   layer stamps writes with DEV_ACTOR = 1 (register.js), but no auth stage
   exists to create that user — a genuinely fresh database had an empty
   users table and every actor-stamped write failed its FK. This runs at the
   end of EVERY openDatabase() (fresh, v1→v2, v2, existing) and is idempotent:
   - an existing user_id 1 row is left untouched (never overwritten);
   - the seed row is inserted only when user_id 1 is missing;
   - if the username or another row already occupies the values we need, the
     open fails loudly instead of replacing data.
   The whole check-and-insert runs inside BEGIN IMMEDIATE (better-sqlite3
   .transaction(...).immediate()) so two processes initializing the same
   fresh database serialize: BEGIN IMMEDIATE takes the SQLite RESERVED lock
   at the start of the transaction (blocking the second process's BEGIN for
   up to its busy timeout, then failing loudly — never silently proceeding
   to a duplicate insert). Within the write transaction both the empty-table
   checks and the insert are one atomic unit, so the check-passed-then-
   interleave race cannot occur.

   password_hash must be NOT NULL but must NOT be a usable credential: the
   hash is scrypt of a random 32-byte per-database value. No one (including
   this code) knows the input, so the account cannot be logged into; the
   plaintext is never stored, logged, or returned. The hash itself is never
   logged either. */
const SINGLE_ACTOR_ID = 1;
const SINGLE_ACTOR_USERNAME = 'single-actor';
function ensureSingleActor(database) {
  database.transaction(() => {
    const existingById = database.prepare(
      'SELECT user_id FROM users WHERE user_id = ?'
    ).get(SINGLE_ACTOR_ID);
    if (existingById) return; /* already satisfied — never touch user 1 */

    const taken = database.prepare(
      'SELECT user_id FROM users WHERE username = ?'
    ).get(SINGLE_ACTOR_USERNAME);
    if (taken) {
      throw new Error(
        `Single-actor seed conflict: username '${SINGLE_ACTOR_USERNAME}' is already ` +
        `used by user_id ${taken.user_id} but user_id ${SINGLE_ACTOR_ID} is missing. ` +
        'Resolve the users table manually; refusing to replace existing rows.'
      );
    }

    const count = Number(database.prepare('SELECT COUNT(*) AS n FROM users').get().n);
    if (count !== 0) {
      throw new Error(
        `Single-actor seed conflict: user_id ${SINGLE_ACTOR_ID} is missing but the ` +
        `users table holds ${count} row(s) with other ids (largest id ` +
        `${database.prepare('SELECT COALESCE(MAX(user_id), 0) AS m FROM users').get().m}). ` +
        'Refusing to guess which row should be user 1; resolve manually.'
      );
    }

    /* Keygen stays INSIDE the transaction and only runs once the empty-table
       checks have passed — no wasted scrypt work for an existing actor, and
       the insert commits atomically with the checks that justified it. */
    const randomInput = crypto.randomBytes(32).toString('hex');
    const hash = crypto.scryptSync(randomInput, crypto.randomBytes(16), 64).toString('hex');
    database.prepare(
      `INSERT INTO users (user_id, username, password_hash, full_name, role, is_active)
       VALUES (?, ?, ?, ?, 'admin', 1)`
    ).run(SINGLE_ACTOR_ID, SINGLE_ACTOR_USERNAME, hash, 'Single Actor (system)');
  }).immediate();
}

function getDb() {
  if (!db) openDatabase();
  return db;
}

/* ------------------------------------------------------ adapter shims */

const READS_ROWS = /^\s*(SELECT|WITH)\b/i;
const PRAGMA_RE = /^\s*PRAGMA\b/i;

/* Parameter binding: better-sqlite3 refuses undefined/null mix-ups the same
   way mysql2 does not; normalize undefined → null. Numbers are passed clean;
   everything else binds as text exactly as services already stringify. */
function bind(params) {
  if (params === undefined) return [];
  if (!Array.isArray(params)) return [params];
  return params.map((p) => (p === undefined ? null : p));
}

/* Execute one statement; mimics the mysql2 surface the services use. */
function execute(sql, params) {
  const database = getDb();
  const bound = bind(params);

  if (PRAGMA_RE.test(sql)) {
    /* PRAGMA through exec/prepare passthrough — better-sqlite3 handles it */
    const stmt = database.prepare(sql);
    const rows = stmt.all ? stmt.get() : null;
    return rows !== undefined && rows !== null && typeof rows === 'object' && !Array.isArray(rows)
      ? [rows]
      : rows === undefined ? [] : [rows];
  }

  if (READS_ROWS.test(sql)) {
    return database.prepare(sql).all(...bound);
  }
  const info = database.prepare(sql).run(...bound);
  return {
    insertId: Number(info.lastInsertRowid),
    affectedRows: Number(info.changes),
    lastInsertRowid: info.lastInsertRowid,
    changes: info.changes,
  };
}

/**
 * query(sql, params) — same signature as the MySQL layer. Resolves with
 *   rows (SELECT) or a { insertId, affectedRows } result object.
 */
async function query(sql, params = []) {
  return execute(sql, params);
}

/* inTransaction flag — synchronous callbacks cannot interleave, so a plain
   boolean is a complete guard (plan §1). */
let inTransaction = false;

/**
 * withTransaction(fn) — fn is SYNCHRONOUS: (txn) => result.
 * txn(sql, params) runs the statement immediately inside the open
 * transaction. BEGIN IMMEDIATE takes the write lock up front; COMMIT only
 * runs after fn returns its value, and any throw rolls everything back.
 * With a synchronous fn there is no await point between BEGIN and COMMIT,
 * so no statement from any other call can interleave and no commit can
 * precede the last operation — atomicity holds by construction.
 */
async function withTransaction(fn) {
  if (fn && fn.constructor && fn.constructor.name === 'AsyncFunction') {
    throw new Error(
      'withTransaction requires a synchronous callback — an async callback would commit before its awaited statements finish.'
    );
  }
  if (inTransaction) {
    throw new Error(
      'withTransaction does not support nested calls — use the txn function passed to the outer callback.'
    );
  }
  const database = getDb();
  inTransaction = true;
  const txn = (sql, params = []) => execute(sql, params);
  try {
    database.exec('BEGIN IMMEDIATE');
    const result = fn(txn);
    database.exec('COMMIT');
    return Promise.resolve(result);
  } catch (err) {
    try { database.exec('ROLLBACK'); } catch { /* txn already aborted */ }
    throw err;
  } finally {
    inTransaction = false;
  }
}

async function ping() {
  const row = getDb().prepare('SELECT 1 AS ok').get();
  return row.ok === 1;
}

function close() {
  if (db) {
    db.close();
    db = null;
  }
  return Promise.resolve();
}

/* --------------------------------------------------- backup & restore */

function backupPath(directory) {
  const dir = directory || path.join(dataDir(), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace('T', '-')
    .slice(0, 15);
  return path.join(dir, `eduledger-${stamp}.db`);
}

/* WAL-safe online backup via better-sqlite3's own .backup() (async, pages
   through while the source stays live). Returns the destination path. */
function backupDb(destPath) {
  const target = destPath || backupPath();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  return new Promise((resolve, reject) => {
    getDb().backup(target).then(() => {
      /* validate the copy before declaring success */
      let probe = null;
      try {
        probe = new Database(target, { readonly: true });
        const integrity = probe.pragma('integrity_check', { simple: true });
        const version = probe.pragma('user_version', { simple: true });
        const tables = probe.prepare(
          "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'"
        ).get().n;
        if (integrity !== 'ok') throw new Error(`backup integrity_check: ${integrity}`);
        if (Number(version) !== SCHEMA_VERSION) throw new Error(`backup user_version: ${version}`);
        resolve({ path: target, integrity, tables: Number(tables), userVersion: Number(version) });
      } catch (err) {
        reject(err);
      } finally {
        if (probe) { try { probe.close(); } catch { /* readonly probe */ } }
      }
    }, reject);
  });
}

/* Validate a candidate backup file WITHOUT touching the live database.
   Returns { integrity, userVersion, tables } or throws. */
function validateBackupFile(candidatePath) {
  let probe = null;
  try {
    if (!fs.existsSync(candidatePath)) throw new Error('backup file not found');
    probe = new Database(candidatePath, { readonly: true });
    const integrity = probe.pragma('integrity_check', { simple: true });
    if (integrity !== 'ok') throw new Error(`integrity_check failed: ${integrity}`);
    const fkProblems = probe.pragma('foreign_key_check', { simple: false });
    if (fkProblems && fkProblems.length) {
      throw new Error(`foreign_key_check reported ${fkProblems.length} violation(s)`);
    }
    const version = probe.pragma('user_version', { simple: true });
    if (Number(version) !== SCHEMA_VERSION) {
      throw new Error(`schema version ${version} does not match ${SCHEMA_VERSION}`);
    }
    const hasEvents = probe.prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='events'"
    ).get().n;
    if (Number(hasEvents) !== 1) throw new Error('backup is missing the events table');
    return {
      integrity,
      userVersion: Number(version),
      tables: Number(probe.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'").get().n),
    };
  } finally {
    if (probe) { try { probe.close(); } catch { /* readonly probe */ } }
  }
}

/* Full restore procedure (plan §5, never leaves a missing/corrupt DB):
   1. validate candidate in isolation
   2. checkpoint + close live db
   3. preserve current db under a timestamped PreRestore name
   4. remove stale -wal/-shm sidecars
   5. move candidate into place
   6. reopen + re-verify (integrity + FK)
   Any failure after step 3 attempts to restore the preserved original. */
function restoreDb(candidatePath) {
  const target = databasePath();

  /* 1. validate in isolation */
  const validation = validateBackupFile(candidatePath);

  /* 2. checkpoint WAL then close */
  if (db) {
    try { db.pragma('wal_checkpoint(TRUNCATE)', { simple: true }); } catch { /* best effort */ }
    db.close();
    db = null;
  }

  const preserved = `${target}.pre-restore-${new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace('T', '-')
    .slice(0, 15)}`;

  try {
    /* 3. preserve the current database (exists check: fs.renameSync throws
       on Windows when the destination exists) */
    if (fs.existsSync(target)) fs.renameSync(target, preserved);

    /* 4. orphaned sidecars from the old database are removed */
    for (const suffix of ['-wal', '-shm']) {
      const p = `${target}${suffix}`;
      if (fs.existsSync(p)) fs.rmSync(p);
    }

    /* 5. candidate into place (copy, keeping the user's backup file) */
    fs.copyFileSync(candidatePath, target);

    /* 6. reopen + re-verify */
    db = new Database(target);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    const integrity = db.pragma('integrity_check', { simple: true });
    if (integrity !== 'ok') throw new Error(`post-restore integrity_check: ${integrity}`);
    const fk = db.pragma('foreign_key_check', { simple: false });
    if (fk && fk.length) throw new Error(`post-restore foreign_key_check: ${fk.length} violation(s)`);

    return { restored: true, from: candidatePath, preserved, validation };
  } catch (err) {
    /* rollback: put the preserved original back if the swap failed */
    if (db) { try { db.close(); } catch { /* ignore */ } db = null; }
    if (fs.existsSync(preserved)) {
      for (const suffix of ['', '-wal', '-shm']) {
        const p = `${target}${suffix}`;
        if (fs.existsSync(p)) { try { fs.rmSync(p); } catch { /* best effort */ } }
      }
      try { fs.renameSync(preserved, target); } catch { /* report below */ }
    }
    throw new Error(`Restore failed (original database preserved at ${preserved}): ${err.message}`);
  }
}

module.exports = {
  getDb,
  query,
  withTransaction,
  ping,
  close,
  backupDb,
  restoreDb,
  validateBackupFile,
  databasePath,
  dataDir,
  migrateV1toV2,
  SCHEMA_VERSION,
};
