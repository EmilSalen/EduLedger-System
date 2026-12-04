/* EduLedger — Stage 4 workflow test suite: the first vertical workflow
   (Admin → Register Donor → Create Donation → View Donation → Approve/Reject)
   exercised against the real services inside the eduledger_test sandbox.
   Run: node scripts/test-stage4-workflows.js */

process.env.EDULEDGER_DB_NAME = 'eduledger_test';

const sandbox = require('../database/test-db');

(async () => {
  /* Stage 4 audit: schema recreation (with CREATE TRIGGER) is blocked on
     this server (binary logging ON, app user lacks SUPER). The sandbox
     already exists marker-verified with all tables — reuse it. Trigger
     invariants are unaffected: app services use plain DML the triggers
     would only guard, never rely on. */
  const sb = await sandbox.reuseExisting({ seed: true, seedWhenEmpty: false });
  const db = require('../src/main/database');
  await sandbox.assertApplicationPoolIdentity(db.getPool());
  const donors = require('../src/main/services/donors');
  const donations = require('../src/main/services/donations');
  const categories = require('../src/main/services/categories');
  const inventorySvc = require('../src/main/services/inventory');

  const results = [];
  const check = (name, cond, detail = '') => { results.push({ name, pass: !!cond, detail }); };

  // ---- W1: donor creation ------------------------------------------------
  const donor = await donors.create({
    name: 'Workflow Test Donor', donorType: 'Organization',
    contactPerson: 'Test Contact', email: 'test@workflow.example', phone: '+63 900 000 0001',
  });
  check('W1a donor created with code', /^DNR-\d{4}$/.test(donor.donor_code), donor.donor_code);
  check('W1b donor type stored', donor.donor_type === 'Organization');
  const donorList = await donors.list({ search: 'Workflow Test' });
  check('W1c donor searchable', donorList.length === 1 && donorList[0].donations_count === 0);

  // invalid donor inputs rejected with clear messages
  // (case pairs hold THUNKS so the rejection is caught inside the loop)
  const badDonorCases = [
    [() => donors.create({ name: '', donorType: 'Individual' }), /name is required/],
    [() => donors.create({ name: 'X', donorType: 'Wizard' }), /must be one of/],
    [() => donors.create({ name: 'X', donorType: 'Individual', email: 'not-an-email' }), /Email/],
  ];
  for (let i = 0; i < badDonorCases.length; i++) {
    let err = null;
    try { await badDonorCases[i][0](); } catch (e) { err = e.message; }
    check(`W1d-${i + 1} invalid donor rejected`, err && badDonorCases[i][1].test(err), err);
  }

  // ---- W2: monetary donation creation ------------------------------------
  const mon = await donations.create({
    donorId: donor.donor_id, type: 'Monetary', amount: 1500.5,
    paymentMethod: 'GCash', donationDate: '2026-11-23',
  });
  check('W2a monetary donation created, Pending', mon.status === 'Pending', mon.donation_code);
  check('W2b donation code format', /^DON-\d{4}-\d{4}$/.test(mon.donation_code), mon.donation_code);
  check('W2c amount stored', Number(mon.amount) === 1500.5, String(mon.amount));

  // ---- W3: physical donation creation with items ---------------------------
  const cats = await categories.list();
  const phys = await donations.create({
    donorId: donor.donor_id, type: 'Physical', donationDate: '2026-11-23',
    items: [
      { description: 'Test notebooks', quantity: 30, unit: 'pcs', categoryId: cats[0].category_id },
      { description: 'Test puzzles', quantity: 5, unit: 'sets' },
    ],
  });
  check('W3a physical donation created', phys.status === 'Pending', phys.donation_code);
  check('W3b two item lines', phys.items.length === 2 && Number(phys.items[0].quantity) === 30);

  // ---- W4: donation validation rejections ---------------------------------
  const badDonationCases = [
    [() => donations.create({ donorId: donor.donor_id, type: 'Monetary', amount: 0, paymentMethod: 'Cash', donationDate: '2026-11-23' }), /positive amount/],
    [() => donations.create({ donorId: donor.donor_id, type: 'Monetary', amount: 100, paymentMethod: 'Barter', donationDate: '2026-11-23' }), /Payment method must be/],
    [() => donations.create({ donorId: donor.donor_id, type: 'Monetary', amount: 100, paymentMethod: 'Cash', donationDate: '23/11/2026' }), /valid date/],
    [() => donations.create({ donorId: donor.donor_id, type: 'Physical', donationDate: '2026-11-23' }), /at least one item/],
    [() => donations.create({ donorId: donor.donor_id, type: 'Physical', donationDate: '2026-11-23', items: [{ description: 'X', quantity: 0, unit: 'pcs' }] }), /whole positive quantity/],
    [() => donations.create({ donorId: donor.donor_id, type: 'Physical', donationDate: '2026-11-23', items: [{ description: '', quantity: 1, unit: 'pcs' }] }), /description/],
    [() => donations.create({ donorId: 99999, type: 'Monetary', amount: 100, paymentMethod: 'Cash', donationDate: '2026-11-23' }), /donor no longer exists|valid donor/],
    [() => donations.create({ donorId: donor.donor_id, type: 'Monetary', amount: 100, paymentMethod: 'Cash', donationDate: '2026-11-23', items: [{ description: 'X', quantity: 1, unit: 'pcs' }] }), /cannot carry item lines/],
  ];
  for (let i = 0; i < badDonationCases.length; i++) {
    let err = null;
    try { await badDonationCases[i][0](); } catch (e) { err = e.message; }
    check(`W4-${i + 1} invalid donation rejected`, err && badDonationCases[i][1].test(err), err);
  }

  // ---- W5: view donation (get) --------------------------------------------
  const fetched = await donations.get(phys.donation_id);
  check('W5a get returns items with category', fetched.items.length === 2 && fetched.items[0].category_name === cats[0].name);
  check('W5b get returns donor name', fetched.donor_name === 'Workflow Test Donor');
  const missing = await donations.get(999999);
  check('W5c missing donation → null', missing === null);

  // ---- W6: reject path ------------------------------------------------------
  let noReasonErr = null;
  try { await donations.reject(mon.donation_id, '   ', 1); } catch (e) { noReasonErr = e.message; }
  check('W6a empty reason rejected', noReasonErr && /reason is required|requires a reason/i.test(noReasonErr), noReasonErr);
  await donations.reject(mon.donation_id, 'Test rejection — duplicate record', 1);
  const afterReject = await donations.get(mon.donation_id);
  check('W6b donation rejected with reason', afterReject.status === 'Rejected' && /duplicate record/.test(afterReject.rejection_reason));
  let reRejectErr = null;
  try { await donations.reject(mon.donation_id, 'again', 1); } catch (e) { reRejectErr = e.message; }
  check('W6c reject of non-pending rejected', reRejectErr && /not pending/.test(reRejectErr), reRejectErr);

  // ---- W7: approve path (physical → stock intake) ---------------------------
  const invBefore = (await inventorySvc.list()).length;
  await donations.approve(phys.donation_id, 1);
  const afterApprove = await donations.get(phys.donation_id);
  check('W7a physical donation approved', afterApprove.status === 'Approved');
  const invAfter = await inventorySvc.list();
  const newRows = invAfter.slice(0, 2);
  check('W7b one inventory row per item line', invAfter.length === invBefore + 2, `${invBefore}→${invAfter.length}`);
  check('W7c intake rows carry right names+quantities',
    newRows.some((i) => i.item_name === 'Test notebooks' && Number(i.quantity_on_hand) === 30) &&
    newRows.some((i) => i.item_name === 'Test puzzles' && Number(i.quantity_on_hand) === 5));
  const movs = await inventorySvc.movements(newRows[0].inventory_id, 5);
  check('W7d Intake movement recorded', movs.some((m) => m.movement_type === 'Intake'));

  let reApproveErr = null;
  try { await donations.approve(phys.donation_id, 1); } catch (e) { reApproveErr = e.message; }
  check('W7e double-approve rejected', reApproveErr && /already/.test(reApproveErr), reApproveErr);
  let approveMissingErr = null;
  try { await donations.approve(999999, 1); } catch (e) { approveMissingErr = e.message; }
  check('W7f approve missing donation rejected', approveMissingErr && /not found/i.test(approveMissingErr), approveMissingErr);

  // ---- W8: monetary approve path (no inventory change) ----------------------
  const mon2 = await donations.create({
    donorId: donor.donor_id, type: 'Monetary', amount: 2000,
    paymentMethod: 'Bank transfer', donationDate: '2026-11-23',
  });
  const invPre2 = (await inventorySvc.list()).length;
  await donations.approve(mon2.donation_id, 1);
  const invPost2 = (await inventorySvc.list()).length;
  check('W8a monetary approval adds no stock', invPost2 === invPre2, `${invPre2}→${invPost2}`);
  const mon2After = await donations.get(mon2.donation_id);
  check('W8b monetary approved with reviewer', mon2After.status === 'Approved' && Number(mon2After.reviewed_by) === 1);

  let failed = 0;
  for (const r of results) {
    console.log((r.pass ? 'PASS' : 'FAIL') + '  ' + r.name + (r.detail ? '  [' + r.detail + ']' : ''));
    if (!r.pass) failed++;
  }
  console.log(`\nFinal identity check: SELECT DATABASE() = ${JSON.stringify(await db.query('SELECT DATABASE() AS db').then(r => r[0].db))} (expected 'eduledger_test')`);
  console.log(failed === 0 ? 'ALL STAGE-4 WORKFLOW TESTS PASSED' : failed + ' TEST(S) FAILED');
  await db.close();
  await sb.close();
  await sandbox.teardown(null, { markerVerifiedThisRun: sb.state.markerVerifiedThisRun });
  process.exit(failed === 0 ? 0 : 1);
})().catch((e) => { console.error('FATAL:', e.message); process.exit(1); });
