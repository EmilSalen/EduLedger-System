/* Verify that a packaged EduLedger app.asar carries the expected implementation.

   Read-only: extracts the archive to a temporary directory, compares file
   hashes against the source tree, and asserts content markers.

   Usage (from the repository root):
       npx electron-builder --config electron-builder.production.json \
         --config.directories.output=release-check
       node scripts/verify-packaged-asar.js release-check/win-unpacked/resources/app.asar

   Optional second argument: the source directory to compare against.
   Defaults to the repository root (two levels above this script).

   Exit code 0 = all checks passed, 1 = at least one check failed. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

let asar;
try {
  asar = require('@electron/asar');
} catch {
  console.error('This script needs @electron/asar. Install it with:\n  npm install --no-save @electron/asar');
  process.exit(2);
}

const REPO = path.resolve(__dirname, '..');
const SOURCE = process.argv[3] ? path.resolve(process.argv[3]) : REPO;
const ASAR = process.argv[2];
if (!ASAR) {
  console.error('usage: node scripts/verify-packaged-asar.js <path-to-app.asar> [source-dir]');
  process.exit(2);
}
if (!fs.existsSync(ASAR)) {
  console.error('archive not found: ' + ASAR);
  process.exit(2);
}

let pass = 0;
let fail = 0;
function ok(cond, label, detail) {
  if (cond) { pass++; console.log(`PASS  ${label}${detail ? '  -- ' + detail : ''}`); }
  else { fail++; console.log(`FAIL  ${label}${detail ? '  -- ' + detail : ''}`); }
}

function sha(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase();
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eduledger-asar-verify-'));
try {
  asar.extractAll(ASAR, tmp);

  /* --- 1. Every file the installer actually ships must match the source --- */
  const CHECKED = [
    'package.json',
    'database/schema-sqlite.sql',
    'src/main/main.js',
    'src/main/preload.js',
    'src/main/database/index.js',
    'src/main/ipc/register.js',
    'src/main/services/donations.js',
    'src/main/services/inventory.js',
    'src/main/services/beneficiaries.js',
    'src/main/services/distributions.js',
    'src/main/services/donors.js',
    'src/main/services/reports.js',
    'src/main/services/csv-export.js',
    'src/main/services/events.js',
    'src/main/services/backup-workflows.js',
    'src/main/blockchain/provider.js',
    'src/main/blockchain/preflight.js',
    'src/main/blockchain/wallet-store.js',
    'src/main/blockchain/deploy.js',
    'src/main/blockchain/anchor.js',
    'src/renderer/index.html',
    'src/renderer/js/app.js',
    'src/renderer/js/router.js',
    'src/renderer/js/data/api.js',
    'src/renderer/js/pages/reports.js',
    'src/renderer/js/pages/dashboard.js',
    'src/renderer/js/pages/donations.js',
    'src/renderer/js/pages/inventory.js',
    'src/renderer/js/pages/beneficiaries.js',
    'src/renderer/js/pages/distributions.js',
    'src/renderer/js/pages/activity-log.js',
    'src/renderer/js/pages/settings.js',
    'src/renderer/js/pages/blockchain.js',
  ];

  let missing = 0;
  let mismatched = 0;
  for (const rel of CHECKED) {
    const packed = path.join(tmp, rel);
    const src = path.join(SOURCE, rel);
    if (!fs.existsSync(packed)) { missing++; ok(false, `${rel} present in asar`, 'MISSING'); continue; }
    if (!fs.existsSync(src)) { ok(true, `${rel} present in asar`, 'no source copy to compare'); continue; }
    const a = sha(packed);
    const b = sha(src);
    if (a !== b) { mismatched++; ok(false, `${rel} is byte-identical to source`, `asar=${a} source=${b}`); }
    else ok(true, `${rel} is byte-identical to source`, a);
  }

  /* --- 2. Entry point and pinned native dependency --- */
  const pkg = JSON.parse(fs.readFileSync(path.join(tmp, 'package.json'), 'utf8'));
  ok(pkg.main === 'src/main/main.js', 'asar package.json main = src/main/main.js', pkg.main);
  ok(pkg.version === '0.1.0', 'asar package.json version = 0.1.0', pkg.version);
  ok(pkg.dependencies && pkg.dependencies['better-sqlite3'] === '12.11.1',
    'asar better-sqlite3 pinned to 12.11.1', pkg.dependencies && pkg.dependencies['better-sqlite3']);

  /* --- 3. Schema shape --- */
  const schema = path.join(tmp, 'database', 'schema-sqlite.sql');
  if (fs.existsSync(schema)) {
    const s = fs.readFileSync(schema, 'utf8');
    const tables = (s.match(/CREATE TABLE/gi) || []).length;
    const triggers = (s.match(/CREATE TRIGGER/gi) || []).length;
    ok(tables === 17, 'schema declares 17 tables', String(tables));
    ok(triggers === 15, 'schema declares 15 triggers', String(triggers));
    ok(/consent_recorded_by\s+TEXT/i.test(s),
      'schema stores consent as free-text staff name (v2 shape)');
  } else {
    ok(false, 'database/schema-sqlite.sql present in asar', 'MISSING');
  }

  /* --- 4. Schema versioning lives in the JS bootstrap, not the .sql --- */
  const dbi = path.join(tmp, 'src', 'main', 'database', 'index.js');
  if (fs.existsSync(dbi)) {
    const j = fs.readFileSync(dbi, 'utf8');
    ok(/SCHEMA_VERSION\s*=\s*2/.test(j), 'packaged index.js declares SCHEMA_VERSION = 2');
    ok(/PRAGMA user_version/.test(j), 'packaged index.js issues PRAGMA user_version');
  } else {
    ok(false, 'src/main/database/index.js present in asar', 'MISSING');
  }

  /* --- 5. Functional markers for the verified behaviours --- */
  const donPath = path.join(tmp, 'src', 'main', 'services', 'donations.js');
  if (fs.existsSync(donPath)) {
    const don = fs.readFileSync(donPath, 'utf8');
    const at = don.indexOf('async function list(');
    const listSrc = at >= 0 ? don.slice(at, at + 1200) : don;
    ok(/\(\? = '' OR d\.donation_code LIKE \? OR dr\.name LIKE \?\)/.test(listSrc),
      'donations.list applies the donation search predicate');
    ok(/params\.push\(search,\s*q,\s*q\)/.test(listSrc),
      'donations.list binds the search term to the predicate');
  }

  const apiPath = path.join(tmp, 'src', 'renderer', 'js', 'data', 'api.js');
  if (fs.existsSync(apiPath)) {
    const t = fs.readFileSync(apiPath, 'utf8');
    ok(t.includes('globalSearch'), 'renderer api exposes globalSearch()');
    ok(t.includes('Promise.allSettled'), 'renderer api isolates per-group search failures');
  }

  const reportsPath = path.join(tmp, 'src', 'renderer', 'js', 'pages', 'reports.js');
  if (fs.existsSync(reportsPath)) {
    const t = fs.readFileSync(reportsPath, 'utf8');
    ok(t.includes('does not generate report files'),
      'Reports page states plainly that it produces no report files');
    ok(!/\bXLSX\b/.test(t), 'Reports page contains no XLSX promise');
    ok(!/\bPDF\b/.test(t) || !/download/i.test(t),
      'Reports page contains no PDF download promise');
  }

  const activityPath = path.join(tmp, 'src', 'renderer', 'js', 'pages', 'activity-log.js');
  ok(fs.existsSync(activityPath), 'Activity Log page is packaged');

  /* --- 6. No key material, wallet data, or RPC credentials in the package --- */
  const secretHits = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p); continue; }
      const rel = p.slice(tmp.length + 1).replace(/\\/g, '/');
      if (/\.(pem|key|p12|pfx)$/i.test(rel)) secretHits.push(rel);
      if (/(^|\/)(wallet|rpc|contract|mnemonic|secret|keystore)\.json$/i.test(rel)) secretHits.push(rel);
      if (/\.(db|sqlite3?|db-wal|db-shm)$/i.test(rel)) secretHits.push(rel);
    }
  })(tmp);
  ok(secretHits.length === 0, 'no wallet / rpc / contract / database material packaged',
    JSON.stringify(secretHits));

  console.log(`\n===== asar verification: ${pass} PASS / ${fail} FAIL =====`);
  console.log(`missing: ${missing}   mismatched: ${mismatched}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
process.exit(fail ? 1 : 0);
