/* EduLedger — Stage 3B review validation. Disposable temp DB only.
   Covers: donations create/approve/reject through the REAL services
   (sync txn bodies), physical-donation stock intake (inventory rows +
   Intake movements), reject/approve failure rollback (no partial changes,
   no events), inventory.adjust atomic move + movement + event/snapshot,
   invalid adjustment rollbacks, canonical monetary storage, event/snapshot
   payload-hash verification via the untouched hashing module, and
   wrapper regressions (async callback + nested rejection on the services'
   own code paths). No blockchain, no wallet, no RPC, no school DB contact. */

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

  const dir = path.join(os.tmpdir(), `eduledger-stage3b-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, 'stage3b.db');
  process.env.EDULEDGER_DB_PATH = dbPath;

  /* Import services AFTER the DB path override (they require ../database,
     which opens lazily on first query). */
  const donations = require('../src/main/services/donations');
  const inventory = require('../src/main/services/inventory');
  const donors = require('../src/main/services/donors');

  /* ---------- S1. seed base rows ---------- */
  await checkAsync('seed: user + donor + categories', async () => {
    await dbIndex.ping();
    await dbIndex.query(`INSERT INTO users (username, password_hash, full_name, role) VALUES ('admin', 'x', 'Admin', 'admin')`);
    await dbIndex.query(`INSERT INTO categories (name) VALUES ('Books')`);
    await dbIndex.query(`INSERT INTO categories (name) VALUES ('Toys')`);
    await dbIndex.query(`INSERT INTO donors (donor_code, name, donor_type) VALUES ('DNR-0001', 'Acme Corp', 'Corporate')`);
    await dbIndex.query(`INSERT INTO donors (donor_code, name, donor_type) VALUES ('DNR-0002', 'Ghost Donor', 'Individual')`);
  });

  /* ---------- S2. donations.create (Monetary) ---------- */
  let monetaryId = null;
  await checkAsync('donations.create: Monetary via NUMBER amount (renderer path) -> canonical storage', async () => {
    const d = await donations.create({
      donorId: 1, type: 'Monetary', amount: 1234.5, paymentMethod: 'GCash',
      donationDate: '2026-11-26', actorUserId: 1,
    });
    monetaryId = Number(d.donation_id);
    assert(monetaryId > 0, 'donation id');
    eq(d.amount, '1234.50', 'canonical 2-dp amount');
    eq(d.status, 'Pending', 'status');
    assert(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(d.created_at), `created_at format ${d.created_at}`);
    const raw = await dbIndex.query('SELECT amount FROM donations WHERE donation_id = ?', [String(monetaryId)]);
    eq(raw[0].amount, '1234.50', 'raw stored type/shape');
  });

  await checkAsync('donations.create: >2-decimal amount REJECTED (never rounded)', async () => {
    const before = await dbIndex.query('SELECT COUNT(*) n FROM donations');
    let threw = false;
    try {
      await donations.create({
        donorId: 1, type: 'Monetary', amount: 12.345, paymentMethod: 'Cash',
        donationDate: '2026-11-26', actorUserId: 1,
      });
    } catch (e) {
      threw = true;
      assert(/invalid monetary|string|decimal/i.test(e.message), `error text: ${e.message}`);
    }
    assert(threw, 'expected rejection for 12.345');
    /* canonicalMoney(String(12.345)='12.345') throws BEFORE any insert */
    const after = await dbIndex.query('SELECT COUNT(*) n FROM donations');
    eq(Number(after[0].n), Number(before[0].n), 'no partial row (donation count unchanged)');
  });

  await checkAsync('donations.create: $12,345.67 exact string survives storage', async () => {
    const d = await donations.create({
      donorId: 1, type: 'Monetary', amount: '12345.67', paymentMethod: 'Bank transfer',
      donationDate: '2026-11-26', actorUserId: 1,
    });
    eq(d.amount, '12345.67', 'string passthrough canonicalized');
  });

  await checkAsync('donations.create: event donation.created + snapshot written + hash verifies', async () => {
    const ev = await dbIndex.query(
      `SELECT e.summary, s.payload, s.payload_hash FROM events e
       JOIN event_snapshots s ON s.event_id = e.event_id
       WHERE e.entity_type = 'donation' AND e.entity_id = ? AND e.event_type = 'donation.created'`,
      [String(monetaryId)]
    );
    eq(ev.length, 1, 'created event + snapshot exactly one');
    const payload = JSON.parse(ev[0].payload);
    eq(payload.event, 'donation.created', 'payload.event');
    eq(payload.facts.amount, '1234.50', 'payload facts.amount canonical');
    eq(payload.facts.payment_method, 'GCash', 'payload facts.payment_method');
    eq(payload.facts.item_count, 0, 'item_count (Monetary)');
    eq(hashing.verifyPayload(ev[0].payload, ev[0].payload_hash), true, 'Merkle v2 pipeline hash verifies');
  });

  await checkAsync('donations.create: unknown donor -> clean throw, NO donation row, NO event', async () => {
    const rowsBefore = await dbIndex.query('SELECT COUNT(*) n FROM donations');
    const evBefore = await dbIndex.query(
      `SELECT COUNT(*) n FROM events WHERE entity_type = 'donation' AND event_type = 'donation.created'`);
    let threw = false;
    try {
      await donations.create({
        donorId: 999, type: 'Monetary', amount: 100, paymentMethod: 'Cash',
        donationDate: '2026-11-26', actorUserId: 1,
      });
    } catch (e) { threw = /no longer exists/.test(e.message); }
    assert(threw, 'expected unknown-donor throw');
    const rows = await dbIndex.query('SELECT COUNT(*) n FROM donations');
    eq(Number(rows[0].n), Number(rowsBefore[0].n), 'no new donation row after failed create');
    const ev = await dbIndex.query(
      `SELECT COUNT(*) n FROM events WHERE entity_type = 'donation' AND event_type = 'donation.created'`);
    eq(Number(ev[0].n), Number(evBefore[0].n), 'no extra created event after failed create');
  });

  /* ---------- S3. donations.create (Physical, 2 items) ---------- */
  let physicalId = null;
  await checkAsync('donations.create: Physical with 2 items, no amount allowed', async () => {
    const d = await donations.create({
      donorId: 1, type: 'Physical',
      donationDate: '2026-11-26', actorUserId: 1,
      items: [
        { description: 'Story books', categoryId: 1, quantity: 30, unit: 'pcs' },
        { description: 'Puzzles', categoryId: 2, quantity: 5, unit: 'box' },
      ],
    });
    physicalId = Number(d.donation_id);
    assert(physicalId > 0, 'physical donation id');
    eq(d.items.length, 2, 'items saved');
    assert(d.amount === null, 'no amount on physical');
  });

  await checkAsync('donations.create: Monetary with items rejected (validation intact)', async () => {
    let threw = false;
    try {
      await donations.create({
        donorId: 1, type: 'Monetary', amount: 50, paymentMethod: 'Cash',
        donationDate: '2026-11-26', actorUserId: 1,
        items: [{ description: 'x', quantity: 1 }],
      });
    } catch (e) { threw = /cannot carry item/.test(e.message); }
    assert(threw, 'expected monetary-with-items rejection');
  });

  await checkAsync('donations.create: Physical without items rejected', async () => {
    let threw = false;
    try {
      await donations.create({
        donorId: 1, type: 'Physical', donationDate: '2026-11-26', actorUserId: 1, items: [],
      });
    } catch (e) { threw = /require at least one item/.test(e.message); }
    assert(threw, 'expected physical-without-items rejection');
  });

  /* ---------- S4. donations.approve (Physical -> stock intake) ---------- */
  await checkAsync('donations.approve: Physical creates inventory rows + movements + event/snapshot', async () => {
    const res = await donations.approve(physicalId, 1);
    eq(res, true, 'approve returned true');
    const don = await dbIndex.query('SELECT status, reviewed_at, reviewed_by FROM donations WHERE donation_id = ?', [String(physicalId)]);
    eq(don[0].status, 'Approved', 'status');
    assert(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(don[0].reviewed_at), `reviewed_at format ${don[0].reviewed_at}`);
    eq(Number(don[0].reviewed_by), 1, 'reviewed_by');
    /* per-item inventory rows */
    const inv = await dbIndex.query(
      `SELECT i.sku, i.item_name, i.quantity_on_hand, i.unit, i.source_donation_item_id
       FROM inventory_items i JOIN donation_items di ON di.donation_item_id = i.source_donation_item_id
       WHERE di.donation_id = ? ORDER BY i.inventory_id`, [String(physicalId)]);
    eq(inv.length, 2, 'two inventory rows');
    eq(inv[0].item_name, 'Story books', 'row 1 name');
    eq(Number(inv[0].quantity_on_hand), 30, 'row 1 qty');
    eq(Number(inv[1].quantity_on_hand), 5, 'row 2 qty');
    /* intake movements */
    const mov = await dbIndex.query(
      `SELECT m.movement_type, m.quantity_delta, m.donation_id FROM inventory_movements m
       JOIN inventory_items i ON i.inventory_id = m.inventory_id
       JOIN donation_items di ON di.donation_item_id = i.source_donation_item_id
       WHERE di.donation_id = ? ORDER BY m.movement_id`, [String(physicalId)]);
    eq(mov.length, 2, 'two Intake movements');
    eq(mov[0].movement_type, 'Intake', 'Intake type');
    eq(Number(mov[0].quantity_delta), 30, 'movement 1 delta');
    /* event + snapshot + hash (approved) */
    const ev = await dbIndex.query(
      `SELECT e.summary, s.payload, s.payload_hash FROM events e
       JOIN event_snapshots s ON s.event_id = e.event_id
       WHERE e.entity_type = 'donation' AND e.entity_id = ? AND e.event_type = 'donation.approved'`,
      [String(physicalId)]);
    eq(ev.length, 1, 'approved event + snapshot');
    const payload = JSON.parse(ev[0].payload);
    eq(payload.facts.donation_code, 'DON-2026-0003', 'facts.donation_code');
    eq(payload.facts.reviewed_at, don[0].reviewed_at, 'facts.reviewed_at == row reviewed_at');
    eq(hashing.verifyPayload(ev[0].payload, ev[0].payload_hash), true, 'approved hash verifies');
  });

  await checkAsync('donations.approve: double-approve rejected, no second event', async () => {
    let threw = false;
    try { await donations.approve(physicalId, 1); } catch (e) { threw = /already Approved/.test(e.message); }
    assert(threw, 'expected already-Approved throw');
    const ev = await dbIndex.query(
      `SELECT COUNT(*) n FROM events WHERE entity_type = 'donation' AND entity_id = ? AND event_type = 'donation.approved'`,
      [String(physicalId)]);
    eq(Number(ev[0].n), 1, 'still exactly one approved event');
  });

  /* ---------- S5. donations.reject (Monetary) ---------- */
  await checkAsync('donations.reject: pending monetary rejected atomically', async () => {
    const res = await donations.reject(monetaryId, 'Amount discrepancy in receipt.', 1);
    eq(res, true, 'reject returned true');
    const don = await dbIndex.query('SELECT status, rejection_reason, reviewed_at FROM donations WHERE donation_id = ?', [String(monetaryId)]);
    eq(don[0].status, 'Rejected', 'status');
    eq(don[0].rejection_reason, 'Amount discrepancy in receipt.', 'reason stored');
    const ev = await dbIndex.query(
      `SELECT s.payload, s.payload_hash FROM events e JOIN event_snapshots s ON s.event_id = e.event_id
       WHERE e.entity_type = 'donation' AND e.entity_id = ? AND e.event_type = 'donation.rejected'`,
      [String(monetaryId)]);
    eq(ev.length, 1, 'rejected event + snapshot');
    eq(hashing.verifyPayload(ev[0].payload, ev[0].payload_hash), true, 'rejected hash verifies');
  });

  await checkAsync('donations.reject: already-rejected donation -> no double event, no partial state', async () => {
    let threw = false;
    try { await donations.reject(monetaryId, 'second try', 1); } catch (e) { threw = /not pending/.test(e.message); }
    assert(threw, 'expected not-pending throw');
    const ev = await dbIndex.query(
      `SELECT COUNT(*) n FROM events WHERE entity_type = 'donation' AND entity_id = ? AND event_type = 'donation.rejected'`,
      [String(monetaryId)]);
    eq(Number(ev[0].n), 1, 'exactly one rejected event');
  });

  await checkAsync('donations.reject: validation intact (blank reason, >255 chars)', async () => {
    let threw1 = false;
    try { await donations.reject(monetaryId, '   ', 1); } catch (e) { threw1 = /requires a reason/.test(e.message); }
    assert(threw1, 'expected blank-reason throw');
    let threw2 = false;
    try { await donations.reject(monetaryId, 'x'.repeat(256), 1); } catch (e) { threw2 = /255 characters or fewer/.test(e.message); }
    assert(threw2, 'expected >255 throw');
  });

  /* ---------- S6. inventory.adjust ---------- */
  let invId = null;
  let expectedSku = null;
  await checkAsync('inventory seed: manual item (createManual) via real service', async () => {
    /* Physical-approval intake has already consumed INV-0001/0002 above;
       createManual continues the counter. */
    const skuRows = await dbIndex.query(
      `SELECT COUNT(*) n FROM inventory_items`);
    expectedSku = `INV-${String(Number(skuRows[0].n) + 1).padStart(4, '0')}`;
    const item = await inventory.createManual({
      itemName: 'Crayons', categoryId: 2, quantity: 50, unit: 'box', actorUserId: 1,
    });
    invId = Number(item.inventory_id);
    assert(invId > 0, 'inventory id');
    eq(item.sku, expectedSku, `sku code assigned (${expectedSku})`);
    const mov = await dbIndex.query('SELECT movement_type, quantity_delta, reason FROM inventory_movements WHERE inventory_id = ?', [String(invId)]);
    eq(mov.length, 1, 'opening movement');
    eq(mov[0].movement_type, 'Intake', 'Intake');
    eq(mov[0].reason, 'Manual opening stock', 'opening reason');
  });

  await checkAsync('inventory.adjust: real service updates qty + movement + event/snapshot', async () => {
    const res = await inventory.adjust(invId, 65, 'Recount after shipment audit.', 1);
    eq(res, true, 'adjust returned true');
    const item = await dbIndex.query('SELECT quantity_on_hand FROM inventory_items WHERE inventory_id = ?', [String(invId)]);
    eq(Number(item[0].quantity_on_hand), 65, 'quantity updated');
    const mov = await dbIndex.query(
      `SELECT movement_type, quantity_delta, reason FROM inventory_movements WHERE inventory_id = ? ORDER BY movement_id`,
      [String(invId)]);
    eq(mov.length, 2, 'two movements now');
    eq(mov[1].movement_type, 'Adjustment', 'Adjustment type');
    eq(Number(mov[1].quantity_delta), 15, 'delta +15');
    const ev = await dbIndex.query(
      `SELECT s.payload, s.payload_hash FROM events e JOIN event_snapshots s ON s.event_id = e.event_id
       WHERE e.entity_type = 'inventory' AND e.entity_id = ? AND e.event_type = 'inventory.adjusted'`,
      [String(invId)]);
    eq(ev.length, 1, 'adjusted event + snapshot');
    const payload = JSON.parse(ev[0].payload);
    eq(payload.facts.sku, expectedSku, 'facts.sku');
    eq(payload.facts.old_quantity, 50, 'facts.old_quantity');
    eq(payload.facts.new_quantity, 65, 'facts.new_quantity');
    eq(payload.facts.quantity_delta, 15, 'facts.quantity_delta');
    eq(hashing.verifyPayload(ev[0].payload, ev[0].payload_hash), true, 'adjusted hash verifies (Merkle v2)');
  });

  await checkAsync('inventory.adjust: missing item -> throw, no movement, no event', async () => {
    let threw = false;
    try { await inventory.adjust(9999, 10, 'ghost', 1); } catch (e) { threw = /not found/.test(e.message); }
    assert(threw, 'expected not-found throw');
    const mov = await dbIndex.query(
      'SELECT COUNT(*) n FROM inventory_movements WHERE inventory_id = 9999');
    eq(Number(mov[0].n), 0, 'no movement for ghost item');
    const ev = await dbIndex.query(
      `SELECT COUNT(*) n FROM events WHERE entity_type = 'inventory' AND event_type = 'inventory.adjusted'`);
    eq(Number(ev[0].n), 1, 'still exactly one adjusted event');
  });

  await checkAsync('inventory.adjust: zero-delta (same qty) -> No change throw, nothing written', async () => {
    let threw = false;
    try { await inventory.adjust(invId, 65, 't', 1); } catch (e) { threw = /No change/.test(e.message); }
    assert(threw, 'expected no-change throw');
    const mov = await dbIndex.query('SELECT COUNT(*) n FROM inventory_movements WHERE inventory_id = ?', [String(invId)]);
    eq(Number(mov[0].n), 2, 'movement count unchanged');
  });

  await checkAsync('inventory.adjust: invalid quantity (negative, non-integer) -> validation throws, DB untouched', async () => {
    let threwNeg = false;
    try { await inventory.adjust(invId, -1, 'neg', 1); } catch (e) { threwNeg = /non-negative/.test(e.message); }
    assert(threwNeg, 'expected negative throw');
    let threwFrac = false;
    try { await inventory.adjust(invId, 5.5, 'frac', 1); } catch (e) { threwFrac = /non-negative/.test(e.message); }
    assert(threwFrac, 'expected non-integer throw');
    let threwReason = false;
    try { await inventory.adjust(invId, 70, '   ', 1); } catch (e) { threwReason = /requires a reason/.test(e.message); }
    assert(threwReason, 'expected blank-reason throw');
    const item = await dbIndex.query('SELECT quantity_on_hand FROM inventory_items WHERE inventory_id = ?', [String(invId)]);
    eq(Number(item[0].quantity_on_hand), 65, 'quantity untouched');
    const movements = await dbIndex.query('SELECT COUNT(*) n FROM inventory_movements WHERE inventory_id = ?', [String(invId)]);
    eq(Number(movements[0].n), 2, 'no movement rows added');
    const ev = await dbIndex.query(
      `SELECT COUNT(*) n FROM events WHERE entity_type = 'inventory'`);
    eq(Number(ev[0].n), 1, 'no extra inventory events');
  });

  /* ---------- S7. trigger coexistence (movement append-only + donation freeze) ---------- */
  await checkAsync('triggers: movements append-only and approved donations locked', async () => {
    let threw1 = false;
    try {
      await dbIndex.query(`UPDATE inventory_movements SET quantity_delta = 1 WHERE inventory_id = ?`, [String(invId)]);
    } catch (e) { threw1 = /append-only/.test(e.message); }
    assert(threw1, 'expected append-only trigger');
    let threw2 = false;
    try {
      await dbIndex.query(`DELETE FROM donations WHERE donation_id = ?`, [String(physicalId)]);
    } catch (e) { threw2 = /only Pending rows/.test(e.message); }
    assert(threw2, 'expected donation freeze trigger');
  });

  /* ---------- S8. wrapper regressions via services ---------- */
  await checkAsync('wrapper: any async callbacks left in donations/inventory would throw (static scan)', () => {
    const don = fs.readFileSync(path.join(__dirname, '../src/main/services/donations.js'), 'utf8');
    const inv = fs.readFileSync(path.join(__dirname, '../src/main/services/inventory.js'), 'utf8');
    for (const [name, src] of [['donations', don], ['inventory', inv]]) {
      const withTxnRegions = src.split('withTransaction(').slice(1);
      for (const r of withTxnRegions) {
        const head = r.slice(0, 60);
        assert(!/async\s*\(txn\)|\basync\s+function\s*\(/.test(head), `${name}: async callback found after withTransaction(`);
      }
      /* no await txn( anywhere */
      assert(!/await\s+txn\(/.test(src), `${name}: await txn( found`);
    }
  });

  await checkAsync('wrapper: nested withTransaction inside services rejected by the shared wrapper', async () => {
    const { withTransaction } = require('../src/main/database/index.js');
    let innerErr = null;
    try {
      await withTransaction((txn) => {
        try {
          const p = withTransaction((txn2) => { txn2('SELECT 1'); });
          p.catch((e) => { innerErr = e; });
        } catch (e) { innerErr = e; }
      });
    } catch (e) { /* outer rejection also counts */ }
    assert(innerErr && /nested/.test(innerErr.message),
      `nested rejection: ${innerErr ? innerErr.message : 'none'}`);
  });

  /* ---------- S9. money regression (unchanged vectors) ---------- */
  check('money: helper vectors unchanged', () => {
    eq(money.canonicalMoney('1234.5'), '1234.50', 'canonical');
    eq(money.canonicalMoney('0.1'), '0.10', 'fractional');
    let threw = false;
    try { money.canonicalMoney('12.345'); } catch { threw = true; }
    assert(threw, '>2dp rejected');
  });

  /* ---------- report ---------- */
  const failed = results.filter(([s]) => s === 'FAIL');
  console.log(`\n===== Stage 3B review: ${results.length - failed.length} PASS / ${failed.length} FAIL =====`);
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
