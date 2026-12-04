/* EduLedger — CLI batch-selection guard regression (Stage 3C follow-up).
   Verifies scripts/anchor-batch.js selectAnchorableEvents() now excludes
   already-batched events, and plans/verifies correctly end to end.

   Disposable temp DB only. Offline: NO RPC, NO wallet, NO submit — plan
   mode (anchoring.planBatch) + local verification only. */

const { app } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

app.disableHardwareAcceleration();
app.commandLine.appendSwitch('no-sandbox');

let pass = 0, failCount = 0;
function ok(cond, label) { if (cond) { pass++; console.log(`PASS  ${label}`); } else { failCount++; console.log(`FAIL  ${label}`); } }
function eq(a, b, label) { ok(a === b, `${label}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }

app.whenReady().then(async () => {
  const dbIndex = require('../src/main/database/index.js');
  const dir = path.join(os.tmpdir(), `cli-guard-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  process.env.EDULEDGER_DB_PATH = path.join(dir, 'cli-guard.db');

  const anchoring = require('../src/main/services/anchoring');
  const hashing = require('../src/main/services/hashing');

  try {
    await dbIndex.ping();

    /* The CLI dataSource verbatim from disk — no mock. To load the REAL
       functions without triggering the script's chain seams, execute only
       the head of the file up to the end of mySqlDataSource(). */
    const src = fs.readFileSync(path.join(__dirname, 'anchor-batch.js'), 'utf8');
    const endMarker = '/* ------------------------------------------------------------------ */\n/* Chain seam';
    const endIdx = src.indexOf(endMarker);
    ok(endIdx > 0, 'CLI file chain-seam marker located (surgical load head)');
    /* src/main path differs from the script's ../src relative — rewrite it.
       The script itself has no exports (standalone CLI), so append one for
       the dataSource factory only. */
    const head = src.slice(0, endIdx)
      .replace(/require\('\.\.\/src\/main\/(.+?)'\)/g, "require('../src/main/$1')")
      + "\nmodule.exports = { mySqlDataSource };\n";
    const mod = { exports: {} };
    new Function('module', 'exports', 'require', 'console', 'process', head)(mod, mod.exports, require, console, process);
    const cliDs = mod.exports.mySqlDataSource();
    ok(typeof cliDs.selectAnchorableEvents === 'function', 'CLI dataSource loaded from real file text (no mock)');
    ok(/batch_id IS NULL/.test(src.slice(src.indexOf('async selectAnchorableEvents'), src.indexOf('async insertBatch'))),
       'CLI select SQL now carries AND e.batch_id IS NULL');

    /* real Local snapshot event seeder (hash through the actual pipeline) */
    let seq = 0;
    async function mkEvent(type, entity) {
      seq += 1;
      const payload = hashing.buildEventPayload({
        event: { eventType: type, allowlist: ['amount', 'currency', 'method', 'donationId'], requiredFields: [] },
        entity: 'donation',
        recordId: String(seq),
        at: '2026-11-27 08:00:00',
        facts: { amount: `${seq}.50`, currency: 'PHP', method: 'Cash', donationId: seq },
      });
      const hash = hashing.hashPayload(payload);
      const ins = await dbIndex.query(
        `INSERT INTO events (event_type, entity_type, entity_id, summary, status)
         VALUES (?, 'donation', ?, ?, 'Local')`, [type, String(entity), `seed ${type} ${seq}`]);
      await dbIndex.query(
        `INSERT INTO event_snapshots (event_id, payload, payload_hash) VALUES (?, ?, ?)`,
        [String(ins.insertId), payload, hash]);
      return Number(ins.insertId);
    }

    const NET = 'base-sepolia';
    const CA = '0x' + 'ab'.repeat(20);

    /* ============ Scenario A: fresh DB ============ */
    console.log('\n[A] Fresh database — plan over all unbatched events');
    const a1 = await mkEvent('donation.approved', 1);
    const a2 = await mkEvent('donation.approved', 2);
    const a3 = await mkEvent('donation.rejected', 3);
    const selA = await cliDs.selectAnchorableEvents();
    eq(selA.length, 3, 'A: CLI selects all 3 eligible unbatched events');
    eq(selA.map((r) => Number(r.event_id)).join(','), [a1, a2, a3].join(','), 'A: selection order event_id ASC');
    const planA = await anchoring.planBatch({ dataSource: cliDs, network: NET, contractAddress: CA });
    eq(planA.planned, true, 'A: planBatch planned');
    eq(planA.plan.leafCount, 3, 'A: batch 1 leaf_count = 3');
    const rootA = planA.plan.rootHash;
    eq(/^[0-9a-f]{64}$/.test(rootA), true, 'A: root is 64-hex');
    const stampA = await dbIndex.query(`SELECT event_id FROM events WHERE batch_id = 1 ORDER BY event_id`);
    eq(stampA.map((r) => Number(r.event_id)).join(','), [a1, a2, a3].join(','), 'A: all 3 events stamped batch_id = 1');
    const stA = await dbIndex.query(`SELECT status FROM anchor_batches WHERE batch_id = 1`);
    eq(stA[0].status, 'Pending', 'A: batch 1 Pending');

    /* ============ Scenario B: existing batch + new events ============ */
    console.log('\n[B] Second plan with batch 1 present + 2 new events');
    const b1 = await mkEvent('donation.approved', 4);
    const b2 = await mkEvent('inventory.adjusted', 5);
    const selB = await cliDs.selectAnchorableEvents();
    eq(selB.length, 2, 'B: CLI selects ONLY the 2 new unbatched events');
    eq(selB.map((r) => Number(r.event_id)).join(','), [b1, b2].join(','), 'B: selection = new events only');
    const planB = await anchoring.planBatch({ dataSource: cliDs, network: NET, contractAddress: CA });
    eq(planB.planned, true, 'B: second plan succeeds (no abort)');
    eq(planB.batchId, 2, 'B: second batch is id 2');
    eq(planB.plan.leafCount, 2, 'B: batch 2 leaf_count = 2 (new events only)');
    const stampB = await dbIndex.query(`SELECT event_id FROM events WHERE batch_id = 2 ORDER BY event_id`);
    eq(stampB.map((r) => Number(r.event_id)).join(','), [b1, b2].join(','), 'B: batch 2 contains exactly the 2 new events');
    const stampA2 = await dbIndex.query(`SELECT event_id FROM events WHERE batch_id = 1 ORDER BY event_id`);
    eq(stampA2.map((r) => Number(r.event_id)).join(','), [a1, a2, a3].join(','), 'B: batch 1 membership unchanged');
    const v1 = await anchoring.verifyBatchLocal({ batchId: 1, dataSource: cliDs });
    eq(v1.verified, true, 'B: batch 1 PASSES local verification');
    const v2 = await anchoring.verifyBatchLocal({ batchId: 2, dataSource: cliDs });
    eq(v2.verified, true, 'B: batch 2 PASSES local verification');

    /* ============ Scenario C: no eligible events ============ */
    console.log('\n[C] Plan when every event is already batched');
    const selC = await cliDs.selectAnchorableEvents();
    eq(selC.length, 0, 'C: CLI selects nothing (all events batched)');
    const planC = await anchoring.planBatch({ dataSource: cliDs, network: NET, contractAddress: CA });
    eq(planC.planned, false, 'C: planBatch refuses cleanly');
    eq(planC.reason, 'NO_ELIGIBLE_EVENTS', 'C: refusal reason NO_ELIGIBLE_EVENTS');
    const batchCountC = await dbIndex.query(`SELECT COUNT(*) AS n FROM anchor_batches`);
    eq(Number(batchCountC[0].n), 2, 'C: no extra Pending batch created (still 2)');

    /* ============ Scenario D: database integrity ============ */
    console.log('\n[D] Integrity sweep across both batches');
    const evD = await dbIndex.query(`SELECT event_id, batch_id, status FROM events ORDER BY event_id`);
    const withBatch = evD.filter((r) => r.batch_id != null);
    eq(withBatch.length, 5, 'D: all 5 events batched, none left dangling');
    const ids1 = evD.filter((r) => Number(r.batch_id) === 1).map((r) => Number(r.event_id));
    const ids2 = evD.filter((r) => Number(r.batch_id) === 2).map((r) => Number(r.event_id));
    ok(ids1.length === 3 && ids2.length === 2, 'D: per-batch membership 3 + 2');
    ok(ids1.every((i) => !ids2.includes(i)), 'D: no event is duplicated across batches');
    eq(evD.every((r) => r.status === 'Local'), true, 'D: events remain Local (plan-only, no anchor writes)');
    const b1row = (await dbIndex.query(`SELECT leaf_count, root_hash FROM anchor_batches WHERE batch_id = 1`))[0];
    const b2row = (await dbIndex.query(`SELECT leaf_count, root_hash FROM anchor_batches WHERE batch_id = 2`))[0];
    eq(Number(b1row.leaf_count), 3, 'D: batch 1 leaf_count matches membership (3)');
    eq(Number(b2row.leaf_count), 2, 'D: batch 2 leaf_count matches membership (2)');
    /* stored roots must equal a fresh Merkle recomputation over actual members */
    const mem1 = await dbIndex.query(
      `SELECT s.payload FROM events e JOIN event_snapshots s ON s.event_id = e.event_id
       WHERE e.batch_id = 1 ORDER BY e.event_id`);
    const mem2 = await dbIndex.query(
      `SELECT s.payload FROM events e JOIN event_snapshots s ON s.event_id = e.event_id
       WHERE e.batch_id = 2 ORDER BY e.event_id`);
    const root1re = hashing.merkleRoot(mem1.map((m) => hashing.hashPayload(m.payload)));
    const root2re = hashing.merkleRoot(mem2.map((m) => hashing.hashPayload(m.payload)));
    eq(String(b1row.root_hash).toLowerCase(), root1re, 'D: batch 1 stored root == Merkle over actual members');
    eq(String(b2row.root_hash).toLowerCase(), root2re, 'D: batch 2 stored root == Merkle over actual members');

    /* reference check: app-side query already had the guard before this fix */
    const appSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'services', 'anchor-data.js'), 'utf8');
    const mApp = appSrc.match(/async selectAnchorableEvents\(\)\s*\{\s*return query\(\s*`([^`]+)`/);
    ok(!!mApp && /batch_id IS NULL/.test(mApp[1]), 'REFERENCE: app-side anchor-data.js select keeps its batch_id IS NULL guard');
    ok(!!mApp && /WHERE e\.status = 'Local' AND e\.batch_id IS NULL/.test(mApp[1]),
       'REFERENCE: app-side select structure matches the CLI fix');

    /* ---------- report ---------- */
    const failed = failCount;
    console.log(`\n===== CLI guard regression: ${pass} PASS / ${failed} FAIL =====`);
  } catch (e) {
    failCount++;
    console.log('HARNESS-ERROR:', e && e.stack ? e.stack : e);
  } finally {
    try { await dbIndex.close(); } catch { /* noop */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    process.exit(failCount ? 1 : 0);
  }
});
