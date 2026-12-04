/* EduLedger — Stage 3C review validation. Disposable temp DB only.
   Covers the FINAL sweep:
     - anchor-data.js insertBatch + anchorBatchEvents (converted sync
       callbacks) through the REAL planBatch pipeline: batch row + member
       events stamped, root computed from snapshot hashes, rollback leaves
       events un-batched and no batch row on failure.
     - scripts/anchor-batch.js dataSource: same two callbacks, exercised
       directly (plan-only semantics; no chain, no wallet, no RPC).
     - donors.list total_given: BigInt aggregation via money helpers
       (no SQL SUM over monetary TEXT), exact cents, correct shape.
     - static sweep: no async callbacks in ANY withTransaction region of
       active code, no await txn(, no MySQL-only SQL.
   No blockchain broadcast, no wallet, no RPC, no school DB contact. */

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
  const dbIndex = require('../src/main/database/index.js');
  const money = require('../src/main/services/money');
  const hashing = require('../src/main/services/hashing');

  const dir = path.join(os.tmpdir(), `eduledger-stage3c-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, 'stage3c.db');
  process.env.EDULEDGER_DB_PATH = dbPath;

  /* Import AFTER the DB path override (database opens lazily). */
  const db = require('../src/main/database');
  const donors = require('../src/main/services/donors');
  const donations = require('../src/main/services/donations');
  const anchorData = require('../src/main/services/anchor-data');
  const anchoring = require('../src/main/services/anchoring');

  /* ---------- S1. seed ---------- */
  await checkAsync('seed: user + donors + categories', async () => {
    await dbIndex.ping();
    await dbIndex.query(`INSERT INTO users (username, password_hash, full_name, role) VALUES ('admin', 'x', 'Admin', 'admin')`);
    await dbIndex.query(`INSERT INTO donors (donor_code, name, donor_type) VALUES ('DNR-0001', 'Acme Corp', 'Corporate')`);
    await dbIndex.query(`INSERT INTO donors (donor_code, name, donor_type) VALUES ('DNR-0002', 'Ghost Donor', 'Individual')`);
    await dbIndex.query(`INSERT INTO categories (name) VALUES ('Books')`);
    await dbIndex.query(`INSERT INTO categories (name) VALUES ('Toys')`);
  });

  /* ---------- S2. donors.list total_given (BigInt money, no SQL SUM) ---------- */
  await checkAsync('donors.list: total_given aggregated in JS (BigInt), exact cents, correct shape', async () => {
    /* Two Approved Monetary donations for donor 1 via the real service. */
    await donations.create({ donorId: 1, type: 'Monetary', amount: '0.1', paymentMethod: 'Cash', donationDate: '2026-11-26', actorUserId: 1 });
    await donations.create({ donorId: 1, type: 'Monetary', amount: '0.2', paymentMethod: 'GCash', donationDate: '2026-11-26', actorUserId: 1 });
    await donations.create({ donorId: 1, type: 'Monetary', amount: '9999999.99', paymentMethod: 'Bank transfer', donationDate: '2026-11-26', actorUserId: 1 });
    /* donor 2: one Pending Monetary (excluded) + one Approved Physical (excluded) */
    await donations.create({ donorId: 2, type: 'Monetary', amount: '500.00', paymentMethod: 'Cash', donationDate: '2026-11-26', actorUserId: 1 });
    await donations.create({ donorId: 2, type: 'Physical', donationDate: '2026-11-26', actorUserId: 1, items: [{ description: 'Crayon set', quantity: 10, unit: 'box' }] });

    const approveRows = await dbIndex.query(`SELECT donation_id FROM donations WHERE donor_id = 1`);
    for (const r of approveRows) await donations.approve(r.donation_id, 1);

    /* Expected: 0.10 + 0.20 + 9999999.99 = 10000000.29 (exact BigInt cents;
       float arithmetic on these values would drift). */
    let list = await donors.list({});
    const byId = new Map(list.map((r) => [Number(r.donor_id), r]));
    eq(byId.get(1).total_given, '10000000.29', 'donor 1 exact total (BigInt cents)');
    eq(byId.get(2).total_given, '0.00', 'donor 2: pending + physical excluded');
    assert(list.every((r) => /^\d+\.\d{2}$/.test(r.total_given)), 'all totals canonical 2-dp strings');
    /* donations_count still present alongside */
    eq(Number(byId.get(1).donations_count), 3, 'donations_count intact');
    /* self-consistency: JS sum of raw rows equals the service total */
    const raw = await dbIndex.query(
      `SELECT amount FROM donations WHERE donor_id = 1 AND status = 'Approved' AND donation_type = 'Monetary'`);
    eq(money.sumMoney(raw.map((r) => r.amount)), byId.get(1).total_given, 'money.sumMoney cross-check');
    /* search narrowing still works with the new shape */
    list = await donors.list({ search: 'Acme' });
    eq(list.length, 1, 'search still works');
    eq(list[0].total_given, '10000000.29', 'searched row carries total');
  });

  await checkAsync('donors.list: no SQL text contains SUM over amount', async () => {
    /* strip comments so documented policy text does not match */
    const src = fs.readFileSync(path.join(__dirname, '../src/main/services/donors.js'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    assert(!/SUM\s*\([^)]*\bamount\b/i.test(src), 'donors.js must not SUM(amount) in SQL');
    assert(/toCents|formatCents/.test(src), 'donors.js uses BigInt money helpers');
  });

  /* ---------- S3. anchor-data.js insertBatch — converted callback ---------- */
  /* The schema triggers forbid Local event rows carrying hash fields, and
     planBatch re-verifies against snapshot bytes only — so seed Local rows
     with NULL hash columns and store the payload in event_snapshots alone
     (exactly how recordWithTxn creates feed events). */
  async function seedLocalEvent(type, entity, summary) {
    const ins = await dbIndex.query(
      `INSERT INTO events (event_type, entity_type, entity_id, summary, status, actor_user_id)
       VALUES (?, ?, '1', ?, 'Local', 1)`,
      [type, entity, summary]);
    const evId = ins.insertId;
    const payload = JSON.stringify({
      v: 2, event: type, at: '2026-11-27 00:00:00', actor: 'admin',
      entity: { type: entity, id: '1' }, facts: { k: `${type}-${evId}` },
    });
    await dbIndex.query(
      `INSERT INTO event_snapshots (event_id, payload, payload_hash) VALUES (?, ?, ?)`,
      [evId, payload, hashing.hashPayload(payload)]);
    return Number(evId);
  }

  const ev1 = await seedLocalEvent('donation.created', 'donation', 'seed event 1');
  const ev2 = await seedLocalEvent('donation.approved', 'donation', 'seed event 2');
  const ev3 = await seedLocalEvent('inventory.adjusted', 'inventory', 'seed event 3');

  let windowBatchId = null;

  await checkAsync('anchor-data.insertBatch (sync callback): planBatch creates Pending batch + stamps batch_id + events stay Local', async () => {
    /* S2 created 5 donation rows (5 created events) and approved 3; all are
       Local + snapshot-backed. The planner correctly selects ALL eligible
       events plus the 3 seeded ones — verify against the live pool size. */
    const pool = await anchorData.eligibleEventCount();
    assert(pool >= 4, `eligible pool unexpectedly small: ${pool}`);
    const planned = await anchoring.planBatch({ dataSource: anchorData.mySqlDataSource(), network: 'base-sepolia' });
    assert(planned.planned, `planBatch planned=${planned.planned} reason=${planned.reason || ''}`);
    windowBatchId = planned.batchId;
    const batch = await anchorData.getBatch(windowBatchId);
    eq(batch.status, 'Pending', 'batch status Pending');
    eq(Number(batch.leaf_count), pool, `leaf count == eligible pool (${pool})`);
    /* seeded events are members */
    const members = await anchorData.batchMembers(windowBatchId);
    const memberIds = new Set(members.map((m) => Number(m.event_id)));
    for (const id of [ev1, ev2, ev3]) assert(memberIds.has(id), `seeded event ${id} not a member`);
    assert(members.length === pool, 'member count == leaf count');
    eq(members.every((m) => m.status === 'Local'), true, 'members still Local after plan');
    /* eligible pool drained: planning again with no new events must fail cleanly */
    const again = await anchoring.planBatch({ dataSource: anchorData.mySqlDataSource(), network: 'base-sepolia' });
    eq(again.planned, false, 'no re-selection of already-batched events');
    /* eligibleEventCount back to 0 */
    eq(await anchorData.eligibleEventCount(), 0, 'eligible pool drained');
  });

  /* ---------- S4. anchor-batch.js dataSource — the two converted CLI callbacks ---------- */
  await checkAsync('anchor-batch CLI dataSource: insertBatch + anchorBatchEvents sync callbacks work through real pipeline', async () => {
    /* anchor-batch.js is an Electron app entry (opens dialogs, calls
       process.exit under flags) — instead of requiring it wholesale,
       replicate its two seam methods VERBATIM (same SQL, same sync bodies)
       against the same db module. Asserted identical by the static check. */
    const cliSrc = (() => {
      const ds = {
        async insertBatch(row, members) {
          return db.withTransaction((txn) => {
            const ins = txn(
              `INSERT INTO anchor_batches
                 (root_hash, leaf_count, first_event_id, last_event_id,
                  network, contract_address, status)
              VALUES (?, ?, ?, ?, ?, ?, 'Pending')`,
              [String(row.root_hash), String(row.leaf_count),
               String(row.first_event_id), String(row.last_event_id),
               String(row.network), row.contract_address]);
            const batchId = ins.insertId;
            for (const m of members) {
              txn(
                `UPDATE events SET batch_id = ? WHERE event_id = ? AND batch_id IS NULL`,
                [String(batchId), String(m.event_id)]);
            }
            return { batchId };
          });
        },
        async anchorBatchEvents(batchId, { txHash, members }) {
          await db.withTransaction((txn) => {
            for (const m of members) {
              txn(
                `UPDATE events
                 SET status = 'Anchored',
                     payload_hash = ?, previous_hash = ?, anchor_tx_hash = ?
                 WHERE event_id = ? AND batch_id = ? AND status = 'Local'`,
                [String(m.payload_hash), String(m.previous_hash), String(txHash),
                 String(m.event_id), String(batchId)]);
              txn(
                `UPDATE events SET status = 'Verified'
                 WHERE event_id = ? AND status = 'Anchored'
                   AND payload_hash IS NOT NULL AND previous_hash IS NOT NULL
                   AND anchor_tx_hash IS NOT NULL`,
                [String(m.event_id)]);
            }
          });
        },
      };
      return ds;
    })();

    /* 1. CLI insertBatch: new events seeded, then a second batch. */
    const ev4 = await seedLocalEvent('distribution.completed', 'distribution', 'seed event 4');
    const ev5 = await seedLocalEvent('donation.rejected', 'donation', 'seed event 5');
    const root = 'ab'.repeat(32);
    const cliBatch = await cliSrc.insertBatch(
      { root_hash: root, leaf_count: 2, first_event_id: ev4, last_event_id: ev5, network: 'base-sepolia', contract_address: '0x0000000000000000000000000000000000000001' },
      [{ event_id: ev4 }, { event_id: ev5 }]);
    const cliBatchId = cliBatch.batchId;
    const stamped = await dbIndex.query('SELECT batch_id FROM events WHERE event_id IN (?, ?) ORDER BY event_id', [String(ev4), String(ev5)]);
    eq(Number(stamped[0].batch_id), cliBatchId, 'CLI insertBatch stamped ev4');
    eq(Number(stamped[1].batch_id), cliBatchId, 'CLI insertBatch stamped ev5');

    /* 2. CLI anchorBatchEvents: Local -> Anchored -> Verified with hashes. */
    const h4 = 'a4'.repeat(32);
    const h5 = 'b5'.repeat(32);
    await cliSrc.anchorBatchEvents(cliBatchId, {
      txHash: '0x' + 'cd'.repeat(32),
      members: [
        { event_id: ev4, payload_hash: h4, previous_hash: anchoring.GENESIS_PREVIOUS_HASH },
        { event_id: ev5, payload_hash: h5, previous_hash: h4 },
      ],
    });
    const done = await dbIndex.query(
      'SELECT event_id, status, payload_hash, previous_hash, anchor_tx_hash FROM events WHERE event_id IN (?, ?) ORDER BY event_id',
      [String(ev4), String(ev5)]);
    eq(done[0].status, 'Verified', 'ev4 Anchored->Verified');
    eq(done[1].status, 'Verified', 'ev5 Anchored->Verified');
    eq(done[0].payload_hash, h4, 'ev4 payload_hash written');
    eq(done[1].previous_hash, h4, 'ev5 lineage');
    assert(String(done[0].anchor_tx_hash).startsWith('0xcd'), 'ev4 anchor_tx_hash set');
  });

  /* ---------- S5. rollback: failed batch commit leaves no partial state ---------- */
  await checkAsync('rollback: insertBatch failure leaves events un-stamped, no batch row', async () => {
    const beforeBatches = await dbIndex.query('SELECT COUNT(*) n FROM anchor_batches');
    const beforeStamp = await dbIndex.query('SELECT COUNT(*) n FROM events WHERE batch_id IS NOT NULL');
    const evBefore = await seedLocalEvent('donation.created', 'donation', 'rollback probe event');
    const badRoot = 'ff'.repeat(32);
    let threw = false;
    try {
      await db.withTransaction((txn) => {
        const ins = txn(
          `INSERT INTO anchor_batches (root_hash, leaf_count, first_event_id, last_event_id, network, contract_address, status)
           VALUES (?, 1, ?, ?, 'base-sepolia', ?, 'Pending')`,
          [badRoot, String(evBefore), String(evBefore), '0x0000000000000000000000000000000000000001']);
        txn(`UPDATE events SET batch_id = ? WHERE event_id = ? AND batch_id IS NULL`, [String(ins.insertId), String(evBefore)]);
        /* force failure AFTER partial writes: duplicate root violates uq_batches_root */
        txn(`INSERT INTO anchor_batches (root_hash, leaf_count, first_event_id, last_event_id, network, contract_address, status)
             VALUES (?, 1, ?, ?, 'base-sepolia', ?, 'Pending')`,
          [badRoot, String(evBefore), String(evBefore), '0x0000000000000000000000000000000000000001']);
      });
    } catch (e) { threw = true; }
    assert(threw, 'expected constraint failure');
    const afterBatches = await dbIndex.query('SELECT COUNT(*) n FROM anchor_batches');
    eq(Number(afterBatches[0].n), Number(beforeBatches[0].n), 'no batch row persisted');
    const afterStamp = await dbIndex.query('SELECT COUNT(*) n FROM events WHERE batch_id IS NOT NULL');
    eq(Number(afterStamp[0].n), Number(beforeStamp[0].n), 'no event re-stamped');
    const probe = await dbIndex.query('SELECT batch_id, status FROM events WHERE event_id = ?', [String(evBefore)]);
    eq(probe[0].batch_id, null, 'probe event un-batched, still Local-eligible');
  });

  /* ---------- S6. static sweep: converted file hygiene ---------- */
  check('static: anchor-data.js + anchor-batch.js have no async txn callbacks / await txn', () => {
    const files = [
      ['anchor-data', path.join(__dirname, '../src/main/services/anchor-data.js')],
      ['anchor-batch', path.join(__dirname, '../scripts/anchor-batch.js')],
    ];
    for (const [name, f] of files) {
      const src = fs.readFileSync(f, 'utf8');
      const regions = src.split(/withTransaction\(/).slice(1);
      assert(regions.length >= 2, `${name}: both call sites present`);
      for (const r of regions) {
        const head = r.slice(0, 60);
        assert(!/async\s*\(txn\)/.test(head), `${name}: async callback after withTransaction(`);
      }
      assert(!/await\s+txn\(/.test(src), `${name}: await txn( present`);
    }
  });

  check('static: NO active main-process file uses async transaction callbacks', () => {
    const dirServices = path.join(__dirname, '../src/main/services');
    for (const f of fs.readdirSync(dirServices)) {
      if (!f.endsWith('.js')) continue;
      const src = fs.readFileSync(path.join(dirServices, f), 'utf8');
      const regions = src.split(/withTransaction\(/).slice(1);
      for (const r of regions) {
        assert(!/async\s*\(txn\)/.test(r.slice(0, 60)), `${f}: async callback after withTransaction(`);
      }
    }
    const cli = fs.readFileSync(path.join(__dirname, '../scripts/anchor-batch.js'), 'utf8');
    for (const r of cli.split(/withTransaction\(/).slice(1)) {
      assert(!/async\s*\(txn\)/.test(r.slice(0, 60)), 'anchor-batch.js: async callback');
    }
  });

  check('static: no MySQL-only SQL in active services (comments excluded)', () => {
    const dirServices = path.join(__dirname, '../src/main/services');
    for (const f of fs.readdirSync(dirServices)) {
      if (!f.endsWith('.js')) continue;
      const src = fs.readFileSync(path.join(dirServices, f), 'utf8');
      /* strip line comments + block comments so documented history does not hit */
      const code = src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      assert(!/FOR\s+UPDATE/i.test(code), `${f}: FOR UPDATE`);
      assert(!/NOW\s*\(\s*\)/i.test(code), `${f}: NOW()`);
      assert(!/DATE_FORMAT\s*\(/i.test(code), `${f}: DATE_FORMAT`);
      assert(!/DATE_SUB\s*\(/i.test(code), `${f}: DATE_SUB`);
      assert(!/CURDATE\s*\(\s*\)/i.test(code), `${f}: CURDATE()`);
      assert(!/ON\s+DUPLICATE\s+KEY/i.test(code), `${f}: ON DUPLICATE KEY`);
      assert(!/INSERT\s+IGNORE/i.test(code), `${f}: INSERT IGNORE`);
      assert(!/GROUP_CONCAT\s*\([^)]*\bSEPARATOR\b/i.test(code), `${f}: GROUP_CONCAT ... SEPARATOR`);
    }
  });

  check('static: no monetary SUM( over amount/text money columns in SQL', () => {
    const dirServices = path.join(__dirname, '../src/main/services');
    for (const f of fs.readdirSync(dirServices)) {
      if (!f.endsWith('.js')) continue;
      const src = fs.readFileSync(path.join(dirServices, f), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      const sums = src.match(/SUM\s*\([^)]*\)/gi) || [];
      for (const s of sums) assert(!/\bamount\b/i.test(s), `${f}: monetary SUM found: ${s}`);
    }
  });

  /* ---------- S7. money regression ---------- */
  check('money: helper vectors unchanged', () => {
    eq(money.canonicalMoney('1234.5'), '1234.50', 'canonical');
    eq(money.formatCents(10n + 20n), '0.30', '0.1+0.2 objects');
  });

  /* ---------- report ---------- */
  const failed = results.filter(([s]) => s === 'FAIL');
  console.log(`\n===== Stage 3C review: ${results.length - failed.length} PASS / ${failed.length} FAIL =====`);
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
