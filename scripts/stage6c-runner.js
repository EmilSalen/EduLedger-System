/* ==========================================================================
   EduLedger — Stage 6C: EXTERNAL RUNNER ORCHESTRATOR
   Runs OUTSIDE the packaged application. It:
     1. snapshots the real %APPDATA%\EduLedger BEFORE/AFTER (existence-only
        on the real wallet file, from the runner side — the wallet's
        mtime/size are captured here, never by the sandboxed app),
     2. creates a FRESH disposable sandbox per run (§9 — two independent
        runs, fresh directories and databases each),
     3. launches the PACKAGED executable with:
          APPDATA            → disposable sandbox appdata
          EDULEDGER_DB_PATH  → disposable sandbox db
          STAGE6C_RUN_ID     → unique run id
     (Electron's own user-data/cache isolation is handled inside the harness
      via app.setPath('userData', SANDBOX_USERDATA) at whenReady.)
     4. captures stdout/stderr and the exit code,
     5. reads the harness's stage6c-report.json,
     6. asserts the §7 POST-RUN invariants:
          - no wallet file exists anywhere in the sandbox,
          - real app data unchanged (db/dir mtimes identical before/after),
          - only allowlisted RPC methods were served,
          - all RPC requests came from 127.0.0.1,
          - no signing occurred.
   ========================================================================== */

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO = path.resolve(__dirname, '..');
const EXE = path.join(REPO, 'release-stage6c', 'win-unpacked', 'EduLedger-Stage6C.exe');
const REAL_APPDATA_DIR = path.join(process.env.USERPROFILE || '.', 'AppData', 'Roaming', 'EduLedger');
const REAL_DB = path.join(REAL_APPDATA_DIR, 'eduledger.db');
const REAL_WALLET = path.join(REAL_APPDATA_DIR, 'dev-wallet.json');
const ALLOWED_METHODS = new Set([
  'eth_chainId', 'net_version', 'eth_getBalance', 'eth_gasPrice',
  'eth_maxPriorityFeePerGas', 'eth_blockNumber', 'eth_getBlockByNumber',
  'eth_estimateGas', 'eth_call', 'eth_sendRawTransaction',
  'eth_getTransactionByHash', 'eth_getTransactionReceipt',
]);

function statOrNull(p) {
  try { return fs.statSync(p); } catch { return null; }
}

function snapshotRealAppData() {
  const dbStat = statOrNull(REAL_DB);
  const dirStat = statOrNull(REAL_APPDATA_DIR);
  return {
    dir: REAL_APPDATA_DIR,
    dbExists: !!dbStat,
    dbMtime: dbStat ? dbStat.mtime.toISOString() : null,
    dbSize: dbStat ? dbStat.size : null,
    dirMtime: dirStat ? dirStat.mtime.toISOString() : null,
    /* Existence-only on the REAL wallet from the runner side too —
       mtime/size snapshot below reads metadata only, never file contents. */
    walletExists: fs.existsSync(REAL_WALLET),
    walletMtime: (() => { const s = statOrNull(REAL_WALLET); return s ? s.mtime.toISOString() : null; })(),
    walletSize: (() => { const s = statOrNull(REAL_WALLET); return s ? s.size : null; })(),
  };
}

function walkFiles(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(p, out);
    else out.push(p);
  }
  return out;
}

/* Recursively scan the ENTIRE sandbox for anything that looks like a wallet
   file. The strict invariant: the sandbox contains NO dev-wallet.json. */
function findWalletFiles(root) {
  const hits = [];
  for (const f of walkFiles(root)) {
    if (path.basename(f).toLowerCase() === 'dev-wallet.json') hits.push(f);
  }
  return hits;
}

/* Scan the sandbox for the real wallet's private-key sentinel — proves no
   copy of the real wallet file was transplanted into the sandbox. This does
   NOT read the real wallet; it only scans the SANDBOX for stray content. */
const REAL_KEY_MARKER = 'encryptedPrivateKey';
function findWalletSchemaInSandbox(root) {
  const hits = [];
  for (const f of walkFiles(root)) {
    try {
      const size = fs.statSync(f).size;
      if (size > 4 * 1024 * 1024) continue;
      const text = fs.readFileSync(f, 'utf8');
      if (text.includes(REAL_KEY_MARKER)) hits.push(f);
    } catch { /* binary or unreadable — fine */ }
  }
  return hits;
}

function rmrf(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

async function runOnce(runIndex) {
  const RUN_ID = `run${runIndex}-${Date.now()}`;
  const SANDBOX_ROOT = path.join(os.tmpdir(), `eduledger-s6c-${RUN_ID}`);
  const SANDBOX_APPDATA = path.join(SANDBOX_ROOT, 'appdata', 'EduLedger');
  const DB_PATH = path.join(SANDBOX_ROOT, 'eduledger.db');
  const REPORT_PATH = path.join(SANDBOX_ROOT, 'stage6c-report.json');

  fs.mkdirSync(SANDBOX_APPDATA, { recursive: true });

  const before = snapshotRealAppData();

  console.log(`\n===== STAGE 6C RUN ${runIndex} =====`);
  console.log(`  sandbox : ${SANDBOX_ROOT}`);
  console.log(`  exe     : ${EXE}`);

  const result = await new Promise((resolve) => {
    const child = spawn(EXE, [], {
      env: {
        ...process.env,
        APPDATA: SANDBOX_ROOT + '\\appdata',
        EDULEDGER_DB_PATH: DB_PATH,
        STAGE6C_RUN_ID: RUN_ID,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    let errOut = '';
    child.stdout.on('data', (c) => { out += c; process.stdout.write(c); });
    child.stderr.on('data', (c) => { errOut += c; process.stderr.write(c); });
    child.on('exit', (code) => resolve({ code, out, errOut }));
    child.on('error', (e) => resolve({ code: -999, out, errOut: String(e) }));
  });

  const after = snapshotRealAppData();

  /* Compose external findings. */
  const runnerFindings = {
    runId: RUN_ID,
    exe: EXE,
    exitCode: result.code,
    sandbox: SANDBOX_ROOT,
    beforeReal: before,
    afterReal: after,
    walletFilesInSandbox: findWalletFiles(SANDBOX_ROOT),
    walletSchemaInSandbox: findWalletSchemaInSandbox(SANDBOX_ROOT),
    harnessReport: null,
    postChecks: [],
  };

  function postCheck(cond, label, detail) {
    runnerFindings.postChecks.push({ label, ok: !!cond, detail: detail === undefined ? null : String(detail) });
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${detail !== undefined ? ' — ' + String(detail) : ''}`);
  }

  /* §7 invariant — exit code */
  postCheck(result.code === 0, `R${runIndex}: packaged app exited with code 0`, `exit=${result.code}`);

  /* Read the harness report. */
  try {
    runnerFindings.harnessReport = JSON.parse(fs.readFileSync(REPORT_PATH, 'utf8'));
  } catch (e) {
    postCheck(false, `R${runIndex}: stage6c-report.json readable`, e.message);
  }

  /* §7 invariant — no wallet file in the sandbox. */
  const walletFiles = runnerFindings.walletFilesInSandbox;
  postCheck(walletFiles.length === 0, `R${runIndex}: NO dev-wallet.json anywhere in the sandbox`,
    walletFiles.length ? walletFiles.join(', ') : 'clean');

  /* §7 invariant — no real wallet schema marker in the sandbox. */
  const schema = runnerFindings.walletSchemaInSandbox;
  postCheck(schema.length === 0, `R${runIndex}: sandbox contains no wallet-schema content`,
    schema.length ? schema.join(', ') : 'clean');

  /* §7 invariant — real app data unchanged. */
  postCheck(before.dbExists === after.dbExists && before.dbMtime === after.dbMtime && before.dbSize === after.dbSize,
    `R${runIndex}: real eduledger.db unchanged (mtime + size identical)`,
    `before=${before.dbMtime}/${before.dbSize} after=${after.dbMtime}/${after.dbSize}`);
  postCheck(before.dirMtime === after.dirMtime,
    `R${runIndex}: real %APPDATA%\\EduLedger directory mtime unchanged`,
    `before=${before.dirMtime} after=${after.dirMtime}`);
  postCheck(before.walletExists === after.walletExists && before.walletMtime === after.walletMtime && before.walletSize === after.walletSize,
    `R${runIndex}: real wallet file untouched (existence + mtime + size)`,
    `before=${before.walletExists}/${before.walletMtime}/${before.walletSize} after=${after.walletExists}/${after.walletMtime}/${after.walletSize}`);

  /* Harness-level aggregate. The report's shape (written by the harness):
       { runId, startedAt, passes, fails, failures,
         rpc: { allowlist, methodsServed, unexpectedMethods, remoteAddresses,
                healthySendCalls, healthyReceiptsServed },
         wallet: { mockCalls, signerCalls, sandboxWalletFileExists },
         realAppData: { dir, dbExists, dbMtime, dbSize, dirMtime, walletExists } } */
  const hr = runnerFindings.harnessReport;
  if (hr) {
    postCheck(hr.fails === 0, `R${runIndex}: harness report shows 0 failing checkpoints`,
      `passes=${hr.passes} fails=${hr.fails}${Array.isArray(hr.failures) ? ' failures=' + hr.failures.join('|') : ''}`);
    if (hr.rpc && typeof hr.rpc === 'object') {
      postCheck(Array.isArray(hr.rpc.unexpectedMethods) && hr.rpc.unexpectedMethods.length === 0,
        `R${runIndex}: stub recorded zero unexpected RPC methods`,
        JSON.stringify(hr.rpc.unexpectedMethods || []));
      postCheck(Array.isArray(hr.rpc.methodsServed) && hr.rpc.methodsServed.length > 0
        && hr.rpc.methodsServed.every((m) => ALLOWED_METHODS.has(m)),
        `R${runIndex}: every method the stub served is on the allowlist`,
        JSON.stringify(hr.rpc.methodsServed || []));
      postCheck(Array.isArray(hr.rpc.remoteAddresses) && hr.rpc.remoteAddresses.length > 0
        && hr.rpc.remoteAddresses.every((a) => a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1'),
        `R${runIndex}: every RPC request came from the loopback interface`,
        JSON.stringify(hr.rpc.remoteAddresses || []));
      postCheck(hr.rpc.healthySendCalls >= 1,
        `R${runIndex}: the stub received real eth_sendRawTransaction call(s) from the mock signer`,
        String(hr.rpc.healthySendCalls));
    }
    if (hr.wallet && typeof hr.wallet === 'object') {
      postCheck(hr.wallet.sandboxWalletFileExists === false,
        `R${runIndex}: harness confirms the sandbox has no wallet file`,
        String(hr.wallet.sandboxWalletFileExists));
      /* The harness itself probes signTransaction once (R-8 refusal proof) and
         baselines that count into wallet.harnessRefusalProbes. The invariant:
         NOTHING EXCEPT the harness probe ever asked the signer to sign. */
      const baseline = typeof hr.wallet.harnessRefusalProbes === 'number' ? hr.wallet.harnessRefusalProbes : null;
      if (baseline !== null) {
        postCheck(hr.wallet.signerCalls.signTransaction === baseline,
          `R${runIndex}: the application never asked the mock signer to sign (only the harness refusal probe)`,
          JSON.stringify(hr.wallet.signerCalls || {}));
      } else {
        postCheck(Array.isArray(hr.wallet.signerCalls) && hr.wallet.signerCalls.every(
          (c) => c && typeof c === 'object' && c.method !== 'signTransaction' && c.method !== 'signMessage'),
          `R${runIndex}: the mock signer was never asked to sign`,
          JSON.stringify(hr.wallet.signerCalls || []));
      }
    }
    if (hr.realAppData && typeof hr.realAppData === 'object') {
      postCheck(hr.realAppData.walletExists === true,
        `R${runIndex}: harness confirms the real wallet file still exists (existence-only probe)`);
    }
  }

  return runnerFindings;
}

async function main() {
  if (!fs.existsSync(EXE)) {
    console.error(`FATAL: packaged exe not found: ${EXE}`);
    process.exit(2);
  }
  const runs = [];
  for (const i of [1, 2]) {
    const findings = await runOnce(i);
    runs.push(findings);
    /* Fresh disposable sandbox per run — remove the previous one only if it
       belongs to a DIFFERENT run id (kept simple: never delete; see §9 note). */
  }
  const outPath = path.join(REPO, 'release-stage6c', 'stage6c-runner-summary.json');
  fs.writeFileSync(outPath, JSON.stringify(runs, null, 2));
  const totalFail = runs.reduce((n, r) => n + r.postChecks.filter((c) => !c.ok).length, 0);
  console.log(`\n===== STAGE 6C RUNNER: ${runs.length} runs, ${totalFail} failed post-checks =====`);
  console.log(`summary: ${outPath}`);
  /* Both runs' sandboxes stay on disk for inspection; they are disposable. */
  process.exit(totalFail ? 1 : 0);
}

main().catch((e) => { console.error('RUNNER-ERROR:', e); process.exit(3); });
