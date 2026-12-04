/* EduLedger — Stage 4 §3: visible-window UI validation.
   DISPOSABLE temp DB (EDULEDGER_DB_PATH). Boots the REAL main stack +
   renderer, seeds a small amount of demo data through the REAL IPC bridge,
   then walks all 9 hash routes with a VISIBLE window and captures PNGs.

   Zero blockchain activity: blockchain/anchor routes are screenshot with
   their OFFLINE default UI only (no connect, no plan, no submit). */

process.env.EDULEDGER_DB_PATH = require('path').join(
  require('os').tmpdir(), `eduledger-stage4-ui-${process.pid}`, 'stage4-ui.db');

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const { register } = require('./../src/main/ipc/register');
const database = require('./../src/main/database');

let pass = 0, failCount = 0;
function ok(cond, label) { if (cond) { pass++; console.log(`PASS  ${label}`); } else { failCount++; console.log(`FAIL  ${label}`); } }

const PAGES = [
  'dashboard', 'donors', 'donations', 'inventory', 'beneficiaries',
  'distributions', 'blockchain', 'reports', 'settings',
];

async function capture() {
  await database.ping(); /* fresh disposable DB through real bootstrap */
  /* fresh DB has no users/categories — seed both FK targets directly.
     Two distinct staff names: one valid for consent recording, one later
     used to verify the unknown-name error surfaces from the UI form. */
  await database.query(
    `INSERT INTO users (username, password_hash, full_name, role)
     VALUES ('admin', 'x', 'Maria Admin', 'admin'),
            ('ana',   'x', 'Ana Reyes',    'staff')`);
  await database.query(
    `INSERT INTO categories (name) VALUES ('School Supplies')`);
  register();

  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'src', 'main', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const indexPath = path.join(__dirname, '..', 'src', 'renderer', 'index.html');
  await win.loadFile(indexPath);
  await win.webContents.executeJavaScript('1'); // settle

  /* seed demo data through the REAL bridge so pages have content */
  const seed = await win.webContents.executeJavaScript(`
    (async () => {
      const api = window.eduledger;
      const call = async (fn) => { const r = await fn(); if (!r || r.ok !== true) throw new Error(r && r.error ? r.error : 'call failed'); return r.data; };
      const out = {};
      try {
        out.donor = await call(() => api.donors.create({
          name: 'Maria Santos Foundation', donorType: 'Business',
          contactPerson: 'Maria Santos', email: 'maria@foundation.test',
          phone: '+63 917 210 4455', address: '12 Acacia Ave, Makati', notes: '' }));
        out.cat = (await call(() => api.categories.list()))[0];
        out.mon = await call(() => api.donations.create({
          donorId: Number(out.donor.donor_id), type: 'Monetary', amount: 8500,
          paymentMethod: 'Bank transfer', donationDate: '2026-11-27' }));
        out.phy = await call(() => api.donations.create({
          donorId: Number(out.donor.donor_id), type: 'Physical', donationDate: '2026-11-27',
          items: [{ description: 'Crayons box of 24', quantity: 40, unit: 'boxes', categoryId: out.cat.category_id }] }));
        await call(() => api.donations.approve({ donationId: Number(out.mon.donation_id) }));
        await call(() => api.donations.approve({ donationId: Number(out.phy.donation_id) }));
        out.item = await call(() => api.inventory['create-manual']({
          itemName: 'Bond paper A4', categoryId: out.cat.category_id, quantity: 60,
          unit: 'reams', itemCondition: 'New', lowStockThreshold: 10 }));
        out.item2 = await call(() => api.inventory['create-manual']({
          itemName: 'Pencils HB', categoryId: out.cat.category_id, quantity: 8,
          unit: 'dozens', itemCondition: 'New', lowStockThreshold: 12 }));
        out.ben = await call(() => api.beneficiaries.enroll({
          childName: 'Liza Santos', guardianName: 'Corazon Santos', birthdate: '2021-06-12',
          section: 'Kinder - Rose', isAnonymized: false, consentGiven: 1, consentDate: '2026-11-27', consentRecordedBy: 'Maria Admin' }));
        out.dist = await call(() => api.distributions.create({
          title: 'November supply drop', distributionDate: '2026-11-28',
          items: [{ inventoryId: Number(out.item.inventory_id), quantity: 12 }],
          beneficiaryIds: [Number(out.ben.beneficiary_id)], notes: 'UI validation' }));
        /* real-child enroll + consent through IPC: staff name is stored
           as free text (single-user design, no account lookup) */
        out.realEnroll = await call(() => api.beneficiaries.enroll({
          childName: 'Juan Dela Cruz', guardianName: 'Rosa Dela Cruz', birthdate: '2020-09-03',
          section: 'Kinder - Sampaguita', isAnonymized: false, consentGiven: 1,
          consentDate: '2026-11-28', consentRecordedBy: 'Ana Reyes' }));
        out.anonForConsent = await call(() => api.beneficiaries.enroll({
          childName: 'Sample Child 90', isAnonymized: true }));
        out.consent = await call(() => api.beneficiaries['record-consent']({
          beneficiaryId: Number(out.anonForConsent.beneficiary_id), consentDate: '2026-11-28',
          recordedBy: 'Ana Reyes', realName: 'Nyura Lim', guardianName: 'Ben Lim', birthdate: '2021-01-15' }));
        const badName = await api.beneficiaries.enroll({
          childName: 'Err Test', isAnonymized: false, consentGiven: 1,
          consentDate: '2026-11-28', consentRecordedBy: '' });
        out.badNameError = badName && badName.ok === false ? badName.error : 'NO ERROR RETURNED';
        out.seed = 'ok';
      } catch (e) {
        out.seed = 'FAIL: ' + (e && e.message);
      }
      return out;
    })()
  `, true);
  ok(seed && seed.seed === 'ok', 'seed through real bridge for visible UI: ' + (seed && seed.seed));
  if (!seed || seed.seed !== 'ok') throw new Error('seed failed: ' + JSON.stringify(seed));

  /* consent-recorded-by: staff name stored as TEXT through the REAL IPC bridge */
  ok(seed.realEnroll && seed.realEnroll.is_anonymized === 0 && seed.realEnroll.consent_given === 1,
    'IPC real-child enroll with staff NAME succeeds (was the Stage 4 defect)',
    JSON.stringify(seed.realEnroll && [seed.realEnroll.child_name, seed.realEnroll.is_anonymized]));
  ok(seed.realEnroll && seed.realEnroll.consent_recorded_by === 'Ana Reyes',
    'IPC enroll stores the staff NAME text verbatim (no users-table lookup)',
    'stored: ' + JSON.stringify(seed.realEnroll && seed.realEnroll.consent_recorded_by));
  ok(seed.consent && seed.consent.is_anonymized === 0 && seed.consent.child_name === 'Nyura Lim'
     && seed.consent.consent_recorded_by === 'Ana Reyes',
    'IPC record-consent lifts anonymized row and stores the staff NAME text',
    JSON.stringify(seed.consent && [seed.consent.child_name, seed.consent.consent_recorded_by]));
  ok(typeof seed.badNameError === 'string' && /required|requires/i.test(seed.badNameError),
    'IPC enroll with EMPTY staff name returns clean {ok:false} validation error over the bridge',
    String(seed.badNameError));

  const dir = path.join(__dirname, '..', 'shots', 'stage4');
  fs.mkdirSync(dir, { recursive: true });

  /* make the window VISIBLE for the actual visual pass */
  win.show();

  const issues = [];
  for (const name of PAGES) {
    await win.webContents.executeJavaScript(`location.hash = '#/${name}'; undefined`);
    await new Promise((r) => setTimeout(r, 1200));
    const image = await win.webContents.capturePage();
    fs.writeFileSync(path.join(dir, `${name}.png`), image.toPNG());
    const state = await win.webContents.executeJavaScript(`
      ({ route: location.hash, hasErrorBanner: !!document.querySelector('.error, .banner.error, [class*="error"]'),
         bodyChars: document.body.innerText.length, h1: (document.querySelector('.page-title, h1, h2') || {}).textContent || '' })
    `, true);
    const rendered = state.bodyChars > 100;
    ok(rendered, `route #/${name} rendered (${state.bodyChars} chars, title: ${String(state.h1).trim().slice(0, 60)})`);
    if (!rendered) issues.push(name);
  }

  /* modal-state screenshot: donors create form open */
  await win.webContents.executeJavaScript(`location.hash = '#/donors'; undefined`);
  await new Promise((r) => setTimeout(r, 900));
  const modal1 = await win.webContents.executeJavaScript(`
    (async () => {
      const btn = document.querySelector('[data-action="add"]');
      if (btn) { btn.click(); await new Promise((r) => setTimeout(r, 600)); return !!document.querySelector('.modal-overlay .modal'); }
      return false;
    })()
  `, true);
  const img1 = await win.webContents.capturePage();
  fs.writeFileSync(path.join(dir, 'modal-donor-create.png'), img1.toPNG());
  ok(modal1, 'donors "Register donor" modal opens on button click (visually captured)');

  /* §5: actual INTERACTIVE form submit — open the enroll modal in the live
     window, select the real-child mode, fill every field, capture the
     filled form, click Enroll, then verify the row landed. */
  await win.webContents.executeJavaScript(`location.hash = '#/beneficiaries'; undefined`);
  await new Promise((r) => setTimeout(r, 900));
  const formResult = await win.webContents.executeJavaScript(`
    (async () => {
      const out = {};
      const addBtn = document.querySelector('[data-action="add"]');
      if (!addBtn) return { fatal: 'no add button' };
      addBtn.click();
      await new Promise((r) => setTimeout(r, 600));
      const overlay = document.querySelector('.modal-overlay .modal');
      if (!overlay) return { fatal: 'enroll modal did not open' };
      const realRadio = overlay.querySelector('input[name="benMode"][value="real"]');
      if (!realRadio) return { fatal: 'no real-mode radio' };
      realRadio.click();
      await new Promise((r) => setTimeout(r, 300));
      const set = (sel, val) => { const el = overlay.querySelector(sel); if (!el) throw new Error('missing ' + sel); el.value = val; el.dispatchEvent(new Event('input', { bubbles: true })); };
      set('#benRealName', 'Pedro Interactive');
      set('#benRealGuardian', 'Juana Interactive');
      set('#benRealBirth', '2020-03-15');
      set('#benRealSection', 'Kinder - Ilang-Ilang');
      set('#benConsentDate', '2026-11-28');
      set('#benRecordedBy', '  Ana Reyes  ');
      out.filled = overlay.querySelector('#benRealName').value === 'Pedro Interactive'
        && overlay.querySelector('#benRecordedBy').value === '  Ana Reyes  ';
      out.consentInputsVisible = !!(overlay.querySelector('#benConsentDate') && overlay.querySelector('#benRecordedBy'));
      const shot = {
        filled: out.filled,
        visibleFields: ['benRealName','benRealGuardian','benConsentDate','benRecordedBy'].map(
          (id) => (overlay.querySelector('#' + id) || {}).value || ''),
      };
      window.__consentShot = shot;
      /* submit the real form */
      overlay.querySelector('#benSaveBtn').click();
      await new Promise((r) => setTimeout(r, 1500));
      out.modalClosed = !document.querySelector('.modal-overlay .modal');
      out.errorText = (overlay.querySelector('#benFormError') || {}).textContent || '';
      return out;
    })()
  `, true);
  const imgForm = await win.webContents.capturePage();
  fs.writeFileSync(path.join(dir, 'modal-beneficiary-enroll-filled.png'), imgForm.toPNG());
  ok(formResult && !formResult.fatal, 'interactive enroll modal opened with real-child mode (form actually filled)',
    JSON.stringify(formResult && formResult.fatal));
  ok(formResult && formResult.filled === true && formResult.consentInputsVisible === true,
    'interactive form: real-child fields incl. consent date + staff name were actually filled',
    JSON.stringify(formResult));
  ok(formResult && formResult.modalClosed === true,
    'interactive form: clicking Enroll closed the modal (submit accepted)',
    'errorText: ' + JSON.stringify(formResult && formResult.errorText));
  /* verify the interactive submit persisted through the main process */
  const interactiveRow = await win.webContents.executeJavaScript(`
    (async () => {
      const r = await window.eduledger.beneficiaries.list({ search: 'Pedro Interactive' });
      return r && r.ok === true ? r.data : { fetchFail: r && r.error };
    })()
  `, true);
  const row = Array.isArray(interactiveRow) ? interactiveRow[0] : null;
  ok(row && row.child_name === 'Pedro Interactive' && row.consent_recorded_by === 'Ana Reyes',
    'interactive submit persisted: "Pedro Interactive" row real, consent_recorded_by = "Ana Reyes" text',
    JSON.stringify(row && [row.child_name, row.consent_recorded_by]));
  /* error-path through the form: unknown staff name must surface, modal stays open */
  const errResult = await win.webContents.executeJavaScript(`
    (async () => {
      const addBtn = document.querySelector('[data-action="add"]');
      addBtn.click();
      await new Promise((r) => setTimeout(r, 500));
      const overlay = document.querySelector('.modal-overlay .modal');
      overlay.querySelector('input[name="benMode"][value="real"]').click();
      await new Promise((r) => setTimeout(r, 200));
      const set = (sel, val) => { const el = overlay.querySelector(sel); if (!el) throw new Error('missing ' + sel); el.value = val; };
      set('#benRealName', 'Err Interactive');
      set('#benRealGuardian', 'G');
      set('#benConsentDate', '2026-11-28');
      set('#benRecordedBy', '   ');
      overlay.querySelector('#benSaveBtn').click();
      await new Promise((r) => setTimeout(r, 1200));
      return {
        stillOpen: !!document.querySelector('.modal-overlay .modal'),
        errorText: (overlay.querySelector('#benFormError') || {}).textContent || '',
        toastText: (document.querySelector('.toast, [class*="toast"]') || {}).textContent || '',
      };
    })()
  `, true);
  const imgErr = await win.webContents.capturePage();
  fs.writeFileSync(path.join(dir, 'modal-beneficiary-enroll-error.png'), imgErr.toPNG());
  const combinedError = errResult ? String(errResult.errorText + ' ' + errResult.toastText) : '';
  ok(errResult && /required|requires/i.test(combinedError),
    'interactive form with EMPTY staff name surfaces the validation error in-page',
    JSON.stringify(combinedError.trim().slice(0, 120)));
  ok(errResult && /required|requires/i.test(String(errResult.errorText)),
    'error message shown to the user asks for the consent staff name',
    JSON.stringify(errResult && errResult.errorText.slice(0, 120)));

  /* close any open modal before the next page walk */
  await win.webContents.executeJavaScript(`
    (async () => {
      const closeBtn = document.querySelector('.modal-overlay [data-close]');
      if (closeBtn) { closeBtn.click(); await new Promise((r) => setTimeout(r, 400)); }
      return !document.querySelector('.modal-overlay .modal');
    })()
  `, true);

  await win.destroy();
  ok(issues.length === 0, 'all 9 routes rendered without a blank page (issues: ' + JSON.stringify(issues) + ')');
  console.log(`\n===== Stage 4 UI validation: ${pass} PASS / ${failCount} FAIL (PNGs in shots/stage4) =====`);
}

app.whenReady()
  .then(capture)
  .then(async () => { await database.close().catch(() => {}); app.exit(failCount ? 1 : 0); })
  .catch(async (err) => {
    console.error('HARNESS-ERROR:', err && err.stack ? err.stack : err);
    await database.close().catch(() => {});
    try { fs.rmSync(path.dirname(process.env.EDULEDGER_DB_PATH), { recursive: true, force: true }); } catch { /* noop */ }
    app.exit(1);
  })
  .finally(() => {
    try { fs.rmSync(path.dirname(process.env.EDULEDGER_DB_PATH), { recursive: true, force: true }); } catch { /* noop */ }
  });
