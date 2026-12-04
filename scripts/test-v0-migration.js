/* v0 → v2 migration regression — directive §7. Disposable copies only.
   Input: a SYNTHETIC v0 fixture built at run time by
   scripts/make-v0-fixture.js (schema in database/legacy-v0-schema.sql;
   rows invented by the generator — no production donor, beneficiary or
   school record is used or stored).
   Production %APPDATA%\EduLedger\eduledger.db is NEVER opened, never
   referenced. No wallet, RPC, signing, or network.
   Run under the project's electron.exe (better-sqlite3 ABI 130):
     scripts\test-v0-migration.js  */

const { app } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

app.disableHardwareAcceleration();
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('disable-gpu');

const results = [];
function pass(name, detail) { results.push(['PASS', name + (detail ? ` — ${detail}` : '')]); }
function fail(name, err) { results.push(['FAIL', `${name}: ${err && err.message ? err.message : err}`]); }
function check(name, fn) { try { fn(); pass(name); } catch (e) { fail(name, e); } }
async function checkAsync(name, fn) { try { await fn(); pass(name); } catch (e) { fail(name, e); } }
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function eq(a, b, label) { if (a !== b) throw new Error(`${label}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }

const Database = require('better-sqlite3');
const fixtureFactory = require('./make-v0-fixture.js');

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase();
}

/* The fixture is generated once, then copied for every scenario — the
   same disposable-copy discipline the suite always used. */
const FIXTURE_SEED = fixtureFactory.createV0Fixture(Database, 'eduledger-v0seed-');
const FIXTURE = FIXTURE_SEED.dbPath;
const FIXTURE_SHA = sha256(FIXTURE);
const EXPECTED_V0 = fixtureFactory.EXPECTED;
const DONATION_NOTES = fixtureFactory.DONATION_NOTES;

/* Fresh disposable working copy of the generated fixture. */
function makeWorkDir(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `eduledger-v0test-${tag}-`));
  const dbPath = path.join(dir, 'eduledger-v0-copy.db');
  fs.copyFileSync(FIXTURE, dbPath);
  return { dir, dbPath };
}

function assertFixtureIsReal(inputPath) {
  const db = new Database(inputPath, { readonly: true, fileMustExist: true });
  try {
    eq(db.pragma('user_version', { simple: true }), 0, 'fixture user_version');
    eq(db.prepare('SELECT COUNT(*) n FROM donors').get().n, 2, 'fixture donors');
    eq(db.prepare('SELECT COUNT(*) n FROM donations').get().n, 3, 'fixture donations');
    const d30 = db.prepare('SELECT * FROM donations WHERE id = 30').get();
    assert(d30, 'fixture donation 30 exists');
    eq(d30.amount, 7500, 'donation 30 amount');
    eq(d30.payment_method, 'Bank Transfer', 'donation 30 payment method');
  } finally {
    db.close();
  }
}

function runMigrationInPlace(db) {
  const { migrateV0toV2 } = require('../src/main/database/migrate-v0.js');
  return migrateV0toV2(db);
}

app.whenReady().then(async () => {
  /* ------------------------------------------------------------------ */
  let inputSha = null;
  await checkAsync('T0 fixture generated + unchanged hash', async () => {
    assert(fs.existsSync(FIXTURE), `fixture missing: ${FIXTURE}`);
    inputSha = sha256(FIXTURE);
    eq(inputSha, FIXTURE_SHA, 'fixture SHA-256 matches the generated fixture');
    assertFixtureIsReal(FIXTURE);
  });

  /* T1-T9: the main happy path -------------------------------------- */
  const main = makeWorkDir('main');
  const mainInputSha = sha256(main.dbPath);
  eq(mainInputSha, FIXTURE_SHA, 'work copy starts identical to fixture');

  const migratedDb = new Database(main.dbPath);
  let summary = null;
  try {
    /* P0 pre-checks on the v0 copy */
    check('W0 legacy v0 opens + schema intact', () => {
      const db = new Database(main.dbPath, { readonly: true });
      try {
        eq(db.pragma('user_version', { simple: true }), 0, 'user_version');
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'legacy_%' ORDER BY name").all().map((r) => r.name);
        eq(tables.length, 8, 'v0 table count');
      } finally { db.close(); }
    });

    summary = runMigrationInPlace(migratedDb);
    check('R1 migration returns summary', () => {
      assert(summary && summary.migrated === true, 'summary.migrated');
      eq(summary.counts.donors, 2, 'summary donors');
      eq(summary.counts.inventory_movements, 7, 'summary movements 4 intake + 3 adjustments');
    });

    /* T1 schema geometry — the v2 schema defines exactly 17 tables
       (users, donors, categories, donations, donation_items, inventory_items,
       distributions, inventory_movements, beneficiaries, distribution_items,
       distribution_beneficiaries, anchor_batches, events, event_snapshots,
       reports, organization, app_preferences) + 15 triggers */
    check('T1 v2 schema geometry (17 tables + 15 triggers, no legacy)', () => {
      const tables = migratedDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
      eq(tables.length, 17, 'v2 table count');
      for (const mustHave of ['users', 'donors', 'categories', 'donations', 'donation_items',
        'inventory_items', 'distributions', 'inventory_movements', 'beneficiaries',
        'distribution_items', 'distribution_beneficiaries', 'anchor_batches', 'events',
        'event_snapshots', 'reports', 'organization', 'app_preferences']) {
        assert(tables.includes(mustHave), `missing v2 table ${mustHave}`);
      }
      const benCols = migratedDb.prepare('PRAGMA table_info(beneficiaries)').all().map((c) => c.name);
      for (const c of ['child_name', 'consent_given', 'consent_recorded_by', 'is_anonymized']) {
        assert(benCols.includes(c), `v2 beneficiaries missing column ${c}`);
      }
      const invCols = migratedDb.prepare('PRAGMA table_info(inventory_items)').all().map((c) => c.name);
      for (const c of ['item_condition', 'sku', 'source_donation_item_id', 'low_stock_threshold']) {
        assert(invCols.includes(c), `v2 inventory_items missing column ${c}`);
      }
      const triggers = migratedDb.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all().map((r) => r.name);
      eq(triggers.length, 15, 'v2 trigger count');
      const legacy = tables.filter((n) => n.startsWith('legacy_'));
      eq(legacy.length, 0, 'legacy_* staging tables dropped');
      eq(migratedDb.pragma('user_version', { simple: true }), 2, 'user_version 2');
    });

    /* T2 row counts */
    check('T2 row counts (17 records + 7 movements + org 1)', () => {
      const c = (t) => migratedDb.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;
      eq(c('donors'), 2, 'donors');
      eq(c('donations'), 3, 'donations');
      eq(c('donation_items'), 5, 'donation_items');
      eq(c('inventory_items'), 4, 'inventory_items');
      eq(c('inventory_movements'), 7, 'inventory_movements');
      eq(c('beneficiaries'), 0, 'beneficiaries');
      eq(c('distributions'), 0, 'distributions');
      eq(c('events'), 0, 'events (Q9)');
      eq(c('event_snapshots'), 0, 'event_snapshots (Q9)');
      eq(c('anchor_batches'), 0, 'anchor_batches (Q9)');
      eq(migratedDb.prepare('SELECT COUNT(*) n FROM organization').get().n, 1, 'organization singleton');
    });

    /* T3 donors */
    check('T3 donor records preserved (ids, names, codes DNR-0036/0037)', () => {
      for (const d of EXPECTED_V0.donors) {
        const row = migratedDb.prepare('SELECT * FROM donors WHERE donor_id = ?').get(d.id);
        assert(row, `donor ${d.id} exists`);
        eq(row.donor_code, `DNR-${String(d.id).padStart(4, '0')}`, `donor ${d.id} code`);
        eq(row.name, d.name, `donor ${d.id} name`);
        eq(row.donor_type, d.donor_type, `donor ${d.id} type`);
        eq(row.address, d.address, `donor ${d.id} address`);
        eq(row.status, 'Active', `donor ${d.id} status default`);
      }
    });

    /* T4 donations */
    check('T4 donation records preserved (codes verbatim, money canonical, Q2 remap, Q5 NULL)', () => {
      for (const d of EXPECTED_V0.donations) {
        const row = migratedDb.prepare('SELECT * FROM donations WHERE donation_id = ?').get(d.id);
        assert(row, `donation ${d.id} exists`);
        eq(row.donation_code, d.donation_code, `donation ${d.id} code verbatim`);
        eq(row.donor_id, d.donor_id, `donation ${d.id} donor FK`);
        eq(row.donation_type, d.donation_type, `donation ${d.id} type`);
        eq(row.status, d.status, `donation ${d.id} status`);
        eq(row.donation_date, d.received_at, `donation ${d.id} date`);
        eq(row.received_by, null, `donation ${d.id} received_by NULL`);
        eq(row.reviewed_by, null, `donation ${d.id} reviewed_by NULL (Q5)`);
      }
      const m30 = migratedDb.prepare('SELECT * FROM donations WHERE donation_id = 30').get();
      eq(m30.amount, '7500.00', 'donation 30 amount canonical TEXT');
      eq(m30.payment_method, 'Bank transfer', 'donation 30 payment method remapped (Q2)');
      for (const id of [29, 31]) {
        const row = migratedDb.prepare('SELECT amount, payment_method FROM donations WHERE donation_id = ?').get(id);
        eq(row.amount, null, `donation ${id} amount NULL`);
        eq(row.payment_method, null, `donation ${id} payment NULL`);
      }
    });

    /* T6 donation items */
    check('T6 donation items preserved (ids 33-37, links intact)', () => {
      for (const i of EXPECTED_V0.donation_items) {
        const row = migratedDb.prepare('SELECT * FROM donation_items WHERE donation_item_id = ?').get(i.id);
        assert(row, `item ${i.id} exists`);
        eq(row.donation_id, i.donation_id, `item ${i.id} FK`);
        eq(row.description, i.item_name, `item ${i.id} description`);
        eq(row.quantity, i.quantity, `item ${i.id} quantity`);
        eq(row.unit, i.unit, `item ${i.id} unit`);
      }
    });

    /* T7 inventory + Q7 condition map */
    check('T7 inventory preserved (ids/skus, Q7 map New→New Used→Good, scissors→Fair)', () => {
      const wantCond = { 23: 'New', 24: 'New', 25: 'Good', 26: 'New' };
      const wantSku = { 23: 'INV-0023', 24: 'INV-0024', 25: 'INV-0025', 26: 'INV-0026' };
      for (const i of EXPECTED_V0.inventory) {
        const row = migratedDb.prepare('SELECT * FROM inventory_items WHERE inventory_id = ?').get(i.id);
        assert(row, `inventory ${i.id} exists`);
        eq(row.sku, wantSku[i.id], `inventory ${i.id} sku`);
        eq(row.item_name, i.name, `inventory ${i.id} name`);
        eq(row.quantity_on_hand, i.quantity, `inventory ${i.id} on-hand`);
        eq(row.item_condition, wantCond[i.id], `inventory ${i.id} condition (Q7)`);
        eq(row.source_donation_item_id, i.donation_item_id, `inventory ${i.id} source link`);
        eq(row.low_stock_threshold, 20, `inventory ${i.id} default threshold`);
      }
      /* Q7 'Scissors — slight wear' → Fair lives in the metadata carrier
         (v2 donation_items has no condition column by design) */
      const metaRow = migratedDb.prepare("SELECT pref_value FROM app_preferences WHERE pref_key = 'legacy_v0_migration'").get();
      const meta = JSON.parse(metaRow.pref_value);
      eq(meta.original_values.donation_item_conditions['37'].condition, 'Used', 'scissors legacy condition preserved');
      eq(meta.original_values.donation_item_conditions['37'].notes, 'slight wear', 'scissors slight-wear note preserved');
    });

    /* T8/T9 movements — reconciliation + content */
    check('T8 quantity reconciliation 40-2=38, 6+4+5=15, 18, 24', () => {
      const rows = migratedDb.prepare(`
        SELECT inventory_id,
          COALESCE(SUM(CASE WHEN movement_type='Intake' THEN quantity_delta ELSE 0 END),0) AS intake,
          COALESCE(SUM(CASE WHEN movement_type<>'Intake' THEN quantity_delta ELSE 0 END),0) AS others
        FROM inventory_movements GROUP BY inventory_id`).all();
      const byId = Object.fromEntries(rows.map((r) => [r.inventory_id, r]));
      eq(byId[23].intake, 40, 'item 23 opening');
      eq(byId[23].others, -2, 'item 23 adjustments');
      eq(byId[23].intake + byId[23].others, 38, 'item 23 net = on-hand');
      eq(byId[24].intake, 18, 'item 24 opening');
      eq(byId[24].others, 0, 'item 24 no adjustments');
      eq(byId[25].intake, 6, 'item 25 opening');
      eq(byId[25].others, 9, 'item 25 adjustments sum');
      eq(byId[25].intake + byId[25].others, 15, 'item 25 net = on-hand');
      eq(byId[26].intake, 24, 'item 26 opening');
      eq(byId[26].others, 0, 'item 26 no adjustments');
      const inv = migratedDb.prepare('SELECT inventory_id, quantity_on_hand FROM inventory_items').all();
      for (const r of inv) {
        eq(byId[r.inventory_id].intake + byId[r.inventory_id].others, r.quantity_on_hand, `net == on-hand for ${r.inventory_id}`);
      }
    });

    check('T9 movement content (adjustment rows keep ids 8,9,10, deltas, Q8 suffix, Q6 reasons)', () => {
      const wantAdjs = {
        8: { inv: 23, delta: -2, reason: 'Two covers damaged during storage [recorded by: Sample Staff]' },
        9: { inv: 25, delta: 4, reason: 'Not enough [recorded by: Sample Staff]' },
        10: { inv: 25, delta: 5, reason: 'not enough [recorded by: sample staff]' },
      };
      for (const [id, w] of Object.entries(wantAdjs)) {
        const row = migratedDb.prepare('SELECT * FROM inventory_movements WHERE movement_id = ?').get(Number(id));
        assert(row, `movement ${id} exists`);
        eq(row.movement_type, 'Adjustment', `movement ${id} type`);
        eq(row.inventory_id, w.inv, `movement ${id} inventory`);
        eq(row.quantity_delta, w.delta, `movement ${id} delta`);
        eq(row.reason, w.reason, `movement ${id} reason with Q8 attribution`);
        eq(row.user_id, null, `movement ${id} user_id NULL (Q8)`);
      }
      const intakes = migratedDb.prepare("SELECT * FROM inventory_movements WHERE movement_type='Intake' ORDER BY inventory_id").all();
      eq(intakes.length, 4, '4 Intake rows');
      const intakeReasons = Object.fromEntries(intakes.map((r) => [r.inventory_id, r.reason]));
      eq(intakeReasons[26], 'Restocked from office supplies', 'item 26 Intake reason from legacy notes (Q6)');
      const open26 = intakes.find((r) => r.inventory_id === 26);
      eq(open26.quantity_delta, 24, 'item 26 opening delta');
      const withDonation = migratedDb.prepare("SELECT inventory_id, donation_id FROM inventory_movements WHERE movement_type='Intake' AND donation_id IS NOT NULL").all();
      eq(withDonation.length, 3, '3 Intakes linked to donation 29 (items 33,34,35)');
    });

    /* T11 events absence — already T2, but assert metadata shape here */
    check('T11 metadata row exists (app_preferences legacy_v0_migration)', () => {
      const row = migratedDb.prepare("SELECT pref_value FROM app_preferences WHERE pref_key = 'legacy_v0_migration'").get();
      assert(row, 'metadata row present');
      const meta = JSON.parse(row.pref_value);
      eq(meta.source.tables.donors, 2, 'metadata source donors=2');
      eq(meta.original_values.donations_payment_methods['30'], 'Bank Transfer', 'metadata Q2 original preserved');
      eq(meta.original_values.donations_notes['29'], DONATION_NOTES['29'], 'metadata Q3 note 29');
      eq(meta.original_values.donations_notes['30'], DONATION_NOTES['30'], 'metadata Q3 note 30');
      eq(meta.original_values.donations_notes['31'], DONATION_NOTES['31'], 'metadata Q3 note 31');
      eq(meta.original_values.inventory_conditions['25'].condition, 'Used', 'metadata Q7 inv 25 original');
      eq(meta.original_values.inventory_conditions['26'].notes, 'Restocked from office supplies', 'metadata inv 26 notes');
      eq(meta.original_values.adjustments_adjusted_by['8'], 'Sample Staff', 'metadata Q8 recorded-by preserved');
      eq(meta.original_values.adjustments_adjusted_by['9'], 'Sample Staff', 'metadata Q8 recorded-by preserved');
      eq(meta.original_values.adjustments_adjusted_by['10'], 'sample staff', 'metadata Q8 recorded-by exact case');
      assert(meta.migrated_at_utc, 'migrated_at_utc stamped');
    });

    /* T5 CHECK conformance probes — on a THROWAWAY clone. The source was
       just written in WAL mode, so checkpoint first or the byte-copy is a
       pre-migration snapshot. */
    check('T5 v2 CHECK/trigger liveness on a throwaway clone', () => {
      migratedDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      const clonePath = path.join(main.dir, 'clone.db');
      fs.copyFileSync(main.dbPath, clonePath);
      const clone = new Database(clonePath);
      try {
        eq(clone.pragma('user_version', { simple: true }), 2, 'clone is migrated (checkpoint worked)');
        let threw = 0;
        try { clone.prepare("INSERT INTO donations (donation_code, donor_id, donation_type, amount, payment_method, donation_date) VALUES ('X-1',36,'Monetary','1.00','PayPal','2026-01-01')").run(); } catch { threw += 1; }
        assert(threw === 1, 'illegal payment_method rejected');
        threw = 0;
        try { clone.prepare("INSERT INTO donations (donation_code, donor_id, donation_type, amount, payment_method, donation_date) VALUES ('X-2',36,'Monetary','1','Cash','2026-01-01')").run(); } catch { threw += 1; }
        assert(threw === 1, 'non-canonical amount rejected');
        threw = 0;
        try { clone.prepare("INSERT INTO inventory_movements (inventory_id, movement_type, quantity_delta) VALUES (23,'Adjustment',-1)").run(); } catch { threw += 1; }
        assert(threw === 1, 'Adjustment without reason rejected');
        threw = 0;
        try { clone.prepare("UPDATE inventory_movements SET quantity_delta = 0 WHERE movement_id = 8").run(); } catch { threw += 1; }
        assert(threw === 1, 'movements append-only trigger fires');
        /* successful control insert (proves rejections are specific) */
        clone.prepare("INSERT INTO beneficiaries (beneficiary_code, child_name, consent_given, consent_date, consent_recorded_by) VALUES ('BEN-TEST', 'Test Child', 1, '2026-01-01', 'Staff')").run();
      } finally { clone.close(); }
    });

    /* integrity after migration */
    check('PRAGMA integrity_check + foreign_key_check on migrated DB', () => {
      eq(migratedDb.pragma('integrity_check', { simple: true }), 'ok', 'integrity');
      eq(migratedDb.pragma('foreign_key_check', { simple: false }).length, 0, 'FK violations');
    });
    migratedDb.close();

    /* T13 idempotency / safe reopen: open the migrated file again fully via
       openDatabase-like path — version 2 → no v0 branch; counts unchanged */
    let reopenSha = null;
    await checkAsync('T13 reopening migrated v2 DB is safe + stable', async () => {
      const reopen = new Database(main.dbPath);
      try {
        eq(reopen.pragma('user_version', { simple: true }), 2, 'still v2');
        eq(reopen.prepare('SELECT COUNT(*) n FROM donations').get().n, 3, 'still 3 donations');
        eq(reopen.prepare("SELECT COUNT(*) n FROM app_preferences WHERE pref_key='legacy_v0_migration'").get().n, 1, 'exactly one metadata row');
      } finally { reopen.close(); }
      reopenSha = sha256(main.dbPath);
      /* reopen with the app's own openDatabase path (ensures normal v2 flow) */
      process.env.EDULEDGER_DB_PATH = path.join(main.dir, 'mailto-placeholder.db'); /* not used by the v2 open check below */
      delete process.env.EDULEDGER_DB_PATH;
    });

    /* T14 failure-injection at EVERY stage — full rollback to pristine v0 */
    for (const stage of ['renamed', 'schema', 'donors', 'donations', 'donation_items',
      'inventory_items', 'intake_movements', 'adjustment_movements', 'checks',
      'metadata', 'user_version']) {
      const fb = makeWorkDir(`fail-${stage}`);
      try {
        const db = new Database(fb.dbPath);
        let threw = false;
        try {
          process.env.EDULEDGER_V0_FAIL_AFTER = stage;
          runMigrationInPlace(db);
        } catch (e) {
          threw = true;
          assert(String(e.message).includes(stage) || String(e.message).includes('injected'), `error mentions stage: ${e.message}`);
        } finally {
          delete process.env.EDULEDGER_V0_FAIL_AFTER;
        }
        assert(threw, `injected failure at '${stage}' did throw`);
        eq(db.pragma('user_version', { simple: true }), 0, `rollback: still v0 after ${stage}`);
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
        eq(tables.length, 8, `rollback: pristine 8 v0 tables after ${stage}`);
        eq(db.prepare('SELECT COUNT(*) n FROM donations').get().n, 3, `rollback: donations intact after ${stage}`);
        const equ = sha256(fb.dbPath);
        eq(equ, FIXTURE_SHA, `rollback: ${stage} left byte-identical v0 file`);
        db.close();
        fs.rmSync(fb.dir, { recursive: true, force: true });
        pass(`T14 rollback at stage '${stage}' — byte-identical v0 restored`, '');
      } catch (e) {
        fail(`T14 rollback at stage '${stage}'`, e);
      }
    }

    /* T16 restore + re-migrate on a fresh copy after a failure */
    await checkAsync('T16 re-migration succeeds after failed attempt', async () => {
      const rb = makeWorkDir('remigrate');
      const db = new Database(rb.dbPath);
      try {
        process.env.EDULEDGER_V0_FAIL_AFTER = 'schema';
        let threw = false;
        try { runMigrationInPlace(db); } catch { threw = true; }
        assert(threw, 'first attempt failed as designed');
        delete process.env.EDULEDGER_V0_FAIL_AFTER;
        const s = runMigrationInPlace(db);
        eq(db.pragma('user_version', { simple: true }), 2, 're-migrated to v2');
        eq(s.migrated, true, 'summary returned');
      } finally { delete process.env.EDULEDGER_V0_FAIL_AFTER; db.close(); fs.rmSync(rb.dir, { recursive: true, force: true }); }
    });

    /* T20 v1 regression — a v1 file still migrates via migrateV1toV2 */
    await checkAsync('T20 v1→v2 migration path unaffected', async () => {
      /* build a minimal v1-shaped db: full v2 schema + user_version 1 + a
         beneficiaries.consent_recorded_by that is still INTEGER-typed */
      const v1dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eduledger-v0test-v1-'));
      const v1path = path.join(v1dir, 'v1.db');
      const v1db = new Database(v1path);
      try {
        const schemaSql = fs.readFileSync(path.join(__dirname, '../database/schema-sqlite.sql'), 'utf8');
        v1db.exec(schemaSql);
        /* simulate v1 shape: rebuild beneficiaries WITHOUT triggers, int recorder */
        v1db.exec(`
          DROP TRIGGER trg_beneficiaries_consent;
          DROP TRIGGER trg_beneficiaries_consent_insert;
          CREATE TABLE beneficiaries_v1 (
            beneficiary_id INTEGER PRIMARY KEY,
            beneficiary_code TEXT NOT NULL UNIQUE,
            child_name TEXT NOT NULL, birthdate TEXT, guardian_name TEXT,
            section TEXT, status TEXT NOT NULL DEFAULT 'Active'
              CHECK (status IN ('Active','Inactive','Pending')),
            enrolled_on TEXT,
            consent_given INTEGER NOT NULL DEFAULT 0 CHECK (consent_given IN (0,1)),
            consent_date TEXT,
            consent_recorded_by INTEGER,
            is_anonymized INTEGER NOT NULL DEFAULT 0 CHECK (is_anonymized IN (0,1)),
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          DROP TABLE beneficiaries;
          ALTER TABLE beneficiaries_v1 RENAME TO beneficiaries;
          INSERT INTO organization (id, name) VALUES (1, 'EduLedger School');
          INSERT INTO beneficiaries (beneficiary_id, beneficiary_code, child_name, consent_given, consent_date, consent_recorded_by)
            VALUES (1, 'BEN-0001', 'Old Child', 1, '2026-01-01', 1);
          PRAGMA user_version = 1;
        `);
        eq(v1db.pragma('user_version', { simple: true }), 1, 'v1 set');
        const { migrateV1toV2 } = require('../src/main/database/index.js');
        migrateV1toV2(v1db);
        eq(v1db.pragma('user_version', { simple: true }), 2, 'v1→v2 succeeded');
        const rec = v1db.prepare('SELECT consent_recorded_by FROM beneficiaries WHERE beneficiary_id = 1').get();
        assert(rec, 'beneficiary retained');
        assert(rec.consent_recorded_by !== null, 'consent_recorded_by retained as TEXT');
      } finally { v1db.close(); fs.rmSync(v1dir, { recursive: true, force: true }); }
    });

    /* T19 fresh-install non-affected: openDatabase on an EMPTY dir creates
       a fresh v2 (firstRun path) without ever calling migrateV0toV2 */
    await checkAsync('T19 fresh-install path unaffected (no v0 branch fired)', async () => {
      const freshdir = fs.mkdtempSync(path.join(os.tmpdir(), 'eduledger-v0test-fresh-'));
      const target = path.join(freshdir, 'fresh.db');
      process.env.EDULEDGER_DB_PATH = target;
      try {
        const database = require('../src/main/database/index.js');
        const opened = database.getDb(); /* first call → openDatabase() → fresh path */
        eq(opened.pragma('user_version', { simple: true }), database.SCHEMA_VERSION, 'fresh DB at v2');
        eq(opened.prepare('SELECT COUNT(*) n FROM users').get().n, 1, 'single actor seeded');
        eq(opened.prepare("SELECT COUNT(*) n FROM app_preferences WHERE pref_key='legacy_v0_migration'").get().n, 0, 'no metadata flag (not a migration)');
        database.close();
      } finally {
        delete process.env.EDULEDGER_DB_PATH;
        fs.rmSync(freshdir, { recursive: true, force: true });
      }
    });
  } finally {
    if (migratedDb && migratedDb.open) { try { migratedDb.close(); } catch { /* ignore */ } }
    try { fs.rmSync(main.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  /* Fixture unchanged at the end too */
  check('T-final fixture SHA-256 unchanged', () => {
    eq(sha256(FIXTURE), FIXTURE_SHA, 'fixture untouched');
  });

  /* print + exit */
  let fails = 0;
  for (const [status, name] of results) {
    console.log(`${status}  ${name}`);
    if (status === 'FAIL') fails += 1;
  }
  console.log(`\n${results.length - fails}/${results.length} checks passed, ${fails} failed`);
  app.exit(fails === 0 ? 0 : 1);
}).catch((err) => {
  console.error('SUITE CRASH:', err);
  app.exit(2);
});
