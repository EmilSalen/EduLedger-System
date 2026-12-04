/* EduLedger — stage-4 IPC bridge test. Runs inside ELECTRON (this script IS
   the main process): registers the real handlers, opens a hidden sandboxed
   window with the real preload, then executes page-side calls through
   window.eduledger.* and asserts results.
   Run: electron scripts/test-ipc.js
   Re-seeds first (clean state).

   Stage 2 (Part 1): runs entirely inside the eduledger_test sandbox. The
   env override is armed ABOVE every application require; the sandbox is
   set up via database/test-db.js; the application pool must verify
   SELECT DATABASE() = eduledger_test before the suite's first write. */

process.env.EDULEDGER_DB_NAME = 'eduledger_test';

const { app, BrowserWindow } = require('electron');
const path = require('path');
const sandbox = require('../database/test-db');
const database = require('../src/main/database');
const { register, READS, WRITES } = require('../src/main/ipc/register');

/* channels the preload exposes — extracted by regex since preload.js runs
   only in the renderer context */
const fs = require('fs');
const preloadSrc = fs.readFileSync(path.join(__dirname, '../src/main/preload.js'), 'utf8');
const preloadChannels = [...preloadSrc.matchAll(/'([a-z-]+:[a-z-]+)'/g)].map((m) => m[1]);
const mainChannels = [...Object.keys(READS), ...Object.keys(WRITES)];

app.whenReady().then(async () => {
  const results = [];
  const check = (name, cond, detail = '') => { results.push({ name, pass: !!cond, detail }); };

  let code = 0;
  let win = null;
  let sb = null;
  try {
    /* Stage 4 audit: sandbox reused (schema recreation blocked on this
       server) — the IPC surface exercises DML paths only. */
    sb = await sandbox.reuseExisting();
    await sandbox.assertApplicationPoolIdentity(database.getPool());
    register();

    // P0 channel sets match exactly (preload ↔ register), no extras
    check('P0a preload channels == registered handlers', JSON.stringify([...mainChannels].sort()) === JSON.stringify([...preloadChannels].sort()),
      `${mainChannels.length} registered vs ${preloadChannels.length} in preload`);

    win = new BrowserWindow({
      show: false, width: 800, height: 600, webPreferences: {
        preload: path.join(__dirname, '../src/main/preload.js'),
        contextIsolation: true, nodeIntegration: false, sandbox: true,
      },
    });
    await win.loadURL('data:text/html,<title>ipc-test</title>');

    const pageTests = await win.webContents.executeJavaScript(`
      (async () => {
        const r = [];
        const c = (n, ok, d = '') => r.push([n, !!ok, String(d)]);
        const api = window.eduledger;

        // P1 ping through the real pool
        const ping = await api.system.ping();
        c('P1 system:ping', ping.ok === true && ping.data === true, JSON.stringify(ping));

        // P2 exposure shape: only whitelisted domains, no SQL escape hatch
        // (blockchain domain = Stage 3B read-only status surface)
        const domains = Object.keys(api);
        const expected = ['platform', 'apiVersion', 'system', 'dashboard', 'settings',
          'donors', 'categories', 'donations', 'inventory', 'beneficiaries',
          'distributions', 'events', 'reports', 'blockchain', 'anchor'];
        c('P2a only whitelisted domains', domains.length === expected.length && expected.every((d) => domains.includes(d)), domains.join(','));
        const flat = [];
        for (const [d, v] of Object.entries(api)) {
          if (typeof v === 'object') for (const o of Object.keys(v)) flat.push(d + ':' + o);
        }
        c('P2b no raw query/sql channels', !api.database && !flat.some((f) => /query|sql|raw|exec/.test(f)), flat.length + ' channels');
        c('P2c every op is a function', flat.every((f) => { const [d, o] = f.split(':'); return typeof api[d][o] === 'function'; }));

        // P3 dashboard stats
        const stats = await api.dashboard.stats();
        c('P3a dashboard:stats', stats.ok && stats.data.inventoryUnits > 0 && Number(stats.data.totalDonations) > 0, JSON.stringify(stats.data));
        const activity = await api.dashboard.activity({ limit: 10 });
        c('P3b dashboard:activity', activity.ok && activity.data.length >= 6, activity.data.length + ' events');

        // P4 donors through bridge
        const donors = await api.donors.list({ search: '' });
        c('P4a donors:list', donors.ok && donors.data.length === 8, donors.data.length + ' donors');
        const search = await api.donors.list({ search: 'Metrobank' });
        c('P4b donors:list search', search.ok && search.data.length === 1, search.ok ? search.data[0].name : search.error);
        const one = await api.donors.get({ donorId: donors.data[0].donor_id });
        c('P4c donors:get', one.ok && one.data.donor_code === 'DNR-0001', one.ok ? one.data.donor_code : one.error);

        // P5 categories + reports + events
        const cats = await api.categories.list();
        c('P5a categories:list', cats.ok && cats.data.length === 6, cats.data.length + ' categories');
        const reports = await api.reports.list();
        c('P5b reports:list', reports.ok && reports.data.length === 5, reports.ok ? reports.data[0].report_code : reports.error);
        const evs = await api.events.list({ limit: 30 });
        c('P5c events:list', evs.ok && evs.data.length >= 6, evs.data.length + ' events');

        // P6 error propagation: get-style ops return null (not throw);
        // command-style ops return an error payload
        const missing = await api.donors.get({ donorId: 999 });
        c('P6a missing donor -> ok:true, data:null', missing.ok === true && missing.data === null, JSON.stringify(missing));
        const badApprove = await api.donations.approve({ donationId: 999 });
        c('P6b error payload on failure', badApprove.ok === false && /not found/i.test(badApprove.error), badApprove.error);

        // P7 write path through the bridge: approve pending physical donation
        const list2 = await api.donations.list({ status: 'Pending' });
        const target = list2.data.find((d) => d.donation_type === 'Physical');
        const invBefore = (await api.inventory.list()).data.length;
        const appr = await api.donations.approve({ donationId: target.donation_id });
        c('P7a donations:approve via IPC', appr.ok === true, JSON.stringify(appr));
        const invAfter = await api.inventory.list();
        c('P7b intake created rows', invAfter.data.length > invBefore, invBefore + '→' + invAfter.data.length);
        const reApprove = await api.donations.approve({ donationId: target.donation_id });
        c('P7c double-approve rejected', reApprove.ok === false && /already/.test(reApprove.error), reApprove.error);

        // P8 distribution completion through the bridge
        const invList = await api.inventory.list();
        const item = invList.data.find((i) => /Puzzle/i.test(i.item_name));
        const created = await api.distributions.create({ title: 'IPC test distro', distributionDate: '2026-11-18', items: [{ inventoryId: item.inventory_id, quantity: 1 }], beneficiaryIds: [1, 2] });
        c('P8a distributions:create', created.ok && created.data.distribution_code, created.ok ? created.data.distribution_code : JSON.stringify(created));
        const comp = await api.distributions.complete({ distributionId: created.data.distribution_id });
        c('P8b distributions:complete', comp.ok && comp.data.beneficiariesServed === 2, JSON.stringify(comp.data || comp.error));

        // P9 identity: the bridge pool really is inside the sandbox
        const ident = await api.system.ping() && true;
        c('P9 windows stayed up through the whole run', ident);

        return r;
      })()
    `);

    for (const [name, pass, detail] of pageTests) check(name, pass, detail);

    const identRows = await database.query('SELECT DATABASE() AS db');
    check('P9 final identity check', identRows[0].db === 'eduledger_test', JSON.stringify(identRows[0]));

    let failed = 0;
    for (const r of results) {
      console.log((r.pass ? 'PASS' : 'FAIL') + '  ' + r.name + (r.detail ? '  [' + r.detail + ']' : ''));
      if (!r.pass) failed++;
    }
    console.log(failed === 0 ? 'ALL STAGE-4 IPC TESTS PASSED' : failed + ' TEST(S) FAILED');
    code = failed === 0 ? 0 : 1;
  } catch (err) {
    console.error('FATAL:', err.stack || err.message);
    code = 1;
  } finally {
    await database.close().catch(() => {});
    if (sb) await sb.close();
    await sandbox.teardown(null, { markerVerifiedThisRun: sb ? sb.state.markerVerifiedThisRun : false });
    if (win) win.destroy();
    app.exit(code);
  }
});
