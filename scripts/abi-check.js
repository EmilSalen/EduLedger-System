/* EduLedger — Stage 1 ABI gate.
   Verifies better-sqlite3 loads inside the REAL Electron 33 runtime and that
   every SQLite primitive the database layer depends on works:
     1. open (file-backed temp file)  2. SELECT 1  3. foreign_keys ON (verified)
     4. WAL mode (verified)  5. table create + insert + read back
     6. transaction rollback
   The database is file-backed (not :memory:) because WAL journaling can never
   attach to an in-memory database — SQLite keeps journal_mode = memory there.
   Exits 0 only if every check passes; exits 1 with the failing check named. */

const { app } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

app.disableHardwareAcceleration();
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('disable-gpu');

function fail(step, err) {
  console.error(`ELECTRON-ABI-FAILED at ${step}: ${err && err.message ? err.message : err}`);
  app.exit(1);
}

app.whenReady().then(() => {
  let db = null;
  const probePath = path.join(os.tmpdir(), `eduledger-abi-probe-${process.pid}.db`);
  try {
    /* 1. open file-backed (deleting any stale probe from an earlier run) */
    const Database = require('better-sqlite3');
    for (const suffix of ['', '-wal', '-shm']) {
      const p = `${probePath}${suffix}`;
      if (fs.existsSync(p)) fs.rmSync(p);
    }
    db = new Database(probePath);

    /* 2. SELECT 1 */
    const one = db.prepare('SELECT 1 AS x').get().x;
    if (one !== 1) throw new Error(`SELECT 1 returned ${one}`);

    /* 3. foreign keys: enable then verify the setting sticks */
    const fkSet = db.pragma('foreign_keys = ON', { simple: true });
    const fkState = db.pragma('foreign_keys', { simple: true });
    if (Number(fkState) !== 1) throw new Error(`foreign_keys did not stick (state=${fkState})`);

    /* 4. WAL: requested + verified */
    const walState = db.pragma('journal_mode = WAL', { simple: true });
    if (String(walState).toLowerCase() !== 'wal') {
      throw new Error(`journal_mode is ${walState}, expected wal`);
    }
    const walRead = db.pragma('journal_mode', { simple: true });
    if (String(walRead).toLowerCase() !== 'wal') {
      throw new Error(`journal_mode read-back is ${walRead}, expected wal`);
    }

    /* 5. table + insert + read back */
    db.exec('CREATE TABLE abi_probe (id INTEGER PRIMARY KEY, label TEXT NOT NULL)');
    const info = db.prepare('INSERT INTO abi_probe (label) VALUES (?)').run('stage1');
    const row = db.prepare('SELECT id, label FROM abi_probe WHERE id = ?').get(Number(info.lastInsertRowid));
    if (!row || row.label !== 'stage1') throw new Error('insert/read-back mismatch');

    /* 6. transaction rollback: the inserted row must disappear */
    const rollback = db.transaction(() => {
      db.prepare('INSERT INTO abi_probe (label) VALUES (?)').run('doomed');
      const count = db.prepare('SELECT COUNT(*) AS n FROM abi_probe').get().n;
      if (count !== 2) throw new Error(`in-txn count ${count}, expected 2`);
      throw new Error('intentional-rollback');
    });
    let rolledBack = false;
    try { rollback(); } catch (e) { if (/intentional-rollback/.test(e.message)) rolledBack = true; else throw e; }
    if (!rolledBack) throw new Error('rollback probe did not throw as expected');
    const after = db.prepare('SELECT COUNT(*) AS n FROM abi_probe').get().n;
    const doomed = db.prepare("SELECT COUNT(*) AS n FROM abi_probe WHERE label = 'doomed'").get().n;
    if (after !== 1 || doomed !== 0) {
      throw new Error(`rollback failed: rows=${after}, doomed rows=${doomed}`);
    }

    console.log(`ELECTRON-ABI-OK select=1 fk=${fkState} wal=${walRead} insert=ok rollback=ok`);
    app.exit(0);
  } catch (err) {
    fail('sqlite-probe', err);
  } finally {
    if (db) { try { db.close(); } catch { /* process is exiting anyway */ } }
    for (const suffix of ['', '-wal', '-shm']) {
      const p = `${probePath}${suffix}`;
      if (fs.existsSync(p)) { try { fs.rmSync(p); } catch { /* temp cleanup */ } }
    }
  }
});
