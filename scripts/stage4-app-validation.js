/* EduLedger — Stage 4 §2: post-migration application validation.
   Disposable temp DB only (EDULEDGER_DB_PATH). Runs the REAL main-process
   stack: register() handlers + a HIDDEN sandboxed BrowserWindow with the
   REAL preload, then drives window.eduledger.* from the renderer side —
   the exact communication path the app's pages use.

   12 areas covered (all renderer payload shapes copied verbatim from the
   page source so the harness sends what the UI would send):
     1.  Startup/bootstrap (fresh-DB ping, schema version, org singleton)
     2.  Dashboard reads
     3.  Donors (list/get/create/update + envelope neutrality)
     4.  Donations (list/get/create monetary+physical/approve/reject)
     5.  Inventory (list/get/movements/create-manual/adjust, low stock)
     6.  Beneficiaries (list/get/sections/anon+real enroll/set-state/consent)
     7.  Distributions (list/get/create/complete/cancel + stock deduction)
     8.  Reports
     9.  Settings (org reads/saves, preferences rounds trip)
     10. Events/audit trail (ledger feed)
     11. Blockchain + anchor batches — OFFLINE metadata + local verify only
         (NO RPC dial-out, NO wallet ops, NO plan, NO submit)
     12. Envelope + error discipline ({ok,data|error} everywhere; unknown
         id reads return clean data; renderer mappings available)

   Zero blockchain activity: blockchain:wallet-status/status/contract-status
   and anchor:list-batches/batch-members/verify-batch are local-only reads.
   anchor:plan/submit and blockchain:connect are DELIBERATELY NOT invoked. */

process.env.EDULEDGER_DB_PATH = require('path').join(
  require('os').tmpdir(), `eduledger-stage4-${process.pid}`, 'stage4.db');

const { app, BrowserWindow } = require('electron');
const path = require('path');

app.disableHardwareAcceleration();
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('disable-gpu');

let pass = 0, failCount = 0;
function ok(cond, label) { if (cond) { pass++; console.log(`PASS  ${label}`); } else { failCount++; console.log(`FAIL  ${label}`); } }
function eq(a, b, label) { ok(a === b, `${label}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }

/* ---- verbatim renderer payload shapes (pages/*.js) ---- */
/* donors create/update: page Donor form fields */
function donorCreatePatch() {
  return { name: 'Juan Dela Cruz', donorType: 'Individual', contactPerson: 'Maria Villanueva',
           email: 'juan@example.test', phone: '+63 917 000 1111', address: '123 Mabini St, Quezon City', notes: 'Stage 4 validation' };
}
function donorUpdatePatch() {
  return { name: 'Juan Dela Cruz Jr.', donorType: 'Business', contactPerson: 'J. Cruz',
           email: 'juanjr@example.test', phone: '+63 917 000 2222', address: '456 Rizal Ave, QC' };
}

app.whenReady().then(async () => {
  const dbIndex = require('../src/main/database/index.js');
  const { register, READS, WRITES } = require('../src/main/ipc/register.js');
  const hashing = require('../src/main/services/hashing.js');

  let win = null;
  try {
    await dbIndex.ping(); /* boots fresh temp DB through the real bootstrap */

    /* Area 1 checks on the real bootstrap output */
    const uv = await dbIndex.query(`PRAGMA user_version`);
    eq(Number(uv[0].user_version), dbIndex.SCHEMA_VERSION, '1a: bootstrap produced SCHEMA_VERSION database');
    const orgRow = await dbIndex.query(`SELECT name FROM organization WHERE id = 1`);
    eq(orgRow[0].name, 'EduLedger School', '1b: organization singleton seeded');
    const integrity = await dbIndex.query(`PRAGMA integrity_check`);
    eq(integrity[0] && integrity[0].integrity_check, 'ok', '1c: integrity_check ok after bootstrap');

    register();

    win = new BrowserWindow({
      show: false, width: 1440, height: 900,
      webPreferences: {
        preload: path.join(__dirname, '..', 'src', 'main', 'preload.js'),
        contextIsolation: true, nodeIntegration: false, sandbox: true,
      },
    });
    await win.loadURL('data:text/html,<title>stage4-validation</title>');
    await win.webContents.executeJavaScript('1');

    /* The renderer-side script: drives the REAL window.eduledger bridge.
       Returns an array of [name, okFlag, detail] rows for main-process
       accounting, plus seeded ids for follow-on main-process assertions. */
    const rendererScript = `
      (async () => {
        const api = window.eduledger;
        const rows = [];
        const okRow = (n, c, d = '') => rows.push([n, !!c, String(d)]);
        const call = async (fn) => { const r = await fn(); if (!r || r.ok !== true) throw new Error(r && r.error ? r.error : 'call failed'); return r.data; };

        try {
          const sysP = Date.now();

          /* ---------- Area 1: exposed bridge shape ---------- */
          const domains = Object.keys(api).sort();
          okRow('S1 preload exposes whitelisted domains', JSON.stringify(domains) === JSON.stringify(
            ['anchor','apiVersion','backup','beneficiaries','blockchain','categories','dashboard','distributions','donations','donors','events','export','inventory','platform','reports','settings','system'].sort()),
            domains.join(','));
          okRow('S1 identifiers only (no SQL API on bridge)', !api.database && !('query' in api) && !('sql' in api), Object.keys(api).length + ' keys');

          /* ---------- Area 2: dashboard reads ---------- */
          const stats = await call(() => api.dashboard.stats());
          okRow('S2 dashboard:stats shape', stats && 'totalDonations' in stats && 'activeDonors' in stats && 'inventoryUnits' in stats && 'pendingDonations' in stats, JSON.stringify(stats));
          const mix = await call(() => api.dashboard['donation-mix']());
          okRow('S2 dashboard:donation-mix', Array.isArray(mix), JSON.stringify(mix).slice(0, 120));
          const monthly = await call(() => api.dashboard['monthly-donations']({ months: 6 }));
          okRow('S2 dashboard:monthly-donations runs (fresh DB → contract: only months WITH rows; empty is valid)', Array.isArray(monthly), 'rows=' + monthly.length);
          const dcounts = await call(() => api.dashboard['donation-counts']());
          okRow('S2 dashboard:donation-counts', dcounts && typeof dcounts === 'object', JSON.stringify(dcounts));
          const invHealth = await call(() => api.dashboard['inventory-health']());
          okRow('S2 dashboard:inventory-health', invHealth && typeof invHealth === 'object', JSON.stringify(invHealth));
          const benStats = await call(() => api.dashboard['beneficiary-stats']());
          okRow('S2 dashboard:beneficiary-stats', benStats && typeof benStats === 'object', JSON.stringify(benStats));
          const distStats = await call(() => api.dashboard['distribution-stats']());
          okRow('S2 dashboard:distribution-stats', distStats && typeof distStats === 'object', JSON.stringify(distStats));
          const act = await call(() => api.dashboard.activity({ limit: 12 }));
          okRow('S2 dashboard:activity', Array.isArray(act), 'rows=' + act.length);

          /* ---------- Area 3: donors ---------- */
          const cats = await call(() => api.categories.list());
          okRow('S3 categories:list', Array.isArray(cats), 'n=' + cats.length);

          const dc = ${JSON.stringify(donorCreatePatch())};
          const created = await call(() => api.donors.create(dc));
          okRow('S3 donors:create returns row', created && Number(created.donor_id) > 0 && created.donor_code, JSON.stringify(created && created.donor_code));
          const donorId = Number(created.donor_id);
          okRow('S3 donor code auto-assigned DNR-0001', created.donor_code === 'DNR-0001', created.donor_code);

          const list1 = await call(() => api.donors.list({ search: '' }));
          okRow('S3 donors:list shows 1 donor', Array.isArray(list1) && list1.length === 1, 'n=' + list1.length);
          okRow('S3 donors.list carries total_given string "0.00"', list1[0].total_given === '0.00', String(list1[0].total_given));
          okRow('S3 donors.list carries donations_count=0', Number(list1[0].donations_count) === 0, String(list1[0].donations_count));

          const upd = ${JSON.stringify(donorUpdatePatch())};
          const updated = await call(() => api.donors.update({ donorId, ...upd }));
          okRow('S3 donors:update reflects new name/type', updated && updated.name === upd.name && updated.donor_type === 'Business', JSON.stringify(updated && updated.name));

          const gotD = await call(() => api.donors.get({ donorId }));
          okRow('S3 donors:get row matches update', gotD && gotD.donor_id === donorId && gotD.email === upd.email, JSON.stringify(gotD && gotD.email));

          return { rows, donorId, cats };
        } catch (e) {
          rows.push(['HARNESS-ERROR(renderer)', false, String(e && e.stack ? e.stack : e)]);
          return { rows, donorId: null, cats: [] };
        }
      })()
    `;
    const passOne = await win.webContents.executeJavaScript(rendererScript, true);
    for (const [n, c, d] of passOne.rows) { ok(c, n); if (!c) console.log(`      detail: ${d}`); }

    const donorId = passOne.donorId;
    const cats = passOne.cats || [];
    const catId = cats.length ? Number(cats[0].category_id) : null;

    /* ---------- main-process: users seed for actor + later sections ---------- */
    await dbIndex.query(`INSERT INTO users (username, password_hash, full_name, role) VALUES ('admin', 'x', 'Admin', 'admin')`);

    /* =========== Renderer pass 2: workload-heavy (donations, inventory, bens, distro, events, reports, settings, blockchain reads) ========= */
    const rendererScript2 = `
      (async () => {
        const api = window.eduledger;
        const rows = [];
        const okRow = (n, c, d = '') => rows.push([n, !!c, String(d)]);
        const call = async (fn) => { const r = await fn(); if (!r || r.ok !== true) throw new Error(r && r.error ? r.error : 'call failed'); return r.data; };
        const donorId = ${JSON.stringify(donorId)};
        const catId = ${JSON.stringify(catId)};

        try {
          /* ---------- Area 4: donations (renderer payload shapes) ---------- */
          const d1 = await call(() => api.donations.create({
            donorId, type: 'Monetary', amount: 1234.56, paymentMethod: 'GCash', donationDate: '2026-11-27',
          }));
          okRow('S4 donations:create monetary → Pending', d1 && d1.status === 'Pending' && d1.donation_code, JSON.stringify(d1 && d1.donation_code));
          const donationMon = Number(d1.donation_id);

          const d2 = await call(() => api.donations.create({
            donorId, type: 'Physical', donationDate: '2026-11-27',
            items: [{ description: 'Story books grade 2', quantity: 15, unit: 'pcs', categoryId: catId }],
          }));
          okRow('S4 donations:create physical w/ items', d2 && d2.status === 'Pending' && Number(d2.donation_id) > 0, JSON.stringify(d2 && d2.donation_code));
          const donationPhy = Number(d2.donation_id);

          let dl = await call(() => api.donations.list({ search: '' }));
          okRow('S4 donations:list 2 rows', Array.isArray(dl) && dl.length === 2, 'n=' + dl.length);
          const monRow = dl.find((r) => Number(r.donation_id) === donationMon);
          okRow('S4 monetary amount persisted exactly (1234.56)', monRow && monRow.donation_type === 'Monetary' && Number(monRow.amount) === 1234.56, JSON.stringify(monRow && monRow.amount));
          dl = await call(() => api.donations.list({ search: '', type: 'Physical', status: 'Pending' }));
          okRow('S4 donations filter type+status', dl.length === 1 && Number(dl[0].donation_id) === donationPhy, 'n=' + dl.length);

          /* ---------- S4-search: donations:list search predicate ----------
             Fixture at this point: ONE donor ("Juan Dela Cruz Jr.", updated
             in pass 1) owning TWO Pending donations — monetary DON-2026-0001
             and physical DON-2026-0002 ("Story books grade 2", approved later
             in this same script; the preset status filter sees Pending).
             Expected row counts below are derived from that fixture, not
             assumed — both donations share the same donor name, so a
             donor-name match legitimately returns 2 rows. */
          const codeMon = (await call(() => api.donations.get({ donationId: donationMon }))).donation_code;
          const codePhy = (await call(() => api.donations.get({ donationId: donationPhy }))).donation_code;

          let sl = await call(() => api.donations.list({ search: 'Dela Cruz' }));
          okRow('S4-search-1 search matches joined donor name (both donations share the donor)',
            Array.isArray(sl) && sl.length === 2 && sl.every((r) => /Dela Cruz/.test(String(r.donor_name || ''))),
            'n=' + sl.length + ' donor=' + (sl[0] && sl[0].donor_name));

          sl = await call(() => api.donations.list({ search: codeMon }));
          okRow('S4-search-2 search matches donation_code exactly (1 row)',
            sl.length === 1 && Number(sl[0].donation_id) === donationMon,
            'code=' + codeMon + ' n=' + sl.length);

          sl = await call(() => api.donations.list({ search: 'Story books' }));
          okRow('S4-search-3 item descriptions are NOT a search target (0 rows)',
            sl.length === 0, 'n=' + sl.length);

          sl = await call(() => api.donations.list({ search: 'DON' }));
          okRow('S4-search-4 search matches donation_code prefix (DON → 2 rows)',
            sl.length === 2, 'n=' + sl.length);

          sl = await call(() => api.donations.list({ search: '' }));
          okRow('S4-search-5 empty search still returns all 2 rows (no regression)',
            Array.isArray(sl) && sl.length === 2, 'n=' + sl.length);

          sl = await call(() => api.donations.list({ search: 'Dela Cruz', type: 'Physical', status: 'Pending' }));
          okRow('S4-search-6 search composes with type + status filters (1 physical row)',
            sl.length === 1 && Number(sl[0].donation_id) === donationPhy,
            'n=' + sl.length + ' id=' + (sl[0] && sl[0].donation_id) + ' expected=' + donationPhy);

          sl = await call(() => api.donations.list({ search: 'NOMATCHXYZ' }));
          okRow('S4-search-7 non-matching search returns 0 rows (was: all rows — the defect)',
            sl.length === 0, 'n=' + sl.length);

          const gd = await call(() => api.donations.get({ donationId: donationPhy }));
          okRow('S4 donations:get items attached', gd && Array.isArray(gd.items) && gd.items.length === 1 && gd.items[0].description === 'Story books grade 2', JSON.stringify(gd && gd.items));

          /* approve/reject services return true — status verified via get() */
          const ap = await call(() => api.donations.approve({ donationId: donationMon }));
          okRow('S4 donations:approve returns true', ap === true, JSON.stringify(ap));
          const rj = await call(() => api.donations.reject({ donationId: donationPhy, reason: 'Duplicate record (validation run)' }));
          okRow('S4 donations:reject returns true', rj === true, JSON.stringify(rj));

          const gdAfter = await call(() => api.donations.get({ donationId: donationMon }));
          okRow('S4 approved donation reviewed_by/At stamped', gdAfter && gdAfter.status === 'Approved' && gdAfter.reviewed_at, JSON.stringify({ s: gdAfter && gdAfter.status, at: gdAfter && gdAfter.reviewed_at }));
          const grjAfter = await call(() => api.donations.get({ donationId: donationPhy }));
          okRow('S4 rejected donation carries reason', grjAfter && grjAfter.status === 'Rejected' && /Duplicate record/.test(String(grjAfter.rejection_reason || '')), JSON.stringify(grjAfter && grjAfter.rejection_reason));

          /* donor total now reflects the approved monetary only, and the
             monthly chart gains a real month row */
          const dlFinal = await call(() => api.donors.list({ search: '' }));
          const t = dlFinal.find((r) => Number(r.donor_id) === donorId);
          okRow('S4 donor total_given = approved 1234.56', t && t.total_given === '1234.56', String(t && t.total_given));
          const monthly2 = await call(() => api.dashboard['monthly-donations']({ months: 6 }));
          okRow('S4 monthly-donations now carries 2026-11 row = 1234.56', monthly2.length === 1 && monthly2[0].ym === '2026-11' && monthly2[0].amount === '1234.56', JSON.stringify(monthly2));

          /* ---------- Area 5: inventory ---------- */
          const item = await call(() => api.inventory['create-manual']({
            itemName: 'Bond paper A4', categoryId: catId, quantity: 120, unit: 'reams', itemCondition: 'New', lowStockThreshold: 15,
          }));
          okRow('S5 inventory:create-manual row', item && Number(item.inventory_id) > 0, JSON.stringify(item && item.sku));
          const invId = Number(item.inventory_id);
          const il = await call(() => api.inventory.list({ search: 'Bond' }));
          okRow('S5 inventory:list search hit, qty 120', il.length === 1 && Number(il[0].quantity_on_hand) === 120, JSON.stringify(il.length + ':' + (il[0] && il[0].quantity_on_hand)));
          const ig = await call(() => api.inventory.get({ inventoryId: invId }));
          okRow('S5 inventory:get row', ig && Number(ig.inventory_id) === invId, JSON.stringify(ig && ig.sku));
          await call(() => api.inventory.adjust({ inventoryId: invId, newQuantity: 137, reason: 'November recount' }));
          const ig2 = await call(() => api.inventory.get({ inventoryId: invId }));
          okRow('S5 inventory:adjust 120→137', ig2 && Number(ig2.quantity_on_hand) === 137, JSON.stringify(ig2 && ig2.quantity_on_hand));
          const movs = await call(() => api.inventory.movements({ inventoryId: invId }));
          okRow('S5 movements: opening + adjustment', Array.isArray(movs) && movs.length === 2 && movs.some((m) => /recount/i.test(String(m.reason))), JSON.stringify(movs && movs.map((m) => m.movement_type)));

          /* ---------- Area 6: beneficiaries ---------- */
          const secs = await call(() => api.beneficiaries.sections());
          okRow('S6 beneficiaries:sections list', Array.isArray(secs), 'n=' + secs.length);

          const anonName = 'Sample Child 90' + String(Date.now() % 100);
          const anon = await call(() => api.beneficiaries.enroll({
            childName: anonName, birthdate: '2022-01-15', section: 'Kinder - Rose', isAnonymized: true,
          }));
          okRow('S6 anonymized enroll with placeholder name', anon && anon.child_name === anonName && Number(anon.is_anonymized) === 1, JSON.stringify(anon && anon.beneficiary_code));
          const benAnonId = Number(anon.beneficiary_id);

          /* Real child with single-user consent: the staff name is stored
             as free text (no users-table lookup). */
          const real = await call(() => api.beneficiaries.enroll({
            childName: 'Liza Santos', guardianName: 'Corazon Santos', birthdate: '2021-06-12',
            section: 'Kinder - Sunflower', isAnonymized: false, consentGiven: 1, consentDate: '2026-11-27', consentRecordedBy: 'Admin',
          }));
          okRow('S6 real-child enroll with UI consent path', real && real.child_name === 'Liza Santos'
            && real.consent_recorded_by === 'Admin', JSON.stringify(real && [real.child_name, real.consent_recorded_by]));
          const benRealId = Number(real.beneficiary_id);

          const bl = await call(() => api.beneficiaries.list({ search: '' }));
          okRow('S6 beneficiaries:list 2 rows', bl.length === 2, JSON.stringify(bl && bl.map((b) => b.child_name)));
          const blFiltered = await call(() => api.beneficiaries.list({ search: 'Santos', section: 'Kinder - Sunflower' }));
          okRow('S6 list search+section filter', blFiltered.length === 1 && blFiltered[0].child_name === 'Liza Santos', JSON.stringify(blFiltered.length));
          const bg = await call(() => api.beneficiaries.get({ beneficiaryId: benRealId }));
          okRow('S6 beneficiaries:get has guardian + consent', bg && bg.guardian_name === 'Corazon Santos' && bg.consent_given === 1, JSON.stringify(bg && [bg.guardian_name, bg.consent_given]));

          /* set-state returns the updated row */
          const st = await call(() => api.beneficiaries['set-state']({ beneficiaryId: benAnonId, status: 'Inactive' }));
          okRow('S6 set-state → Inactive row back', st && st.status === 'Inactive', JSON.stringify(st && st.status));

          /* consent recorded on the ANONYMIZED record — lifts anonymization */
          const cons = await call(() => api.beneficiaries['record-consent']({
            beneficiaryId: benAnonId, consentDate: '2026-11-27', recordedBy: 'Admin',
            realName: 'Miguel Reyes', guardianName: 'Ana Reyes', birthdate: '2022-03-04',
          }));
          okRow('S6 record-consent returns lifted row', cons && Number(cons.is_anonymized) === 0 && cons.consent_given === 1 && cons.child_name === 'Miguel Reyes' && cons.consent_recorded_by === 'Admin', JSON.stringify(cons && [cons.child_name, cons.consent_recorded_by]));

          /* ---------- Area 7: distributions ---------- */
          const dist = await call(() => api.distributions.create({
            title: 'Stage 4 supply drop', distributionDate: '2026-11-28',
            items: [{ inventoryId: invId, quantity: 10 }],
            beneficiaryIds: [benRealId], notes: 'validation run',
          }));
          okRow('S7 distributions:create → Planned', dist && dist.status === 'Planned' && dist.distribution_code, JSON.stringify(dist && dist.distribution_code));
          const distId = Number(dist.distribution_id);

          const dlAll = await call(() => api.distributions.list({ status: '' }));
          okRow('S7 distributions:list 1 planned', dlAll.length === 1, 'n=' + dlAll.length);

          const comp = await call(() => api.distributions.complete({ distributionId: distId }));
          okRow('S7 complete → Completed', comp !== undefined, '');

          const dg = await call(() => api.distributions.get({ distributionId: distId }));
          okRow('S7 get shows status + beneficiary receipt', dg && dg.status === 'Completed' && Array.isArray(dg.beneficiaries) && dg.beneficiaries.length === 1, JSON.stringify(dg && dg.status));
          const igAfter = await call(() => api.inventory.get({ inventoryId: invId }));
          okRow('S7 stock deducted 137 → 127', Number(igAfter.quantity_on_hand) === 127, JSON.stringify(igAfter.quantity_on_hand));

          const dCancel = await call(() => api.distributions.create({
            title: 'Cancelled probe', distributionDate: '2026-11-30',
            items: [{ inventoryId: invId, quantity: 2 }],
            beneficiaryIds: [benRealId],
          }));
          await call(() => api.distributions.cancel({ distributionId: Number(dCancel.distribution_id) }));
          const dlc = await call(() => api.distributions.list({ status: 'Cancelled' }));
          okRow('S7 cancel → one Cancelled row', dlc.length === 1 && Number(dlc[0].distribution_id) === Number(dCancel.distribution_id), 'n=' + dlc.length);
          /* cancelled run must NOT deduct stock */
          const igAfterCancel = await call(() => api.inventory.get({ inventoryId: invId }));
          okRow('S7 cancelled run did not deduct stock (still 127)', Number(igAfterCancel.quantity_on_hand) === 127, JSON.stringify(igAfterCancel.quantity_on_hand));

          /* ---------- Area 8: reports ---------- */
          const rep = await call(() => api.reports.list({ limit: 50 }));
          okRow('S8 reports:list array', Array.isArray(rep), JSON.stringify(rep));

          /* ---------- Area 9: settings ---------- */
          const org = await call(() => api.settings['get-organization']());
          okRow('S9 get-organization singleton', org && typeof org === 'object' && typeof org.name === 'string', JSON.stringify(org && org.name));
          await call(() => api.settings['save-organization']({ name: 'St. Helena Preschool', address: 'Barangay Hall, Rizal', contactNumber: '+63 900 555 0101' }));
          const org2 = await call(() => api.settings['get-organization']());
          okRow('S9 save+read organization roundtrip', org2 && org2.name === 'St. Helena Preschool', JSON.stringify(org2 && org2.name));
          await call(() => api.settings['save-preferences']({ pairs: { 'ui.compactTables': '1', 'ui.showSampleBanners': '0' } }));
          const prefs = await call(() => api.settings['get-preferences']({ keys: [] }));
          const keyEm = (prefs || []).some((r) => r.pref_key === 'ui.compactTables' && r.pref_value === '1');
          okRow('S9 preferences persist + read back', keyEm, JSON.stringify(prefs && prefs.filter((p) => p.pref_key && p.pref_key.startsWith('ui.'))));

          /* ---------- Area 10: events/audit ---------- */
          const ev = await call(() => api.events.list({ limit: 50 }));
          okRow('S10 events:list >= 10 events over workload', Array.isArray(ev) && ev.length >= 10, 'n=' + (ev && ev.length));
          const types = new Set((ev || []).map((e) => e.event_type));
          okRow('S10 event types include donation + beneficiary + distribution', ['donation.approved','donation.rejected'].every((t) => types.has(t)) && [...types].some((t) => String(t).startsWith('distribution.')) && [...types].some((t) => String(t).startsWith('donor.') || String(t).startsWith('beneficiary.')), [...types].join('|'));

          /* ---------- Area 11: blockchain + anchor (READS ONLY, offline) ---------- */
          const ws = await call(() => api.blockchain['wallet-status']());
          okRow('S11 blockchain:wallet-status shape (no key material)', ws && typeof ws === 'object' && !('privateKey' in (ws || {})) && !('private_key' in (ws || {})), JSON.stringify(ws && Object.keys(ws)));
          const cst = await call(() => api.blockchain.status());
          okRow('S11 blockchain:status provider shape', cst && typeof cst.connected === 'boolean', JSON.stringify(cst && [cst.connected, cst.blockedReason]));
          const ccs = await call(() => api.blockchain['contract-status']());
          okRow('S11 blockchain:contract-status shape', ccs && typeof ccs === 'object' && 'deployed' in ccs, JSON.stringify(ccs && [ccs.deployed, !!ccs.error]));
          const lb = await call(() => api.anchor['list-batches']({}));
          okRow('S11 anchor:list-batches array', Array.isArray(lb), 'n=' + lb.length);
          const bm = await call(() => api.anchor['batch-members']({ batchId: 999999 }));
          okRow('S11 batch-members of ghost id → empty', Array.isArray(bm) && bm.length === 0, 'n=' + bm.length);

          return { rows };
        } catch (e) {
          rows.push(['HARNESS-ERROR(renderer2)', false, String(e && e.stack ? e.stack : e)]);
          return { rows };
        }
      })()
    `;
    const passTwo = await win.webContents.executeJavaScript(rendererScript2, true);
    for (const [n, c, d] of passTwo.rows) { ok(c, n); if (!c) console.log(`      detail: ${d}`); }

    /* ============ Area 12: envelope + error discipline (main process, direct handler calls) ========= */
    console.log('\n[A12] Envelope + error discipline');
    /* The envelope wrapper lives INSIDE ipcMain.handle, not in the maps —
       reproduce that contract verbatim around direct calls. */
    const envCall = async (map, channel, args) => {
      try {
        return { ok: true, data: await map[channel](args || {}) };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    };
    {
      const r1 = await envCall(READS, 'system:ping');
      ok(r1 && r1.ok === true && r1.data === true, '12a: system:ping envelope { ok:true, data:true }');

      const r2 = await envCall(WRITES, 'donors:create', { name: '', donorType: 'Individual' });
      ok(r2 && r2.ok === false && typeof r2.error === 'string' && r2.error.length > 0, `12b: invalid donors:create → clean { ok:false, error } (${r2 && r2.error})`);

      const r3 = await envCall(READS, 'donations:get', { donationId: 4815162 });
      ok(r3 && r3.ok === true && (r3.data === null || r3.data === undefined), '12c: ghost id read → ok with empty data (no throw)');

      const r4 = await envCall(WRITES, 'donations:create', { donorId: donorId, type: 'Monetary', amount: -5, paymentMethod: 'Cash', donationDate: '2026-11-27' });
      ok(r4 && r4.ok === false, `12d: negative amount rejected → { ok:false } (${r4 && r4.error})`);

      const r5 = await envCall(READS, 'anchor:verify-batch', { batchId: 424242 });
      ok(r5 && r5.ok === false, `12e: verify on ghost batch → clean failure (${r5 && r5.error})`);
    }

    /* ---------- payload-hash spot check across everything created above (integrity of the audit feed) ---------- */
    console.log('\n[A13] Hash integrity spot check (audit feed only)');
    {
      const snaps = await dbIndex.query(
        `SELECT s.payload, s.payload_hash FROM event_snapshots s JOIN events e ON e.event_id = s.event_id
         WHERE e.status = 'Local' LIMIT 15`);
      ok(snaps.length >= 8, `13a: local snapshot sample size ${snaps.length}`);
      let allOk = true;
      for (const r of snaps) if (!hashing.verifyPayload(r.payload, r.payload_hash)) allOk = false;
      ok(allOk, '13b: every sampled snapshot hash verifies through hashing.verifyPayload');
    }

    console.log(`\n===== Stage 4 app validation: ${pass} PASS / ${failCount} FAIL =====`);
  } catch (e) {
    failCount++;
    console.log(`HARNESS-ERROR: ${e && e.stack ? e.stack : e}`);
  } finally {
    try { if (win) win.destroy(); } catch { /* noop */ }
    try { await dbIndex.close(); } catch { /* already closed */ }
    try { require('fs').rmSync(path.dirname(process.env.EDULEDGER_DB_PATH), { recursive: true, force: true }); } catch { /* best effort */ }
    process.exit(failCount ? 1 : 0);
  }
});
