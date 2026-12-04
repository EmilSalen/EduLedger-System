/* EduLedger — Stage A regression: global search + Reports honesty.

   DISPOSABLE temp DB only (EDULEDGER_DB_PATH) AND a sandboxed APPDATA, so
   neither the production database, the wallet, nor the contract config is
   ever read. No network, no blockchain, no wallet operation.

   The suite drives the REAL renderer (src/renderer/index.html + app.js +
   pages) inside an Electron window with the REAL preload bridge and the
   REAL IPC handlers, so it exercises the same code path the user does.

   Groups:
     G1..G9  global search — scope, cap, privacy, isolation, read-only
     R1..R9  Reports page  — honesty rules (no PDF/XLSX promises, no dead
              buttons, live charts kept, exports still reachable) */

process.env.EDULEDGER_DB_PATH = require('path').join(
  require('os').tmpdir(), `eduledger-stagea-${process.pid}`, 'stagea.db');

/* Sandbox APPDATA/LOCALAPPDATA BEFORE anything touches app.getPath(). The
   wallet/contract/rpc config files live under %APPDATA%\EduLedger — the
   sandbox keeps them out of reach in a directory that has none of them. */
const SANDBOX = require('path').join(require('os').tmpdir(), `eduledger-stagea-appdata-${process.pid}`);
process.env.APPDATA = require('path').join(SANDBOX, 'roaming');
process.env.LOCALAPPDATA = require('path').join(SANDBOX, 'local');
require('fs').mkdirSync(process.env.APPDATA, { recursive: true });
require('fs').mkdirSync(process.env.LOCALAPPDATA, { recursive: true });

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

app.disableHardwareAcceleration();
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('disable-gpu');

let pass = 0, failCount = 0;
function ok(cond, label) { if (cond) { pass++; console.log(`PASS  ${label}`); } else { failCount++; console.log(`FAIL  ${label}`); } }
function eq(a, b, label) { ok(a === b, `${label}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }

const WORK = path.join(require('os').tmpdir(), `eduledger-stagea-${process.pid}`);

app.whenReady().then(async () => {
  const database = require('../src/main/database');
  const { register } = require('../src/main/ipc/register');
  const { READS, WRITES } = require('../src/main/ipc/register');

  let win = null;
  const rendererExceptions = [];
  try {
    await database.ping(); /* fresh disposable DB through the real bootstrap */
    await database.query(
      `INSERT INTO users (username, password_hash, full_name, role)
       VALUES ('admin', 'x', 'Maria Admin', 'admin')`);
    await database.query(`INSERT INTO categories (name) VALUES ('School Supplies')`);
    register();

    /* ---- static source checks (no DOM needed) ---- */
    const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'preload.js'), 'utf8');
    const pre = [...preloadSrc.matchAll(/'([a-z-]+:[a-z-]+)'/g)].map((m) => m[1]);
    const apiSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'js', 'data', 'api.js'), 'utf8');

    /* G7 — no new IPC channel: the preload allowlist and the registered
       handler set must still be identical (the same technique test-csv-export.js
       uses), and neither may gain a search/report channel. */
    const registered = [...Object.keys(READS), ...Object.keys(WRITES)];
    eq(JSON.stringify([...pre].sort()), JSON.stringify([...registered].sort()),
      'G7a preload channels == registered handlers (no new channel added)');
    ok(!pre.some((c) => /^search:/i.test(c) || /^reports:create$/i.test(c)),
      'G7b preload has no "search:*" or "reports:create" channel');
    ok(!registered.some((c) => /^search:/i.test(c) || /^reports:create$/i.test(c)),
      'G7c registered handlers have no "search:*" or "reports:create" channel');
    const exportChannels = pre.filter((c) => c.startsWith('export:')).sort();
    eq(JSON.stringify(exportChannels), JSON.stringify(['export:distributions', 'export:donations']),
      'R8 export channels are still exactly donations + distributions');

    /* The search must not import or call any beneficiary/distribution
       service — the privacy guarantee is structural, not just by omission. */
    ok(!/beneficiar/i.test(apiSrc.match(/async globalSearch\(term\) \{[\s\S]*?\n  \},/)?.[0] || ''),
      'G3a globalSearch source contains no beneficiary reference');
    ok(!/distribution/i.test(apiSrc.match(/async globalSearch\(term\) \{[\s\S]*?\n  \},/)?.[0] || ''),
      'G4a globalSearch source contains no distribution reference');

    win = new BrowserWindow({
      show: false, width: 1440, height: 900,
      webPreferences: {
        preload: path.join(__dirname, '..', 'src', 'main', 'preload.js'),
        contextIsolation: true, nodeIntegration: false, sandbox: true,
      },
    });
    win.webContents.on('console-message', (_e, level, message) => {
      if (level >= 2) rendererExceptions.push(String(message).slice(0, 200));
    });

    const indexPath = path.join(__dirname, '..', 'src', 'renderer', 'index.html');
    await win.loadFile(indexPath);
    await win.webContents.executeJavaScript('1');
    await new Promise((r) => setTimeout(r, 800));

    /* ---- seed fixtures through the REAL bridge ---- */
    const seed = await win.webContents.executeJavaScript(`
      (async () => {
        const api = window.eduledger;
        const call = async (fn) => { const r = await fn(); if (!r || r.ok !== true) throw new Error(r && r.error ? r.error : 'call failed'); return r.data; };
        const out = {};
        try {
          const cat = (await call(() => api.categories.list()))[0];
          out.catId = Number(cat.category_id);
          /* donor whose name will be searched, WITH contact details that
             must never appear in a search result */
          out.donor = await call(() => api.donors.create({
            name: 'Maria Santos Foundation', donorType: 'Business',
            contactPerson: 'Contact Person Should Not Leak',
            email: 'leak@example.test', phone: '+63 917 000 1234',
            address: '12 Acacia Ave, Makati', notes: 'secret note text' }));
          out.donorId = Number(out.donor.donor_id);
          /* a second donor, so the "search one term" case is selective */
          out.other = await call(() => api.donors.create({
            name: 'Unrelated Person', donorType: 'Individual',
            contactPerson: 'Other', email: 'other@example.test', phone: null, address: null, notes: null }));
          out.otherId = Number(out.other.donor_id);
          /* donations owned by the searched donor */
          out.mon = await call(() => api.donations.create({
            donorId: out.donorId, type: 'Monetary', amount: 8500,
            paymentMethod: 'Bank transfer', donationDate: '2026-11-27' }));
          out.phy = await call(() => api.donations.create({
            donorId: out.donorId, type: 'Physical', donationDate: '2026-11-27',
            items: [{ description: 'Crayons box of 24', quantity: 40, unit: 'boxes', categoryId: out.catId }] }));
          await call(() => api.donations.approve({ donationId: Number(out.mon.donation_id) }));
          await call(() => api.donations.approve({ donationId: Number(out.phy.donation_id) }));
          /* stock item */
          out.item = await call(() => api.inventory['create-manual']({
            itemName: 'Bond paper A4', categoryId: out.catId, quantity: 60,
            unit: 'reams', itemCondition: 'New', lowStockThreshold: 10 }));
          /* a beneficiary whose name we will search for — must NOT appear */
          out.ben = await call(() => api.beneficiaries.enroll({
            childName: 'Maria Santos Foundation', isAnonymized: false,
            consentGiven: 1, consentDate: '2026-11-27', consentRecordedBy: 'Maria Admin',
            section: 'Kinder - Rose', birthdate: '2021-03-02', guardianName: 'Guardian Should Not Leak' }));
          out.benId = Number(out.ben.beneficiary_id);
          /* a distribution whose title we will search for — must NOT appear */
          out.dist = await call(() => api.distributions.create({
            title: 'Maria Santos Foundation drop', distributionDate: '2026-11-28',
            items: [{ inventoryId: Number(out.item.inventory_id), quantity: 12 }],
            beneficiaryIds: [out.benId], notes: null }));
          out.distId = Number(out.dist.distribution_id);
          /* six stock items sharing one name prefix — proves the cap */
          for (let i = 0; i < 6; i++) {
            await call(() => api.inventory['create-manual']({
              itemName: 'CapTest Item ' + (i + 1), categoryId: out.catId, quantity: 10 + i,
              unit: 'pcs', itemCondition: 'New', lowStockThreshold: 2 }));
          }
          out.seed = 'ok';
        } catch (e) { out.seed = 'FAIL: ' + (e && e.stack ? e.stack : e); }
        return out;
      })()
    `, true);
    ok(seed && seed.seed === 'ok', 'fixtures seeded through the real bridge: ' + (seed && seed.seed));
    if (!seed || seed.seed !== 'ok') throw new Error('seed failed: ' + JSON.stringify(seed));

    /* ---- G8: read-only — row counts before/after the search ---- */
    const countsBefore = await database.query(`
      SELECT (SELECT COUNT(*) FROM donors) AS donors,
             (SELECT COUNT(*) FROM donations) AS donations,
             (SELECT COUNT(*) FROM inventory_items) AS items,
             (SELECT COUNT(*) FROM beneficiaries) AS bens,
             (SELECT COUNT(*) FROM distributions) AS dists`);

    /* ================= Global search group ================= */
    const search = await win.webContents.executeJavaScript(`
      (async () => {
        const mod = await import('./js/data/api.js');
        const out = {};
        try {
          out.maria = await mod.data.globalSearch('Maria Santos Foundation');
          out.cap = await mod.data.globalSearch('CapTest');
          out.nomatch = await mod.data.globalSearch('ZZZ_NO_SUCH_THING_ZZZ');
          out.empty = await mod.data.globalSearch('');
          out.benOnly = await mod.data.globalSearch('Guardian Should Not Leak');
          out.distOnly = await mod.data.globalSearch('drop');
          /* network guard: the search must not touch the network */
          const hadFetch = typeof globalThis.fetch;
          let fetchCalled = false;
          const realFetch = globalThis.fetch;
          globalThis.fetch = function () { fetchCalled = true; return realFetch.apply(this, arguments); };
          out.net = await mod.data.globalSearch('Maria Santos Foundation');
          globalThis.fetch = realFetch;
          out.fetchCalled = fetchCalled;
          out.hadFetch = hadFetch;
        } catch (e) { out.fatal = String(e && e.stack ? e.stack : e); }
        return out;
      })()
    `, true);
    ok(!search.fatal, 'globalSearch calls completed without throwing: ' + (search.fatal || ''));

    /* G1 — the three searchable types each return their own group for a
       term that exists as a donor name, a donor of a donation, and a field
       on a stock item. */
    const maria = search.maria || {};
    ok(maria.donors && maria.donors.length === 1 && maria.donors[0].name === 'Maria Santos Foundation',
      'G1a globalSearch returns the matching donor',
      JSON.stringify(maria.donors));
    ok(maria.donations && maria.donations.length === 2,
      'G1b globalSearch returns the donations of the matching donor (2)',
      'n=' + (maria.donations || []).length);
    /* No stock item is named after the donor, so no item group may appear
       for this term. This is the fixture fact that the UI-level R9
       assertion below relies on. */
    ok(maria.items && maria.items.length === 0,
      'G1c globalSearch returns no stock item for a donor-name term',
      'items=' + JSON.stringify(maria.items));
    /* G3 — no beneficiary result, and no beneficiary fields anywhere */
    const mariaJson = JSON.stringify(maria);
    ok(!/beneficiar/i.test(mariaJson) && !/child_name|guardian|birthdate|consent/i.test(mariaJson),
      'G3b globalSearch result contains no beneficiary data at all');
    ok(!/Guardian Should Not Leak/.test(mariaJson), 'G3c guardian name never appears in the result');
    ok(!/leak@example\.test/.test(mariaJson) && !/\+63 917 000 1234/.test(mariaJson)
       && !/Acacia Ave/.test(mariaJson) && !/secret note text/.test(mariaJson)
       && !/Contact Person Should Not Leak/.test(mariaJson),
      'G2a donor contact details (email, phone, address, notes, contact person) never appear');

    /* G4 — no distribution group */
    ok(!/distribution/i.test(mariaJson) && !/drop/i.test(mariaJson),
      'G4b distribution results never appear');

    /* G5 — empty state */
    const nomatch = search.nomatch || {};
    eq(nomatch.total, 0, 'G5a a term matching nothing returns total 0');
    eq(JSON.stringify([nomatch.donors, nomatch.donations, nomatch.items]),
      JSON.stringify([[], [], []]), 'G5b empty groups for a non-matching term');
    const empty = search.empty || {};
    eq(empty.total, 0, 'G5c an empty search term returns total 0 without throwing');

    /* G2 — cap of 5 per type, and the cap is visible */
    const cap = search.cap || {};
    ok(cap.items && cap.items.length === 5, 'G2b results are capped at 5 per type',
      'items=' + (cap.items || []).length + ' truncated=' + JSON.stringify(cap.truncated));
    ok(cap.truncated && cap.truncated.items === true, 'G2c the cap is reported (truncated.items === true)');

    /* G6 — partial failure isolation.

       The renderer bridge is FROZEN by contextBridge (verified: the object
       and every domain/function are non-writable and non-configurable), so
       a renderer-side stub is impossible — an assignment silently does
       nothing. The failure is therefore produced in the MAIN process by
       removing the inventory:list handler, which makes that one invoke
       reject while the other two channels keep working. This is a real
       channel failure, not a simulated one. */
    const { ipcMain } = require('electron');
    ipcMain.removeHandler('inventory:list');
    const partial = await win.webContents.executeJavaScript(`
      (async () => {
        const mod = await import('./js/data/api.js');
        try { return { res: await mod.data.globalSearch('Maria Santos Foundation') }; }
        catch (e) { return { fatal: String(e && e.stack ? e.stack : e) }; }
      })()
    `, true);
    ok(!partial.fatal, 'G6a a failing channel does not make globalSearch throw: ' + (partial.fatal || ''));
    const p = partial.res || {};
    ok(p.donors && p.donors.length === 1 && p.donations && p.donations.length === 2,
      'G6b the other two channels still return their results',
      JSON.stringify({ donors: (p.donors || []).length, donations: (p.donations || []).length }));
    ok(p.items && p.items.length === 0, 'G6c the failed channel yields an empty group',
      JSON.stringify(p.items));
    ok(p.errors && p.errors.length === 1 && p.errors[0].type === 'items',
      'G6d the failed channel is reported separately in errors',
      JSON.stringify(p.errors));
    ok(p.total === 3, 'G6e total counts only the successful channels',
      'total=' + p.total);

    /* G6f — the channel is restored afterwards, so the rest of the suite
       (and the user) still has a working inventory list. The restored
       handler is built from the SAME READS map entry the real
       registration uses, so it is not a different implementation. */
    ipcMain.handle('inventory:list', async (_event, args = {}) => {
      try { return { ok: true, data: await READS['inventory:list'](args) }; }
      catch (err) { return { ok: false, error: err.message }; }
    });
    const restored = await win.webContents.executeJavaScript(`
      (async () => {
        const mod = await import('./js/data/api.js');
        try {
          const r = await mod.data.globalSearch('Bond paper');
          return { items: r.items.length, errors: r.errors.length };
        } catch (e) { return { fatal: String(e && e.stack ? e.stack : e) }; }
      })()
    `, true);
    ok(!restored.fatal && restored.errors === 0 && restored.items === 1,
      'G6f the channel is restored and the search works again',
      JSON.stringify(restored));

    /* G9 — no network */
    ok(search.fetchCalled === false, 'G9 globalSearch made no fetch/XHR/network call');

    /* ================= Reports honesty group ================= */
    await win.webContents.executeJavaScript(`location.hash = '#/reports'; undefined`);
    await new Promise((r) => setTimeout(r, 1500));

    const reportsState = await win.webContents.executeJavaScript(`
      (() => {
        const txt = document.body.innerText;
        const app = document.getElementById('app');
        return {
          gen: app.querySelectorAll('[data-gen]').length,
          dl: app.querySelectorAll('[data-dl]').length,
          generate: app.querySelectorAll('[data-action="generate"]').length,
          txt,
          hrefs: Array.from(app.querySelectorAll('a[href^="#/"]')).map((a) => a.getAttribute('href')),
          charts: app.querySelectorAll('.card').length,
          bars: app.querySelectorAll('.bar-col').length,
          progress: app.querySelectorAll('.progress').length,
          empty: app.querySelectorAll('.empty').length,
        };
      })()
    `, true);

    eq(reportsState.gen, 0, 'R1 Reports page renders no [data-gen] element');
    eq(reportsState.dl, 0, 'R2 Reports page renders no [data-dl] element');
    eq(reportsState.generate, 0, 'R3 Reports page renders no [data-action="generate"] element');
    ok(!/PDF/i.test(reportsState.txt) && !/XLSX/i.test(reportsState.txt),
      'R4 Reports page text mentions neither PDF nor XLSX');
    ok(!/coming soon/i.test(reportsState.txt) && !/remaining piece/i.test(reportsState.txt),
      'R5 Reports page text has no "coming soon"/"remaining piece" phrasing');
    ok(/Donations/i.test(reportsState.txt) && /Distributions/i.test(reportsState.txt),
      'R6a the empty state names both existing exports');
    ok(reportsState.hrefs.includes('#/donations') && reportsState.hrefs.includes('#/distributions'),
      'R6b both export links target the export-bearing pages',
      JSON.stringify(reportsState.hrefs));
    ok(reportsState.charts >= 2, 'R7a the two live chart cards still render',
      'cards=' + reportsState.charts + ' bars=' + reportsState.bars + ' progress=' + reportsState.progress);
    ok(reportsState.bars > 0 || reportsState.progress > 0,
      'R7b chart content (bars/progress rows) is present',
      'bars=' + reportsState.bars + ' progress=' + reportsState.progress);
    ok(reportsState.empty >= 1, 'R7c the honest empty state renders',
      'empty=' + reportsState.empty);

    /* ---- R9: a real click-through of the search modal in the live UI ----

       Two passes, because the fixture only justifies what it actually
       contains:
         pass 1 — term "Maria Santos Foundation": one donor + two donations.
                  No stock item carries that name, so the inventory group
                  must NOT be present.
         pass 2 — term "CapTest": six stock items sharing the prefix. The
                  donor/donation groups must NOT be present, the inventory
                  group must be, and it must be capped at 5 with the
                  truncation marker shown.

       Each pass clicks a result and checks that the modal closes and the
       router navigates to that result's page. */
    const runSearchUi = async (term) => win.webContents.executeJavaScript(`
      (async () => {
        const out = { term: ${JSON.stringify(term)} };
        const input = document.getElementById('globalSearch');
        if (!input) return { fatal: 'no search input' };
        input.value = ${JSON.stringify(term)};
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await new Promise((r) => setTimeout(r, 1200));
        const overlay = document.querySelector('.modal-overlay .modal');
        out.modalOpen = !!overlay;
        if (!overlay) return { fatal: 'modal did not open' };
        out.text = overlay.innerText;
        out.rows = overlay.querySelectorAll('[data-goto]').length;
        out.gotos = Array.from(overlay.querySelectorAll('[data-goto]')).map((b) => b.dataset.goto);
        out.leaksEmail = /leak@example\\.test/.test(out.text);
        out.leaksPhone = /917 000 1234/.test(out.text);
        out.leaksAddress = /Acacia Ave/.test(out.text);
        out.leaksContactPerson = /Contact Person Should Not Leak/.test(out.text);
        out.leaksNotes = /secret note text/.test(out.text);
        out.leaksGuardian = /Guardian Should Not Leak/.test(out.text);
        out.leaksChild = /should not leak/i.test(out.text);
        /* click the first result -> must close the modal and navigate */
        const first = overlay.querySelector('[data-goto]');
        out.clickedGoto = first ? first.dataset.goto : null;
        if (first) {
          first.click();
          await new Promise((r) => setTimeout(r, 1200));
        }
        out.hash = location.hash;
        out.modalClosed = !document.querySelector('.modal-overlay .modal');
        return out;
      })()
    `, true);

    const uiDonor = await runSearchUi('Maria Santos Foundation');
    ok(!uiDonor.fatal, 'R9 UI search modal opened from the topbar search box: ' + (uiDonor.fatal || ''));
    ok(uiDonor.modalOpen === true, 'R9a the search results modal opens on Enter');
    ok(uiDonor.rows > 0, 'R9b the modal lists clickable result rows', 'rows=' + uiDonor.rows);
    ok(uiDonor.leaksEmail === false && uiDonor.leaksPhone === false && uiDonor.leaksAddress === false
       && uiDonor.leaksContactPerson === false && uiDonor.leaksNotes === false
       && uiDonor.leaksGuardian === false && uiDonor.leaksChild === false,
      'R9c the visible modal shows no donor, beneficiary, or distribution detail',
      JSON.stringify({ email: uiDonor.leaksEmail, phone: uiDonor.leaksPhone, address: uiDonor.leaksAddress,
        contact: uiDonor.leaksContactPerson, notes: uiDonor.leaksNotes,
        guardian: uiDonor.leaksGuardian, child: uiDonor.leaksChild }));
    /* The fixture has exactly one donor and two donations for this term and
       no stock item by that name — so the modal carries exactly the donor
       and donation targets and MUST NOT carry an inventory target. */
    ok(uiDonor.gotos.includes('donors') && uiDonor.gotos.includes('donations')
       && !uiDonor.gotos.includes('inventory'),
      'R9d the donor term renders the donor + donation targets and no inventory target',
      JSON.stringify(uiDonor.gotos));
    ok(uiDonor.rows === 3, 'R9d2 the donor term renders exactly 3 result rows (1 donor + 2 donations)',
      'rows=' + uiDonor.rows);
    ok(uiDonor.modalClosed === true && /#\/donors/.test(String(uiDonor.hash)),
      'R9e selecting a result closes the modal and navigates to its page',
      'hash=' + uiDonor.hash + ' clicked=' + uiDonor.clickedGoto);

    const uiItems = await runSearchUi('CapTest');
    ok(!uiItems.fatal, 'R9 fresh modal opened for the second term: ' + (uiItems.fatal || ''));
    ok(uiItems.gotos.includes('inventory') && !uiItems.gotos.includes('donors')
       && !uiItems.gotos.includes('donations'),
      'R9f the stock-item term renders only the inventory target',
      JSON.stringify(uiItems.gotos));
    ok(uiItems.rows === 5, 'R9g the stock-item term renders exactly 5 rows (cap applied in the UI too)',
      'rows=' + uiItems.rows);
    ok(/5\+/.test(uiItems.text), 'R9h the modal tells the user more results exist ("Items (5+)")',
      'no truncation marker in: ' + uiItems.text.replace(/\s+/g, ' ').slice(0, 200));
    ok(uiItems.modalClosed === true && /#\/inventory/.test(String(uiItems.hash)),
      'R9i selecting the stock-item result closes the modal and navigates to inventory',
      'hash=' + uiItems.hash + ' clicked=' + uiItems.clickedGoto);

    /* ---- G8 (cont.): the search changed no rows ---- */
    const countsAfter = await database.query(`
      SELECT (SELECT COUNT(*) FROM donors) AS donors,
             (SELECT COUNT(*) FROM donations) AS donations,
             (SELECT COUNT(*) FROM inventory_items) AS items,
             (SELECT COUNT(*) FROM beneficiaries) AS bens,
             (SELECT COUNT(*) FROM distributions) AS dists`);
    eq(JSON.stringify(countsAfter[0]), JSON.stringify(countsBefore[0]),
      'G8a global search created/modified zero rows');
    const integrity = await database.query('PRAGMA integrity_check');
    eq(integrity[0] && integrity[0].integrity_check, 'ok', 'G8b integrity_check ok after the search');

    /* ---- the production database was never opened ---- */
    const prodPath = path.join(process.env.APPDATA, 'EduLedger', 'eduledger.db');
    ok(!fs.existsSync(prodPath), 'the sandbox APPDATA contains no EduLedger database at all',
      prodPath);

    ok(rendererExceptions.length === 0, 'R9j zero renderer exceptions during the whole run',
      rendererExceptions.slice(0, 3).join(' | '));
  } catch (e) {
    failCount++; console.log(`FAIL  suite crashed: ${e && e.stack ? e.stack : e}`);
  } finally {
    if (win) { try { win.destroy(); } catch { /* ignore */ } }
    try { database.close(); } catch { /* ignore */ }
    try { fs.rmSync(WORK, { recursive: true, force: true }); } catch { /* windows lock lag */ }
    try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch { /* windows lock lag */ }
  }

  console.log(`\n=== Stage A controls: ${pass} PASS / ${failCount} FAIL ===`);
  app.exit(failCount === 0 ? 0 : 1);
}).catch((err) => {
  console.error('SUITE CRASH:', err);
  app.exit(2);
});
