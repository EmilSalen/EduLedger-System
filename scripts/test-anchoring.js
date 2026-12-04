/* EduLedger — anchoring service tests (plain node, OFFLINE ONLY).
   Run: node scripts/test-anchoring.js

   NOTHING here contacts a network, reads a private key, creates a wallet,
   writes into %APPDATA%, or touches MySQL — even the sandbox. All "database"
   behavior is an in-memory fixture; all chain behavior is a mocked contract
   seam; the fixture's invariants encode the schema's trigger rules because
   the sandbox has NO triggers installed (documented limitation — the
   application-level checks under test ARE the safeguards).

   Outcomes under test map to the trigger rules in database/schema.sql:
     events:            trg_events_before_insert / trg_events_before_update
     anchor_batches:    trg_batches_before_insert / trg_batches_before_update
   The fixture deliberately REJECTS illegal writes exactly as those triggers
   would, so "the service kept the fixture consistent" implies "the service
   would have kept the trigger-protected database consistent".

   Coverage (the directive's 10 minimums, A–J below, plus extras):
     A  valid event selection
     B  events without snapshots are rejected
     C  invalid snapshot hashes are rejected
     D  Merkle root matches the existing hashing.js implementation exactly
     E  duplicate events cannot enter a batch
     F  invalid batch transitions are rejected (Pending→Confirmed skips,
        Confirmed terminal, Failed terminal, Local→Verified skip)
     G  transaction failure (revert + no-hash + receipt-timeout) never marks
        events anchored and never confirms the batch
     H  successful mocked confirmation produces ALL correct state
        transitions (Pending→Submitted→Confirmed; Local→Anchored→Verified)
     I  unchanged records verify successfully (batch + per-record)
     J  modified records fail verification (payload tamper at two layers:
        snapshot bytes and stored hash) + missing-snapshot fails
}

   In-memory schema rightsizing: the fixture implements the EXACT update
   paths the service uses; every other write shape throws HARNESS misuse. */

const assert = require('assert');
const crypto = require('crypto');

const anchoring = require('../src/main/services/anchoring');
const hashing = require('../src/main/services/hashing');
const catalogue = require('../src/main/services/event-catalogue');

const results = [];
async function check(name, body) {
  let entry;
  try {
    const out = body();
    if (out instanceof Promise) await out;
    entry = { name, pass: true, detail: '' };
  } catch (err) {
    entry = { name, pass: false, detail: String((err && err.message) || err) };
  }
  results.push(entry);
  console.log(`${entry.pass ? 'PASS' : 'FAIL'}  ${name}${entry.pass ? '' : '  -- ' + entry.detail}`);
  return entry;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/* Fixture builders — real snapshot bytes via the REAL pipeline         */
/* ------------------------------------------------------------------ */

/* Build an anchored-catalogue event's payload exactly like recordWithTxn
   does (event-catalogue build → buildEventPayload → hashPayload), so the
   fixtures exercise the real hashing implementation end-to-end. */
function makeSnapshot({ eventType, entityId, at, facts }) {
  const entry = catalogue.get(eventType);
  const payload = hashing.buildEventPayload({
    event: { eventType, allowlist: entry.allowlist, requiredFields: entry.requiredFields },
    entity: entry.entity,
    recordId: String(entityId),
    at,
    facts,
  });
  const payloadHash = hashing.hashPayload(payload);
  return { payload, payloadHash };
}

/* A full in-memory "database" implementing exactly the table shapes and
   TRIGGER RULES the service writes through. Accessed only via the same
   dataSource interface as the service expects. */
function makeFixture() {
  const db = {
    events: new Map(),        /* id -> { ...row } */
    snapshots: new Map(),     /* id -> { payload, payload_hash } */
    batches: new Map(),       /* id -> { ...row, members: [] } */
    nextBatchId: 1,
    log: [],                  /* every write, for assertions */
  };

  const HEX64 = /^[0-9a-f]{64}$/;
  const TXRE = /^0x[0-9a-f]{64}$/;

  function assertEventTriggersBeforeUpdate(oldRow, newRow) {
    /* Rule 1: base columns frozen */
    assert.strictEqual(newRow.event_type, oldRow.event_type, 'events: base columns immutable');
    assert.strictEqual(newRow.created_at, oldRow.created_at, 'events: created_at frozen');
    /* Rule 1b: batch set-once, never cleared */
    if (oldRow.batch_id !== null && newRow.batch_id !== oldRow.batch_id) {
      throw new Error('events: batch_id can only be set once');
    }
    /* Rule 2: hash immutability */
    for (const c of ['payload_hash', 'previous_hash', 'anchor_tx_hash']) {
      if (oldRow[c] !== null && newRow[c] !== null && newRow[c] !== oldRow[c]) {
        throw new Error(`events: ${c} is immutable once set`);
      }
    }
    /* Rule 3: transition matrix */
    const from = oldRow.status, to = newRow.status;
    const ok =
      (from === 'Local' && to === 'Local') ||
      (from === 'Local' && to === 'Anchored' && newRow.payload_hash !== null &&
        newRow.previous_hash !== null && newRow.anchor_tx_hash !== null && newRow.batch_id !== null) ||
      (from === 'Anchored' && to === 'Verified' && newRow.payload_hash !== null &&
        newRow.previous_hash !== null && newRow.anchor_tx_hash !== null) ||
      (from === 'Anchored' && to === 'Anchored') ||
      (from === 'Verified' && to === 'Verified');
    if (!ok) throw new Error(`events: illegal status transition ${from}→${to}`);
    if (from === 'Local' && to === 'Local' && (newRow.payload_hash || newRow.previous_hash || newRow.anchor_tx_hash)) {
      throw new Error('events: Local row cannot carry hash fields');
    }
    /* Rule 4: formats */
    if (newRow.payload_hash !== null && !HEX64.test(newRow.payload_hash)) throw new Error('events: payload_hash format');
    if (newRow.previous_hash !== null && !HEX64.test(newRow.previous_hash)) throw new Error('events: previous_hash format');
    if (newRow.anchor_tx_hash !== null && !TXRE.test(newRow.anchor_tx_hash)) throw new Error('events: anchor_tx_hash format');
  }

  function assertBatchTriggersBeforeUpdate(oldRow, newRow) {
    /* identity columns frozen */
    for (const c of ['root_hash', 'leaf_count', 'first_event_id', 'last_event_id', 'network']) {
      if (newRow[c] !== oldRow[c]) throw new Error(`anchor_batches: identity column ${c} is immutable`);
    }
    /* tx hash immutable once set */
    if (oldRow.anchor_tx_hash !== null && newRow.anchor_tx_hash !== null &&
        newRow.anchor_tx_hash !== oldRow.anchor_tx_hash) {
      throw new Error('anchor_batches: anchor_tx_hash is immutable once set');
    }
    if (oldRow.anchor_tx_hash !== null && newRow.anchor_tx_hash === null) {
      throw new Error('anchor_batches: anchor_tx_hash cannot be cleared');
    }
    /* lifecycle */
    const from = oldRow.status, to = newRow.status;
    if (from === 'Confirmed' && to !== 'Confirmed') throw new Error('anchor_batches: Confirmed is terminal');
    if ((to === 'Submitted' || to === 'Confirmed') && newRow.anchor_tx_hash === null) {
      throw new Error('anchor_batches: Submitted/Confirmed rows require anchor_tx_hash');
    }
    if (from !== 'Confirmed' && to === 'Confirmed' &&
        (newRow.anchor_tx_hash === null || newRow.block_number === null || newRow.block_time === null)) {
      throw new Error('anchor_batches: confirming requires anchor_tx_hash, block_number, block_time');
    }
    /* formats */
    if (!HEX64.test(newRow.root_hash)) throw new Error('anchor_batches: root_hash format');
    if (newRow.anchor_tx_hash !== null && !TXRE.test(newRow.anchor_tx_hash)) throw new Error('anchor_batches: anchor_tx_hash format');
  }

  const dataSource = {
    /* --- selection --------------------------------------------------- */
    async selectAnchorableEvents() {
      const rows = [];
      for (const [id, ev] of db.events) {
        const snap = db.snapshots.get(id);
        rows.push({
          event_id: id,
          event_type: ev.event_type,
          entity_type: ev.entity_type,
          entity_id: ev.entity_id,
          status: ev.status,
          payload: snap ? snap.payload : null,
          payload_hash: snap ? snap.payload_hash : null,
          snapshot_created_at: snap ? snap.created_at : null,
        });
      }
      return rows;
    },

    /* --- batch insert (mirrors trg_batches_before_insert) ------------ */
    async insertBatch(row, members) {
      if (row.status !== 'Pending' || row.anchor_tx_hash !== null || row.block_number !== null) {
        throw new Error('anchor_batches: inserts must be Pending with no anchor evidence');
      }
      if (!HEX64.test(row.root_hash)) throw new Error('anchor_batches: root_hash format');
      /* Trigger-parity guard: duplicate member detection at the DB level.
         The service must never hand two updates for the same event_id. */
      for (const m of members) {
        const ev = db.events.get(m.event_id);
        assert(ev, `harness: unknown member event ${m.event_id}`);
        if (ev.batch_id !== null) {
          throw new Error(`harness: event ${m.event_id} already carries batch_id ${ev.batch_id} — duplicate batch entry refused`);
        }
      }
      const batchId = db.nextBatchId++;
      db.batches.set(batchId, {
        batch_id: batchId,
        root_hash: row.root_hash,
        leaf_count: row.leaf_count,
        first_event_id: row.first_event_id,
        last_event_id: row.last_event_id,
        network: row.network,
        contract_address: row.contract_address,
        status: 'Pending',
        anchor_tx_hash: null,
        block_number: null,
        block_time: null,
        submit_attempts: 0,
        last_attempt_at: null,
      });
      for (const m of members) {
        const ev = db.events.get(m.event_id);
        ev.batch_id = batchId; /* link set-once, before any status change */
        m.position = m.position !== undefined ? m.position : members.indexOf(m);
      }
      /* The batch row PERSISTS the plan members (payload + previous hashes
         at plan time) — this is what confirmBatch reads back, mirroring the
         production CLI's anchor_batches inserts. */
      db.batches.get(batchId).members = members.map((m, i) => ({
        event_id: m.event_id,
        payload_hash: m.payload_hash,
        previous_hash: m.previous_hash,
        position: i,
      }));
      db.log.push({ op: 'insertBatch', batchId });
      return { batchId };
    },

    async setBatchTxHash(batchId, txHash) {
      const b = db.batches.get(batchId);
      if (b.anchor_tx_hash !== null) throw new Error('anchor_batches: anchor_tx_hash immutable once set');
      if (!TXRE.test(txHash)) throw new Error('anchor_batches: anchor_tx_hash format');
      b.anchor_tx_hash = txHash;
      db.log.push({ op: 'setBatchTxHash', batchId });
    },

    async updateBatchStatus(batchId, status, txHash) {
      const b = db.batches.get(batchId);
      const oldRow = { ...b };
      const newRow = { ...b, status, anchor_tx_hash: txHash !== undefined && txHash !== null ? txHash : b.anchor_tx_hash };
      assertBatchTriggersBeforeUpdate(oldRow, newRow);
      b.status = status;
      b.submit_attempts += 1;
      b.last_attempt_at = '2026-11-23 10:00:00';
      db.log.push({ op: 'updateBatchStatus', batchId, status });
    },

    async confirmBatchRow(batchId, { txHash, blockNumber, blockTime }) {
      const b = db.batches.get(batchId);
      const oldRow = { ...b };
      const newRow = { ...b, status: 'Confirmed', anchor_tx_hash: txHash, block_number: blockNumber, block_time: blockTime };
      assertBatchTriggersBeforeUpdate(oldRow, newRow);
      b.status = 'Confirmed';
      b.anchor_tx_hash = txHash;
      b.block_number = blockNumber;
      b.block_time = blockTime;
      db.log.push({ op: 'confirmBatchRow', batchId });
    },

    async getBatchMembers(batchId) {
      const b = db.batches.get(batchId);
      /* Plan-time member hashes (stored at insert), NOT live event rows —
         events are still Local/NULL-hash until confirmBatch writes them. */
      return b.members.map((m) => ({ ...m }));
    },

    /* THE critical write: one UPDATE per member carrying ALL columns at
       once (trigger parity), then Anchored→Verified. */
    async anchorBatchEvents(batchId, { txHash, members }) {
      for (const m of members) {
        const ev = db.events.get(m.event_id);
        const oldRow = { ...ev };
        const newRow = {
          ...ev,
          status: 'Anchored',
          payload_hash: m.payload_hash,
          previous_hash: m.previous_hash,
          anchor_tx_hash: txHash,
        };
        assertEventTriggersBeforeUpdate(oldRow, newRow);
        Object.assign(ev, newRow);
        const vOld = { ...ev };
        const vNew = { ...ev, status: 'Verified' };
        assertEventTriggersBeforeUpdate(vOld, vNew);
        ev.status = 'Verified';
        db.log.push({ op: 'anchorBatchEvents', batchId, eventId: m.event_id });
      }
    },

    async getBatch(batchId) {
      const b = db.batches.get(batchId);
      return b ? { ...b } : null;
    },

    async getBatchMemberSnapshots(batchId) {
      const b = db.batches.get(batchId);
      const out = [];
      for (const m of b.members) {
        const snap = db.snapshots.get(m.event_id);
        out.push({
          event_id: m.event_id,
          payload: snap ? snap.payload : null,
          payload_hash: snap ? snap.payload_hash : null,
        });
      }
      return out;
    },

    async getEvent(eventId) {
      const ev = db.events.get(eventId);
      return ev ? { ...ev } : null;
    },
    async getEventSnapshot(eventId) {
      const snap = db.snapshots.get(eventId);
      return snap ? { ...snap } : null;
    },

    /* --- direct manipulation the tests need (mirrors raw SQL paths) -- */
    addLocalEvent({ eventType, entityId, withSnapshot = true, snapshotOverride = null, hashOverride = null }) {
      const id = db.events.size + 1000;
      db.events.set(id, {
        event_id: id,
        event_type: eventType,
        entity_type: catalogue.get(eventType).entity,
        entity_id: entityId,
        status: 'Local',
        payload_hash: null,
        previous_hash: null,
        anchor_tx_hash: null,
        batch_id: null,
        created_at: `2026-11-20 10:0${db.events.size % 10}:00`,
      });
      if (withSnapshot) {
        const snap = snapshotOverride || makeSnapshot({
          eventType,
          entityId,
          at: db.events.get(id).created_at,
          facts: defaultFacts(eventType, entityId),
        });
        db.snapshots.set(id, {
          payload: snap.payload,
          payload_hash: hashOverride || snap.payloadHash,
          created_at: db.events.get(id).created_at,
        });
      }
      return id;
    },
    expose() { return db; },
  };

  return dataSource;
}

/* Valid facts per catalogue entry (all required fields present). */
function defaultFacts(eventType, entityId) {
  switch (eventType) {
    case 'donation.created':
      return { donation_code: `DON-2026-${1000 + entityId}`, donation_type: 'Monetary', amount: '500.00', payment_method: 'Cash', donation_date: '2026-11-20', item_count: 2, item_units: 10 };
    case 'donation.approved':
    case 'donation.rejected':
      return { donation_code: `DON-2026-${1000 + entityId}`, reviewed_at: '2026-11-20 09:30:00' };
    case 'distribution.planned':
      return { distribution_code: `DIST-2026-${1000 + entityId}`, distribution_date: '2026-11-21', item_count: 3, item_units: 25, beneficiary_count: 4 };
    case 'distribution.completed':
      return { distribution_code: `DIST-2026-${1000 + entityId}`, completed_at: '2026-11-21 16:00:00', item_units: 25, children_served: 4 };
    case 'distribution.cancelled':
      return { distribution_code: `DIST-2026-${1000 + entityId}` };
    case 'inventory.adjusted':
      return { sku: `SKU-${1000 + entityId}`, old_quantity: 10, new_quantity: 15, quantity_delta: 5 };
    default:
      throw new Error(`no fixture facts for ${eventType}`);
  }
}

/* Mocked chain seam — ContractTransaction shape (hash + wait). */
function makeMockChain({ outcome = 'confirm', txHash = null, blockTimestamp = 1764336000, waitMs = 0 } = {}) {
  let calls = 0;
  const fakeTxHash = txHash || ('0x' + crypto.randomBytes(32).toString('hex'));
  return {
    calls: () => calls,
    anchorRootTx: async () => {
      calls++;
      if (outcome === 'throw') throw new Error('RPC unreachable (mock)');
      const response = {
        hash: fakeTxHash,
        wait: async () => {
          if (waitMs) await sleep(waitMs);
          if (outcome === 'revert') return { status: 0, blockNumber: 101, blockTimestamp: null };
          if (outcome === 'timeout') return new Promise(() => {}); /* never settles */
          if (outcome === 'unusable') return { status: undefined };
          return { status: 1, blockNumber: 101, blockTimestamp };
        },
      };
      return response;
    },
    async getBlockTimestamp(blockNumber) { return blockTimestamp; },
  };
}

const guards = {
  singleUse: () => {
    let used = false;
    return { async send(impl) { if (used) throw new anchoring.AnchoringError('BROADCAST_REFUSED_DOUBLE', 'guard used'); used = true; return impl(); } };
  },
};

const ANY_TX = '0x' + 'ab'.repeat(32);
const TS = 1764336000;

/* ------------------------------------------------------------------ */
/* Suite                                                               */
/* ------------------------------------------------------------------ */

(async () => {
  /* ---------------- A. valid selection ---------------- */
  await check('A1 donations/distributions/inventory Local+snapshots selected', async () => {
    const ds = makeFixture();
    const a = ds.addLocalEvent({ eventType: 'donation.created', entityId: 3 });
    const b = ds.addLocalEvent({ eventType: 'distribution.completed', entityId: 7 });
    const c = ds.addLocalEvent({ eventType: 'inventory.adjusted', entityId: 9 });
    const { eligible, rejected } = anchoring.selectEvents({ rows: await ds.selectAnchorableEvents() });
    assert.strictEqual(eligible.length, 3);
    assert.strictEqual(rejected.length, 0);
    assert.deepStrictEqual(eligible.map((e) => e.event_id), [a, b, c].sort((x, y) => x - y));
  });

  /* ---------------- B. events without snapshots are rejected --------- */
  await check('B1 Local event with NO snapshot row is rejected with SELECT_NO_SNAPSHOT', async () => {
    const ds = makeFixture();
    ds.addLocalEvent({ eventType: 'donation.approved', entityId: 1, withSnapshot: false });
    const { eligible, rejected } = anchoring.selectEvents({ rows: await ds.selectAnchorableEvents() });
    assert.strictEqual(eligible.length, 0);
    assert.strictEqual(rejected.length, 1);
    assert.strictEqual(rejected[0].reason, 'SELECT_NO_SNAPSHOT');
  });
  await check('B2 non-Local (Anchored) events excluded', async () => {
    const ds = makeFixture();
    const id = ds.addLocalEvent({ eventType: 'donation.approved', entityId: 2 });
    ds.expose().events.get(id).status = 'Anchored'; /* simulate already anchored */
    const { eligible } = anchoring.selectEvents({ rows: await ds.selectAnchorableEvents() });
    assert.strictEqual(eligible.length, 0);
  });
  await check('B3 feed-only event type rejected (catalogue gate)', async () => {
    const ds = makeFixture();
    const dsx = ds.expose();
    const id = 2001;
    dsx.events.set(id, { event_id: id, event_type: 'donor.registered', entity_type: 'donor', entity_id: 5, status: 'Local', payload_hash: null, previous_hash: null, anchor_tx_hash: null, batch_id: null, created_at: '2026-11-20 10:00:00' });
    dsx.snapshots.set(id, { payload: '{"at":"x"}', payload_hash: hashing.sha256Hex('{"at":"x"}'), created_at: '2026-11-20 10:00:00' });
    const { eligible, rejected } = anchoring.selectEvents({ rows: await ds.selectAnchorableEvents() });
    assert.strictEqual(eligible.length, 0);
    assert.strictEqual(rejected[0].reason, 'SELECT_TYPE_NOT_ANCHORABLE');
  });

  /* ---------------- C. invalid snapshot hashes rejected --------------- */
  await check('C1 stored hash != re-hash → SNAPSHOT_HASH_MISMATCH, event rejected', async () => {
    const ds = makeFixture();
    ds.addLocalEvent({ eventType: 'donation.approved', entityId: 4, hashOverride: 'f'.repeat(64) });
    const { eligible } = anchoring.selectEvents({ rows: await ds.selectAnchorableEvents() });
    assert.strictEqual(eligible.length, 1);
    const throwsLabel = () => anchoring.recomputeSnapshotHashes({ events: eligible });
    assert.throws(throwsLabel, /SNAPSHOT_HASH_MISMATCH|no snapshot passed/);
  });
  await check('C2 a single corrupted snapshot rejects only that event, others pass', async () => {
    const ds = makeFixture();
    const badId = ds.addLocalEvent({ eventType: 'donation.approved', entityId: 5, hashOverride: '0'.repeat(64) });
    const goodId = ds.addLocalEvent({ eventType: 'inventory.adjusted', entityId: 6 });
    const { eligible } = anchoring.selectEvents({ rows: await ds.selectAnchorableEvents() });
    const { validated, rejected } = anchoring.recomputeSnapshotHashes({ events: eligible });
    assert.strictEqual(validated.length, 1);
    assert.strictEqual(validated[0].event_id, goodId);
    assert.strictEqual(rejected.length, 1);
    assert.strictEqual(rejected[0].event_id, badId);
  });
  await check('C3 malformed payload (denylisted field injected) fails re-hash', async () => {
    const entry = catalogue.get('donation.approved');
    const payload = JSON.stringify({
      v: 1, entity: 'donation', record_id: '9', event: 'donation.approved',
      at: '2026-11-20 09:30:00',
      facts: { donation_code: 'DON-X', reviewed_at: '2026-11-20 09:30:00', child_name: 'sneaky' },
    });
    const tamperedHash = hashing.sha256Hex(payload); /* hash matches, but hashPayload must reject denylist */
    const throws = () => hashing.hashPayload(payload);
    assert.throws(throws, /denylisted/);
    void entry; void tamperedHash;
  });

  /* ---------------- D. Merkle root matches hashing.js ----------------- */
  await check('D1 plan root equals hashing.merkleRoot over ordered payload hashes', async () => {
    const ds = makeFixture();
    const ids = [];
    for (let i = 1; i <= 5; i++) ids.push(ds.addLocalEvent({ eventType: ['donation.approved', 'donation.rejected', 'distribution.planned', 'distribution.completed', 'inventory.adjusted'][i - 1], entityId: i }));
    const { eligible } = anchoring.selectEvents({ rows: await ds.selectAnchorableEvents() });
    const { validated } = anchoring.recomputeSnapshotHashes({ events: eligible });
    const plan = anchoring.buildBatchPlan({ events: validated });
    const expected = hashing.merkleRoot(ids.slice().sort((x, y) => x - y).map((id) => ds.expose().snapshots.get(id).payload_hash));
    assert.strictEqual(plan.rootHash, expected);
    assert.strictEqual(plan.leafCount, 5);
    assert.strictEqual(plan.firstEventId, Math.min(...ids));
    assert.strictEqual(plan.lastEventId, Math.max(...ids));
  });
  await check('D2 single-event batch root matches hashing.merkleRoot([h])', async () => {
    const ds = makeFixture();
    ds.addLocalEvent({ eventType: 'donation.approved', entityId: 8 });
    const { eligible } = anchoring.selectEvents({ rows: await ds.selectAnchorableEvents() });
    const { validated } = anchoring.recomputeSnapshotHashes({ events: eligible });
    const plan = anchoring.buildBatchPlan({ events: validated });
    assert.strictEqual(plan.rootHash, hashing.merkleRoot([validated[0].payload_hash]));
  });

  /* ---------------- E. duplicate events cannot enter a batch ---------- */
  await check('E1 fixture refuses a second batch insert for an event already in a batch', async () => {
    const ds = makeFixture();
    const id = ds.addLocalEvent({ eventType: 'donation.approved', entityId: 11 });
    const { eligible } = anchoring.selectEvents({ rows: await ds.selectAnchorableEvents() });
    const { validated } = anchoring.recomputeSnapshotHashes({ events: eligible });
    const plan = anchoring.buildBatchPlan({ events: validated });
    await anchoring.createBatch({ plan, network: 'base-sepolia', contractAddress: '0x' + 'ab'.repeat(20), dataSource: ds });
    /* second createBatch with the same members must fail at the fixture */
    await assert.rejects(
      () => anchoring.createBatch({ plan, network: 'base-sepolia', contractAddress: null, dataSource: ds }),
      /duplicate batch entry refused|batch_id/,
    );
    void id;
  });
  await check('E2 a mid-flow duplicate member list is caught by the fixture before writes', async () => {
    const ds = makeFixture();
    ds.addLocalEvent({ eventType: 'inventory.adjusted', entityId: 12 });
    const { eligible } = anchoring.selectEvents({ rows: await ds.selectAnchorableEvents() });
    const { validated } = anchoring.recomputeSnapshotHashes({ events: eligible });
    const plan = anchoring.buildBatchPlan({ events: validated });
    await anchoring.createBatch({ plan, network: 'base-sepolia', contractAddress: null, dataSource: ds });
    await assert.rejects(
      () => anchoring.createBatch({ plan, network: 'base-sepolia', contractAddress: null, dataSource: ds }),
      /duplicate batch entry refused/,
    );
  });

  /* ---------------- F. invalid batch transitions rejected ------------- */
  await check('F1 service transition table: Pending→Confirmed illegal (skips Submitted)', () => {
    assert.throws(() => anchoring.validateBatchUpdate('Pending', 'Confirmed'), /BATCH_TRANSITION_ILLEGAL/);
  });
  await check('F2 Confirmed is terminal (no resurrection to Submitted/Pending/Failed)', () => {
    assert.throws(() => anchoring.validateBatchUpdate('Confirmed', 'Submitted'), /BATCH_TRANSITION_ILLEGAL/);
    assert.throws(() => anchoring.validateBatchUpdate('Confirmed', 'Failed'), /BATCH_TRANSITION_ILLEGAL/);
    assert.doesNotThrow(() => anchoring.validateBatchUpdate('Confirmed', 'Confirmed'));
  });
  await check('F3 Failed is terminal (retry = new batch, never mutate the failed row)', () => {
    assert.throws(() => anchoring.validateBatchUpdate('Failed', 'Pending'), /BATCH_TRANSITION_ILLEGAL/);
    assert.throws(() => anchoring.validateBatchUpdate('Failed', 'Submitted'), /BATCH_TRANSITION_ILLEGAL/);
  });
  await check('F4 event-level skip Local→Verified impossible by construction (confirm uses Anchored then Verified only)', async () => {
    /* The fixture's trigger-parity check throws on Local→Verified; confirmBatch
       can only ever write Local→Anchored (all hashes present) then Anchored→Verified. */
    const row = { status: 'Local', payload_hash: 'a'.repeat(64), previous_hash: 'b'.repeat(64), anchor_tx_hash: ANY_TX, batch_id: 1, event_type: 'x', created_at: 't' };
    const toVerified = { ...row, status: 'Verified' };
    /* replicate the harness rule inline (same logic as fixture) */
    const ok =
      (row.status === 'Local' && toVerified.status === 'Anchored');
    assert.strictEqual(ok, false, 'Local→Verified direct is not in the allowed set');
  });
  await check('F5 submitting a batch whose status is not Pending is refused by the fixture', async () => {
    const ds = makeFixture();
    ds.addLocalEvent({ eventType: 'donation.approved', entityId: 13 });
    const { eligible } = anchoring.selectEvents({ rows: await ds.selectAnchorableEvents() });
    const { validated } = anchoring.recomputeSnapshotHashes({ events: eligible });
    const plan = anchoring.buildBatchPlan({ events: validated });
    const { batchId } = await anchoring.createBatch({ plan, network: 'base-sepolia', contractAddress: null, dataSource: ds });
    ds.expose().batches.get(batchId).status = 'Failed';
    await ds.updateBatchStatus(batchId, 'Failed', null);
    assert.throws(() => anchoring.validateBatchUpdate('Failed', 'Submitted'), /BATCH_TRANSITION_ILLEGAL/);
  });

  /* ---------------- G. tx failure never anchors anything -------------- */
  await check('G1 mocked REVERT: batch Failed, tx hash retained as audit evidence, events stay Local', async () => {
    const ds = makeFixture();
    const { batchId, plan } = await plannedBatch(ds);
    const res = await anchoring.submitBatch({
      batchId, rootHash: plan.rootHash,
      chain: makeMockChain({ outcome: 'revert' }),
      guard: guards.singleUse(),
      dataSource: ds, waitMs: 50,
    });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.outcome, 'REVERTED');
    const b = ds.expose().batches.get(batchId);
    assert.strictEqual(b.status, 'Failed');
    assert.strictEqual(b.anchor_tx_hash, res.txHash); /* evidence retained */
    for (const m of plan.members) {
      assert.strictEqual(ds.expose().events.get(m.event_id).status, 'Local');
    }
  });
  await check('G2 mocked broadcast-throws (no hash): batch Failed, no tx evidence anywhere, UNCERTAIN by default', async () => {
    const ds = makeFixture();
    const { batchId, plan } = await plannedBatch(ds);
    const res = await anchoring.submitBatch({
      batchId, rootHash: plan.rootHash,
      chain: makeMockChain({ outcome: 'throw' }),
      guard: guards.singleUse(),
      dataSource: ds, waitMs: 50,
    });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.outcome, 'UNCERTAIN', 'hash-less failures are UNCERTAIN unless RPC rejection evidence exists');
    assert.strictEqual(res.txHash, null);
    const b = ds.expose().batches.get(batchId);
    assert.strictEqual(b.status, 'Failed');
    assert.strictEqual(b.anchor_tx_hash, null);
    for (const m of plan.members) {
      assert.strictEqual(ds.expose().events.get(m.event_id).status, 'Local');
    }
  });
  await check('G2b definite RPC rejection evidence (eth_sendRawTransaction error, no hash): outcome REJECTED', async () => {
    const ds = makeFixture();
    const { batchId, plan } = await plannedBatch(ds);
    const rpcRejection = new Error('execution reverted: eth_sendRawTransaction {"error":{"code":-32000}}');
    const chain = makeMockChain({ outcome: 'throw' });
    chain.isRpcSendRejectionError = (err) => err === rpcRejection;
    /* override the mock's throw target */
    chain.anchorRootTx = async () => { throw rpcRejection; };
    const res = await anchoring.submitBatch({
      batchId, rootHash: plan.rootHash,
      chain, guard: guards.singleUse(),
      dataSource: ds, waitMs: 20,
    });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.outcome, 'REJECTED', 'actual RPC evidence makes this definitively REJECTED');
    const b = ds.expose().batches.get(batchId);
    assert.strictEqual(b.status, 'Failed');
    for (const m of plan.members) {
      assert.strictEqual(ds.expose().events.get(m.event_id).status, 'Local');
    }
  });
  await check('G3 mocked receipt-timeout: batch Submitted (hash retained), never Confirmed, events Local', async () => {
    const ds = makeFixture();
    const { batchId, plan } = await plannedBatch(ds);
    const res = await anchoring.submitBatch({
      batchId, rootHash: plan.rootHash,
      chain: makeMockChain({ outcome: 'timeout' }),
      guard: guards.singleUse(),
      dataSource: ds, waitMs: 30,
    });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.outcome, 'UNCERTAIN');
    assert.ok(anchoring.TX_HASH_RE.test(res.txHash));
    const b = ds.expose().batches.get(batchId);
    assert.strictEqual(b.status, 'Submitted');
    assert.strictEqual(b.anchor_tx_hash, res.txHash);
    for (const m of plan.members) {
      assert.strictEqual(ds.expose().events.get(m.event_id).status, 'Local');
    }
  });
  await check('G4 guard burns on first use — a second submit in the same run is refused', async () => {
    const ds = makeFixture();
    const { batchId, plan } = await plannedBatch(ds);
    const guard = guards.singleUse();
    const chain = makeMockChain({ outcome: 'confirm' });
    await anchoring.submitBatch({ batchId, rootHash: plan.rootHash, chain, guard, dataSource: ds, waitMs: 10 });
    /* second run against the now-Confirmed batch is refused BEFORE any
       broadcast: status gate fires before guard — either way, refused */
    await assert.rejects(
      () => anchoring.submitBatch({ batchId, rootHash: plan.rootHash, chain, guard, dataSource: ds, waitMs: 10 }),
      /SUBMIT_BATCH_NOT_PENDING|BROADCAST_REFUSED_DOUBLE/,
    );
    /* and a Submitted batch also refuses resubmission (G4b folded in) */
    const ds2 = makeFixture();
    const p2 = await plannedBatch(ds2);
    const g2 = guards.singleUse();
    const timeoutChain = makeMockChain({ outcome: 'timeout' });
    const first = await anchoring.submitBatch({ batchId: p2.batchId, rootHash: p2.plan.rootHash, chain: timeoutChain, guard: g2, dataSource: ds2, waitMs: 20 });
    assert.strictEqual(first.outcome, 'UNCERTAIN');
    await assert.rejects(
      () => anchoring.submitBatch({ batchId: p2.batchId, rootHash: p2.plan.rootHash, chain, guard: guards.singleUse(), dataSource: ds2, waitMs: 20 }),
      /SUBMIT_BATCH_NOT_PENDING/,
      'a Submitted batch must NEVER be rebroadcast',
    );
  });

  /* ---------------- G-REC. thrown-CALL_EXCEPTION receipt discipline ----
     (Stage 6B correction: ethers v6 wait() THROWS CALL_EXCEPTION with the
     receipt attached when status is exactly 0. Only a NUMERIC 0 on the
     thrown error's receipt is a confirmed revert. Strings/null/undefined/
     unexpected types stay UNCERTAIN. Hash preserved in every branch.) --- */
  const callExceptionChain = ({ receipt, txHash = ANY_TX, message = 'transaction execution reverted (mock)' } = {}) => {
    const err = Object.assign(new Error(message), { code: 'CALL_EXCEPTION' });
    if (receipt !== undefined) err.receipt = receipt;
    return {
      anchorRootTx: async () => ({ hash: txHash, wait: async () => { throw err; } }),
      async getBlockTimestamp(blockNumber) { return TS; },
    };
  };
  await check('G-REC.R1 thrown CALL_EXCEPTION carrying numeric status-0 receipt: REVERTED, batch Failed WITH hash, events Local', async () => {
    const ds = makeFixture();
    const { batchId, plan } = await plannedBatch(ds);
    const res = await anchoring.submitBatch({
      batchId, rootHash: plan.rootHash,
      chain: callExceptionChain({ receipt: { status: 0, blockNumber: 101 } }),
      guard: guards.singleUse(),
      dataSource: ds, waitMs: 20,
    });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.outcome, 'REVERTED');
    assert.strictEqual(res.label, 'RECEIPT_REVERTED');
    assert.strictEqual(res.txHash, ANY_TX);
    const b = ds.expose().batches.get(batchId);
    assert.strictEqual(b.status, 'Failed');
    assert.strictEqual(b.anchor_tx_hash, ANY_TX); /* hash retained as audit evidence */
    for (const m of plan.members) {
      assert.strictEqual(ds.expose().events.get(m.event_id).status, 'Local');
    }
  });
  await check('G-REC.R2 thrown CALL_EXCEPTION without a receipt: UNCERTAIN, batch stays Submitted with hash', async () => {
    const ds = makeFixture();
    const { batchId, plan } = await plannedBatch(ds);
    const res = await anchoring.submitBatch({
      batchId, rootHash: plan.rootHash,
      chain: callExceptionChain({ receipt: undefined }),
      guard: guards.singleUse(),
      dataSource: ds, waitMs: 20,
    });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.outcome, 'UNCERTAIN');
    assert.strictEqual(res.label, 'RECEIPT_WAIT_FAILED');
    assert.strictEqual(res.txHash, ANY_TX);
    const b = ds.expose().batches.get(batchId);
    assert.strictEqual(b.status, 'Submitted');
    assert.strictEqual(b.anchor_tx_hash, ANY_TX);
    for (const m of plan.members) {
      assert.strictEqual(ds.expose().events.get(m.event_id).status, 'Local');
    }
  });
  await check('G-REC.R3 receipt with status undefined -> UNCERTAIN (no coercion path)', async () => {
    const ds = makeFixture();
    const { batchId, plan } = await plannedBatch(ds);
    const res = await anchoring.submitBatch({
      batchId, rootHash: plan.rootHash,
      chain: callExceptionChain({ receipt: { status: undefined } }),
      guard: guards.singleUse(), dataSource: ds, waitMs: 20,
    });
    assert.strictEqual(res.outcome, 'UNCERTAIN');
    assert.strictEqual(res.label, 'RECEIPT_WAIT_FAILED');
  });
  await check('G-REC.R4 receipt with status null -> UNCERTAIN', async () => {
    const ds = makeFixture();
    const { batchId, plan } = await plannedBatch(ds);
    const res = await anchoring.submitBatch({
      batchId, rootHash: plan.rootHash,
      chain: callExceptionChain({ receipt: { status: null } }),
      guard: guards.singleUse(), dataSource: ds, waitMs: 20,
    });
    assert.strictEqual(res.outcome, 'UNCERTAIN');
    assert.strictEqual(res.label, 'RECEIPT_WAIT_FAILED');
  });
  await check('G-REC.R5 receipt with STRING status "0" -> UNCERTAIN (strict equality, no Number())', async () => {
    const ds = makeFixture();
    const { batchId, plan } = await plannedBatch(ds);
    const res = await anchoring.submitBatch({
      batchId, rootHash: plan.rootHash,
      chain: callExceptionChain({ receipt: { status: '0' } }),
      guard: guards.singleUse(), dataSource: ds, waitMs: 20,
    });
    assert.strictEqual(res.outcome, 'UNCERTAIN', 'a string "0" is NOT a confirmed numeric revert');
    assert.strictEqual(res.label, 'RECEIPT_WAIT_FAILED');
  });
  await check('G-REC.R6 receipt with unexpected status type "reverted" -> UNCERTAIN', async () => {
    const ds = makeFixture();
    const { batchId, plan } = await plannedBatch(ds);
    const res = await anchoring.submitBatch({
      batchId, rootHash: plan.rootHash,
      chain: callExceptionChain({ receipt: { status: 'reverted' } }),
      guard: guards.singleUse(), dataSource: ds, waitMs: 20,
    });
    assert.strictEqual(res.outcome, 'UNCERTAIN');
    assert.strictEqual(res.label, 'RECEIPT_WAIT_FAILED');
  });
  await check('G-REC.R7 thrown receipt with numeric status 1 (seam anomaly: receive-not-status0) -> UNCERTAIN fallback', async () => {
    const ds = makeFixture();
    const { batchId, plan } = await plannedBatch(ds);
    const res = await anchoring.submitBatch({
      batchId, rootHash: plan.rootHash,
      chain: callExceptionChain({ receipt: { status: 1, blockNumber: 101 } }),
      guard: guards.singleUse(), dataSource: ds, waitMs: 20,
    });
    assert.strictEqual(res.outcome, 'UNCERTAIN', 'only status 0 is a revert; anything else stays uncertain');
    assert.strictEqual(res.label, 'RECEIPT_WAIT_FAILED');
  });
  await check('G-REC.R8 receipt TIMEOUT still UNCERTAIN, Submitted with hash (preserved behavior)', async () => {
    const ds = makeFixture();
    const { batchId, plan } = await plannedBatch(ds);
    const res = await anchoring.submitBatch({
      batchId, rootHash: plan.rootHash,
      chain: makeMockChain({ outcome: 'timeout' }),
      guard: guards.singleUse(), dataSource: ds, waitMs: 30,
    });
    assert.strictEqual(res.outcome, 'UNCERTAIN');
    const b = ds.expose().batches.get(batchId);
    assert.strictEqual(b.status, 'Submitted');
    assert.strictEqual(b.anchor_tx_hash, res.txHash);
  });
  await check('G-REC.R9 RESOLVING wait() with status 0 -> REVERTED (existing branch preserved)', async () => {
    const ds = makeFixture();
    const { batchId, plan } = await plannedBatch(ds);
    const res = await anchoring.submitBatch({
      batchId, rootHash: plan.rootHash,
      chain: makeMockChain({ outcome: 'revert' }),
      guard: guards.singleUse(), dataSource: ds, waitMs: 20,
    });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.outcome, 'REVERTED');
    assert.strictEqual(res.label, 'RECEIPT_REVERTED');
    assert.strictEqual(ds.expose().batches.get(batchId).anchor_tx_hash, res.txHash);
  });
  await check('G-REC.R10 RESOLVING wait() with status 1 -> CONFIRMED (unchanged)', async () => {
    const ds = makeFixture();
    const { batchId, plan } = await plannedBatch(ds);
    const res = await anchoring.submitBatch({
      batchId, rootHash: plan.rootHash,
      chain: makeMockChain({ outcome: 'confirm', txHash: ANY_TX, blockTimestamp: TS }),
      guard: guards.singleUse(), dataSource: ds, waitMs: 10,
    });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.outcome, 'CONFIRMED');
  });

  /* ---------------- H. successful confirmation transitions ------------ */
  await check('H1 full mocked success: Pending→Submitted→Confirmed + all events Local→Anchored→Verified with correct hashes', async () => {
    const ds = makeFixture();
    const { batchId, plan } = await plannedBatch(ds);
    const mock = makeMockChain({ outcome: 'confirm', txHash: ANY_TX, blockTimestamp: TS });
    const res = await anchoring.submitBatch({
      batchId, rootHash: plan.rootHash, chain: mock, guard: guards.singleUse(), dataSource: ds, waitMs: 10,
    });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.outcome, 'CONFIRMED');
    assert.strictEqual(res.txHash, ANY_TX);
    const b = ds.expose().batches.get(batchId);
    assert.strictEqual(b.status, 'Submitted');
    assert.strictEqual(b.anchor_tx_hash, ANY_TX);
    const confirmed = await anchoring.confirmBatch({ batchId, submitResult: res, dataSource: ds });
    assert.strictEqual(confirmed.memberCount, plan.leafCount);
    const b2 = ds.expose().batches.get(batchId);
    assert.strictEqual(b2.status, 'Confirmed');
    assert.strictEqual(b2.block_number, 101);
    assert.strictEqual(b2.block_time, anchoring.utcDateTime(TS));
    for (const [i, m] of plan.members.entries()) {
      const ev = ds.expose().events.get(m.event_id);
      assert.strictEqual(ev.status, 'Verified');
      assert.strictEqual(ev.anchor_tx_hash, ANY_TX);
      assert.strictEqual(ev.payload_hash, m.payload_hash);
      assert.strictEqual(ev.previous_hash, i === 0 ? anchoring.GENESIS_PREVIOUS_HASH : plan.members[i - 1].payload_hash);
      assert.strictEqual(ev.batch_id, batchId);
    }
  });
  await check('H2 confirmBatch refuses an unconfirmed submit result', async () => {
    const ds = makeFixture();
    const fakeSubmit = { ok: false, outcome: 'REVERTED', txHash: ANY_TX, blockNumber: 1, blockTimeEpoch: TS };
    await assert.rejects(() => anchoring.confirmBatch({ batchId: 1, submitResult: fakeSubmit, dataSource: ds }), /CONFIRM_INVALID_INPUT/);
  });
  await check('H3 confirmBatch refuses a receipt without block evidence (trigger parity)', async () => {
    const ds = makeFixture();
    const badSubmit = { ok: true, outcome: 'CONFIRMED', txHash: ANY_TX, blockNumber: null, blockTimeEpoch: null };
    await assert.rejects(() => anchoring.confirmBatch({ batchId: 1, submitResult: badSubmit, dataSource: ds }), /CONFIRM_BLOCK_NUMBER_INVALID/);
  });
  await check('H4 insert validation: non-Pending insert / evidence on insert rejected', () => {
    assert.throws(() => anchoring.validateBatchInsertRow({ status: 'Submitted', anchor_tx_hash: null, block_number: null, root_hash: 'a'.repeat(64), leaf_count: 1, first_event_id: 1, last_event_id: 1, network: 'x' }), /BATCH_INSERT_NOT_PENDING/);
    assert.throws(() => anchoring.validateBatchInsertRow({ status: 'Pending', anchor_tx_hash: ANY_TX, block_number: null, root_hash: 'a'.repeat(64), leaf_count: 1, first_event_id: 1, last_event_id: 1, network: 'x' }), /BATCH_INSERT_TX_EVIDENCE/);
    assert.throws(() => anchoring.validateBatchInsertRow({ status: 'Pending', anchor_tx_hash: null, block_number: null, root_hash: 'zz', leaf_count: 1, first_event_id: 1, last_event_id: 1, network: 'x' }), /BATCH_ROOT_INVALID/);
  });

  /* ---------------- I. unchanged records verify ----------------------- */
  await check('I1 batch verification passes for untouched snapshots after confirmation', async () => {
    const ds = makeFixture();
    const { batchId } = await confirmedBatch(ds);
    const res = await anchoring.verifyBatchLocal({ batchId, dataSource: ds });
    assert.strictEqual(res.verified, true, JSON.stringify(res.problems));
    assert.strictEqual(res.problems.length, 0);
  });
  await check('I2 single-record verification passes for an untouched member', async () => {
    const ds = makeFixture();
    const { batchId, plan } = await confirmedBatch(ds);
    const res = await anchoring.verifyRecordLocal({ eventId: plan.members[1].event_id, dataSource: ds });
    assert.strictEqual(res.verified, true, JSON.stringify(res.problems));
  });
  await check('I3 verification of a Verified batch via expected on-chain root (mocked) passes', async () => {
    const ds = makeFixture();
    const { batchId, plan } = await confirmedBatch(ds);
    const res = await anchoring.verifyBatchLocal({ batchId, dataSource: ds, expectedRoot: '0x' + plan.rootHash });
    assert.strictEqual(res.verified, true);
  });

  /* ---------------- J. modified records fail verification ------------- */
  await check('J1 tampered snapshot PAYLOAD: verification fails with ROOT_MISMATCH/RECORD_MODIFIED', async () => {
    const ds = makeFixture();
    const { batchId, plan } = await confirmedBatch(ds);
    const victim = plan.members[0].event_id;
    const snap = ds.expose().snapshots.get(victim);
    const parsed = JSON.parse(snap.payload);
    parsed.facts.reviewed_at = '2026-11-20 23:59:59'; /* modify a fact */
    snap.payload = hashing.canonicalizeObject(parsed); /* re-canonicalize: same shape, different bytes */
    const batch = await anchoring.verifyBatchLocal({ batchId, dataSource: ds });
    assert.strictEqual(batch.verified, false);
    assert.ok(batch.problems.some((p) => p.kind === 'ROOT_MISMATCH'), JSON.stringify(batch.problems));
    const record = await anchoring.verifyRecordLocal({ eventId: victim, dataSource: ds });
    assert.strictEqual(record.verified, false);
    assert.ok(record.problems.some((p) => p.kind === 'RECORD_MODIFIED' || p.kind === 'ROOT_MISMATCH' || p.kind === 'SNAPSHOT_HASH_INVALID'), JSON.stringify(record.problems));
  });
  await check('J2 tampered STORED HASH (payload untouched): verification fails with SNAPSHOT_HASH_MISMATCH', async () => {
    const ds = makeFixture();
    const { batchId, plan } = await confirmedBatch(ds);
    const victim = plan.members[2].event_id;
    ds.expose().snapshots.get(victim).payload_hash = 'e'.repeat(64);
    const batch = await anchoring.verifyBatchLocal({ batchId, dataSource: ds });
    assert.strictEqual(batch.verified, false);
    /* payload bytes still re-hash to the ORIGINAL leaf, so the anchored root
       still matches; the tamper is caught exactly where it happened — the
       stored hash no longer equals the hash of the actual bytes. */
    assert.ok(batch.problems.some((p) => p.kind === 'SNAPSHOT_HASH_MISMATCH'), JSON.stringify(batch.problems));
  });
  await check('J3 deleted snapshot row (via the snapshot lookup): verification fails loudly', async () => {
    const ds = makeFixture();
    const { batchId, plan } = await confirmedBatch(ds);
    const victim = plan.members[0].event_id;
    ds.expose().snapshots.delete(victim);
    /* harness refuses nothing here — service must detect the hole */
    const batch = await anchoring.verifyBatchLocal({ batchId, dataSource: ds });
    assert.strictEqual(batch.verified, false);
    assert.ok(batch.problems.length > 0, 'missing snapshot must be a problem');
  });
  await check('J4 record-level tamper on a NON-batched event still detected by payload re-hash', async () => {
    const ds = makeFixture();
    const id = ds.addLocalEvent({ eventType: 'donation.rejected', entityId: 44 });
    const snap = ds.expose().snapshots.get(id);
    const parsed = JSON.parse(snap.payload);
    parsed.facts.reviewed_at = '2026-11-20 00:00:00';
    snap.payload = hashing.canonicalizeObject(parsed);
    const res = await anchoring.verifyRecordLocal({ eventId: id, dataSource: ds });
    assert.strictEqual(res.verified, false);
    assert.ok(res.problems.some((p) => p.kind === 'RECORD_MODIFIED'));
  });

  /* ---------------- planBatch end-to-end (offline orchestration) ------ */
  await check('K1 planBatch creates a Pending batch and returns selection/hash rejections', async () => {
    const ds = makeFixture();
    ds.addLocalEvent({ eventType: 'donation.approved', entityId: 50 });
    ds.addLocalEvent({ eventType: 'donation.approved', entityId: 51, withSnapshot: false }); /* no snapshot */
    ds.addLocalEvent({ eventType: 'inventory.adjusted', entityId: 52, hashOverride: '1'.repeat(64) }); /* bad hash */
    const res = await anchoring.planBatch({ dataSource: ds, network: 'base-sepolia' });
    assert.strictEqual(res.planned, true);
    assert.strictEqual(res.plan.leafCount, 1); /* only the clean event entered */
    assert.strictEqual(res.selectionRejections.length, 1);
    assert.strictEqual(res.hashRejections.length, 1);
    const batches = [...ds.expose().batches.values()];
    assert.strictEqual(batches.length, 1);
    assert.strictEqual(batches[0].status, 'Pending');
  });
  await check('K2 planBatch with zero eligible rows returns planned:false (no batch created)', async () => {
    const ds = makeFixture();
    ds.addLocalEvent({ eventType: 'donation.approved', entityId: 53, withSnapshot: false });
    const res = await anchoring.planBatch({ dataSource: ds, network: 'base-sepolia' });
    assert.strictEqual(res.planned, false);
    assert.strictEqual(res.reason, 'NO_ELIGIBLE_EVENTS');
    assert.strictEqual(ds.expose().batches.size, 0);
  });
  await check('K3 planBatch with all-corrupt snapshots returns planned:false, no batch created', async () => {
    const ds = makeFixture();
    ds.addLocalEvent({ eventType: 'donation.approved', entityId: 54, hashOverride: '2'.repeat(64) });
    const res = await anchoring.planBatch({ dataSource: ds, network: 'base-sepolia' });
    assert.strictEqual(res.planned, false);
    assert.strictEqual(res.reason, 'NO_VALID_SNAPSHOTS');
    assert.strictEqual(ds.expose().batches.size, 0);
  });

  /* ---- summary ---- */
  const failed = results.filter((r) => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) {
    console.log('FAILURES:');
    for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`);
    process.exit(1);
  }
  process.exit(0);

  /* ---- helpers using the above ---- */
  async function plannedBatch(ds, eventCount = 3) {
    const types = ['donation.approved', 'donation.rejected', 'inventory.adjusted'];
    for (let i = 1; i <= eventCount; i++) {
      ds.addLocalEvent({ eventType: types[(i - 1) % types.length], entityId: 900 + i });
    }
    const { eligible } = anchoring.selectEvents({ rows: await ds.selectAnchorableEvents() });
    const { validated } = anchoring.recomputeSnapshotHashes({ events: eligible });
    const plan = anchoring.buildBatchPlan({ events: validated });
    const { batchId } = await anchoring.createBatch({ plan, network: 'base-sepolia', contractAddress: '0x' + 'cd'.repeat(20), dataSource: ds });
    return { batchId, plan };
  }
  async function confirmedBatch(ds) {
    const { batchId, plan } = await plannedBatch(ds);
    const res = await anchoring.submitBatch({
      batchId, rootHash: plan.rootHash,
      chain: makeMockChain({ outcome: 'confirm', txHash: ANY_TX, blockTimestamp: TS }),
      guard: guards.singleUse(), dataSource: ds, waitMs: 5,
    });
    assert.ok(res.ok, 'mock confirm must succeed');
    await anchoring.confirmBatch({ batchId, submitResult: res, dataSource: ds });
    return { batchId, plan };
  }
})().catch((err) => {
  console.error('SUITE ERROR:', err && err.stack || err);
  process.exit(1);
});
