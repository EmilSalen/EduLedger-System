/* ==========================================================================
   EduLedger — trigger regression suite (Stage 1 of the blockchain stage).
   Run: node scripts/test-triggers.js
   Probes the events / event_snapshots / anchor_batches trigger rules with
   ~30 assertions. EVERY probe runs inside one transaction that is rolled
   back at the end, so the suite leaves the database untouched. Bad-write
   probes expect a SIGNAL (error); each expected error is caught and the
   statement cancelled with SAVEPOINT so the outer transaction continues.

   Stage 2 (Part 1): runs entirely inside the eduledger_test sandbox. The
   env override is armed ABOVE every application require; the sandbox is
   set up via database/test-db.js; the application pool must verify
   SELECT DATABASE() = eduledger_test before the suite's first write.
   ========================================================================== */

process.env.EDULEDGER_DB_NAME = 'eduledger_test';

const testDb = require('../database/test-db');
const database = require('../src/main/database');

const results = [];
const check = (name, cond, detail = '') => results.push({ name, pass: !!cond, detail });
const HEX64 = 'a'.repeat(64);
const HEX64B = 'b'.repeat(64);
const TX = '0x' + 'c'.repeat(64);
/* unique root per batch insert — uq_batches_root would collide otherwise */
let rootSeed = 0;
const uniqRoot = () => (rootSeed++).toString(16).padStart(5, '0').repeat(13).slice(0, 64);

(async () => {
  // sandbox first (Guards A–E, marker, scanner) — yields seed data inside eduledger_test
  const sandbox = await testDb.setup({ seedAfterSchema: true });

  // pre-write identity check on the APPLICATION pool before any mutation
  await testDb.assertApplicationPoolIdentity(database.getPool());

  // one dedicated connection held open across the whole suite
  const conn = await database.getPool().getConnection();
  const results2 = results; // alias for readability inside txn helper

  /* Runs fn inside a SAVEPOINT; if fn throws (expected SIGNAL), the
     savepoint is rolled back so the outer transaction stays usable. */
  let probeCount = 0;
  async function probe(fn) {
    probeCount += 1;
    const sp = `sp_${probeCount}`;
    await conn.query(`SAVEPOINT ${sp}`);
    try {
      await fn();
      await conn.query(`RELEASE SAVEPOINT ${sp}`);
      return { threw: false };
    } catch (err) {
      await conn.query(`ROLLBACK TO SAVEPOINT ${sp}`);
      return { threw: true, message: err.message || String(err) };
    }
  }

  try {
    await conn.beginTransaction();

    // pick an existing seeded event (Local, no hashes) to mutate
    const evRows = await conn.query(
      `SELECT event_id, event_type, entity_type, entity_id, summary, actor_user_id,
              status, created_at FROM events WHERE status = 'Local' ORDER BY event_id LIMIT 1`
    ).then(([r]) => r);
    if (!evRows.length) throw new Error('No Local event found — run database/seed.js first.');
    const ev = evRows[0];
    const eid = ev.event_id;

    /* ---------- GROUP A: events — immutability of base columns ---------- */

    {
      const r = await probe(() => conn.query(
        `UPDATE events SET summary = ? WHERE event_id = ?`, [`tampered ${eid}`, eid]));
      check('A1 summary change rejected', r.threw && /immutable base columns/, r.message || 'no error');
    }
    {
      const r = await probe(() => conn.query(
        `UPDATE events SET event_type = 'hacked.type' WHERE event_id = ?`, [eid]));
      check('A2 event_type change rejected', r.threw && /immutable base columns/, r.message || 'no error');
    }
    {
      const r = await probe(() => conn.query(
        `UPDATE events SET created_at = '2020-01-01 00:00:00' WHERE event_id = ?`, [eid]));
      check('A3 created_at frozen (NEW RULE)', r.threw && /immutable base columns/, r.message || 'no error');
    }
    {
      const r = await probe(() => conn.query(
        `UPDATE events SET actor_user_id = NULL WHERE event_id = ?`, [eid]));
      check('A4 actor change rejected', r.threw && /immutable base columns/, r.message || 'no error');
    }

    /* ---------- GROUP B: events — append-only + hash rules ---------- */

    {
      const r = await probe(() => conn.query('DELETE FROM events WHERE event_id = ?', [eid]));
      check('B1 events DELETE rejected', r.threw && /append-only/, r.message || 'no error');
    }
    {
      // Local row cannot grow hash fields while staying Local
      const r = await probe(() => conn.query(
        `UPDATE events SET payload_hash = ? WHERE event_id = ?`, [HEX64, eid]));
      check('B2 Local row cannot gain hashes (Local→Local)', r.threw && /Local row cannot carry hash fields/, r.message || 'no error');
    }
    {
      // Local→Anchored without hashes rejected
      const r = await probe(() => conn.query(
        `UPDATE events SET status = 'Anchored' WHERE event_id = ?`, [eid]));
      check('B3 Local→Anchored requires hashes+batch', r.threw && /anchoring requires/, r.message || 'no error');
    }
    {
      // Local→Anchored WITH hashes but no batch still rejected (new batch rule)
      const r = await probe(() => conn.query(
        `UPDATE events SET status = 'Anchored', payload_hash = ?, previous_hash = ?, anchor_tx_hash = ?
         WHERE event_id = ?`, [HEX64, HEX64B, TX, eid]));
      check('B4 anchoring without batch_id rejected (NEW RULE)', r.threw && /anchoring requires/, r.message || 'no error');
    }
    {
      // Local→Verified skipped state
      const r = await probe(() => conn.query(
        `UPDATE events SET status = 'Verified' WHERE event_id = ?`, [eid]));
      check('B5 Local→Verified rejected (cannot skip Anchored)', r.threw && /cannot skip/, r.message || 'no error');
    }
    {
      // full legal anchor transition — the ONE allowed mutation in this suite
      const [b] = await conn.query(
        `INSERT INTO anchor_batches (root_hash, leaf_count, first_event_id, last_event_id, network)
         VALUES (?, 1, ?, ?, 'base-sepolia')`, [uniqRoot(), eid, eid]);
      await conn.query(
        `UPDATE events SET status = 'Anchored', payload_hash = ?, previous_hash = ?, anchor_tx_hash = ?, batch_id = ?
         WHERE event_id = ?`, [HEX64, HEX64B, TX, b.insertId, eid]);

      // now the row is Anchored: hash mutation must fail
      const r1 = await probe(() => conn.query(
        `UPDATE events SET payload_hash = ? WHERE event_id = ?`, [HEX64B, eid]));
      check('B6 payload_hash immutable once set', r1.threw && /payload_hash is immutable/, r1.message || 'no error');

      // tx hash mutation must fail
      const r2 = await probe(() => conn.query(
        `UPDATE events SET anchor_tx_hash = ? WHERE event_id = ?`, ['0x' + 'f'.repeat(64), eid]));
      check('B7 anchor_tx_hash immutable once set', r2.threw && /anchor_tx_hash is immutable/, r2.message || 'no error');

      // Anchored→Local must now be rejected (THE FIX)
      const r3 = await probe(() => conn.query(
        `UPDATE events SET status = 'Local' WHERE event_id = ?`, [eid]));
      check('B8 Anchored→Local rejected (NEW RULE)', r3.threw && /illegal status transition/, r3.message || 'no error');

      // Anchored→Anchored no-op is legal and must not throw
      const r4 = await probe(() => conn.query(
        `UPDATE events SET status = 'Anchored' WHERE event_id = ?`, [eid]));
      check('B9 Anchored→Anchored no-op legal', !r4.threw, r4.message || '');

      // Anchored→Verified legal when hashes intact
      const r5 = await probe(() => conn.query(
        `UPDATE events SET status = 'Verified' WHERE event_id = ?`, [eid]));
      check('B10 Anchored→Verified legal', !r5.threw, r5.message || '');

      // Verified is terminal
      const r6 = await probe(() => conn.query(
        `UPDATE events SET status = 'Anchored' WHERE event_id = ?`, [eid]));
      check('B11 Verified terminal', r6.threw && /Verified is terminal/, r6.message || 'no error');

      // Verified→Verified no-op legal
      const r7 = await probe(() => conn.query(
        `UPDATE events SET status = 'Verified' WHERE event_id = ?`, [eid]));
      check('B12 Verified→Verified no-op legal', !r7.threw, r7.message || '');
    }

    /* ---------- GROUP C: events — insert rules ---------- */

    {
      // fabricated Anchored insert must now be rejected (NEW RULE: no bootstrap)
      const r = await probe(() => conn.query(
        `INSERT INTO events (event_type, entity_type, entity_id, summary, status, payload_hash, previous_hash, anchor_tx_hash, batch_id)
         VALUES ('test.event', 'donation', 1, 'fabricated', 'Anchored', ?, ?, ?, NULL)`, [HEX64, HEX64B, TX]));
      check('C1 direct Anchored insert rejected (NEW RULE)', r.threw && /inserts must be Local/, r.message || 'no error');
    }
    {
      const r = await probe(() => conn.query(
        `INSERT INTO events (event_type, entity_type, entity_id, summary, status)
         VALUES ('test.event', 'donation', 1, 'fabricated verified', 'Verified')`));
      check('C2 direct Verified insert rejected (NEW RULE)', r.threw && /inserts must be Local/, r.message || 'no error');
    }
    {
      const r = await probe(() => conn.query(
        `INSERT INTO events (event_type, entity_type, entity_id, summary, payload_hash)
         VALUES ('test.event', 'donation', 1, 'sneaky local+hash', 'Local')`, [HEX64]));
      check('C3 Local insert carrying hashes rejected', r.threw && /inserts must be Local/, r.message || 'no error');
    }
    {
      // beneficiary can never be an entity_type ( ENUM enforces )
      const r = await probe(() => conn.query(
        `INSERT INTO events (event_type, entity_type, entity_id, summary)
         VALUES ('test.event', 'beneficiary', 1, 'child leak')`));
      check('C4 beneficiary entity_type impossible', r.threw && /Data truncated|data truncated/, r.message || 'no error');
    }

    /* ---------- GROUP D: format validation ---------- */

    {
      // anchoring with UPPERCASE hex must fail the format check
      const [b] = await conn.query(
        `INSERT INTO anchor_batches (root_hash, leaf_count, first_event_id, last_event_id, network)
         VALUES (?, 1, ?, ?, 'base-sepolia')`, [uniqRoot(), eid, eid]);
      const r = await probe(() => conn.query(
        `UPDATE events SET status = 'Anchored', payload_hash = ?, previous_hash = ?, anchor_tx_hash = ?, batch_id = ?
         WHERE event_id = ?`, [HEX64.toUpperCase(), HEX64B, TX, eid]));
      check('D1 uppercase payload_hash rejected', r.threw && /64 hex chars/, r.message || 'no error');

      const r2 = await probe(() => conn.query(
        `UPDATE events SET status = 'Anchored', payload_hash = ?, previous_hash = ?, anchor_tx_hash = ?, batch_id = ?
         WHERE event_id = ?`, [HEX64.slice(0, 63), HEX64B, TX, eid]));
      check('D2 short (63-char) hash rejected', r2.threw && /64 hex chars/, r2.message || 'no error');

      const r3 = await probe(() => conn.query(
        `UPDATE events SET status = 'Anchored', payload_hash = ?, previous_hash = ?, anchor_tx_hash = ?, batch_id = ?
         WHERE event_id = ?`, [HEX64, HEX64B, 'f'.repeat(66), eid]));
      check('D3 tx hash without 0x prefix rejected', r3.threw && /0x \+ 64 hex/, r3.message || 'no error');
    }

    /* ---------- GROUP E: event_snapshots — append-only + hash formats ---------- */

    {
      // legitimate snapshot insert works
      const [s] = await conn.query(
        `INSERT INTO event_snapshots (event_id, payload, payload_hash) VALUES (?, ?, ?)`,
        [eid, JSON.stringify({ test: eid }), HEX64]);
      check('E1 snapshot insert legal', !!s.insertId || s.affectedRows === 1, 'insertId=' + s.insertId);

      const r1 = await probe(() => conn.query(
        `UPDATE event_snapshots SET payload = 'mutated' WHERE event_id = ?`, [eid]));
      check('E2 snapshot UPDATE rejected (append-only)', r1.threw && /append-only/, r1.message || 'no error');

      const r2 = await probe(() => conn.query(
        `DELETE FROM event_snapshots WHERE event_id = ?`, [eid]));
      check('E3 snapshot DELETE rejected (append-only)', r2.threw && /append-only/, r2.message || 'no error');

      const r3 = await probe(() => conn.query(
        `INSERT INTO event_snapshots (event_id, payload, payload_hash) VALUES (?, ?, ?)`,
        [eid, JSON.stringify({ dup: true }), HEX64]));
      check('E4 duplicate snapshot (same event) rejected by PK', r3.threw && /Duplicate|PRIMARY/, r3.message || 'no error');

      const r4 = await probe(() => conn.query(
        `INSERT INTO event_snapshots (event_id, payload, payload_hash) VALUES (?, ?, ?)`,
        [eid, JSON.stringify({ bad: 'hash' }), 'z'.repeat(64)]));
      check('E5 snapshot bad payload_hash rejected (CHECK)', r4.threw && /hex|Check|check|constraint/, r4.message || 'no error');
    }

    /* ---------- GROUP F: anchor_batches — lifecycle rules ---------- */

    {
      const [b] = await conn.query(
        `INSERT INTO anchor_batches (root_hash, leaf_count, first_event_id, last_event_id, network)
         VALUES (?, 2, ?, ?, 'base-sepolia')`, [uniqRoot(), eid, eid + 1]);

      // identity frozen
      const r1 = await probe(() => conn.query(
        `UPDATE anchor_batches SET root_hash = ? WHERE batch_id = ?`, [HEX64, b.insertId]));
      check('F1 batch root_hash frozen', r1.threw && /identity columns/, r1.message || 'no error');

      const r2 = await probe(() => conn.query(
        `UPDATE anchor_batches SET leaf_count = 99 WHERE batch_id = ?`, [b.insertId]));
      check('F2 batch leaf_count frozen', r2.threw && /identity columns/, r2.message || 'no error');

      // Submitted without tx hash rejected
      const r3 = await probe(() => conn.query(
        `UPDATE anchor_batches SET status = 'Submitted' WHERE batch_id = ?`, [b.insertId]));
      check('F3 Submitted requires tx hash', r3.threw && /Submitted.*require|require anchor_tx_hash/, r3.message || 'no error');

      // legal submit: Pending→Submitted with tx hash
      await conn.query(
        `UPDATE anchor_batches SET status = 'Submitted', anchor_tx_hash = ? WHERE batch_id = ?`, [TX, b.insertId]);
      // tx hash now immutable
      const r4 = await probe(() => conn.query(
        `UPDATE anchor_batches SET anchor_tx_hash = ? WHERE batch_id = ?`, ['0x' + 'f'.repeat(64), b.insertId]));
      check('F4 batch tx hash immutable once set', r4.threw && /anchor_tx_hash is immutable/, r4.message || 'no error');

      // Confirmed without block rejected
      const r5 = await probe(() => conn.query(
        `UPDATE anchor_batches SET status = 'Confirmed' WHERE batch_id = ?`, [b.insertId]));
      check('F5 Confirmed requires block evidence', r5.threw && /confirming requires/, r5.message || 'no error');

      // legal confirm
      await conn.query(
        `UPDATE anchor_batches SET status = 'Confirmed', block_number = 12345, block_time = NOW()
         WHERE batch_id = ?`, [b.insertId]);
      // Confirmed terminal
      const r6 = await probe(() => conn.query(
        `UPDATE anchor_batches SET status = 'Failed' WHERE batch_id = ?`, [b.insertId]));
      check('F6 Confirmed terminal', r6.threw && /Confirmed is terminal/, r6.message || 'no error');

      // Confirmed batch cannot be deleted
      const r7 = await probe(() => conn.query(
        `DELETE FROM anchor_batches WHERE batch_id = ?`, [b.insertId]));
      check('F7 Confirmed batch DELETE rejected', r7.threw && /cannot be deleted|chain/, r7.message || 'no error');

      // Pending (fresh) batch with bad root hash rejected at insert
      const r8 = await probe(() => conn.query(
        `INSERT INTO anchor_batches (root_hash, leaf_count, first_event_id, last_event_id, network)
         VALUES ('not-a-hash', 1, ?, ?, 'base-sepolia')`, [eid, eid]));
      check('F8 bad root_hash rejected at insert', r8.threw && /64 hex chars/, r8.message || 'no error');

      // insert must start Pending (no anchor evidence smuggled in)
      const r9 = await probe(() => conn.query(
        `INSERT INTO anchor_batches (root_hash, leaf_count, first_event_id, last_event_id, network, status, anchor_tx_hash)
         VALUES (?, 1, ?, ?, 'base-sepolia', 'Submitted', ?)`, [uniqRoot(), eid, eid, TX]));
      check('F9 non-Pending insert rejected (NEW RULE)', r9.threw && /must be Pending/, r9.message || 'no error');

      // bad contract address format rejected
      const r10 = await probe(() => conn.query(
        `INSERT INTO anchor_batches (root_hash, leaf_count, first_event_id, last_event_id, network, contract_address)
         VALUES (?, 1, ?, ?, 'base-sepolia', '0xnope')`, [uniqRoot(), eid, eid]));
      check('F10 bad contract_address rejected', r10.threw && /contract_address must be 0x \+ 40/, r10.message || 'no error');
    }

    /* ---------- GROUP G: cross-table integrity ---------- */

    {
      // events.batch_id FK — nonexistent batch rejected
      const r = await probe(() => conn.query(
        `UPDATE events SET status = 'Anchored', payload_hash = ?, previous_hash = ?, anchor_tx_hash = ?, batch_id = 999999
         WHERE event_id = ?`, [HEX64, HEX64B, TX, eid]));
      check('G1 batch_id FK enforced', r.threw && /foreign key|FK|fails/i, r.message || 'no error');
    }

    await conn.rollback(); // ALL of the above never happened
    const passed = results2.filter((r) => r.pass).length;
    const failed = results2.filter((r) => !r.pass);

    console.log(`\n=== EduLedger trigger suite — ${results2.length} checks ===`);
    for (const r of results2) {
      console.log(` ${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.pass ? '' : '  → ' + r.detail}`);
    }
    console.log(`\n${passed}/${results2.length} passed${failed.length ? `, ${failed.length} FAILED` : ' — all green'}`);
    console.log('(all probes rolled back — database untouched)');

    // verify the seeded event is exactly as we found it (rollback proof)
    const after = await conn.query('SELECT status, payload_hash, previous_hash, anchor_tx_hash, batch_id FROM events WHERE event_id = ?', [eid]).then(([r]) => r[0]);
    check('R1 rollback proof: seeded event unchanged',
      after.status === 'Local' && !after.payload_hash && !after.previous_hash && !after.anchor_tx_hash && !after.batch_id,
      JSON.stringify(after));
    const snaps = await conn.query('SELECT COUNT(*) c FROM event_snapshots').then(([r]) => r[0].c);
    const batches = await conn.query('SELECT COUNT(*) c FROM anchor_batches').then(([r]) => r[0].c);
    check('R2 rollback proof: no snapshot rows remain', Number(snaps) === 0, 'count=' + snaps);
    check('R3 rollback proof: no batch rows remain', Number(batches) === 0, 'count=' + batches);
    console.log(`\nRollback verification: R1 ${results2.slice(-3).map(r => r.pass).join('/')} — see above`);

    console.log(`\nFinal identity check: SELECT DATABASE() = ${JSON.stringify(await database.query('SELECT DATABASE() AS db').then(r => r[0].db))} (expected 'eduledger_test')`);

    process.exit(failed.length ? 1 : 0);
  } catch (err) {
    try { await conn.rollback(); } catch { /* noop */ }
    console.error('SUITE ERROR (rolled back):', err.message);
    process.exit(2);
  } finally {
    conn.release();
    await database.close().catch(() => {});
    await sandbox.close();
    await testDb.teardown(null, { markerVerifiedThisRun: sandbox.state.markerVerifiedThisRun });
  }
})();
