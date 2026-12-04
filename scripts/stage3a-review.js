/* EduLedger — Stage 3A review validation. Disposable temp DB only.
   Covers: ph-date vectors (normal/clamp/leap/year wrap/early-morning PH),
   dashboard money + monthly grouping + inclusive cutoff, distributions
   list/get/create/complete/cancel through REAL services, txn commit/
   rollback, async/nested rejection, and the monetary end-to-end precision
   (2x max-value donations + 0.01 summed exactly via BigInt).
   No blockchain, no wallet, no RPC, no school DB contact. */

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
async function checkAsync(name, fn) {
  try { await fn(); pass(name); } catch (e) { fail(name, e); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function eq(a, b, label) { if (a !== b) throw new Error(`${label}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }

app.whenReady().then(async () => {
  const Database = require('better-sqlite3');
  const money = require('../src/main/services/money');
  const phDate = require('../src/main/services/ph-date');
  const dbIndex = require('../src/main/database/index.js');

  const dir = path.join(os.tmpdir(), `eduledger-stage3a-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, 'stage3a.db');
  process.env.EDULEDGER_DB_PATH = dbPath;

  /* Import services AFTER the DB path override (they require ../database,
     which opens lazily on first query). */
  const dashboard = require('../src/main/services/dashboard');
  const distributions = require('../src/main/services/distributions');
  const hashing = require('../src/main/services/hashing');

  /* ---------- S1. ph-date vectors ---------- */
  const fixed = (utcIso) => new Date(utcIso);
  const at = (y, mo, d, h, mi) => fixed(
    `20${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}` +
    `T${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}:00Z`
  );

  check('phdate: normal (PH 12:00 = UTC 04:00 same day)', () =>
    eq(phDate.manilaToday(at(26, 11, 26, 4, 0)), '2026-11-26', 'manilaToday'));
  check('phdate: exact midnight boundary (UTC 16:00 = PH 00:00 next day)', () =>
    eq(phDate.manilaToday(at(26, 11, 26, 16, 0)), '2026-11-27', 'manilaToday'));
  check('phdate: PH 23:59:59 (UTC 15:59:59 same day)', () =>
    eq(phDate.manilaToday(fixed('2026-11-26T15:59:59Z')), '2026-11-26', 'manilaToday'));
  check('phdate: early-morning PH (UTC prev day)', () =>
    eq(phDate.manilaToday(fixed('2026-11-26T18:00:00Z')), '2026-11-27', 'manilaToday'));

  check('phdate: minusMonths normal', () =>
    eq(phDate.minusMonths('2026-11-26', 6), '2026-05-26', 'normal'));
  check('phdate: Mar 31 - 1m = Feb 28 (non-leap)', () =>
    eq(phDate.minusMonths('2026-03-31', 1), '2026-02-28', 'clamp'));
  check('phdate: Mar 31 - 1m = Feb 29 (leap 2028)', () =>
    eq(phDate.minusMonths('2028-03-31', 1), '2028-02-29', 'clampLeap'));
  check('phdate: Feb 28 -> Jan 28', () =>
    eq(phDate.minusMonths('2026-02-28', 1), '2026-01-28', 'feb'));
  check('phdate: Feb 29 leap -> Jan 29', () =>
    eq(phDate.minusMonths('2028-02-29', 1), '2028-01-29', 'febLeap'));
  check('phdate: year transition (Jan 15 - 2m)', () =>
    eq(phDate.minusMonths('2026-01-15', 2), '2025-11-15', 'wrap'));
  check('phdate: full year wrap (-12m)', () =>
    eq(phDate.minusMonths('2026-11-26', 12), '2025-11-26', 'wrap12'));
  check('phdate: user-corrected vector (2026-11-27 - 1m = 2026-10-27)', () =>
    eq(phDate.minusMonths('2026-11-27', 1), '2026-10-27', 'corrected'));
  check('phdate: combined early-morning chain (PH 2026-11-27, -1m -> 2026-10-27)', () => {
    const today = phDate.manilaToday(fixed('2026-11-26T18:00:00Z'));
    eq(today, '2026-11-27', 'phToday');
    eq(phDate.minusMonths(today, 1), '2026-10-27', 'cutoff');
  });

  /* ---------- S2. raw schema bootstrap on the disposable file ---------- */
  let schemaSql = fs.readFileSync(path.join(__dirname, '../database/schema-sqlite.sql'), 'utf8');
  schemaSql = schemaSql.replace(/^explain .*$/gmi, '');
  let db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(`PRAGMA user_version = 1;`);
  db.exec(schemaSql);
  check('bootstrap: schema applied on disposable temp db', () => {
    const t = db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get().n;
    assert(Number(t) === 17, `tables=${t}`);
  });
  const orgRows = db.prepare('SELECT COUNT(*) n FROM organization').get().n;
  check('bootstrap: organization pre-seed count is 0 (index.js seeds it)', () => assert(orgRows === 0, `org=${orgRows}`));
  db.close();

  /* ---------- S3. real bootstrap through index.js ---------- */
  await checkAsync('service: ping via index.js bootstrap', async () => {
    const ok = await dbIndex.ping();
    assert(ok === true, 'ping returned false');
  });

  await checkAsync('seed: base rows', async () => {
    await dbIndex.query(`INSERT INTO users (username, password_hash, full_name, role) VALUES ('admin', 'x', 'Admin', 'admin')`);
    await dbIndex.query(`INSERT INTO categories (name) VALUES ('Books')`);
    await dbIndex.query(`INSERT INTO categories (name) VALUES ('Toys')`);
    await dbIndex.query(`INSERT INTO donors (donor_code, name, donor_type) VALUES ('DNR-0001', 'Acme Corp', 'Corporate')`);
  });

  /* ---------- S4. dashboard money + monthly grouping ---------- */
  await checkAsync('dashboard.stats: empty donations return zero-string totals', async () => {
    const s = await dashboard.stats();
    eq(s.totalDonations, '0.00', 'totalDonations');
    eq(s.activeDonors, 1, 'activeDonors');
    eq(s.inventoryUnits, 0, 'inventoryUnits');
    eq(s.inventoryItems, 0, 'inventoryItems');
    eq(s.pendingDonations, 0, 'pendingDonations');
  });

  await checkAsync('dashboard.monthlyDonations: empty table -> []', async () => {
    eq((await dashboard.monthlyDonations(6)).length, 0, 'rows');
  });

  const today = phDate.manilaToday();
  const cutoff = phDate.minusMonths(today, 6);
  await checkAsync('donations: precision fixture (2x max + 0.01; one AT the cutoff date)', async () => {
    const ins = (code, amount, date, status = 'Approved') => dbIndex.query(
      `INSERT INTO donations (donation_code, donor_id, donation_type, amount, payment_method, donation_date, received_by, status)
       VALUES (?,?,?,?,'Cash',?,1,?)`,
      [code, 1, 'Monetary', amount, date, status]
    );
    await ins('DON-FIX-A', '9999999999.99', cutoff);      /* exactly on the cutoff day -> inclusive >= must include */
    await ins('DON-FIX-B', '9999999999.99', today);
    await ins('DON-FIX-C', '0.01', today);
    /* Controls: same magnitude but Rejected (excluded), and a Physical row with no amount (excluded). */
    await ins('DON-FIX-REJ', '9999999999.99', '2026-01-15', 'Rejected');
    await dbIndex.query(
      `INSERT INTO donations (donation_code, donor_id, donation_type, donation_date, received_by, status)
       VALUES ('DON-FIX-PHY',1,'Physical','2026-02-15',1,'Approved')`
    );
  });

  await checkAsync('dashboard.stats: 2x 9999999999.99 + 0.01 = 19999999999.99 exact', async () => {
    const s = await dashboard.stats();
    eq(s.totalDonations, '19999999999.99', 'totalDonations');
    eq(s.pendingDonations, 0, 'pendingDonations');
  });

  await checkAsync('dashboard.monthlyDonations(6): exact per-month groups, cutoff inclusive', async () => {
    const rows = await dashboard.monthlyDonations(6);
    eq(rows.length, 2, 'month rows');
    const byYm = Object.fromEntries(rows.map((r) => [r.ym, r.amount]));
    const cutYm = cutoff.slice(0, 7);
    const curYm = today.slice(0, 7);
    eq(byYm[cutYm], '9999999999.99', `month ${cutYm} (cutoff-month donation inclusive)`);
    eq(byYm[curYm], '10000000000.00', `month ${curYm}`);
    for (const r of rows) assert(/^\d{4}-\d{2}$/.test(r.ym), `ym format ${r.ym}`);
    for (const r of rows) assert(/^\d+\.\d{2}$/.test(r.amount), `amount format ${r.amount}`);
  });

  await checkAsync('dashboard.monthlyDonations(24): rejected + physical excluded, total exact', async () => {
    const rows = await dashboard.monthlyDonations(24);
    /* Sum month totals with an UNCAPPED parser: the per-value admission cap
       (toCents) rightly rejects '10000000000.00' — aggregation is exactly
       the case that must exceed the individual-value cap via BigInt. */
    const uncappedCents = (s) => {
      const [i, f = ''] = String(s).split('.');
      return BigInt(i) * 100n + BigInt(f.padEnd(2, '0').slice(0, 2));
    };
    const total = rows.reduce((acc, r) => acc + uncappedCents(r.amount), 0n);
    eq(money.formatCents(total), '19999999999.99', 'total');
    /* sanity: the aggregate '10000000000.00' REALLY exceeds the per-value cap */
    let threw = false;
    try { money.toCents('10000000000.00'); } catch { threw = true; }
    assert(threw, 'aggregate above cap must be inadmissible as a single value');
  });


  /* ---------- S5. distributions end-to-end (real services) ---------- */
  let distributionId = null;
  let inventoryId = null;

  await checkAsync('distributions: seed inventory + beneficiary', async () => {
    await dbIndex.query(
      `INSERT INTO beneficiaries (beneficiary_code, child_name, guardian_name, section, status, consent_given, consent_date, consent_recorded_by)
       VALUES ('BEN-0001','Child A','Guardian A','S1','Active',1,'2026-01-01',1)`
    );
    const inv = await dbIndex.query(
      `INSERT INTO inventory_items (sku, item_name, category_id, quantity_on_hand, unit, low_stock_threshold)
       VALUES ('INV-FIX-1','Test Item',1,100,'pcs',20)`
    );
    inventoryId = Number(inv.insertId);
    assert(inventoryId > 0, 'inventory insertId');
  });

  await checkAsync('distributions.create: real service transaction (sync body)', async () => {
    const d = await distributions.create({
      title: 'Stage 3A Fixture',
      distributionDate: '2026-11-26',
      items: [{ inventoryId, quantity: 10 }],
      beneficiaryIds: [1],
      actorUserId: 1,
    });
    distributionId = Number(d.distribution_id);
    assert(distributionId > 0, 'created distribution id');
  });

  await checkAsync('distributions.get: detail joined rows present', async () => {
    const d = await distributions.get(distributionId);
    assert(d, 'detail');
    eq(d.items.length, 1, 'items');
    eq(d.beneficiaries.length, 1, 'beneficiaries');
    eq(d.status, 'Planned', 'status');
  });

  await checkAsync('distributions.list: SQLite GROUP_CONCAT items_summary', async () => {
    const rows = await distributions.list({});
    const row = rows.find((r) => Number(r.distribution_id) === distributionId);
    assert(row, 'row found');
    eq(row.beneficiaries_count, 1, 'beneficiaries_count');
    eq(row.item_units, 10, 'item_units');
    assert(String(row.items_summary).includes('Test Item'), `summary text: ${row.items_summary}`);
  });

  await checkAsync('distributions.complete: full guarded transaction', async () => {
    const res = await distributions.complete(distributionId, 1);
    eq(res.itemsDeducted, 1, 'itemsDeducted');
    eq(res.beneficiariesServed, 1, 'beneficiariesServed');
    const inv = await dbIndex.query('SELECT quantity_on_hand FROM inventory_items WHERE inventory_id = ?', [String(inventoryId)]);
    eq(Number(inv[0].quantity_on_hand), 90, 'stock deducted');
    const mov = await dbIndex.query('SELECT COUNT(*) n FROM inventory_movements WHERE distribution_id = ?', [String(distributionId)]);
    eq(Number(mov[0].n), 1, 'movement row');
    const dist = await dbIndex.query('SELECT status, completed_at FROM distributions WHERE distribution_id = ?', [String(distributionId)]);
    eq(dist[0].status, 'Completed', 'status');
    assert(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(dist[0].completed_at), `completed_at format ${dist[0].completed_at}`);
    const ben = await dbIndex.query('SELECT received_on FROM distribution_beneficiaries WHERE distribution_id = ?', [String(distributionId)]);
    assert(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(ben[0].received_on), `received_on format ${ben[0].received_on}`);
    const ev = await dbIndex.query(
      `SELECT e.summary, s.payload, s.payload_hash FROM events e JOIN event_snapshots s ON s.event_id = e.event_id
       WHERE e.entity_type = 'distribution' AND e.entity_id = ? AND e.event_type = 'distribution.completed'`,
      [String(distributionId)]
    );
    eq(ev.length, 1, 'completed event + snapshot');
    const payload = JSON.parse(ev[0].payload);
    eq(payload.event, 'distribution.completed', 'payload.event');
    eq(payload.facts.distribution_code, 'DIST-2026-0001', 'payload facts code');
    eq(hashing.verifyPayload(ev[0].payload, ev[0].payload_hash), true, 'payload hash verifies (Merkle v2 pipeline)');
  });

  await checkAsync('distributions.complete: failure rolls back the whole transaction', async () => {
    const d2 = await distributions.create({
      title: 'Stage 3A Fail Case',
      distributionDate: '2026-11-26',
      items: [{ inventoryId, quantity: 1000 }],
      beneficiaryIds: [1],
      actorUserId: 1,
    });
    const id2n = Number(d2.distribution_id);
    let threw = false;
    try {
      await distributions.complete(id2n, 1);
    } catch (e) {
      threw = true;
      assert(/Insufficient stock/.test(e.message), `error text: ${e.message}`);
    }
    assert(threw, 'expected Insufficient stock error');
    const inv = await dbIndex.query('SELECT quantity_on_hand FROM inventory_items WHERE inventory_id = ?', [String(inventoryId)]);
    eq(Number(inv[0].quantity_on_hand), 90, 'stock unchanged after rollback');
    const mov = await dbIndex.query('SELECT COUNT(*) n FROM inventory_movements WHERE distribution_id = ?', [String(id2n)]);
    eq(Number(mov[0].n), 0, 'no movement rows after rollback');
    const dist = await dbIndex.query('SELECT status FROM distributions WHERE distribution_id = ?', [String(id2n)]);
    eq(dist[0].status, 'Planned', 'status still Planned');
    const ev = await dbIndex.query(
      `SELECT COUNT(*) n FROM events WHERE entity_type = 'distribution' AND entity_id = ? AND event_type = 'distribution.completed'`,
      [String(id2n)]
    );
    eq(Number(ev[0].n), 0, 'no completion event after rollback');
  });

  await checkAsync('distributions.cancel: atomic update + cancelled event', async () => {
    const d3 = await distributions.create({
      title: 'Stage 3A Cancel Case',
      distributionDate: '2026-11-26',
      items: [{ inventoryId, quantity: 1 }],
      beneficiaryIds: [1],
      actorUserId: 1,
    });
    const id3n = Number(d3.distribution_id);
    const res = await distributions.cancel(id3n, 1);
    eq(res, true, 'cancel result');
    const dist = await dbIndex.query('SELECT status, updated_at FROM distributions WHERE distribution_id = ?', [String(id3n)]);
    eq(dist[0].status, 'Cancelled', 'status');
    const ev = await dbIndex.query(
      `SELECT COUNT(*) n FROM events WHERE entity_type = 'distribution' AND entity_id = ? AND event_type = 'distribution.cancelled'`,
      [String(id3n)]
    );
    eq(Number(ev[0].n), 1, 'cancel event written');
  });

  await checkAsync('distributions.triggers: Completed rows frozen (no update)', async () => {
    let threw = false;
    try {
      await dbIndex.query(`UPDATE distributions SET notes = 'attempted' WHERE distribution_id = ?`, [String(distributionId)]);
    } catch (e) {
      threw = true;
      assert(/frozen/.test(e.message), `trigger text: ${e.message}`);
    }
    assert(threw, 'expected frozen trigger error');
  });

  /* ---------- S6. transaction wrapper regression (Stage 2 parity) ---------- */
  await checkAsync('wrapper: sync callback commits', async () => {
    await dbIndex.withTransaction((txn) => {
      txn(`INSERT INTO categories (name) VALUES ('TxCat1')`);
    });
    const rows = await dbIndex.query(`SELECT COUNT(*) n FROM categories WHERE name = 'TxCat1'`);
    eq(Number(rows[0].n), 1, 'committed');
  });

  await checkAsync('wrapper: rollback on throw', async () => {
    let threw = false;
    try {
      await dbIndex.withTransaction((txn) => {
        txn(`INSERT INTO categories (name) VALUES ('TxRollback')`);
        throw new Error('deliberate');
      });
    } catch (e) {
      threw = /deliberate/.test(e.message);
    }
    assert(threw, 'error propagated');
    const rows = await dbIndex.query(`SELECT COUNT(*) n FROM categories WHERE name = 'TxRollback'`);
    eq(Number(rows[0].n), 0, 'rolled back');
  });

  await checkAsync('wrapper: async callback rejected', async () => {
    let threw = false;
    try {
      await dbIndex.withTransaction(async (txn) => { txn('SELECT 1'); });
    } catch (e) {
      threw = /synchronous/.test(e.message);
    }
    assert(threw, 'async callback must be rejected');
  });

  await checkAsync('wrapper: nested transaction rejected', async () => {
    let innerErr = null;
    try {
      await dbIndex.withTransaction((txn) => {
        /* withTransaction is async — the nested guard rejects its returned
           promise AFTER the outer sync fn returns; capture via .catch(). */
        try {
          const p = dbIndex.withTransaction((txn2) => { txn2('SELECT 1'); });
          p.catch((e) => { innerErr = e; });
        } catch (e) { innerErr = e; }
      });
    } catch (e) {
      /* outer rejection also allowed — both count as the guard firing */
    }
    assert(innerErr && /nested/.test(innerErr.message),
      `inner nested rejection: ${innerErr ? innerErr.message : 'none'}`);
  });

  /* ---------- S7. events.recordWithTxn usable from a standalone sync body ---------- */
  await checkAsync('events.record: standalone sync transaction writes feed-only event', async () => {
    const { record } = require('../src/main/services/events');
    const out = await record({
      eventType: 'donor.registered', entityType: 'donor', entityId: 1,
      summary: 'Sync standalone event', actorUserId: 1,
    });
    assert(out && out.eventId > 0, 'event id');
    assert(out.payloadHash === null, 'feed-only has no payload hash');
  });

  /* ---------- S8. money.js regression (Stage 2 vectors) ---------- */
  check('money: Stage 2 approved vectors still pass', () => {
    eq(money.sumMoney(['0.10', '0.20']), '0.30', 'vector1');
    eq(money.sumMoney(['0.01', '0.01']), '0.02', 'vector2');
    eq(money.canonicalMoney('5'), '5.00', 'vector3');
    eq(money.canonicalMoney('0.1'), '0.10', 'vector4');
    eq(money.sumMoney(['9999999999.99', '9999999999.99', '0.01']), '19999999999.99', 'uncapped aggregate (2x max + 1c)');
    let threw = false;
    try { money.toCents('1234.567'); } catch { threw = true; }
    assert(threw, '3-dp rejected');
    threw = false;
    try { money.toCents('99999999999.99'); } catch { threw = true; }
    assert(threw, '11-int-digit rejected (cap)');
  });

  /* ---------- report ---------- */
  const failed = results.filter(([s]) => s === 'FAIL');
  console.log(`\n===== Stage 3A review: ${results.length - failed.length} PASS / ${failed.length} FAIL =====`);
  for (const [status, name] of results) console.log(`${status}  ${name}`);
  if (failed.length) {
    console.log('\nFAILURES:');
    for (const [, name] of failed) console.log(` - ${name}`);
  }

  try { await dbIndex.close(); } catch { /* already closed */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp cleanup best effort */ }
  process.exit(failed.length ? 1 : 0);
}).catch((err) => {
  console.error('HARNESS-ERROR:', err && err.stack ? err.stack : err);
  process.exit(2);
});
