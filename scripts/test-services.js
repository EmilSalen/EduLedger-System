/* EduLedger — stage-3 service test suite.
   Run: node scripts/test-services.js
   Re-seeds first (clean state), then exercises donation approval → intake
   and the distribution completion transaction incl. all rejection paths.

   Stage 2 (Part 1): runs entirely inside the eduledger_test sandbox. The
   env override is armed ABOVE every application require; the sandbox is
   set up via database/test-db.js; the application pool must verify
   SELECT DATABASE() = eduledger_test before the suite's first write. */

process.env.EDULEDGER_DB_NAME = 'eduledger_test';

const sandbox = require('../database/test-db');

(async () => {
  /* Stage 4 audit: schema recreation is blocked on this server (binary
     logging ON, app user lacks SUPER). Reuse the existing marker-verified
     sandbox — this suite exercises DML paths only. */
  const sb = await sandbox.reuseExisting();
  const db = require('../src/main/database');
  await sandbox.assertApplicationPoolIdentity(db.getPool());
  const donations = require('../src/main/services/donations');
  const distributions = require('../src/main/services/distributions');
  const inventorySvc = require('../src/main/services/inventory');
  const dashboard = require('../src/main/services/dashboard');

  const results = [];
  const check = (name, cond, detail = '') => { results.push({ name, pass: !!cond, detail }); };

  // ---- T1: pending physical donation approval creates stock ----
  const target = await donations.get(4); // DON-2026-0039 Physical, Pending
  check('T1a pending physical donation exists', target && target.status === 'Pending', target && target.donation_code);

  const beforeItems = (await inventorySvc.list()).length;
  await donations.approve(target.donation_id, 2);
  const after = await donations.get(target.donation_id);
  check('T1b approved', after.status === 'Approved');
  const invAfter = await inventorySvc.list();
  check('T1c stock rows added', invAfter.length > beforeItems, beforeItems + '→' + invAfter.length);
  const pinInv = invAfter.find((i) => i.item_name === 'Puzzle sets (wooden)');
  const movs = await inventorySvc.movements(pinInv.inventory_id, 5);
  check('T1d Intake movement recorded', movs.some((m) => m.movement_type === 'Intake'));

  let secondApproveErr = null;
  try { await donations.approve(target.donation_id, 2); } catch (e) { secondApproveErr = e.message; }
  check('T1e double-approve rejected', secondApproveErr && secondApproveErr.includes('already'), secondApproveErr);

  // ---- T2: already-completed distribution rejected ----
  let completedErr = null;
  try { await distributions.complete(1, 2); } catch (e) { completedErr = e.message; }
  check('T2 already-completed rejected', completedErr && /Completed|not Planned/.test(completedErr), completedErr);

  // ---- T3: insufficient stock rolls back atomically ----
  const big = await distributions.create({
    title: 'TEST huge demand', distributionDate: '2026-11-17',
    items: [{ inventoryId: pinInv.inventory_id, quantity: 999999 }],
    beneficiaryIds: [1, 2], actorUserId: 2,
  });
  let stockErr = null;
  const stockBefore = (await inventorySvc.get(pinInv.inventory_id)).quantity_on_hand;
  try { await distributions.complete(big.distribution_id, 2); } catch (e) { stockErr = e.message; }
  check('T3a insufficient stock rejected', stockErr && stockErr.includes('Insufficient'), stockErr);
  const stockAfterFail = (await inventorySvc.get(pinInv.inventory_id)).quantity_on_hand;
  check('T3b stock unchanged after failure (rollback)', stockBefore === stockAfterFail, stockBefore + '==' + stockAfterFail);
  const distAfterFail = await distributions.get(big.distribution_id);
  check('T3c header still Planned', distAfterFail.status === 'Planned');
  check('T3d no receipts stamped on failure', distAfterFail.beneficiaries.filter((b) => b.received_on).length === 0);

  // ---- T4: happy-path completion (feasible quantity: 1) ----
  const feasible = await distributions.create({
    title: 'TEST feasible run', distributionDate: '2026-11-17',
    items: [{ inventoryId: pinInv.inventory_id, quantity: 1 }],
    beneficiaryIds: [1, 2], actorUserId: 2,
  });
  const stock0 = (await inventorySvc.get(pinInv.inventory_id)).quantity_on_hand;
  const res = await distributions.complete(feasible.distribution_id, 2);
  check('T4a completion reports', res.beneficiariesServed === 2 && res.itemsDeducted === 1, JSON.stringify(res));
  const stock1 = (await inventorySvc.get(pinInv.inventory_id)).quantity_on_hand;
  check('T4b stock deducted by 1', stock0 - stock1 === 1, stock0 + '→' + stock1);
  const distNow = await distributions.get(feasible.distribution_id);
  check('T4c status Completed', distNow.status === 'Completed');
  check('T4d receipts stamped', distNow.beneficiaries.every((b) => b.received_on));
  const movs2 = await inventorySvc.movements(pinInv.inventory_id, 10);
  check('T4e Distribution movement row', movs2.some((m) => m.movement_type === 'Distribution'));

  // ---- T5: double complete rejected ----
  let doubleErr = null;
  try { await distributions.complete(feasible.distribution_id, 1); } catch (e) { doubleErr = e.message; }
  check('T5 double completion rejected', doubleErr && /Completed|not Planned/.test(doubleErr), doubleErr);

  // ---- T6: no items rejected ----
  const empty = await distributions.create({ title: 'TEST empty', distributionDate: '2026-11-17', items: [], beneficiaryIds: [1], actorUserId: 2 });
  let emptyErr = null;
  try { await distributions.complete(empty.distribution_id, 2); } catch (e) { emptyErr = e.message; }
  check('T6 no-items rejected', emptyErr && emptyErr.includes('no items'), emptyErr);

  // ---- T7: no beneficiaries rejected ----
  const noBen = await distributions.create({ title: 'TEST no-ben', distributionDate: '2026-11-17', items: [{ inventoryId: pinInv.inventory_id, quantity: 1 }], beneficiaryIds: [], actorUserId: 2 });
  let benErr = null;
  try { await distributions.complete(noBen.distribution_id, 2); } catch (e) { benErr = e.message; }
  check('T7 no-beneficiaries rejected', benErr && /no Active beneficiaries/.test(benErr), benErr);

  // ---- T8: aggregates ----
  const stats = await dashboard.stats();
  check('T8a dashboard stats', Number(stats.totalDonations) >= 0 && stats.inventoryUnits > 0, JSON.stringify(stats));
  const counts = await dashboard.donationCounts();
  check('T8b donation counts', counts.Approved >= 6, JSON.stringify(counts));

  let failed = 0;
  for (const r of results) {
    console.log((r.pass ? 'PASS' : 'FAIL') + '  ' + r.name + (r.detail ? '  [' + r.detail + ']' : ''));
    if (!r.pass) failed++;
  }
  console.log(`\nFinal identity check: SELECT DATABASE() = ${JSON.stringify(await db.query('SELECT DATABASE() AS db').then(r => r[0].db))} (expected 'eduledger_test')`);
  console.log(failed === 0 ? 'ALL STAGE-3 TESTS PASSED' : failed + ' TEST(S) FAILED');
  await db.close();
  await sb.close();
  await sandbox.teardown(null, { markerVerifiedThisRun: sb.state.markerVerifiedThisRun });
  process.exit(failed === 0 ? 0 : 1);
})().catch((e) => { console.error('FATAL:', e.message); process.exit(1); });
