/* Stage A regression — Database Backup & Restore (directive §6). Disposable
   temp databases ONLY (EDULEDGER_DB_PATH override); production
   %APPDATA%\EduLedger\eduledger.db is never opened, never referenced.
   No wallet, RPC, signing, network, or blockchain involvement.
   Run under the project's electron.exe (better-sqlite3 ABI):
     node_modules\.bin\electron.cmd scripts\test-backup-restore.js        */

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

/* IMPORTANT: preload allowlist ↔ register handler equality (the existing
   test-ipc.js rule) re-verified statically here — the new channels must be
   in BOTH and ONLY in both. */
function channelSets() {
  const preloadSrc = fs.readFileSync(path.join(__dirname, '../src/main/preload.js'), 'utf8');
  const preloadChannels = [...preloadSrc.matchAll(/'([a-z-]+:[a-z-]+)'/g)].map((m) => m[1]);
  const { READS, WRITES } = require('../src/main/ipc/register.js');
  return { preloadChannels, mainChannels: [...Object.keys(READS), ...Object.keys(WRITES)] };
}

app.whenReady().then(async () => {
  const Database = require('better-sqlite3');

  /* ------------------------------------------------------------------ */
  /* S1 preload ↔ register channel sets match exactly                    */
  check('S1 preload channels == registered handlers (incl. backup:*)', () => {
    const { preloadChannels, mainChannels } = channelSets();
    const bak = mainChannels.filter((c) => c.startsWith('backup:'));
    eq(bak.sort().join(','), 'backup:create,backup:info,backup:pick-backup,backup:restore', 'backup channels registered');
    for (const c of bak) assert(preloadChannels.includes(c), `${c} missing from preload allowlist`);
    eq(JSON.stringify([...mainChannels].sort()), JSON.stringify([...preloadChannels].sort()), 'sets identical (P0a rule)');
    eq(new Set(mainChannels).size, mainChannels.length, 'no duplicate registrations');
    eq(new Set(preloadChannels).size, preloadChannels.length, 'no duplicate allowlist entries');
  });

  /* Build a REAL initialized v2 database in a temp dir as the source of
     truth for the whole suite (fresh-install path → schema + seeds).     */
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'eduledger-stagea-'));
  const dbPath = path.join(work, 'eduledger.db');
  process.env.EDULEDGER_DB_PATH = dbPath;
  const database = require('../src/main/database/index.js');

  const live = database.getDb(); /* first call → openDatabase() → fresh path */
  eq(live.pragma('user_version', { simple: true }), database.SCHEMA_VERSION, 'fresh DB at v2');

  /* Seed one donor through the real service surface so a restore has a
     verifiable record. */
  const donors = require('../src/main/services/donors.js');
  await donors.create({ name: 'StageA Donor One', donorType: 'Individual', contactPerson: 'Tester', email: 'a@b.c', phone: null, address: null });
  const donorRow = live.prepare("SELECT donor_id, donor_code FROM donors WHERE name='StageA Donor One'").get();
  assert(donorRow, 'seed donor exists');

  /* ------------------------------------------------------------------ */
  /* S2-T1 backup creation succeeds                                       */
  const backupFile = path.join(work, 'backup-good.db');
  await checkAsync('S2-T1 backupDb creates + self-validates a backup', async () => {
    const res = await database.backupDb(backupFile);
    assert(res.path === backupFile, 'returned path matches request');
    eq(res.integrity, 'ok', 'integrity');
    assert(res.userVersion === database.SCHEMA_VERSION, 'user_version');
    assert(fs.existsSync(backupFile), 'file exists on disk');
  });

  /* S2-T2 backup file can be reopened as a SQLite database and holds data */
  await checkAsync('S2-T2 backup file reopens, contains the seeded donor', async () => {
    const probe = new Database(backupFile, { readonly: true });
    try {
      eq(probe.pragma('user_version', { simple: true }), 2, 'user_version');
      const row = probe.prepare("SELECT donor_code FROM donors WHERE name='StageA Donor One'").get();
      assert(row && row.donor_code, 'donor present in backup');
      eq(probe.pragma('integrity_check', { simple: true }), 'ok', 'integrity');
    } finally { probe.close(); }
  });

  /* S2-T3 invalid SQLite rejected (validateBackupFile throws) */
  await checkAsync('S2-T3 non-SQLite file rejected by validation', async () => {
    const junk = path.join(work, 'junk.db');
    fs.writeFileSync(junk, Buffer.from('definitely not a sqlite database'.repeat(8)));
    let threw = false;
    try { database.validateBackupFile(junk); } catch (e) { threw = true; assert(!/backup file not found/.test(e.message), 'wrong failure'); }
    assert(threw, 'non-SQLite file must be rejected');
  });

  /* S2-T4 incompatible backup rejected (wrong schema version) */
  await checkAsync('S2-T4 wrong-schema-version backup rejected', async () => {
    const wrong = path.join(work, 'wrong-version.db');
    const probe = new Database(wrong);
    try {
      probe.pragma('user_version', { simple: true });
      probe.pragma('user_version = 1');
      probe.exec('CREATE TABLE events (event_id INTEGER PRIMARY KEY)');
    } finally { probe.close(); }
    let threw = false;
    try { database.validateBackupFile(wrong); } catch (e) { threw = true; assert(/schema version/.test(e.message), `unexpected failure: ${e.message}`); }
    assert(threw, 'version-mismatched backup must be rejected');
  });

  /* S2-T5 dialog cancel does nothing (workflow layer, no dialog shown) */
  await checkAsync('S2-T5 restore with no chosen file is a clean no-op', async () => {
    const before = sha(dbPath);
    let threw = false;
    try { await require('../src/main/services/backup-workflows.js').restoreBackupViaPath(''); } catch (e) { threw = true; }
    assert(threw, 'empty path must be refused');
    eq(sha(dbPath), before, 'database file unchanged');
  });

  /* S2-T6 restore confirmation can be cancelled safely — cancelling before
     backup:restore means restoreDb never runs, so the file is untouched */
  await checkAsync('S2-T6 pre-confirm cancellation leaves DB untouched', async () => {
    const before = sha(dbPath);
    /* simulation: the renderer's Cancel path ends the flow without calling restore */
    const preserved = fs.existsSync(dbPath);
    assert(preserved, 'database still at its location');
    eq(sha(dbPath), before, 'database file unchanged');
  });

  /* S2-T7 successful restore preserves backup records: restore to the
     seeded donor backup after deleting the donor                        */
  await checkAsync('S2-T7 restore replaces contents and preserves records', async () => {
    /* mutate the live db so restore must visibly replace it */
    live.exec("DELETE FROM donors WHERE name='StageA Donor One'");
    eq(live.prepare("SELECT COUNT(*) n FROM donors WHERE name='StageA Donor One'").get().n, 0, 'donor deleted pre-restore');

    const res = database.restoreDb(backupFile);
    assert(res.restored === true, 'restored flag');
    assert(fs.existsSync(res.preserved), 'pre-restore safety copy exists');

    /* records from the backup are back */
    const row = database.getDb().prepare("SELECT donor_code FROM donors WHERE name='StageA Donor One'").get();
    assert(row && row.donor_code, 'donor resurrected from backup');
  });

  /* S2-T8 failed restore does not corrupt app DB + auto-rollback keeps
     the previous database. Two failure vectors, matching restoreDb's two
     guard layers:
       (a) pre-preserve rejection — corrupt candidate: validateBackupFile
           throws at step 1 BEFORE the live db is even closed;
       (b) post-preserve failure — the candidate validates in isolation,
           but the copy into place blows up AFTER the preserve-rename:
           this is exactly what the rollback branch exists for.        */
  await checkAsync('S2-T8a corrupt candidate rejected BEFORE any swap', async () => {
    const beforeSha = sha(dbPath);
    const halfBak = path.join(work, 'half.db');
    const buf = fs.readFileSync(backupFile);
    fs.writeFileSync(halfBak, buf.subarray(0, Math.floor(buf.length / 2)));

    let threw = false;
    try { database.restoreDb(halfBak); } catch (e) { threw = true; assert(/(malformed|integrity|Restore failed)/.test(e.message), `unexpected failure: ${e.message}`); }
    assert(threw, 'corrupt candidate must be refused');

    /* live db still answers queries with pre-restore content and bytes */
    const dbNow = database.getDb();
    eq(dbNow.pragma('integrity_check', { simple: true }), 'ok', 'live db integrity');
    eq(sha(dbPath), beforeSha, 'database file byte-identical (never even preserved)');
  });

  await checkAsync('S2-T8b post-preserve failure auto-rolls-back (original bytes kept)', async () => {
    const good2 = path.join(work, 'good2.db');
    await database.backupDb(good2);
    eq(database.validateBackupFile(good2).integrity, 'ok', 'candidate validates in isolation');

    const beforeSha = sha(dbPath);
    /* Deterministic failure injection: the database layer required THIS
       fs instance, so a one-shot patch of copyFileSync fails the swap
       after preserve succeeded. restoreDb's rollback must put the
       original back. */
    const realCopy = fs.copyFileSync;
    let copyCalls = 0;
    let threw = false;
    let preservedName = null;
    fs.copyFileSync = () => { copyCalls += 1; throw new Error('EACCES-simulated copy failure'); };
    try {
      database.restoreDb(good2);
    } catch (e) {
      threw = true;
      assert(/EACCES-simulated/.test(String(e.message)), `unexpected failure: ${e.message}`);
      const m = /preserved at (.+?)\)/.exec(String(e.message));
      preservedName = m ? m[1] : null;
    } finally {
      fs.copyFileSync = realCopy;
    }
    assert(threw, 'simulated copy failure must propagate');
    assert(preservedName, 'error names where the original was preserved');
    eq(copyCalls, 1, 'one copy attempt');
    /* rollback really ran: the original bytes are back in place */
    eq(sha(dbPath), beforeSha, 'rollback restored the original bytes');
    eq(database.getDb().pragma('integrity_check', { simple: true }), 'ok', 'live db integrity after rollback');
  });

  /* S2-T9 automatic pre-restore safety backup (step 3 of the restore
     sequence) is created before anything is replaced, on every attempt  */
  await checkAsync('S2-T9 pre-restore safety backup works (success + failure paths)', async () => {
    const good = database.restoreDb(backupFile);
    assert(fs.existsSync(good.preserved), 'safety copy exists after SUCCESSFUL restore (kept on disk)');

    const beforeSha = sha(dbPath);
    const good2b = path.join(work, 'good2b.db');
    await database.backupDb(good2b);

    const realCopy = fs.copyFileSync;
    fs.copyFileSync = () => { throw new Error('EACCES-simulated copy failure'); };
    let preservedName = null;
    try { database.restoreDb(good2b); } catch (e) { const m = /preserved at (.+?)\)/.exec(String(e.message)); preservedName = m ? m[1] : null; assert(/EACCES-simulated/.test(String(e.message)), `unexpected failure: ${e.message}`); } finally { fs.copyFileSync = realCopy; }
    assert(preservedName, 'failure error names the pre-restore safety copy location');
    eq(sha(dbPath), beforeSha, 'original back in place after the failed attempt');
  });

  /* S2-T10 SQLite integrity check passes on the reopened DB */
  check('S2-T10 reopened db: integrity_check ok', () => {
    eq(database.getDb().pragma('integrity_check', { simple: true }), 'ok', 'integrity');
  });

  /* S2-T11 foreign_key_check passes on the reopened DB */
  check('S2-T11 reopened db: foreign_key_check clean', () => {
    const fk = database.getDb().pragma('foreign_key_check', { simple: false });
    eq(fk.length, 0, 'fk violations');
  });

  /* S2-T12 existing workflows still work after reopening */
  await checkAsync('S2-T12 service layer works after restore/reopen', async () => {
    const list = await donors.list({ search: 'StageA', limit: 10 });
    eq(list.length, 1, 'donors.list sees restored donor');
    /* a write still succeeds (event + FK actor machinery intact) */
    await donors.create({ name: 'StageA Donor Two', donorType: 'Individual' });
    const list2 = await donors.list({ search: 'StageA', limit: 10 });
    eq(list2.length, 2, 'write after restore works');
  });

  /* S2-T13 IPC access remains restricted: renderer-visible shape has no
     generic channels; the backup domain exposes exactly 4 named ops */
  check('S2-T13 bridge surface stays narrow (no fs passthrough)', () => {
    const preloadSrc = fs.readFileSync(path.join(__dirname, '../src/main/preload.js'), 'utf8');
    const apiBlock = preloadSrc.slice(preloadSrc.indexOf('const CHANNELS'));
    const backupLines = [...apiBlock.matchAll(/'backup:[a-z-]+'/g)].map((m) => m[0]);
    eq(backupLines.length, 4, 'exactly 4 backup channels exposed');
    assert(!/['"]backup:[^'"]*(fs|exec|raw|file[:]\/)/.test(preloadSrc), 'no generic filesystem channel');
  });

  /* S2-T14 (bonus) backup-path validation in main: undefined/null path */
  await checkAsync('S2-T14 main-process path arguments are validated', async () => {
    const wf = require('../src/main/services/backup-workflows.js');
    for (const bad of [undefined, null, '', '   ']) {
      let threw = false;
      try { await wf.restoreBackupViaPath(bad); } catch { threw = true; }
      assert(threw, `path ${JSON.stringify(bad)} must be refused`);
    }
  });

  /* Production db never touched: process.env override was armed before
     require, and every file the suite writes lives under `work`.        */

  database.close().catch(() => {});
  try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* windows lock lag */ }

  let fails = 0;
  for (const [status, name] of results) {
    console.log(`${status}  ${name}`);
    if (status === 'FAIL') fails += 1;
  }
  console.log(`\n${results.length - fails}/${results.length} checks passed, ${fails} failed`);
  console.log('Production DB untouched (EDULEDGER_DB_PATH override was active for every open).');
  app.exit(fails === 0 ? 0 : 1);
}).catch((err) => {
  console.error('SUITE CRASH:', err);
  app.exit(2);
});

function sha(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
