/* EduLedger — Stage 2 review validation. Disposable temp DB only.
   Verifies: schema bootstrap, table/trigger/index counts, integrity + FK,
   representative trigger/constraint behavior, txn rollback rules, money
   vectors + DECIMAL(12,2) admission cap, amount CHECK grammar (valid and
   invalid monetary amounts, physical records). No blockchain calls, no
   wallet init, no school DB contact. */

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
function check(name, fn) {
  try { fn(); pass(name); } catch (e) { fail(name, e); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

app.whenReady().then(() => {
  const Database = require('better-sqlite3');
  const money = require('../src/main/services/money');
  const dir = path.join(os.tmpdir(), `eduledger-stage2-review-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, 'review.db');
  let db = null;

  try {
    /* ---------- A. schema bootstrap ---------- */
    let schemaSql = fs.readFileSync(path.join(__dirname, '../database/schema-sqlite.sql'), 'utf8');
    schemaSql = schemaSql.replace(/^explain .*$/gmi, '').trim();

    db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    /* schema-sqlite.sql is version-independent; pin the CURRENT schema version
       so the raw-schema section always exercises the active bootstrap state */
    db.exec(`PRAGMA user_version = 2;`);
    db.exec(schemaSql);
    pass('bootstrap: schema applied without error');

    /* ---------- B. structure counts ---------- */
    const realTableNames = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r => r.name);
    const triggerCount = db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='trigger'").get().n;
    const indexCount = db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='index' AND name LIKE 'ix_%'").get().n;
    check('structure: 17 application tables', () => assert(realTableNames.length === 17, `tables=${realTableNames.length}: ${realTableNames.join(',')}`));
    check('structure: 15 triggers', () => assert(triggerCount === 15, `triggers=${triggerCount}`));
    check('structure: 21 explicit indexes', () => assert(indexCount === 21, `ix_ indexes=${indexCount}`));
    check('structure: ix_dist_bens_beneficiary present', () => {
      const has = db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='index' AND name='ix_dist_bens_beneficiary'").get().n;
      assert(Number(has) === 1, `present=${has}`);
    });

    /* ---------- C. integrity + FK ---------- */
    const integrity = db.pragma('integrity_check', { simple: true });
    check('integrity_check returns ok', () => assert(integrity === 'ok', `integrity=${integrity}`));
    const fk = db.pragma('foreign_key_check', { simple: false });
    check('foreign_key_check clean', () => assert(!fk || fk.length === 0, `${fk.length} violations`));
    const fkState = db.pragma('foreign_keys', { simple: true });
    check('foreign_keys pragma ON', () => assert(Number(fkState) === 1, `fk=${fkState}`));
    const wal = db.pragma('journal_mode', { simple: true });
    check('journal_mode=WAL', () => assert(String(wal).toLowerCase() === 'wal', `mode=${wal}`));

    /* ---------- D. seed / bootstrap expectations ---------- */
    const orgRows = db.prepare('SELECT COUNT(*) n FROM organization').get().n;
    check('organization table empty in raw schema (index.js seeds it)', () => assert(orgRows === 0, `org rows=${orgRows}`));
    const userRows = db.prepare('SELECT COUNT(*) n FROM users').get().n;
    check('users table starts EMPTY (first admin via auth:setup)', () => assert(userRows === 0, `users rows=${userRows}`));

    /* ---------- E. FK behaviors ---------- */
    // seed minimal rows for FK tests
    db.prepare("INSERT INTO organization (id, name) VALUES (1, 'Review School')").run();
    const userId = Number(db.prepare("INSERT INTO users (username, password_hash, full_name, role) VALUES ('reviewer', 'x', 'Reviewer', 'admin')").run().lastInsertRowid);
    const donorId = Number(db.prepare("INSERT INTO donors (donor_code, name, donor_type) VALUES ('D-R1', 'Review Donor', 'Individual')").run().lastInsertRowid);

    check('FK RESTRICT: donations.received_by rejects unknown user', () => {
      let threw = false;
      try {
        /* Physical fixture — a Monetary one trips the type/amount CHECK
           before the FK can fire (CHECK precedes FK in SQLite). */
        db.prepare("INSERT INTO donations (donation_code, donor_id, donation_type, donation_date, status, received_by) VALUES ('X1', ?, 'Physical', '2026-11-26', 'Pending', 99999)").run(donorId);
      } catch (e) { threw = /FOREIGN KEY/.test(e.message); }
      assert(threw, 'expected FOREIGN KEY failure');
    });

    check('FK SET NULL: deleting user nulls donations.reviewed_by', () => {
      const uid = Number(db.prepare("INSERT INTO users (username, password_hash, full_name) VALUES ('tempu', 'x', 'T')").run().lastInsertRowid);
      const did = Number(db.prepare("INSERT INTO donations (donation_code, donor_id, donation_type, donation_date, status, reviewed_by) VALUES ('X2', ?, 'Physical', '2026-11-26', 'Pending', ?)").run(donorId, uid).lastInsertRowid);
      db.prepare('DELETE FROM users WHERE user_id = ?').run(uid);
      const reviewedBy = db.prepare('SELECT reviewed_by FROM donations WHERE donation_id = ?').get(did).reviewed_by;
      assert(reviewedBy === null, `reviewed_by=${reviewedBy}`);
    });

    check('FK RESTRICT: donor with donations cannot be deleted', () => {
      db.prepare("INSERT INTO donations (donation_code, donor_id, donation_type, donation_date) VALUES ('X3', ?, 'Physical', '2026-11-26')").run(donorId);
      let threw = false;
      try { db.prepare('DELETE FROM donors WHERE donor_id = ?').run(donorId); } catch (e) { threw = /FOREIGN KEY/.test(e.message); }
      assert(threw, 'expected FK RESTRICT failure');
    });

    /* ---------- F. CHECK constraints ---------- */
    db.prepare("INSERT INTO categories (name) VALUES ('Rice')").run();
    const catId = Number(db.prepare("SELECT category_id FROM categories WHERE name='Rice'").get().category_id);

    check('CHECK: monetary donation without amount rejected', () => {
      let threw = false;
      try {
        db.prepare("INSERT INTO donations (donation_code, donor_id, donation_type, donation_date) VALUES ('X4', ?, 'Monetary', '2026-11-26')").run(donorId);
      } catch (e) { threw = true; }
      assert(threw, 'expected CHECK failure');
    });

    check('CHECK: physical donation with amount rejected', () => {
      let threw = false;
      try {
        db.prepare("INSERT INTO donations (donation_code, donor_id, donation_type, amount, donation_date) VALUES ('X5', ?, 'Physical', '10.00', '2026-11-26')").run(donorId);
      } catch (e) { threw = true; }
      assert(threw, 'expected CHECK failure');
    });

    let mintCode = 0;
    const nextCode = () => `YC${++mintCode}`;
    const tryAmount = (amount, pm = 'Cash') => {
      try {
        db.prepare("INSERT INTO donations (donation_code, donor_id, donation_type, amount, payment_method, donation_date) VALUES (?, ?, 'Monetary', ?, ?, '2026-11-26')").run(nextCode(), donorId, amount, pm);
        return true;
      } catch (e) { return false; }
    };

    check('CHECK: valid amount 1234.50 accepted', () => assert(tryAmount('1234.50')));
    check('CHECK: valid amount 0.01 accepted (minimum)', () => assert(tryAmount('0.01', 'GCash')));
    check('CHECK: valid max 9999999999.99 accepted', () => assert(tryAmount('9999999999.99', 'Bank transfer')));
    check('CHECK: zero 0.00 rejected (amount > 0)', () => assert(!tryAmount('0.00')));
    check('CHECK: negative -1.00 rejected', () => assert(!tryAmount('-1.00')));
    check('CHECK: 11-digit 10000000000.00 rejected (DECIMAL(12,2))', () => assert(!tryAmount('10000000000.00')));
    check('CHECK: malformed 12.3.4 rejected', () => assert(!tryAmount('12.3.4')));
    check('CHECK: 3-decimal 12.345 rejected (no silent rounding)', () => assert(!tryAmount('12.345')));
    check('CHECK: non-canonical 12 rejected (must be d.dd)', () => assert(!tryAmount('12')));
    check('CHECK: non-canonical .50 rejected', () => assert(!tryAmount('.50')));
    check('CHECK: comma 1,50 rejected', () => assert(!tryAmount('1,50')));
    check('CHECK: exponent 1e2 rejected', () => assert(!tryAmount('1e2')));
    check('CHECK: physical with amount still rejected', () => {
      let threw = false;
      try { db.prepare("INSERT INTO donations (donation_code, donor_id, donation_type, amount, donation_date) VALUES (?, ?, 'Physical', '10.00', '2026-11-26')").run(nextCode(), donorId); } catch (e) { threw = true; }
      assert(threw, 'expected CHECK failure');
    });
    check('CHECK: physical clean accepted', () => {
      db.prepare("INSERT INTO donations (donation_code, donor_id, donation_type, donation_date) VALUES (?, ?, 'Physical', '2026-11-26')").run(nextCode(), donorId);
    });

    check('CHECK: inventory_movements Adjustment without reason rejected', () => {
      const invId = Number(db.prepare("INSERT INTO inventory_items (sku, item_name, category_id, unit) VALUES ('SKU-R1', 'Rice', ?, 'sack')").run(catId).lastInsertRowid);
      let threw = false;
      try {
        db.prepare("INSERT INTO inventory_movements (inventory_id, movement_type, quantity_delta) VALUES (?, 'Adjustment', 5)").run(invId);
      } catch (e) { threw = true; }
      assert(threw, 'expected CHECK failure');
    });

    /* ---------- G. trigger behavior (representative) ---------- */
    const evId = Number(db.prepare("INSERT INTO events (event_type, entity_type, entity_id, summary) VALUES ('test', 'donor', ?, 'review event')").run(donorId).lastInsertRowid);

    check('trg_events_before_insert: bootstrapped Anchored insert rejected', () => {
      let threw = false;
      try {
        db.prepare("INSERT INTO events (event_type, entity_type, entity_id, summary, status, payload_hash) VALUES ('t', 'donor', ?, 'x', 'Anchored', ?)").run(donorId, 'a'.repeat(64));
      } catch (e) { threw = /Local with no hashes/.test(e.message); }
      assert(threw, `unexpected message`);
    });

    check('trg_events_no_delete: event DELETE rejected', () => {
      let threw = false;
      try { db.prepare('DELETE FROM events WHERE event_id = ?').run(evId); } catch (e) { threw = /append-only/.test(e.message); }
      assert(threw, 'expected append-only abort');
    });

    check('trg_movements_no_update: movement UPDATE rejected', () => {
      const invId = Number(db.prepare("SELECT inventory_id FROM inventory_items WHERE sku='SKU-R1'").get().inventory_id);
      db.prepare("INSERT INTO inventory_movements (inventory_id, movement_type, quantity_delta) VALUES (?, 'Intake', 10)").run(invId);
      let threw = false;
      try { db.prepare('UPDATE inventory_movements SET quantity_delta = 99').run(); } catch (e) { threw = /append-only/.test(e.message); }
      assert(threw, 'expected append-only abort');
    });

    check('trg_events_before_update: base column change rejected', () => {
      let threw = false;
      try { db.prepare('UPDATE events SET summary = ? WHERE event_id = ?').run('rewritten', evId); } catch (e) { threw = /immutable base columns/.test(e.message); }
      assert(threw, 'expected immutable abort');
    });

    check('events Local→Local setting hash fields rejected', () => {
      let threw = false;
      try { db.prepare("UPDATE events SET payload_hash = ? WHERE event_id = ?").run('b'.repeat(64), evId); } catch (e) { threw = /Local row cannot carry hash fields/.test(e.message); }
      assert(threw, 'expected Local-hash abort');
    });

    check('events Local→Verified skip rejected', () => {
      let threw = false;
      try { db.prepare("UPDATE events SET status = 'Verified' WHERE event_id = ?").run(evId); } catch (e) { threw = /cannot skip Anchored/.test(e.message); }
      assert(threw, 'expected skip abort');
    });

    check('events Local→Anchored without hashes rejected', () => {
      let threw = false;
      try { db.prepare("UPDATE events SET status = 'Anchored' WHERE event_id = ?").run(evId); } catch (e) { threw = /anchoring requires/.test(e.message); }
      assert(threw, 'expected anchoring abort');
    });

    /* anchor_batches lifecycle — BEFORE the full-anchor test so a real
       batch exists for the events.batch_id FK */
    db.prepare("INSERT INTO anchor_batches (root_hash, leaf_count, first_event_id, last_event_id, network) VALUES (?, 1, ?, ?, 'Base Sepolia')").run('f'.repeat(64), evId, evId);
    const batchId = Number(db.prepare('SELECT MAX(batch_id) b FROM anchor_batches').get().b);

    check('trg_batches_before_insert: Pending-with-evidence rejected', () => {
      let threw = false;
      try {
        db.prepare("INSERT INTO anchor_batches (root_hash, leaf_count, first_event_id, last_event_id, network, status, anchor_tx_hash) VALUES (?, 1, ?, ?, 'N', 'Pending', '0x' || ?)").run('1'.repeat(64), evId, evId, '2'.repeat(64));
      } catch (e) { threw = /Pending with no anchor evidence/.test(e.message); }
      assert(threw, 'expected insert abort');
    });

    check('trg_batches_before_update: identity change rejected', () => {
      let threw = false;
      try { db.prepare('UPDATE anchor_batches SET leaf_count = 5 WHERE batch_id = ?').run(batchId); } catch (e) { threw = /identity columns/.test(e.message); }
      assert(threw, 'expected identity abort');
    });

    check('batches Pending→Submitted without tx hash rejected', () => {
      let threw = false;
      try { db.prepare("UPDATE anchor_batches SET status='Submitted' WHERE batch_id = ?").run(batchId); } catch (e) { threw = /require anchor_tx_hash/.test(e.message); }
      assert(threw, 'expected Submitted abort');
    });

    check('batches Pending→Confirmed without evidence rejected', () => {
      let threw = false;
      try { db.prepare("UPDATE anchor_batches SET status='Confirmed', anchor_tx_hash = ? WHERE batch_id = ?").run('0x' + '3'.repeat(64), batchId); } catch (e) { threw = /confirming requires/.test(e.message); }
      assert(threw, 'expected confirm abort');
    });

    const blocksMoved = db.prepare("UPDATE anchor_batches SET status='Submitted', anchor_tx_hash=? WHERE batch_id=?").run('0x' + '4'.repeat(64), batchId);
    check('batches Pending→Submitted with tx hash accepted', () => { assert(Number(blocksMoved.changes) === 1); });

    check('batches Confirmed delete (chain-reaching state) rejected', () => {
      db.prepare("UPDATE anchor_batches SET status='Confirmed', block_number=1, block_time='2026-11-26 00:00:00' WHERE batch_id = ?").run(batchId);
      let threw = false;
      try { db.prepare('DELETE FROM anchor_batches WHERE batch_id = ?').run(batchId); } catch (e) { threw = /reached the chain/.test(e.message); }
      assert(threw, 'expected delete abort');
    });

    check('trg_batches Confirmed is terminal', () => {
      let threw = false;
      try { db.prepare("UPDATE anchor_batches SET status='Failed' WHERE batch_id = ?").run(batchId); } catch (e) { threw = /Confirmed is terminal/.test(e.message); }
      assert(threw, 'expected terminal abort');
    });

    /* full event anchoring — batch already exists (batchId) */
    check('events Local→Anchored with full evidence accepted', () => {
      db.prepare("UPDATE events SET status='Anchored', payload_hash=?, previous_hash=?, anchor_tx_hash=?, batch_id=? WHERE event_id=?")
        .run('c'.repeat(64), 'd'.repeat(64), '0x' + 'e'.repeat(64), batchId, evId);
      const st = db.prepare('SELECT status FROM events WHERE event_id = ?').get(evId).status;
      assert(st === 'Anchored', `status=${st}`);
    });

    check('events Anchored→Verified with intact hashes accepted', () => {
      db.prepare("UPDATE events SET status='Verified' WHERE event_id = ?").run(evId);
      const st = db.prepare('SELECT status FROM events WHERE event_id = ?').get(evId).status;
      assert(st === 'Verified', `status=${st}`);
    });

    check('events Verified→anything rejected (terminal)', () => {
      let threw = false;
      try { db.prepare("UPDATE events SET status='Anchored' WHERE event_id = ?").run(evId); } catch (e) { threw = /Verified is terminal/.test(e.message); }
      assert(threw, 'expected terminal abort');
    });

    /* ---------- H. consent coupling ---------- */
    check('beneficiaries: non-anonymized without consent rejected', () => {
      let threw = false;
      try { db.prepare("INSERT INTO beneficiaries (beneficiary_code, child_name) VALUES ('B-R1', 'Child A')").run(); } catch (e) { threw = /require consent/.test(e.message); }
      assert(threw, 'expected consent abort');
    });

    check('beneficiaries: anonymized without consent accepted', () => {
      db.prepare("INSERT INTO beneficiaries (beneficiary_code, child_name, is_anonymized) VALUES ('B-R2', 'Child B', 1)").run();
    });

    check('beneficiaries: anonymized with consent rejected', () => {
      let threw = false;
      try { db.prepare("INSERT INTO beneficiaries (beneficiary_code, child_name, is_anonymized, consent_given, consent_date, consent_recorded_by) VALUES ('B-R3', 'Child C', 1, 1, '2026-01-01', ?)").run(userId); } catch (e) { threw = /anonymized rows cannot carry/.test(e.message); }
      assert(threw, 'expected anonymized-consent abort');
    });

    check('beneficiaries: future consent_date rejected', () => {
      let threw = false;
      try { db.prepare("INSERT INTO beneficiaries (beneficiary_code, child_name, consent_given, consent_date, consent_recorded_by) VALUES ('B-R4', 'Child D', 1, '2099-01-01', ?)").run(userId); } catch (e) { threw = /future/.test(e.message); }
      assert(threw, 'expected future-date abort');
    });

    check('beneficiaries: valid consented insert accepted', () => {
      db.prepare("INSERT INTO beneficiaries (beneficiary_code, child_name, consent_given, consent_date, consent_recorded_by) VALUES ('B-R5', 'Child E', 1, '2025-06-01', ?)").run(userId);
    });

    /* ---------- I. money vectors ---------- */
    check('money: 0.10 + 0.20 = 0.30', () => assert(money.sumMoney(['0.10', '0.20']) === '0.30', `got ${money.sumMoney(['0.10','0.20'])}`));
    check('money: 0.01 + 0.01 = 0.02', () => assert(money.sumMoney(['0.01', '0.01']) === '0.02', `got ${money.sumMoney(['0.01','0.01'])}`));
    check('money: 10000×0.01 = 100.00 (aggregate not float-capped)', () => {
      const many = new Array(10000).fill('0.01');
      assert(money.sumMoney(many) === '100.00', `got ${money.sumMoney(many)}`);
    });
    check('money: "5" canonicalizes to "5.00"', () => assert(money.canonicalMoney('5') === '5.00', `got ${money.canonicalMoney('5')}`));
    check('money: "0.1" canonicalizes to "0.10"', () => assert(money.canonicalMoney('0.1') === '0.10', `got ${money.canonicalMoney('0.1')}`));
    check('money: zero is "0.00"', () => assert(money.canonicalMoney('0') === '0.00'));
    check('money: large value exact (9999999999.99)', () => assert(money.canonicalMoney('9999999999.99') === '9999999999.99'));
    check('money: DECIMAL(12,2) cap — max 9999999999.99 accepted', () => assert(money.toCents('9999999999.99') === 999999999999n));
    check('money: DECIMAL(12,2) cap — 11-digit 10000000000.00 rejected', () => {
      let threw = false;
      try { money.toCents('10000000000.00'); } catch (e) { threw = /DECIMAL\(12,2\)/.test(e.message); }
      assert(threw, 'expected cap rejection');
    });
    check('money: cap symmetric — -10000000000.00 rejected', () => {
      let threw = false;
      try { money.toCents('-10000000000.00'); } catch (e) { threw = true; }
      assert(threw, 'expected cap rejection');
    });
    check('money: >2 decimals rejected (no silent rounding)', () => {
      let threw = false;
      try { money.toCents('12.345'); } catch (e) { threw = true; }
      assert(threw, 'expected precision rejection');
    });
    check('money: aggregate UNCAPPED — 100×100000000.00 = 10000000000.00', () => {
      assert(money.sumMoney(new Array(100).fill('100000000.00')) === '10000000000.00');
    });
    check('money: invalid strings rejected ("1,50", "abc", "", "1.2.3", "-0.5" where signed ok only in deltas)', () => {
      const bad = ['1,50', 'abc', '', '1.2.3', '1.2.3.4', 'NaN', 'Infinity', null, undefined, {}];
      let rejectedAll = true;
      for (const b of bad) {
        try { money.toCents(b); rejectedAll = false; } catch (e) { /* expected */ }
      }
      assert(rejectedAll, 'some invalid input was accepted');
    });
    check('money: no float drift over 3000 fractional additions', () => {
      const vals = []; for (let i = 0; i < 3000; i++) vals.push('0.01');
      const s = money.sumMoney(vals);
      assert(s === '30.00', `got ${s}`);
    });
    check('money: BigInt internal, never Number drift', () => {
      // 2**53 > Number safe int; BigInt handles exactly (values at the cap)
      const cents = money.toCents('9999999999.99');
      assert(typeof cents === 'bigint', `type ${typeof cents}`);
      assert(money.formatCents(cents) === '9999999999.99');
      assert(cents === 999999999999n, `cents=${cents}`);
    });

    /* ---------- J. index.js layer (async driver) ---------- */
    const dbIndex = require('../src/main/database');
    const origPath = process.env.EDULEDGER_DB_PATH;
    process.env.EDULEDGER_DB_PATH = path.join(dir, 'layer.db');
    const checkA = (name, fn) => {
      results.push(['PENDING', name]);
      const idx = results.length - 1;
      return Promise.resolve()
        .then(fn)
        .then(() => { results[idx] = ['PASS', name]; })
        .catch((e) => { results[idx] = ['FAIL', `${name}: ${e && e.message ? e.message : e}`]; });
    };

    const layerPromises = Promise.resolve()
      .then(() => checkA('index.js: bootstrap creates fresh DB (schema + org seed + single actor)', async () => {
        await dbIndex.ping();
        const probe = new Database(process.env.EDULEDGER_DB_PATH, { readonly: true });
        const uv = probe.pragma('user_version', { simple: true });
        const t = probe.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get().n;
        const org = probe.prepare('SELECT COUNT(*) n FROM organization').get().n;
        const us = probe.prepare('SELECT COUNT(*) n FROM users').get().n;
        const actor = probe.prepare('SELECT username, role FROM users WHERE user_id = 1').get();
        probe.close();
        assert(Number(uv) === 2, `user_version=${uv}`);
        assert(Number(t) === 17, `tables=${t}`);
        assert(Number(org) === 1, `org rows=${org}`);
        /* single-actor seed (fresh-install FK fix) now guarantees the DEV_ACTOR
           row exists at bootstrap: exactly user 1, admin role */
        assert(Number(us) === 1, `users rows=${us}`);
        assert(actor && actor.username === 'single-actor' && actor.role === 'admin', 'actor row shape');
      }))
      .then(() => checkA('index.js: query() SELECT returns rows', async () => {
        const rows = await dbIndex.query('SELECT 1 AS one');
        assert(Array.isArray(rows) && rows[0].one === 1, JSON.stringify(rows));
      }))
      .then(() => checkA('index.js: query() INSERT returns insertId/affectedRows shims', async () => {
        const r = await dbIndex.query("INSERT INTO categories (name) VALUES ('LayerCat')");
        assert(Number(r.insertId) > 0 && Number(r.affectedRows) === 1, JSON.stringify(r));
      }))
      .then(() => checkA('index.js: withTransaction commits on success', async () => {
        await dbIndex.withTransaction((txn) => { txn("INSERT INTO categories (name) VALUES (?)", ['TxCat1']); });
        const row = await dbIndex.query("SELECT COUNT(*) n FROM categories WHERE name='TxCat1'");
        assert(Number(row[0].n) === 1, `rows=${row[0].n}`);
      }))
      .then(() => checkA('index.js: withTransaction rolls back on throw', async () => {
        let threw = false;
        try {
          await dbIndex.withTransaction((txn) => {
            txn("INSERT INTO categories (name) VALUES (?)", ['TxCat2']);
            throw new Error('boom');
          });
        } catch (e) { threw = /boom/.test(e.message); }
        assert(threw, 'expected boom rethrow');
        const row = await dbIndex.query("SELECT COUNT(*) n FROM categories WHERE name='TxCat2'");
        assert(Number(row[0].n) === 0, `rows after rollback=${row[0].n}`);
      }))
      .then(() => checkA('index.js: async callback rejected loudly', async () => {
        let threw = false;
        try {
          await dbIndex.withTransaction(async (txn) => { txn('SELECT 1'); });
        } catch (e) { threw = /synchronous callback/.test(e.message); }
        assert(threw, 'expected AsyncFunction rejection');
      }))
      .then(() => checkA('index.js: nested withTransaction rejected', async () => {
        let threw = false;
        let innerErr = null;
        try {
          await dbIndex.withTransaction((txn) => {
            /* inner call is async; its rejection surfaces after the outer
               fn returns — capture it explicitly rather than via sync catch */
            try {
              const p = dbIndex.withTransaction((txn2) => { txn2('SELECT 1'); });
              p.catch((e) => { innerErr = e; });
            } catch (e) { innerErr = e; }
          });
        } catch (e) { threw = /nested/.test(e.message); }
        assert(threw || (innerErr && /nested/.test(innerErr.message)), 'expected nesting rejection');
      }))
      .then(() => checkA('index.js: trigger abort inside transaction rolls back everything', async () => {
        // volunteers: movement append-only trigger fires inside txn abort
        const inv = await dbIndex.query("INSERT INTO inventory_items (sku, item_name, unit) VALUES ('SKU-TX', 'TxProbe', 'x')");
        const invId = Number(inv.insertId);
        let threw = false;
        try {
          await dbIndex.withTransaction((txn) => {
            txn("INSERT INTO categories (name) VALUES (?)", ['TxCat3']);
            txn("INSERT INTO inventory_movements (inventory_id, movement_type, quantity_delta) VALUES (?, 'Intake', 1)", [invId]);
            // illegal mutation: append-only trigger aborts
            txn('UPDATE inventory_movements SET quantity_delta = 5');
          });
        } catch (e) { threw = /append-only/.test(e.message); }
        assert(threw, 'expected trigger abort to escape');
        const cat = await dbIndex.query("SELECT COUNT(*) n FROM categories WHERE name='TxCat3'");
        const mv = await dbIndex.query("SELECT COUNT(*) n FROM inventory_movements WHERE inventory_id = ?", [invId]);
        assert(Number(cat[0].n) === 0, `TxCat3 survived=${cat[0].n}`);
        assert(Number(mv[0].n) === 0, `movements survived=${mv[0].n}`);
      }))
      .then(() => checkA('index.js: backupDb + validateBackupFile roundtrip', async () => {
        const res = await dbIndex.backupDb(path.join(dir, 'layer-backup.db'));
        assert(res.integrity === 'ok', `integrity=${res.integrity}`);
        assert(Number(res.tables) === 17, `tables=${res.tables}`); // no AUTOINCREMENT -> no sqlite_sequence
        const v = dbIndex.validateBackupFile(path.join(dir, 'layer-backup.db'));
        assert(v.integrity === 'ok' && Number(v.userVersion) === 2);
      }))
      .then(() => checkA('index.js: restoreDb swaps verified copy in and preserves old', async () => {
        // write a marker row, back up, add marker2, restore → marker back, marker2 gone
        await dbIndex.query("INSERT INTO app_preferences (pref_key, pref_value) VALUES ('restore_probe', 'v1')");
        await dbIndex.backupDb(path.join(dir, 'restore-src.db'));
        await dbIndex.query("INSERT INTO app_preferences (pref_key, pref_value) VALUES ('restore_probe2', 'v2')");
        const r = await dbIndex.restoreDb(path.join(dir, 'restore-src.db'));
        assert(r.restored === true, JSON.stringify(r));
        const p1 = await dbIndex.query("SELECT pref_value FROM app_preferences WHERE pref_key='restore_probe'");
        const p2 = await dbIndex.query("SELECT COUNT(*) n FROM app_preferences WHERE pref_key='restore_probe2'");
        assert(p1[0] && p1[0].pref_value === 'v1', `probe1=${JSON.stringify(p1)}`);
        assert(Number(p2[0].n) === 0, `probe2 survived=${p2[0].n}`);
      }));

    /* ---------- L. lifecycle ---------- */
    return layerPromises.then(() => {
      process.env.EDULEDGER_DB_PATH = origPath;
      if (db) { try { db.close(); } catch { } db = null; }
      try { dbIndex.close(); } catch { }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { }

      const grouped = {};
      for (const [s, n] of results) (grouped[s] = grouped[s] || []).push(n);
      process.stdout.write(`\n===== STAGE 2 REVIEW RESULTS =====\n`);
      process.stdout.write(`PASS: ${grouped.PASS ? grouped.PASS.length : 0}  FAIL: ${grouped.FAIL ? grouped.FAIL.length : 0}\n`);
      for (const [s, n] of results) process.stdout.write(`${s}  ${n}\n`);
      const anyFail = results.some(r => r[0] === 'FAIL' || r[0] === 'PENDING');
      app.exit(anyFail ? 1 : 0);
    });
  } catch (e) {
    fail('UNEXPECTED', e);
    const grouped = {};
    for (const [s, n] of results) (grouped[s] = grouped[s] || []).push(n);
    process.stdout.write(`\n===== STAGE 2 REVIEW RESULTS (aborted) =====\n`);
    for (const [s, n] of results) process.stdout.write(`${s}  ${n}\n`);
    app.exit(1);
  }
});
