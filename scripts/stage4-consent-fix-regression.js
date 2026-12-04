/* EduLedger — single-user consent recording: focused regression suite.
   DISPOSABLE temp DBs (EDULEDGER_DB_PATH). Exercises the REAL
   src/main/services/beneficiaries.js enroll/recordConsent plus the REAL
   v1→v2 migration in src/main/database/index.js — no mocks.

   Covers the correction order:
   - enroll stores the supplied staff NAME as text (no users-table lookup)
   - names need NOT exist in users
   - empty staff names rejected when consent is recorded
   - names trimmed
   - anonymized enroll keeps consent_recorded_by NULL
   - recordConsent stores the name text; numeric IDs rejected
   - failed consent recording leaves rows untouched
   - v1→v2 migration preserves every beneficiary row (ints → full_name)
   - consent field no longer has a users FK; fresh + migrated paths work
   - BOTH consent triggers survive migration with original names + rules
   - triggers live after reopen; fresh v2 DBs get them from normal init
   - failed migration rolls back keeping the original triggers intact */

process.env.EDULEDGER_DB_PATH = require('path').join(
  require('os').tmpdir(), `eduledger-consent-reg-${process.pid}`, 'consent-reg.db');

const { app } = require('electron');
const fs = require('fs');
const path = require('path');

const database = require('./../src/main/database');
const beneficiaries = require('./../src/main/services/beneficiaries');

let pass = 0, fail = 0;
function ok(cond, label, detail) {
  if (cond) { pass++; console.log(`PASS  ${label}`); }
  else { fail++; console.log(`FAIL  ${label}${detail ? ' — detail: ' + detail : ''}`); }
}

async function throwsWith(fn, needle) {
  try { await fn(); return { threw: false, message: '' }; }
  catch (e) { return { threw: true, message: String(e && e.message || e) }; }
}

/* Exact mirrors of the REAL trg_beneficiaries_consent (UPDATE) +
   trg_beneficiaries_consent_insert (INSERT) from database/schema-sqlite.sql
   lines 518-562. Used to seed v1 fixtures so migration and rollback tests
   interact with the same DB-level rules as production. */
const EXPECTED_TRIGGER_NAMES = ['trg_beneficiaries_consent', 'trg_beneficiaries_consent_insert'];

function triggerDefs(db, table = 'beneficiaries') {
  return db.prepare(
    "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name=? ORDER BY name"
  ).all(table);
}

/* Distilled essence of each rule — compared against the stored sqlite_master
   sql text so a restored trigger that LOST a rule is caught. */
const TRIGGER_RULE_FRAGMENTS = {
  trg_beneficiaries_consent: [
    "RAISE(ABORT, 'beneficiaries: anonymized rows cannot carry consent')",
    "NEW.is_anonymized = 1",
    "RAISE(ABORT, 'beneficiaries: non-anonymized rows require consent_given + consent_date + consent_recorded_by')",
    "NEW.is_anonymized = 0",
    "RAISE(ABORT, 'beneficiaries: consent_given=1 requires consent_date')",
    "RAISE(ABORT, 'beneficiaries: consent_date cannot be in the future')",
    "BEFORE UPDATE ON beneficiaries",
  ],
  trg_beneficiaries_consent_insert: [
    "RAISE(ABORT, 'beneficiaries: anonymized rows cannot carry consent')",
    "NEW.is_anonymized = 1",
    "RAISE(ABORT, 'beneficiaries: non-anonymized rows require consent_given + consent_date + consent_recorded_by')",
    "NEW.is_anonymized = 0",
    "RAISE(ABORT, 'beneficiaries: consent_date cannot be in the future')",
    "BEFORE INSERT ON beneficiaries",
  ],
};

function v1ConsentTriggers() {
  return `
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
    END;`;
}

/* Build a REAL v1 (old INTEGER-FK) beneficiaries table in a separate temp
   DB, seed rows, then run the migration and verify every row survives. */
async function migrationCheck(dir) {
  const Database = require('better-sqlite3');
  const v1Path = path.join(dir, 'v1-old.db');
  const old = new Database(v1Path);
  old.pragma('foreign_keys = ON');
  old.exec(`
    CREATE TABLE users (user_id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL, full_name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'staff', is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')));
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
      consent_recorded_by INTEGER NULL,
      is_anonymized       INTEGER NOT NULL DEFAULT 0 CHECK (is_anonymized IN (0,1)),
      created_at          TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at          TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (consent_recorded_by) REFERENCES users (user_id) ON DELETE SET NULL
    );
    ${v1ConsentTriggers()}
    CREATE INDEX ix_beneficiaries_section ON beneficiaries (section);
    CREATE INDEX ix_beneficiaries_status ON beneficiaries (status);
    INSERT INTO users (username, password_hash, full_name) VALUES ('ana', 'x', 'Ana Reyes');
    INSERT INTO beneficiaries (beneficiary_code, child_name, status, consent_given,
        consent_date, consent_recorded_by, is_anonymized, created_at, updated_at)
      VALUES ('BEN-0001', 'Old Real Child', 'Active', 1, '2026-10-01', 1, 0,
              '2026-10-01 10:00:00', '2026-10-01 10:00:00'),
             ('BEN-0003', 'Sample Child 01', 'Active', 0, NULL, NULL, 1,
              '2026-10-03 10:00:00', '2026-10-03 10:00:00');
  `);
  old.pragma('user_version = 1');
  old.close();

  /* worst-case legacy row: recorder id pointing at a user that no longer
     exists (only insertable with FK disabled in a real old DB) — the
     migration must keep its text without discarding the row */
  const old2 = new Database(v1Path);
  old2.pragma('foreign_keys = OFF');
  old2.exec(`INSERT INTO beneficiaries (beneficiary_code, child_name, status, consent_given,
      consent_date, consent_recorded_by, is_anonymized, created_at, updated_at)
    VALUES ('BEN-0002', 'Old Ghost Child', 'Active', 1, '2026-10-02', 777, 0,
            '2026-10-02 10:00:00', '2026-10-02 10:00:00');`);
  old2.close();

  /* run the REAL migration through better-sqlite3 v1 path */
  const migrated = new Database(v1Path);
  const { migrateV1toV2 } = require('./../src/main/database/index.js');
  migrateV1toV2(migrated);
  const fkOn = migrated.pragma('foreign_keys', { simple: true });
  const version = migrated.pragma('user_version', { simple: true });
  const colType = migrated.prepare(
    "SELECT type FROM pragma_table_info('beneficiaries') WHERE name='consent_recorded_by'"
  ).get().type;
  const fkList = migrated.prepare('PRAGMA foreign_key_list(beneficiaries)').all();
  const rows = migrated.prepare(
    'SELECT beneficiary_code, child_name, consent_given, consent_date, consent_recorded_by, is_anonymized FROM beneficiaries ORDER BY beneficiary_id'
  ).all();

  /* 1. both consent triggers exist after the v1→v2 migration */
  const trgPost = triggerDefs(migrated);
  const trgNamesPost = trgPost.map((t) => t.name);
  ok(EXPECTED_TRIGGER_NAMES.every((n) => trgNamesPost.includes(n)),
    'trigger restore: BOTH consent triggers exist after migration', JSON.stringify(trgNamesPost));
  /* 2. definitions carry the exact original rule set (no weakened stubs) */
  for (const t of trgPost) {
    const fragments = TRIGGER_RULE_FRAGMENTS[t.name];
    if (!fragments) continue;
    const missing = fragments.filter((f) => !String(t.sql || '').includes(f));
    ok(missing.length === 0,
      `trigger restore: ${t.name} retains all ${fragments.length} original rule fragments`,
      missing.length ? `missing: ${JSON.stringify(missing)}` : '');
  }
  /* no duplicates: exactly one row per expected trigger name */
  ok(trgNamesPost.filter((n) => n === 'trg_beneficiaries_consent').length === 1
     && trgNamesPost.filter((n) => n === 'trg_beneficiaries_consent_insert').length === 1,
    'trigger restore: no duplicate trigger rows', JSON.stringify(trgNamesPost));
  const fkv = migrated.pragma('foreign_key_check', { simple: false });
  ok(Array.isArray(fkv) && fkv.length === 0,
    'trigger restore: foreign_key_check = 0 violations after migration', JSON.stringify(fkv));
  const ic = migrated.pragma('integrity_check', { simple: true });
  ok(ic === 'ok', 'trigger restore: integrity_check = ok after migration', ic);

  migrated.close();

  /* 3. triggers remain present after REOPENING the migrated database */
  const reopened = new Database(v1Path);
  const trgReopen = triggerDefs(reopened).map((t) => t.name);
  ok(EXPECTED_TRIGGER_NAMES.every((n) => trgReopen.includes(n)),
    'trigger restore: both triggers still present after reopening the migrated DB',
    JSON.stringify(trgReopen));
  /* 4. invalid anonymized consent combination REJECTED by the restored trigger */
  let blockedAnonConsent = false;
  try {
    reopened.prepare(`UPDATE beneficiaries
        SET consent_given = 1, consent_date = '2026-10-01', consent_recorded_by = 'Ghost'
        WHERE beneficiary_code = 'BEN-0003'`).run();
  } catch (e) { blockedAnonConsent = /anonymized rows cannot carry/.test(e.message); }
  ok(blockedAnonConsent,
    'trigger restore: anonymized row with consent fields REJECTED post-migration (UPDATE trigger live)');
  /* 4b. same rule on the INSERT path */
  let blockedAnonInsert = false;
  try {
    reopened.prepare(`INSERT INTO beneficiaries (beneficiary_code, child_name, is_anonymized,
        consent_given, consent_date, consent_recorded_by)
      VALUES ('BEN-0900', 'Bad Anon', 1, 1, '2026-10-01', 'Ghost')`).run();
  } catch (e) { blockedAnonInsert = /anonymized rows cannot carry/.test(e.message); }
  ok(blockedAnonInsert,
    'trigger restore: anonymized INSERT carrying consent REJECTED (INSERT trigger live)');
  /* 5. valid anonymized records still accepted */
  let okAnon = false;
  try {
    reopened.prepare(`INSERT INTO beneficiaries (beneficiary_code, child_name, is_anonymized)
      VALUES ('BEN-0901', 'Sample Child 90', 1)`).run();
    okAnon = true;
  } catch (e) { okAnon = false; }
  ok(okAnon, 'trigger restore: valid anonymized record still ACCEPTED post-migration');
  /* 6. valid normal consent records still accepted */
  let okConsent = false;
  try {
    reopened.prepare(`INSERT INTO beneficiaries (beneficiary_code, child_name, is_anonymized,
        consent_given, consent_date, consent_recorded_by)
      VALUES ('BEN-0902', 'Post Trigger Kid', 0, 1, '2026-11-28', 'Ana Reyes')`).run();
    okConsent = true;
  } catch (e) { okConsent = false; }
  ok(okConsent, 'trigger restore: valid non-anonymized consent record still ACCEPTED post-migration');
  /* 6b. non-anonymized WITHOUT consent still rejected (completeness of rule 2) */
  let blockedNoConsent = false;
  try {
    reopened.prepare(`INSERT INTO beneficiaries (beneficiary_code, child_name, is_anonymized)
      VALUES ('BEN-0903', 'No Consent Kid', 0)`).run();
  } catch (e) { blockedNoConsent = /non-anonymized rows require/.test(e.message); }
  ok(blockedNoConsent,
    'trigger restore: non-anonymized INSERT WITHOUT consent REJECTED (INSERT rule 2 live)');
  reopened.close();

  /* 10. both paths work */
  ok(Number(version) === 2, 'migration: user_version bumped to 2', `got ${version}`);
  ok(rows.length === 3, 'migration: all 3 existing beneficiary rows preserved', `got ${rows.length}`);
  /* 8. existing records intact */
  const real1 = rows.find((r) => r.beneficiary_code === 'BEN-0001');
  const real2 = rows.find((r) => r.beneficiary_code === 'BEN-0002');
  const anonRow = rows.find((r) => r.beneficiary_code === 'BEN-0003');
  ok(real1 && real1.child_name === 'Old Real Child' && real1.consent_given === 1
     && real1.consent_date === '2026-10-01',
    'migration: real row kept name/consent fields intact',
    JSON.stringify(real1));
  ok(String(real1.consent_recorded_by) === 'Ana Reyes',
    'migration: integer recorder id 2 resolved to users.full_name "Ana Reyes"',
    JSON.stringify(real1.consent_recorded_by));
  ok(String(real2.consent_recorded_by) === '777',
    'migration: unresolved recorder id 777 kept as text (nothing discarded)',
    JSON.stringify(real2.consent_recorded_by));
  ok(anonRow && anonRow.is_anonymized === 1 && anonRow.consent_recorded_by === null,
    'migration: anonymized row untouched, recorder still NULL',
    JSON.stringify(anonRow && [anonRow.is_anonymized, anonRow.consent_recorded_by]));
  /* 9. FK dependency gone */
  ok(String(colType).toUpperCase() === 'TEXT',
    'migration: consent_recorded_by column is now TEXT', `got ${colType}`);
  ok(Array.isArray(fkList) && fkList.length === 0,
    'migration: beneficiaries no longer carries a users FK',
    JSON.stringify(fkList && fkList.map((f) => f.table)));
  ok(Number(fkOn) === 1, 'migration: foreign_keys pragma still ON afterwards', `got ${fkOn}`);

  /* migrated DB accepts a plain staff name straight away (fresh-schema parity) */
  const svc = new Database(v1Path);
  svc.pragma('foreign_keys = ON');
  try {
    svc.prepare(`INSERT INTO beneficiaries (beneficiary_code, child_name, consent_given,
        consent_date, consent_recorded_by, is_anonymized)
      VALUES ('BEN-0100', 'Post Migration Child', 1, '2026-11-28', 'Ana Reyes  ', 0)`).run();
    const inserted = svc.prepare(
      "SELECT consent_recorded_by FROM beneficiaries WHERE beneficiary_code='BEN-0100'").get();
    ok(String(inserted.consent_recorded_by) === 'Ana Reyes  ',
      'migration: migrated schema stores free-text name raw (service layer trims)',
      JSON.stringify(inserted.consent_recorded_by));
  } finally { svc.close(); }

  /* 11. failed migration rolls back and KEEPS the original v1 triggers.
     Force a mid-migration abort: leftover beneficiaries_v2 work table (an
     interrupted-run artifact) makes the rebuild's first DDL throw inside
     the open transaction. */
  const rbPath = path.join(dir, 'v1-rollback.db');
  const rb0 = new Database(rbPath);
  rb0.pragma('foreign_keys = ON');
  rb0.exec(`
    CREATE TABLE users (user_id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL, full_name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'staff', is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE beneficiaries (
      beneficiary_id      INTEGER PRIMARY KEY,
      beneficiary_code    TEXT NOT NULL UNIQUE,
      child_name          TEXT NOT NULL,
      birthdate           TEXT NULL, guardian_name TEXT NULL, section TEXT NULL,
      status              TEXT NOT NULL DEFAULT 'Active'
                          CHECK (status IN ('Active','Inactive','Pending')),
      enrolled_on         TEXT NULL,
      consent_given       INTEGER NOT NULL DEFAULT 0 CHECK (consent_given IN (0,1)),
      consent_date        TEXT NULL,
      consent_recorded_by INTEGER NULL,
      is_anonymized       INTEGER NOT NULL DEFAULT 0 CHECK (is_anonymized IN (0,1)),
      created_at          TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at          TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (consent_recorded_by) REFERENCES users (user_id) ON DELETE SET NULL
    );
    ${v1ConsentTriggers()}
    INSERT INTO users (username, password_hash, full_name) VALUES ('ana', 'x', 'Ana Reyes');
    INSERT INTO beneficiaries (beneficiary_code, child_name, status, consent_given,
        consent_date, consent_recorded_by, is_anonymized)
      VALUES ('BEN-5001', 'Rollback Kid', 'Active', 1, '2026-10-01', 1, 0);
    CREATE TABLE beneficiaries_v2 (leftover TEXT);
  `);
  rb0.pragma('user_version = 1');
  const rbRowsBefore = rb0.prepare('SELECT COUNT(*) n FROM beneficiaries').get().n;
  const rbTrigBefore = triggerDefs(rb0).map((t) => t.name);
  rb0.close();

  const rb = new Database(rbPath);
  let rbThrew = null;
  try { migrateV1toV2(rb); } catch (e) { rbThrew = e; }
  ok(!!rbThrew && /already exists/i.test(rbThrew.message),
    'rollback: migration threw on leftover beneficiaries_v2 table', rbThrew && rbThrew.message);
  ok(Number(rb.pragma('user_version', { simple: true })) === 1,
    'rollback: user_version still 1 (version bump rolled back with txn)');
  ok(Number(rb.pragma('foreign_keys', { simple: true })) === 1,
    'rollback: FK pragma restored to ON in finally');
  const rbTrigAfter = triggerDefs(rb).map((t) => t.name);
  ok(EXPECTED_TRIGGER_NAMES.every((n) => rbTrigAfter.includes(n))
     && rbTrigAfter.length === rbTrigBefore.length,
    'rollback: ORIGINAL consent triggers fully preserved after failed migration',
    `before=${JSON.stringify(rbTrigBefore)} after=${JSON.stringify(rbTrigAfter)}`);
  const rbTbl = rb.prepare(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='beneficiaries'").get();
  ok(rbTbl && /INTEGER NULL/.test(rbTbl.sql) && /REFERENCES users/.test(rbTbl.sql),
    'rollback: original v1 table (INTEGER recorder + users FK) fully restored');
  ok(Number(rb.prepare('SELECT COUNT(*) n FROM beneficiaries').get().n) === Number(rbRowsBefore),
    'rollback: original rows preserved', `${rbRowsBefore}`);
  const rbIc = rb.pragma('integrity_check', { simple: true });
  ok(rbIc === 'ok', 'rollback: integrity_check = ok after failed migration', rbIc);
  rb.close();
}

async function main() {
  await database.ping(); // fresh disposable DB at SCHEMA_VERSION 2, FK ON

  /* fresh-DB sanity: schema is v2 and consent column is TEXT with no FK */
  const version = database.getDb().pragma('user_version', { simple: true });
  ok(Number(version) === 2, 'fresh DB: created at schema version 2', `got ${version}`);
  const colType = (await database.query(
    "SELECT type FROM pragma_table_info('beneficiaries') WHERE name='consent_recorded_by'"))[0].type;
  ok(String(colType).toUpperCase() === 'TEXT', 'fresh DB: consent_recorded_by is TEXT', `got ${colType}`);
  const fkList = await database.query('PRAGMA foreign_key_list(beneficiaries)');
  ok(Array.isArray(fkList) && fkList.length === 0,
    'fresh DB: consent field carries NO users FK (only remaining FKs listed if any)',
    JSON.stringify(fkList));

  /* 12. fresh v2 databases contain both consent triggers via normal init */
  const freshTrg = triggerDefs(database.getDb()).map((t) => t.name);
  ok(EXPECTED_TRIGGER_NAMES.every((n) => freshTrg.includes(n)),
    'fresh DB: BOTH consent triggers exist from normal schema initialization',
    JSON.stringify(freshTrg));
  const freshTrgDefs = triggerDefs(database.getDb());
  for (const t of freshTrgDefs) {
    const fragments = TRIGGER_RULE_FRAGMENTS[t.name];
    if (!fragments) continue;
    const missing = fragments.filter((f) => !String(t.sql || '').includes(f));
    ok(missing.length === 0,
      `fresh DB: ${t.name} retains all ${fragments.length} original rule fragments`,
      missing.length ? `missing: ${JSON.stringify(missing)}` : '');
  }
  ok(freshTrg.filter((n) => n === 'trg_beneficiaries_consent').length === 1
     && freshTrg.filter((n) => n === 'trg_beneficiaries_consent_insert').length === 1,
    'fresh DB: no duplicate triggers', JSON.stringify(freshTrg));

  /* 1+2. enroll: name stored verbatim; need NOT exist in users (users empty here) */
  const good = await beneficiaries.enroll({
    childName: 'Miguel Santos', guardianName: 'Rosa Santos', birthdate: '2020-04-11',
    section: 'Kinder - Rose', isAnonymized: false, consentGiven: 1,
    consentDate: '2026-11-28', consentRecordedBy: 'Ana Reyes',
  });
  ok(good && good.is_anonymized === 0 && good.consent_given === 1,
    'enroll real child with staff name → row created (non-anonymized, consent)',
    JSON.stringify(good && [good.child_name, good.is_anonymized, good.consent_given]));
  ok(good.consent_recorded_by === 'Ana Reyes',
    'enroll stores the supplied staff NAME directly as text (users table is EMPTY)',
    `stored: ${JSON.stringify(good && good.consent_recorded_by)}`);

  /* 4. trimming */
  const trimmed = await beneficiaries.enroll({
    childName: 'Liza Cruz', isAnonymized: false, consentGiven: 1,
    consentDate: '2026-11-28', consentRecordedBy: '   Maria Villanueva  ',
  });
  ok(trimmed.consent_recorded_by === 'Maria Villanueva',
    'enroll trims surrounding whitespace from the staff name',
    `stored: ${JSON.stringify(trimmed && trimmed.consent_recorded_by)}`);

  /* 3. empty staff names rejected when consent is recorded */
  const benCount = async () => (await database.query('SELECT COUNT(*) AS n FROM beneficiaries'))[0].n;
  const evCount = async () => (await database.query('SELECT COUNT(*) AS n FROM events'))[0].n;
  const beforeEmpty = { ben: await benCount(), ev: await evCount() };
  const rEmpty = await throwsWith(() => beneficiaries.enroll({
    childName: 'No Recorder Child', isAnonymized: false, consentGiven: 1,
    consentDate: '2026-11-28', consentRecordedBy: '   ',
  }));
  ok(rEmpty.threw && /required/i.test(rEmpty.message),
    'enroll with WHITESPACE-ONLY staff name → clear validation error', rEmpty.message);
  const rMissing = await throwsWith(() => beneficiaries.enroll({
    childName: 'No Recorder Child', isAnonymized: false, consentGiven: 1,
    consentDate: '2026-11-28', consentRecordedBy: null,
  }));
  ok(rMissing.threw && /consent_recorded_by required|requires consent_given/i.test(rMissing.message),
    'enroll with MISSING staff name → clear validation error', rMissing.message);
  const rNumeric = await throwsWith(() => beneficiaries.enroll({
    childName: 'No Recorder Child', isAnonymized: false, consentGiven: 1,
    consentDate: '2026-11-28', consentRecordedBy: 1,
  }));
  ok(rNumeric.threw && /numeric ID/i.test(rNumeric.message),
    'enroll with NUMERIC recorder id → rejected (must be a staff name)', rNumeric.message);
  const afterFails = { ben: await benCount(), ev: await evCount() };
  ok(afterFails.ben === beforeEmpty.ben && afterFails.ev === beforeEmpty.ev,
    'failed enrolls → NO partial beneficiary rows, NO audit events',
    JSON.stringify([beforeEmpty, afterFails]));

  /* 5. anonymized enrollment keeps NULL recorder, unchanged behavior */
  const anon = await beneficiaries.enroll({
    childName: 'Sample Child 01', section: 'Kinder - Tulip', birthdate: '2021-02-20',
    isAnonymized: true,
  });
  ok(anon && anon.is_anonymized === 1 && anon.consent_given === 0 && anon.consent_recorded_by === null,
    'anonymized enroll still succeeds with NULL consent recorder (no staff name required)',
    JSON.stringify(anon && [anon.is_anonymized, anon.consent_given, anon.consent_recorded_by]));

  /* 6. recordConsent stores the name text; numeric ids rejected */
  const lifted = await beneficiaries.recordConsent(
    anon.beneficiary_id, '2026-11-28', 'Ana Reyes',
    'Liza Santos', 'Corazon Santos', '2021-06-12');
  ok(lifted && lifted.is_anonymized === 0 && lifted.consent_given === 1
     && lifted.child_name === 'Liza Santos' && lifted.consent_recorded_by === 'Ana Reyes',
    'recordConsent stores the staff NAME text and lifts the anonymized row',
    JSON.stringify(lifted && [lifted.child_name, lifted.consent_recorded_by]));

  const anon2 = await beneficiaries.enroll({ childName: 'Sample Child 02', isAnonymized: true });
  const row2Before = await beneficiaries.get(anon2.beneficiary_id);
  const r3 = await throwsWith(() => beneficiaries.recordConsent(
    anon2.beneficiary_id, '2026-11-28', 7, 'Real Kid'));
  ok(r3.threw && /numeric ID/i.test(r3.message),
    'recordConsent with NUMERIC recorder id → rejected (no id resolution)', r3.message);
  /* 7. failed consent recording does not partially modify data */
  const row2After = await beneficiaries.get(anon2.beneficiary_id);
  ok(JSON.stringify(row2Before) === JSON.stringify(row2After) && row2After.is_anonymized === 1,
    'recordConsent failure → beneficiary row UNCHANGED (still anonymized, no partial update)');

  const r4 = await throwsWith(() => beneficiaries.recordConsent(
    anon2.beneficiary_id, '2026-11-28', '   ', 'Blank Kid'));
  ok(r4.threw && /required/i.test(r4.message),
    'recordConsent with WHITESPACE staff name → clear validation error', r4.message);
  const row2Final = await beneficiaries.get(anon2.beneficiary_id);
  ok(row2Final.is_anonymized === 1,
    'recordConsent failure → row untouched after whitespace rejection too');

  /* FK pragma still ON (global DB discipline untouched) */
  const fk = (await database.query('PRAGMA foreign_keys'))[0];
  ok(Number(fk.foreign_keys) === 1, 'foreign_keys pragma is still ON', JSON.stringify(fk));

  /* final tally: only intended writes exist */
  const finalBen = await benCount();
  ok(finalBen === 4,
    'final beneficiary row count exactly 4 (2 valid real + 2 anonymized placeholders)',
    `got ${finalBen}`);
  ok((await evCount()) === 0,
    'final audit event count 0 (beneficiary flows write no events — matches design)');

  /* 8/9/10. migration on a real seeded v1 database */
  await migrationCheck(path.dirname(process.env.EDULEDGER_DB_PATH));

  console.log(`\n===== Single-user consent regression: ${pass} PASS / ${fail} FAIL =====`);
  return fail;
}

app.whenReady()
  .then(main)
  .then(async (fails) => {
    await database.close().catch(() => {});
    try { fs.rmSync(path.dirname(process.env.EDULEDGER_DB_PATH), { recursive: true, force: true }); } catch { /* noop */ }
    app.exit(fails ? 1 : 0);
  })
  .catch(async (err) => {
    console.error('HARNESS-ERROR:', err && err.stack ? err.stack : err);
    await database.close().catch(() => {});
    try { fs.rmSync(path.dirname(process.env.EDULEDGER_DB_PATH), { recursive: true, force: true }); } catch { /* noop */ }
    app.exit(1);
  });
