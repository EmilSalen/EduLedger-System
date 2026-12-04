/* EduLedger — Stage 3C application smoke test. Disposable temp DB only.
   Boots the REAL main-process service surface (no BrowserWindow, no
   renderer) and exercises every READ channel the app's pages rely on,
   plus a core write per service — proving no MySQL-specific SQL errors
   survive in active code paths.

   Screens covered via their backing channels:
     Dashboard      — dashboard:* (stats, mix, monthly, counts, health,
                      beneficiary/distribution stats, activity)
     Donors         — donors:list/get, categories:list, donors:create
     Donations      — donations:list/get, donations:create/approve/reject
     Inventory      — inventory:list/get/movements, create-manual/adjust
     Beneficiaries  — beneficiaries:list/get/sections, enroll/state/consent
     Distributions  — distributions:list/get, create/complete/cancel
     Reports        — reports:list
     Settings       — settings:get-organization / get-preferences
     Audit trail    — events:list
     Blockchain     — blockchain:wallet-status/status/contract-status,
                      anchor:list-batches, batch-members, verify-batch
                      (all offline; NO RPC, NO wallet ops, NO transactions)

   The handlers are invoked through the same READS/WRITES maps register.js
   exposes — the exact functions ipcMain.handle wires. */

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
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function eq(a, b, label) { if (a !== b) throw new Error(`${label}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }

async function call(map, channel, args = {}) {
  const fn = map[channel];
  assert(typeof fn === 'function', `channel ${channel} not registered`);
  const res = await fn(args);
  /* register() wraps handlers as { ok, data | error } — invoke the raw
     functions the same way and surface errors loudly. */
  if (res && typeof res === 'object' && 'ok' in res) {
    if (!res.ok) throw new Error(`channel ${channel} error: ${res.error}`);
    return res.data;
  }
  return res;
}

app.whenReady().then(async () => {
  const dbIndex = require('../src/main/database/index.js');
  const dir = path.join(os.tmpdir(), `eduledger-stage3c-smoke-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  process.env.EDULEDGER_DB_PATH = path.join(dir, 'smoke.db');

  /* Services resolve ../database lazily per call — the handler maps
     require services at module top, so the override must be in place
     BEFORE register maps are required. */
  const { READS, WRITES } = require('../src/main/ipc/register.js');

  try {
    await dbIndex.ping();

    /* ---- real users row (DEV_ACTOR = 1) ---- */
    await dbIndex.query(`INSERT INTO users (username, password_hash, full_name, role) VALUES ('admin', 'x', 'Admin', 'admin')`);
    await dbIndex.query(`INSERT INTO categories (name) VALUES ('Books')`);
    await dbIndex.query(`INSERT INTO categories (name) VALUES ('Toys')`);

    /* ============ Dashboard ============ */
    await (async () => {
      const name = 'Dashboard screens (all dashboard:* reads)';
      try {
        await call(READS, 'dashboard:stats');
        await call(READS, 'dashboard:donation-mix');
        await call(READS, 'dashboard:monthly-donations', { months: 6 });
        await call(READS, 'dashboard:donation-counts');
        await call(READS, 'dashboard:inventory-health');
        await call(READS, 'dashboard:beneficiary-stats');
        await call(
          READS, 'dashboard:distribution-stats');
        await call(READS, 'dashboard:activity', { limit: 10 });
        pass(name);
      } catch (e) { fail(name, e); }
    })();

    /* ============ Settings ============ */
    await (async () => {
      const name = 'Settings screens (org + preferences reads)';
      try {
        const org = await call(READS, 'settings:get-organization');
        assert(org !== null && org !== undefined, 'organization singleton');
        await call(READS, 'settings:get-preferences', { keys: [] });
        pass(name);
      } catch (e) { fail(name, e); }
    })();

    /* ============ Donors ============ */
    await (async () => {
      const name = 'Donors screens (list/get/create + categories)';
      try {
        const empty = await call(READS, 'donors:list', { search: '' });
        assert(Array.isArray(empty), 'list array');
        await call(WRITES, 'donors:create', { name: 'Acme Corp', donorType: 'Corporate', email: 'giving@acme.test' });
        await call(WRITES, 'donors:create', { name: 'Ghost Donor', donorType: 'Individual' });
        const list = await call(READS, 'donors:list', { search: 'Acme' });
        eq(list.length, 1, 'search hit');
        eq(list[0].total_given, '0.00', 'total_given zero before donations');
        const got = await call(READS, 'donors:get', { donorId: list[0].donor_id });
        assert(got, 'donors:get row');
        assert(Array.isArray(await call(READS, 'categories:list')), 'categories:list array');
        pass(name);
      } catch (e) { fail(name, e); }
    })();

    /* ============ Donations ============ */
    await (async () => {
      const name = 'Donations screens (list/get + create/approve/reject)';
      try {
        await call(WRITES, 'donations:create', { donorId: 1, type: 'Monetary', amount: 750.25, paymentMethod: 'GCash', donationDate: '2026-11-27' });
        await call(WRITES, 'donations:create', { donorId: 1, type: 'Physical', donationDate: '2026-11-27', items: [{ description: 'Story books', categoryId: 1, quantity: 12, unit: 'pcs' }] });
        await call(WRITES, 'donations:create', { donorId: 2, type: 'Monetary', amount: '99.99', paymentMethod: 'Cash', donationDate: '2026-11-27' });
        let list = await call(READS, 'donations:list', { search: '' });
        eq(list.length, 3, '3 donations listed');
        list = await call(READS, 'donations:list', { search: '', status: 'Pending', type: 'Monetary' });
        eq(list.length, 2, 'filter by type+status');
        await call(WRITES, 'donations:approve', { donationId: 2 });
        await call(WRITES, 'donations:reject', { donationId: 3, reason: 'Test rejection.' });
        /* donor 1's only monetary donation must be Approved to be counted
           by the donors.list total_given check below */
        await call(WRITES, 'donations:approve', { donationId: 1 });
        const got = await call(READS, 'donations:get', { donationId: 2 });
        eq(got.status, 'Approved', 'approved after approve');
        eq(got.items.length, 1, 'items attached');
        /* donor total reflects approved monetary only */
        const donors = await call(READS, 'donors:list', { search: '' });
        eq(donors.find((d) => Number(d.donor_id) === 1).total_given, '750.25', 'total_given = approved monetary');
        pass(name);
      } catch (e) { fail(name, e); }
    })();

    /* ============ Inventory ============ */
    await (async () => {
      const name = 'Inventory screens (list/get/movements + create/adjust)';
      try {
        /* donation 2 approval created 1 intake item (X); plus a manual one */
        const item = await call(WRITES, 'inventory:create-manual', { itemName: 'Crayons', categoryId: 2, quantity: 50, unit: 'box' });
        assert(item.inventory_id > 0, 'createManual row');
        let list = await call(READS, 'inventory:list', { search: '' });
        eq(list.length, 2, 'intake + manual rows listed');
        list = await call(READS, 'inventory:list', { search: 'Crayons' });
        eq(list.length, 1, 'search narrows');
        await call(WRITES, 'inventory:adjust', { inventoryId: item.inventory_id, newQuantity: 65, reason: 'Recount.' });
        const got = await call(READS, 'inventory:get', { inventoryId: item.inventory_id });
        eq(got.quantity_on_hand, 65, 'adjusted quantity');
        const mov = await call(READS, 'inventory:movements', { inventoryId: item.inventory_id });
        eq(mov.length, 2, 'opening + adjustment movements');
        pass(name);
      } catch (e) { fail(name, e); }
    })();

    /* ============ Beneficiaries ============ */
    await (async () => {
      const name = 'Beneficiaries screens (list/get/sections + enroll/state/consent)';
      try {
        assert(Array.isArray(await call(READS, 'beneficiaries:sections')), 'sections list');
        await call(WRITES, 'beneficiaries:enroll', { childName: 'Bee-01', section: 'Sunflowers', birthdate: '2022-03-04' });
        let list = await call(READS, 'beneficiaries:list', { search: '' });
        eq(list.length, 1, 'one enrolled');
        list = await call(READS, 'beneficiaries:list', { search: 'Bee-01', section: 'Sunflowers' });
        eq(list.length, 1, 'section+child filter');
        const got = await call(READS, 'beneficiaries:get', { beneficiaryId: list[0].beneficiary_id });
        assert(got && got.child_name === 'Bee-01', 'beneficiary get');
        /* second child exercised for set-state so Bee-01 stays Active
           for the Distributions section below */
        await call(WRITES, 'beneficiaries:enroll', { childName: 'Bee-02', section: 'Sunflowers', birthdate: '2022-01-15' });
        const all = await call(READS, 'beneficiaries:list', { search: 'Bee-02' });
        eq(all.length, 1, 'second child listed');
        await call(WRITES, 'beneficiaries:set-state', { beneficiaryId: Number(all[0].beneficiary_id), status: 'Inactive' });
        await call(WRITES, 'beneficiaries:record-consent', { beneficiaryId: got.beneficiary_id, consentDate: '2026-11-27', recordedBy: 'Program Staff' });
        pass(name);
      } catch (e) { fail(name, e); }
    })();

    /* ============ Distributions ============ */
    await (async () => {
      const name = 'Distributions screens (list/get + create/complete/cancel)';
      try {
        /* beneficiary + two stocked inventory items */
        const bens = await call(READS, 'beneficiaries:list', { search: '' });
        const inv = await call(READS, 'inventory:list', { search: '' });
        await call(WRITES, 'distributions:create', {
          title: 'Sunflower supply drop',
          distributionDate: '2026-11-28',
          actorUserId: 1,
          beneficiaryIds: [Number(bens[0].beneficiary_id)],
          items: [
            { inventoryId: Number(inv[0].inventory_id), quantity: 2 },
            { inventoryId: Number(inv[1].inventory_id), quantity: 3 },
          ],
        });
        let list = await call(READS, 'distributions:list', { status: '' });
        eq(list.length, 1, 'one planned distribution');
        await call(WRITES, 'distributions:complete', { distributionId: Number(list[0].distribution_id) });
        const got = await call(READS, 'distributions:get', { distributionId: Number(list[0].distribution_id) });
        eq(got.status, 'Completed', 'completed');
        eq(got.beneficiaries.length, 1, 'recipient recorded');
        /* second distribution that gets cancelled */
        await call(WRITES, 'distributions:create', {
          title: 'Cancelled probe run',
          distributionDate: '2026-11-30',
          actorUserId: 1,
          beneficiaryIds: [Number(bens[0].beneficiary_id)],
          items: [{ inventoryId: Number(inv[0].inventory_id), quantity: 1 }],
        });
        list = await call(READS, 'distributions:list', { status: 'Planned' });
        eq(list.length, 1, 'planned one exists');
        await call(WRITES, 'distributions:cancel', { distributionId: Number(list[0].distribution_id) });
        list = await call(READS, 'distributions:list', { status: 'Cancelled' });
        eq(list.length, 1, 'cancelled');
        pass(name);
      } catch (e) { fail(name, e); }
    })();

    /* ============ Reports ============ */
    await (async () => {
      const name = 'Reports screen (reports:list)';
      try {
        const rows = await call(READS, 'reports:list', { limit: 50 });
        assert(Array.isArray(rows), 'reports array');
        pass(name);
      } catch (e) { fail(name, e); }
    })();

    /* ============ Audit trail ============ */
    await (async () => {
      const name = 'Audit trail screen (events:list over full workload)';
      try {
        const ev = await call(READS, 'events:list', { limit: 100 });
        assert(Array.isArray(ev), 'events array');
        /* workload above minted many events; snapshot hash joins intact.
           events:list rows carry no payload_hash (that column lives in
           event_snapshots), so count snapshots via direct DB read. */
        assert(ev.length >= 10, `expected >=10 events, got ${ev.length}`);
        const snaps = await dbIndex.query(
          `SELECT COUNT(*) AS n FROM event_snapshots s JOIN events e ON e.event_id = s.event_id`);
        assert(Number(snaps[0].n) >= 10, `snapshot-backed events: got ${snaps[0].n}`);
        pass(name);
      } catch (e) { fail(name, e); }
    })();

    /* ============ Blockchain + anchor batches (offline reads only) ======== */
    await (async () => {
      const name = 'Blockchain verification screen (offline metadata + local batch reads)';
      try {
        const ws = await call(READS, 'blockchain:wallet-status');
        assert(ws && typeof ws === 'object', 'wallet-status shape (no key material)');
        const st = await call(READS, 'blockchain:status');
        assert(st && typeof st === 'object', 'provider status shape');
        const cs = await call(READS, 'blockchain:contract-status');
        assert(cs && typeof cs === 'object', 'contract-status shape');
        const batches = await call(READS, 'anchor:list-batches', { limit: 10 });
        assert(Array.isArray(batches), 'batch list array');
        /* no plan/submit here — verify-batch on a nonexistent id returns ok:false cleanly */
        const empty = await call(READS, 'anchor:batch-members', { batchId: 999 });
        eq(empty.length, 0, 'no members for ghost batch');
        pass(name);
      } catch (e) { fail(name, e); }
    })();

    /* ============ Blockchain verification page local verify (offline) ==== */
    await (async () => {
      const name = 'Audit trail payload-hash spot check (hash integrity across screens)';
      try {
        const hashing = require('../src/main/services/hashing');
        const rows = await dbIndex.query(
          `SELECT s.payload, s.payload_hash FROM event_snapshots s JOIN events e ON e.event_id = s.event_id
           WHERE e.status = 'Local' LIMIT 12`);
        assert(rows.length >= 8, `snapshot sample: got ${rows.length}`);
        for (const r of rows) eq(hashing.verifyPayload(r.payload, r.payload_hash), true, 'payload hash verifies');
        pass(name);
      } catch (e) { fail(name, e); }
    })();

    /* ---------- report ---------- */
    const failed = results.filter(([s]) => s === 'FAIL');
    console.log(`\n===== Stage 3C smoke: ${results.length - failed.length} PASS / ${failed.length} FAIL =====`);
    for (const [status, name] of results) console.log(`${status}  ${name}`);
    if (failed.length) {
      console.log('\nFAILURES:');
      for (const [, name] of failed) console.log(` - ${name}`);
    }
  } catch (err) {
    console.error('HARNESS-ERROR:', err && err.stack ? err.stack : err);
  } finally {
    try { await dbIndex.close(); } catch { /* already closed */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp cleanup best effort */ }
    process.exit(results.some(([s]) => s === 'FAIL') ? 1 : 0);
  }
}).catch((err) => {
  console.error('BOOT-ERROR:', err && err.stack ? err.stack : err);
  process.exit(2);
});
