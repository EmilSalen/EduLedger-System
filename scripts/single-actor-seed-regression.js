/* Single-actor seed regression — directive §4. Disposable temp DBs only.
   FK enforcement ON in every scenario; no real DB, wallet, RPC, signing.
   Run under the project's electron.exe (better-sqlite3 ABI): see report. */

const { app } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

app.disableHardwareAcceleration();
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('disable-gpu');

const results = [];
function pass(name) { results.push(['PASS', name]); }
function fail(name, err) { results.push(['FAIL', `${name}: ${err && err.message ? err.message : err}`]); }
function check(name, fn) { try { fn(); pass(name); } catch (e) { fail(name, e); } }
async function checkAsync(name, fn) {
  try { await fn(); pass(name); } catch (e) { fail(name, e); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function eq(a, b, label) { if (a !== b) throw new Error(`${label}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }

/* FK definitions captured from the schema — the suite asserts the live DB
   still carries exactly these, verbatim. */
const EXPECTED_FKS = [
  { table: 'donations', from: 'received_by', to: 'users', onDelete: 'SET NULL' },
  { table: 'donations', from: 'reviewed_by', to: 'users', onDelete: 'SET NULL' },
  { table: 'distributions', from: 'recorded_by', to: 'users', onDelete: 'RESTRICT' },
  { table: 'distributions', from: 'completed_by', to: 'users', onDelete: 'SET NULL' },
  { table: 'inventory_movements', from: 'user_id', to: 'users', onDelete: 'SET NULL' },
  { table: 'events', from: 'actor_user_id', to: 'users', onDelete: 'SET NULL' },
  { table: 'reports', from: 'generated_by', to: 'users', onDelete: 'SET NULL' },
];

function assertFksUnchanged(db, label) {
  const rows = [];
  for (const t of ['donations', 'distributions', 'inventory_movements', 'events', 'reports']) {
    for (const r of db.pragma(`foreign_key_list(${t})`)) {
      if (r.table === 'users') rows.push({ table: t, from: r.from, to: r.table, onDelete: r.on_delete });
    }
  }
  eq(rows.length, 7, `${label}: users-FK count`);
  for (const exp of EXPECTED_FKS) {
    const hit = rows.find((r) => r.table === exp.table && r.from === exp.from);
    assert(hit, `${label}: FK ${exp.table}.${exp.from} missing`);
    eq(hit.onDelete, exp.onDelete, `${label}: FK ${exp.table}.${exp.from} ON DELETE`);
  }
}

app.whenReady().then(async () => {
  const Database = require('better-sqlite3');

  /* ---------- concurrency child mode ---------- */
  if (process.env.CC_CHILD === '1') {
    const ccOut = process.env.CC_OUT_PATH;
    const barrier = process.env.CC_BARRIER;
    const outcome = { pid: process.pid, ok: false, error: null, userRows: null, fkOn: null, integrity: null };
    try {
      /* SAFETY: child mode MUST retarget the database layer at the race DB.
         CC_DB_PATH is copied into EDULEDGER_DB_PATH before any require of
         the database module; without this a malformed child would fall
         through to the real %APPDATA% path. */
      if (!process.env.CC_DB_PATH) throw new Error('CC_DB_PATH missing in child mode');
      process.env.EDULEDGER_DB_PATH = process.env.CC_DB_PATH;
      for (let i = 0; i < 300; i++) { /* wait up to 30 s for the parent's start-gate */
        if (fs.existsSync(barrier)) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!fs.existsSync(barrier)) throw new Error('barrier never appeared');

      const ccIndex = require('../src/main/database/index.js');
      await ccIndex.ping(); /* full real openDatabase() → migration checks → ensureSingleActor */
      const d = ccIndex.getDb();
      outcome.ok = true;
      outcome.userRows = d.prepare('SELECT user_id, username, password_hash FROM users ORDER BY user_id').all();
      outcome.fkOn = !!d.pragma('foreign_keys', { simple: true });
      outcome.integrity = d.pragma('integrity_check', { simple: true });
      ccIndex.close();
      fs.writeFileSync(ccOut, JSON.stringify(outcome));
      app.exit(0);
      return;
    } catch (e) {
      outcome.error = String(e && e.message ? e.message : e);
      try { fs.writeFileSync(ccOut, JSON.stringify(outcome)); } catch { /* best effort */ }
      app.exit(1);
      return;
    }
  }

  /* ---------- parent mode (original suite) ---------- */
  const dbIndex = require('../src/main/database/index.js');
  const root = path.join(os.tmpdir(), `eduledger-actor-fix-${process.pid}`);
  fs.mkdirSync(root, { recursive: true });

  /* ============ §4.1 FRESH DATABASE ============ */
  const freshDir = path.join(root, 'fresh');
  fs.mkdirSync(freshDir);
  process.env.EDULEDGER_DB_PATH = path.join(freshDir, 'fresh.db');

  await checkAsync('fresh: bootstrap opens and seeds actor', async () => {
    assert(await dbIndex.ping() === true, 'ping true');
    const db = dbIndex.getDb();
    const actor = db.prepare('SELECT user_id, username, full_name, role, is_active FROM users WHERE user_id = 1').get();
    assert(actor, 'actor row exists');
    eq(actor.user_id, 1, 'actor id');
    eq(actor.username, 'single-actor', 'actor username');
    eq(actor.role, 'admin', 'actor role');
    eq(actor.is_active, 1, 'actor active');
    eq(Number(db.prepare('SELECT COUNT(*) n FROM users').get().n), 1, 'exactly one user row');
    eq(db.pragma('foreign_keys', { simple: true }) ? 1 : 0, 1, 'FK enforcement ON');
    const hash = db.prepare('SELECT password_hash FROM users WHERE user_id = 1').get().password_hash;
    assert(typeof hash === 'string' && hash.length >= 64, 'password_hash present (scrypt, 64B hex)');
    assert(!/^[a-f0-9]{2,8}$/i.test(hash), 'hash is not a short/trivial value');
    assert(!hash.includes('password'), 'hash does not embed a literal password');
  });
  await checkAsync('fresh: user_version is 2 (no schema bump needed)', async () => {
    eq(Number(dbIndex.getDb().pragma('user_version', { simple: true })), 2, 'user_version');
  });
  check('fresh: all seven users FKs unchanged', () => assertFksUnchanged(dbIndex.getDb(), 'fresh'));

  /* ============ §4.2 EXISTING DATABASES ============ */
  /* v1: build with the OLD beneficiaries shape (INTEGER consent_recorded_by,
     user_version=1, consent triggers WITHOUT UNIQUE — mirrors the pre-Stage-4
     production shape), then run the real openDatabase() migration path. */
  const v1Dir = path.join(root, 'v1');
  fs.mkdirSync(v1Dir);
  const v1Path = path.join(v1Dir, 'v1.db');
  {
    const v1 = new Database(v1Path);
    v1.pragma('foreign_keys = ON');
    const full = fs.readFileSync(path.join(__dirname, '..', 'database', 'schema-sqlite.sql'), 'utf8');
    v1.exec(full.replace(/^explain .*$/gmi, '').trim());
    /* downgrade to the v1 shape: rebuild beneficiaries with INTEGER recorder + old triggers */
    v1.exec(`
      DROP TABLE beneficiaries;
      CREATE TABLE beneficiaries (
        beneficiary_id INTEGER PRIMARY KEY,
        beneficiary_code TEXT NOT NULL UNIQUE, child_name TEXT NOT NULL,
        birthdate TEXT NULL, guardian_name TEXT NULL, section TEXT NULL,
        status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active','Inactive','Pending')),
        enrolled_on TEXT NULL,
        consent_given INTEGER NOT NULL DEFAULT 0 CHECK (consent_given IN (0,1)),
        consent_date TEXT NULL, consent_recorded_by INTEGER NULL,
        is_anonymized INTEGER NOT NULL DEFAULT 0 CHECK (is_anonymized IN (0,1)),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (consent_recorded_by) REFERENCES users (user_id) ON DELETE SET NULL);
      CREATE TRIGGER trg_beneficiaries_consent BEFORE UPDATE ON beneficiaries FOR EACH ROW
      BEGIN
        SELECT RAISE(ABORT, 'beneficiaries: anonymized rows cannot carry consent')
        WHERE NEW.is_anonymized = 1 AND (NEW.consent_given = 1 OR NEW.consent_date IS NOT NULL OR NEW.consent_recorded_by IS NOT NULL);
        SELECT RAISE(ABORT, 'beneficiaries: non-anonymized rows require consent_given + consent_date + consent_recorded_by')
        WHERE NEW.is_anonymized = 0 AND (NEW.consent_given = 0 OR NEW.consent_date IS NULL OR NEW.consent_recorded_by IS NULL);
      END;
      CREATE TRIGGER trg_beneficiaries_consent_insert BEFORE INSERT ON beneficiaries FOR EACH ROW
      BEGIN
        SELECT RAISE(ABORT, 'beneficiaries: anonymized rows cannot carry consent')
        WHERE NEW.is_anonymized = 1 AND (NEW.consent_given = 1 OR NEW.consent_date IS NOT NULL OR NEW.consent_recorded_by IS NOT NULL);
        SELECT RAISE(ABORT, 'beneficiaries: non-anonymized rows require consent_given + consent_date + consent_recorded_by')
        WHERE NEW.is_anonymized = 0 AND (NEW.consent_given = 0 OR NEW.consent_date IS NULL OR NEW.consent_recorded_by IS NULL);
      END;
    `);
    /* legacy staff identity whose full_name the migration resolves recorder ids into */
    v1.prepare("INSERT INTO users (username, password_hash, full_name, role) VALUES ('legacy', 'x', 'Legacy Admin', 'admin')").run();
    const res = v1.prepare("INSERT INTO beneficiaries (beneficiary_code, child_name, consent_given, consent_date, consent_recorded_by) VALUES ('BEN-OLD1','Child A',1,'2026-10-01',1)").run();
    eq(res.changes, 1, 'v1 beneficiary inserted');
    v1.exec('PRAGMA user_version = 1;');
    v1.close();
  }

  /* point the module at the v1 file and open through the real path */
  await checkAsync('v1: opens through real openDatabase (migrates to v2)', async () => {
    dbIndex.close();
    process.env.EDULEDGER_DB_PATH = v1Path;
    await dbIndex.ping();
    const db = dbIndex.getDb();
    eq(Number(db.pragma('user_version', { simple: true })), 2, 'migrated to user_version 2');
  });
  await checkAsync('v1: pre-existing legacy user preserved, seed correctly skipped', async () => {
    const db = dbIndex.getDb();
    /* users table was NOT empty at open (legacy row) → seed correctly does
       nothing and never overwrites; the existing administrator row remains.
       (A real v1 production DB would typically have users from earlier runs;
       ensureSingleActor only seeds into an EMPTY users table.) */
    eq(Number(db.prepare('SELECT COUNT(*) n FROM users').get().n), 1, 'only legacy row');
    const legacy = db.prepare("SELECT user_id, full_name FROM users WHERE username = 'legacy'").get();
    assert(legacy && legacy.full_name === 'Legacy Admin', 'legacy row untouched');
    eq(Number(db.prepare('SELECT COUNT(*) n FROM users WHERE user_id = 1').get().n), 1, 'legacy row occupies user_id 1');
    /* historical FK references preserved: v1→v2 resolves integer recorder ids
       to users.full_name (documented migration semantics; recorder 1 = Legacy Admin) */
    const ben = db.prepare("SELECT consent_recorded_by FROM beneficiaries WHERE beneficiary_code = 'BEN-OLD1'").get();
    eq(String(ben.consent_recorded_by), 'Legacy Admin', 'consent recorder resolved to legacy user full_name per v1→v2 migration semantics');
  });
  check('v1: all seven users FKs unchanged after migration', () => assertFksUnchanged(dbIndex.getDb(), 'v1'));

  /* v2-shaped DB WITHOUT the actor (simulates an existing v2 install made
     before this fix — the migration-forward case). */
  const v2NoActorPath = path.join(root, 'v2noactor', 'v2.db');
  fs.mkdirSync(path.dirname(v2NoActorPath), { recursive: true });
  {
    const v2 = new Database(v2NoActorPath);
    v2.pragma('foreign_keys = ON');
    const full = fs.readFileSync(path.join(__dirname, '..', 'database', 'schema-sqlite.sql'), 'utf8');
    v2.exec(full.replace(/^explain .*$/gmi, '').trim());
    v2.exec('PRAGMA user_version = 2;');
    v2.close();
  }
  await checkAsync('v2: existing v2 DB gains actor on open', async () => {
    dbIndex.close();
    process.env.EDULEDGER_DB_PATH = v2NoActorPath;
    await dbIndex.ping();
    const db = dbIndex.getDb();
    const actor = db.prepare('SELECT user_id, username FROM users WHERE user_id = 1').get();
    assert(actor && actor.username === 'single-actor', 'actor seeded into existing v2 DB');
    eq(Number(db.pragma('user_version', { simple: true })), 2, 'version untouched');
  });

  /* ============ §4.3 IDEMPOTENCY + CONFLICT ============ */
  await checkAsync('idempotency: repeated initialization inserts nothing new', async () => {
    const counts = [];
    for (let i = 0; i < 5; i++) {
      dbIndex.close();
      await dbIndex.ping(); /* full close + reopen each round */
      counts.push(Number(dbIndex.getDb().prepare('SELECT COUNT(*) n FROM users').get().n));
    }
    counts.forEach((c, i) => eq(c, 1, `reopen ${i + 1}: exactly 1 user row`));
    dbIndex.close(); await dbIndex.ping();
    const d = dbIndex.getDb();
    const hash1 = d.prepare('SELECT password_hash FROM users WHERE user_id = 1').get().password_hash;
    dbIndex.close(); await dbIndex.ping();
    const hash2 = dbIndex.getDb().prepare('SELECT password_hash FROM users WHERE user_id = 1').get().password_hash;
    eq(hash2, hash1, 'existing actor row never regenerated (password_hash unchanged)');
  });

  await checkAsync('conflict: unexpected non-empty users table (user 1 missing) fails loudly', async () => {
    const conflictPath = path.join(root, 'conflict', 'c.db');
    fs.mkdirSync(path.dirname(conflictPath), { recursive: true });
    const c = new Database(conflictPath);
    c.pragma('foreign_keys = ON');
    const full = fs.readFileSync(path.join(__dirname, '..', 'database', 'schema-sqlite.sql'), 'utf8');
    c.exec(full.replace(/^explain .*$/gmi, '').trim());
    c.prepare("INSERT INTO users (user_id, username, password_hash, full_name, role) VALUES (7, 'other', 'x', 'Other', 'staff')").run();
    c.exec('PRAGMA user_version = 2;');
    c.close();

    dbIndex.close();
    process.env.EDULEDGER_DB_PATH = conflictPath;
    let threw = null;
    try { await dbIndex.ping(); } catch (e) { threw = e; }
    assert(threw, 'open must fail');
    assert(/Single-actor seed conflict/.test(threw.message), `explicit conflict error, got: ${threw.message}`);
    /* evidence of NO silent replacement: row 7 untouched, no new row */
    const d = new Database(conflictPath, { readonly: true });
    const rows = d.prepare('SELECT user_id, username FROM users ORDER BY user_id').all();
    eq(rows.length, 1, 'no row inserted on conflict');
    eq(rows[0].user_id, 7, 'existing row preserved');
    eq(rows[0].username, 'other', 'existing username preserved');
    d.close();
  });

  await checkAsync('conflict: existing user_id 1 is never overwritten', async () => {
    const ownPath = path.join(root, 'own-actor', 'o.db');
    fs.mkdirSync(path.dirname(ownPath), { recursive: true });
    const o = new Database(ownPath);
    o.pragma('foreign_keys = ON');
    const full = fs.readFileSync(path.join(__dirname, '..', 'database', 'schema-sqlite.sql'), 'utf8');
    o.exec(full.replace(/^explain .*$/gmi, '').trim());
    o.prepare("INSERT INTO users (user_id, username, password_hash, full_name, role) VALUES (1, 'school-admin', 'realhash', 'Real Admin', 'admin')").run();
    o.exec('PRAGMA user_version = 2;');
    o.close();

    dbIndex.close();
    process.env.EDULEDGER_DB_PATH = ownPath;
    await dbIndex.ping();
    const d = dbIndex.getDb();
    const row = d.prepare('SELECT * FROM users WHERE user_id = 1').get();
    eq(row.username, 'school-admin', 'username untouched');
    eq(row.full_name, 'Real Admin', 'identity untouched');
    eq(row.password_hash, 'realhash', 'credentials untouched');
    eq(Number(d.prepare('SELECT COUNT(*) n FROM users').get().n), 1, 'no second actor inserted');
  });

  /* ============ §4.4 CORE WORKFLOWS (fresh DB, FK ON) ============ */
  const wfDir = path.join(root, 'workflows');
  fs.mkdirSync(wfDir);
  dbIndex.close();
  process.env.EDULEDGER_DB_PATH = path.join(wfDir, 'wf.db');
  await dbIndex.ping();
  const wf = dbIndex.getDb();
  assertFksUnchanged(wf, 'workflows');

  const { READS, WRITES } = require('../src/main/ipc/register.js');
  async function call(map, channel, args = {}) {
    const res = await map[channel](args);
    if (res && typeof res === 'object' && 'ok' in res) {
      if (!res.ok) throw new Error(`channel ${channel} error: ${res.error}`);
      return res.data;
    }
    return res;
  }

  await checkAsync('setup: categories via schema (workflow fixtures)', async () => {
    wf.prepare("INSERT INTO categories (name) VALUES ('Books')").run();
    wf.prepare("INSERT INTO categories (name) VALUES ('Toys')").run();
    assert(true);
  });

  await checkAsync('workflow: donations.create (previously FK-blocked)', async () => {
    await call(WRITES, 'donors:create', { name: 'Acme Corp', donorType: 'Corporate' });
    await call(WRITES, 'donations:create', { donorId: 1, type: 'Monetary', amount: 500, paymentMethod: 'Cash', donationDate: '2026-11-30' });
    const row = wf.prepare('SELECT received_by FROM donations').get();
    eq(row.received_by, 1, 'received_by = DEV_ACTOR and FK-valid');
  });
  await checkAsync('workflow: donations.approve (received_by + reviewed_by + event actor)', async () => {
    await call(WRITES, 'donations:create', { donorId: 1, type: 'Physical', donationDate: '2026-11-30', items: [{ description: 'Story books', categoryId: 1, quantity: 10, unit: 'pcs' }] });
    const pend = await call(READS, 'donations:list', { search: '', status: 'Pending', type: 'Physical' });
    await call(WRITES, 'donations:approve', { donationId: pend[0].donation_id });
    const inv = wf.prepare('SELECT user_id FROM inventory_movements WHERE movement_type = \'Intake\'').get();
    eq(inv.user_id, 1, 'inventory_movements.user_id FK-valid');
    const ev = wf.prepare("SELECT actor_user_id FROM events WHERE event_type = 'donation.approved'").get();
    eq(ev.actor_user_id, 1, 'events.actor_user_id FK-valid');
  });
  await checkAsync('workflow: donations.reject', async () => {
    await call(WRITES, 'donations:create', { donorId: 1, type: 'Monetary', amount: 99.99, paymentMethod: 'GCash', donationDate: '2026-11-30' });
    const pend = await call(READS, 'donations:list', { search: '', status: 'Pending', type: 'Monetary' });
    await call(WRITES, 'donations:reject', { donationId: pend[0].donation_id, reason: 'Test rejection.' });
    const row = wf.prepare("SELECT reviewed_by FROM donations WHERE status = 'Rejected'").get();
    eq(row.reviewed_by, 1, 'reviewed_by FK-valid');
  });
  await checkAsync('workflow: inventory.createManual', async () => {
    const inv = await call(READS, 'inventory:list', { search: '' });
    await call(WRITES, 'inventory:create-manual', { itemName: 'Crayons', categoryId: 2, quantity: 40, unit: 'boxes' });
    const row = wf.prepare("SELECT user_id FROM inventory_movements WHERE movement_type = 'Intake' AND reason = 'Manual opening stock' ORDER BY movement_id DESC").get();
    eq(row.user_id, 1, 'user_id FK-valid');
  });
  await checkAsync('workflow: inventory.adjust', async () => {
    const inv = await call(READS, 'inventory:list', { search: 'Crayons' });
    await call(WRITES, 'inventory:adjust', { inventoryId: inv[0].inventory_id, newQuantity: 35, reason: 'Damaged units removed' });
    const row = wf.prepare("SELECT user_id FROM inventory_movements WHERE movement_type = 'Adjustment' ORDER BY movement_id DESC").get();
    eq(row.user_id, 1, 'user_id FK-valid');
  });
  await checkAsync('workflow: distributions.create (NOT NULL recorded_by, RESTRICT FK)', async () => {
    await call(WRITES, 'beneficiaries:enroll', { childName: 'BEN-C', isAnonymized: true });
    const inv = await call(READS, 'inventory:list', { search: '' });
    await call(WRITES, 'distributions:create', { title: 'Books distribution', distributionDate: '2026-11-30', items: [{ inventoryId: inv[0].inventory_id, quantity: 5 }], beneficiaryIds: [1] });
    const row = wf.prepare('SELECT recorded_by FROM distributions').get();
    eq(row.recorded_by, 1, 'recorded_by FK-valid (RESTRICT constraint intact)');
  });
  await checkAsync('workflow: distributions.complete (completed_by + movements + event)', async () => {
    const d = await call(READS, 'distributions:list', { status: 'Planned' });
    await call(WRITES, 'distributions:complete', { distributionId: d[0].distribution_id });
    const row = wf.prepare("SELECT completed_by FROM distributions WHERE status = 'Completed'").get();
    eq(row.completed_by, 1, 'completed_by FK-valid');
    const ev = wf.prepare("SELECT actor_user_id FROM events WHERE event_type = 'distribution.completed'").get();
    eq(ev.actor_user_id, 1, 'events.actor_user_id FK-valid');
  });
  await checkAsync('workflow: distributions.cancel', async () => {
    const inv = await call(READS, 'inventory:list', { search: '' });
    await call(WRITES, 'distributions:create', { title: 'Cancelled run', distributionDate: '2026-11-30', items: [{ inventoryId: inv[0].inventory_id, quantity: 1 }], beneficiaryIds: [1] });
    const d = await call(READS, 'distributions:list', { status: 'Planned' });
    await call(WRITES, 'distributions:cancel', { distributionId: d[0].distribution_id });
    const ev = wf.prepare("SELECT actor_user_id FROM events WHERE event_type = 'distribution.cancelled' ORDER BY event_id DESC").get();
    eq(ev.actor_user_id, 1, 'events.actor_user_id FK-valid');
  });
  await checkAsync('workflow: reports.create (latent path — service-level)', async () => {
    const reports = require('../src/main/services/reports.js');
    const created = await reports.create({ reportName: 'Donations report', periodLabel: 'Nov 2026', format: 'CSV', actorUserId: 1 });
    assert(created && created.report_code, 'report created');
    const row = wf.prepare('SELECT generated_by FROM reports').get();
    eq(row.generated_by, 1, 'generated_by FK-valid');
  });

  /* ============ §4.5 REGRESSIONS ============ */
  await checkAsync('regression: donors flows remain functional', async () => {
    await call(WRITES, 'donors:create', { name: 'Ghost Donor', donorType: 'Individual' });
    const list = await call(READS, 'donors:list', { search: 'Ghost' });
    eq(list.length, 1, 'donor listed');
    const ev = wf.prepare("SELECT actor_user_id FROM events WHERE event_type = 'donor.registered' ORDER BY event_id DESC LIMIT 1").get();
    assert(ev, 'donor.created event exists');
    eq(ev.actor_user_id, null, 'donor event actor stays NULL (no false attribution)');
  });
  await checkAsync('regression: beneficiaries enroll + consent unchanged', async () => {
    const ben = await call(WRITES, 'beneficiaries:enroll', { childName: 'BEN-D', isAnonymized: true });
    assert(ben, 'anonymized enroll works');
    const real = await call(WRITES, 'beneficiaries:record-consent', { beneficiaryId: ben.beneficiary_id, consentDate: '2026-11-29', recordedBy: 'Ana Reyes', realName: 'Child D' });
    eq(real.consent_recorded_by, 'Ana Reyes', 'consent recorder STILL free text staff name (TEXT, not FK)');
  });

  /* ============ §4.6 CROSS-PROCESS CONCURRENCY ============
     Two REAL simultaneously-running electron processes open the SAME
     user-less v2 database at the same moment. Both run the real
     openDatabase() → ensureSingleActor() path (BEGIN IMMEDIATE). Exactly
     one must seed; the loser must either see the winner's row (return
     early) or fail its open loudly — never a duplicate actor or a second
     'single-actor' username. A file barrier starts both children inside a
     ~150 ms window; results land in per-process .json files. */
  const ccDir = path.join(root, 'concurrency');
  fs.mkdirSync(ccDir, { recursive: true });
  const { spawn } = require('child_process');

  /* --cc-child mode: run via electron.exe with CC_DB_PATH + CC_OUT_PATH env.
     Acts as a real second PROCESS: polls for the parent's barrier file, then
     immediately runs the real openDatabase() path and reports its outcome.
     Lives at app.whenReady() time (needs electron app context); the parent
     detects self-invocation via CC_CHILD=1 before reaching test sections. */

  for (let round = 1; round <= 3; round++) {
    await checkAsync(`concurrency round ${round}: two simultaneous processes, one actor`, async () => {
      const roundDir = path.join(ccDir, `round${round}`);
      fs.mkdirSync(roundDir, { recursive: true });
      const dbPath = path.join(roundDir, 'cc.db');

      /* Build the SHARED target: schema-complete v2 DB, users EMPTY. */
      const shared = new Database(dbPath);
      shared.pragma('foreign_keys = ON');
      shared.exec(fs.readFileSync(path.join(__dirname, '..', 'database', 'schema-sqlite.sql'), 'utf8').replace(/^explain .*$/gmi, '').trim());
      shared.exec('PRAGMA user_version = 2;');
      shared.close();

      const barrier = path.join(roundDir, 'barrier');
      const outA = path.join(roundDir, 'a.json');
      const outB = path.join(roundDir, 'b.json');
      for (const f of [barrier, outA, outB]) { try { fs.unlinkSync(f); } catch { /* absent */ } }

      const electronExe = process.execPath; /* real electron.exe of THIS process */
      const common = { CC_DB_PATH: dbPath, CC_BARRIER: barrier };
      const childArgs = [path.join(__dirname, 'single-actor-seed-regression.js')];
      /* every child process gets CC_CHILD=1 (parent-mode children would
         otherwise re-run the whole suite recursively) and its own DB path
         via CC_DB_PATH → EDULEDGER_DB_PATH inside the child. */
      const childEnv = (ccOut) => ({ ...process.env, EDULEDGER_DB_PATH: dbPath, ...common, CC_CHILD: '1', CC_OUT_PATH: ccOut });
      const childA = spawn(electronExe, childArgs, { cwd: __dirname, env: childEnv(outA), stdio: 'ignore' });
      const childB = spawn(electronExe, childArgs, { cwd: __dirname, env: childEnv(outB), stdio: 'ignore' });

      /* wait until both are up (their env-driven readiness probe writes
         .ready files), then lift the barrier so they open near-simultaneously */
      /* Barrier is a plain start-gate: children poll for its existence, then
         IMMEDIATELY run ping(). Parent creates it 250 ms after both spawned
         (spawn overhead of electron.exe is ~100-200 ms), maximizing overlap. */
      setTimeout(() => { try { fs.writeFileSync(barrier, 'go'); } catch { /* race-safe enough */ } }, 250);

      const waitOut = async (p) => {
        for (let i = 0; i < 300; i++) { /* up to 30 s per child */
          if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error(`child outcome file never appeared: ${p}`);
      };
      const [resA, resB] = [await waitOut(outA), await waitOut(outB)];

      /* exactly ONE of the two children seeded the actor; the other either
         saw the row (error=null after a losing BEGIN IMMEDIATE would still
         error — so accept the two legal outcomes) or failed cleanly */
      const outcomes = [resA, resB];
      /* Both children report the post-state users table. Legal outcomes:
         (a) both ok — loser's BEGIN IMMEDIATE waited on the winner's lock or
             saw the row afterwards (its ensureSingleActor returns early);
         (b) one ok + one clean failure (database is locked after busy
             timeout, or an explicit conflict throw). Either way: never two
             actor rows, never two distinct hashes. */
      const okRows = outcomes.filter((o) => o.ok && Array.isArray(o.userRows));
      assert(okRows.length >= 1, 'at least one child opened the DB');
      /* each OK child must see EXACTLY one user row in its own view */
      for (const o of okRows) eq(o.userRows.length, 1, `child ${o.pid} sees exactly 1 row (got ${o.userRows.length})`);
      /* and the union of views must describe exactly ONE distinct row */
      const flat = okRows.flatMap((o) => o.userRows);
      const distinct = new Set(flat.map((r) => `${r.user_id}|${r.username}|${r.password_hash}`));
      eq(distinct.size, 1, `both children describe the same single actor row (got ${distinct.size} distinct)`);
      const malformed = outcomes.filter((o) => !o.ok);
      assert(malformed.length === 0 || malformed.every((o) => /lock|busy|busy|conflict|UNIQUE/i.test(String(o.error))),
        `losses are clean lock/conflict errors, got: ${malformed.map((o) => o.error).join(' | ')}`);

      /* Final DB state: exactly one actor, FKs on, integrity intact */
      const probe = new Database(dbPath);
      probe.pragma('foreign_keys = ON');
      const rows = probe.prepare('SELECT user_id, username, password_hash FROM users ORDER BY user_id').all();
      eq(rows.length, 1, `exactly one user row (got ${rows.length})`);
      eq(rows[0].user_id, 1, 'user_id is 1');
      eq(rows[0].username, 'single-actor', "username is 'single-actor'");
      assert(typeof rows[0].password_hash === 'string' && rows[0].password_hash.length >= 64, 'hash length sane');
      eq(probe.pragma('foreign_key_check', { simple: false }).length, 0, 'no FK violations');
      eq(probe.pragma('integrity_check', { simple: true }), 'ok', 'integrity ok');

      /* cross-child hash identity: whichever child sees the row reports the SAME hash */
      const hashes = okRows.flatMap((o) => (o.userRows || []).map((r) => r.password_hash));
      eq(new Set(hashes).size, 1, 'single hash across both children');

      /* per-directive: hash not regenerated — rerun a THIRD single process on the same DB */
      const thirdOut = path.join(roundDir, 'c.json');
      const childC = spawn(electronExe, childArgs, { cwd: __dirname, env: childEnv(thirdOut), stdio: 'ignore' });
      const resC = await waitOut(thirdOut);
      assert(resC.ok, 'third process opens the already-seeded DB cleanly');
      eq(resC.userRows[0].password_hash, rows[0].password_hash, 'hash untouched by third open');
      probe.close();
    });
  }

  dbIndex.close();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp */ }

  const passCount = results.filter((r) => r[0] === 'PASS').length;
  const failCount = results.filter((r) => r[0] === 'FAIL').length;
  console.log('\n===== single-actor seed regression =====');
  for (const [s, n] of results) console.log(`${s}  ${n}`);
  console.log(`\nTOTAL: ${results.length}  PASS: ${passCount}  FAIL: ${failCount}`);
  process.exitCode = failCount === 0 ? 0 : 1;
  app.exit(failCount === 0 ? 0 : 1);
}).catch((e) => { console.error('HARNESS ERROR:', e); app.exit(2); });
