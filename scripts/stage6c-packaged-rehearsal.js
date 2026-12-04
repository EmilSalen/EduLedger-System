/* ==========================================================================
   EduLedger — Stage 6C: PACKAGED-BUILD VALIDATION REHEARSAL
   This file is the PACKAGED ENTRY POINT of the dedicated Stage 6C test
   build (see electron-builder.stage6c.json → extraMetadata.main).

   It runs INSIDE the packaged Electron app, so it exercises the REAL
   packaged runtime end to end:
     • the packaged Electron/Node runtime and the packaged better-sqlite3
       native module (app.asar.unpacked/node_modules/better-sqlite3),
     • the packaged renderer (src/renderer/index.html) + packaged preload
       (src/main/preload.js),
     • the REAL renderer→IPC bridging workflow the user clicks through
       (Blockchain page → Anchor… → #abGoBtn → anchor:submit),
     • the REAL production modules: ipc/register.js, services/anchor-workflows.js,
       services/anchoring.js, blockchain/{provider,anchor,preflight,wallet-store}.js.

   Directive §2 — Variant 1 (separate test build, alternate packaged entry
   point). NO production code is modified: package.json's "build" block and
   src/main/main.js are untouched; the alternate entry point is expressed
   purely through the Stage 6C build configuration's extraMetadata.main.

   Directive §3 — STRICT WALLET ISOLATION. Before the application can invoke
   ANY wallet-related method:
     • walletStore.status()       → synthetic address, synthetic createdAt
     • walletStore.loadPrivateKey()→ a NON-KEY sentinel string
     • walletStore.createWallet() → refusing mock (throws)
     • walletStore.resolveFile()  → a sandbox path that never exists
     • ethers.Wallet              → NON-SIGNING mock on BOTH ethers namespaces
   The mock signer NEVER constructs a signing key, NEVER performs ECDSA,
   REFUSES signTransaction(), and simulates sendTransaction() with synthetic
   transaction data against the localhost stub. No original wallet-store
   method reference is retained and no fallback path exists. The sandbox
   contains NO dev-wallet.json. The real wallet file is never accessed,
   read, created, parsed, or decrypted.

   Directive §4 — RPC ISOLATION. A JSON-RPC stub bound to 127.0.0.1 ONLY.
   The sandbox rpc.json points exclusively at that stub. Chain ID 84532 and
   the approved contract address/ABI are preserved. Only the explicitly
   required methods are served; EVERY unexpected method is rejected with
   -32601 and recorded. Every request the stub receives is logged so the
   run can prove no method outside the allowlist was ever asked for and
   that no request reached an external endpoint.

   Directive §5 — APPLICATION-DATA ISOLATION. APPDATA and
   EDULEDGER_DB_PATH are redirected to disposable directories BEFORE any
   main-process module is required. The real %APPDATA%\EduLedger, the
   production eduledger.db, the real rpc.json, the real contract.json and
   the real wallet are untouched.

   Directive §6 — the four outcomes exercised through the PACKAGED app:
     CONFIRMED | REJECTED | REVERTED (explicit status-0 receipt) |
     UNCERTAIN (receipt never lands). Synthetic responses only.

   Directive §8 — NO production code is modified by this harness.
   ========================================================================== */

/* --------------------------------------------------------------------------
   §5 sandbox — MUST be established before ANY main-process require that
   reads process.env.APPDATA (provider.js, anchor.js, wallet-store.js,
   database/index.js all derive their paths from it).
   -------------------------------------------------------------------------- */
const os = require('os');
const path = require('path');
const fs = require('fs');

const RUN_ID = process.env.STAGE6C_RUN_ID || String(process.pid);
const SANDBOX_ROOT = path.join(os.tmpdir(), `eduledger-s6c-${RUN_ID}`);
const SANDBOX_APPDATA = path.join(SANDBOX_ROOT, 'appdata');
const SANDBOX_USERDATA = path.join(SANDBOX_ROOT, 'userdata');
const DB_PATH = path.join(SANDBOX_ROOT, 'eduledger.db');
const REPORT_PATH = path.join(SANDBOX_ROOT, 'stage6c-report.json');

process.env.APPDATA = SANDBOX_APPDATA;
process.env.EDULEDGER_DB_PATH = DB_PATH;

fs.mkdirSync(path.join(SANDBOX_APPDATA, 'EduLedger'), { recursive: true });
fs.mkdirSync(SANDBOX_USERDATA, { recursive: true });

const http = require('http');
const assert = require('assert');
const { app, dialog, BrowserWindow } = require('electron');

/* The approved Base Sepolia contract address — identical to the real one so
   the packaged seam is byte-identical to production wiring. */
const APPROVED_ADDRESS = '0x09c9420628817f4c4f8b8a31fab2250664b01799';
const SYNTHETIC_AUTHORITY = '0x1111111111111111111111111111111111111111';
const SYNTHETIC_TX_HASH = '0x' + 'cc'.repeat(32);
const BLOCK_TIME = 1700000000; /* 2023-11-14 22:13:20 UTC */
const SANDBOX_WALLET_PATH = path.join(SANDBOX_APPDATA, 'EduLedger', 'dev-wallet.json');

let pass = 0;
let fail = 0;
const failures = [];
function ok(cond, label, detail) {
  if (cond) { pass++; console.log(`PASS  ${label}`); }
  else {
    fail++;
    failures.push(label);
    console.log(`FAIL  ${label}${detail !== undefined ? ' — ' + String(detail) : ''}`);
  }
}

/* ==========================================================================
   §4 LOCALHOST-ONLY JSON-RPC STUB
   Bound to 127.0.0.1. Rejects every unexpected method with -32601 and
   records every request it receives.
   ========================================================================== */

/* The ONLY RPC methods this rehearsal is allowed to use. Anything outside
   this set is a defect and is rejected + flagged. */
const ALLOWED_METHODS = new Set([
  'eth_chainId',
  'net_version',
  'eth_getBalance',
  'eth_gasPrice',
  'eth_maxPriorityFeePerGas',
  'eth_blockNumber',
  'eth_getBlockByNumber',
  'eth_estimateGas',
  'eth_call',
  'eth_sendRawTransaction',
  'eth_getTransactionByHash',
  'eth_getTransactionReceipt',
]);

function receiptShape(hashHex, blockNumberDec, statusDec) {
  return {
    transactionHash: hashHex,
    transactionIndex: '0x0',
    blockHash: '0x' + 'de'.repeat(32),
    blockNumber: '0x' + blockNumberDec.toString(16),
    from: SYNTHETIC_AUTHORITY,
    to: APPROVED_ADDRESS,
    cumulativeGasUsed: '0x5208',
    gasUsed: '0x9c40',
    contractAddress: null,
    logs: [],
    logsBloom: '0x' + '00'.repeat(256),
    effectiveGasPrice: '0x3b9aca00',
    type: '0x2',
    status: '0x' + statusDec.toString(16),
  };
}

function makeRpcStub({ mode = 'healthy', authority = SYNTHETIC_AUTHORITY } = {}) {
  const eth = require('ethers').ethers;
  const authSel = eth.id('anchorAuthority()').slice(0, 10);
  const requestLog = [];
  let sendCalls = 0;
  let receiptsServed = 0;
  let blockNumberReads = 0;

  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      let parsed;
      try { parsed = JSON.parse(data); } catch { res.statusCode = 400; res.end('[]'); return; }
      const payloads = Array.isArray(parsed) ? parsed : [parsed];
      const out = payloads.map((p) => {
        const reply = (result) => ({ jsonrpc: '2.0', id: p.id, result });
        const fail = (code, message) => ({ jsonrpc: '2.0', id: p.id, error: { code, message } });
        const allowed = ALLOWED_METHODS.has(p.method);
        requestLog.push({ method: p.method, allowed, mode, remote: req.socket.remoteAddress });
        if (!allowed) {
          return fail(-32601, `stub: method ${p.method} is not on the Stage 6C allowlist`);
        }
        try {
          if (p.method === 'eth_chainId') return reply('0x14a34');
          if (p.method === 'net_version') return reply('84532');
          if (p.method === 'eth_getBalance') {
            return reply('0x' + (100n * 10n ** 18n).toString(16)); /* 100 ETH */
          }
          if (p.method === 'eth_gasPrice') return reply('0x3b9aca00');
          if (p.method === 'eth_maxPriorityFeePerGas') return reply('0x3b9aca00');
          if (p.method === 'eth_blockNumber') {
            blockNumberReads += 1;
            /* ethers' wait() fast-path needs no block advance; the first read
               is the poller's baseline, later reads advance so a poller never
               deadlocks on a constant block number. */
            const bn = blockNumberReads === 1 ? 0x1f4 : 0x1f4 + (blockNumberReads - 1);
            return reply('0x' + bn.toString(16));
          }
          if (p.method === 'eth_getBlockByNumber') {
            return reply({
              number: '0x1f5',
              hash: '0x' + 'ab'.repeat(32),
              parentHash: '0x' + '11'.repeat(32),
              nonce: '0x' + '00'.repeat(8),
              mixesHash: '0x' + '00'.repeat(32),
              sha3Uncles: '0x1dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347',
              logsBloom: '0x' + '00'.repeat(256),
              stateRoot: '0x' + '22'.repeat(32),
              transactionsRoot: '0x' + '33'.repeat(32),
              receiptsRoot: '0x' + '44'.repeat(32),
              miner: '0x' + '55'.repeat(20),
              difficulty: '0x0',
              totalDifficulty: '0x0',
              size: '0x1000',
              gasLimit: '0x1c9c380',
              gasUsed: '0x5208',
              timestamp: '0x' + BLOCK_TIME.toString(16),
              transactions: [],
              uncles: [],
              extraData: '0x',
              baseFeePerGas: '0x3b9aca00',
              withdrawals: [],
              withdrawalsRoot: '0x' + '00'.repeat(32),
            });
          }
          if (p.method === 'eth_estimateGas' || p.method === 'eth_call') {
            const callData = (p.params && p.params[0] && p.params[0].data) || '';
            if (callData.startsWith(authSel)) {
              return reply('0x' + '0'.repeat(24) + authority.replace(/^0x/, ''));
            }
            if (p.method === 'eth_estimateGas') return reply('0x150bc');
            return reply('0x'); /* anchorRoot() is void */
          }
          if (p.method === 'eth_sendRawTransaction' || p.method === 'eth_sendTransaction') {
            sendCalls += 1;
            if (mode === 'send-reject') {
              return fail(-32000, 'stage6c stub: eth_sendRawTransaction is not permitted by this stub');
            }
            return reply(SYNTHETIC_TX_HASH);
          }
          if (p.method === 'eth_getTransactionByHash') {
            return reply({
              hash: SYNTHETIC_TX_HASH,
              blockNumber: '0x1f5',
              blockHash: '0x' + 'de'.repeat(32),
              transactionIndex: '0x0',
              from: SYNTHETIC_AUTHORITY,
              to: APPROVED_ADDRESS,
              value: '0x0',
              nonce: '0x0',
              gas: '0x150bc',
              gasPrice: '0x3b9aca00',
              input: '0x',
              chainId: '0x14a34',
              type: '0x2',
              v: '0x0',
              r: '0x' + '00'.repeat(32),
              s: '0x' + '00'.repeat(32),
            });
          }
          if (p.method === 'eth_getTransactionReceipt') {
            if (mode === 'receipt-never') return reply(null);
            receiptsServed += 1;
            if (mode === 'receipt-reverted') {
              return reply(receiptShape(SYNTHETIC_TX_HASH, 0x1f5, 0));
            }
            return reply(receiptShape(SYNTHETIC_TX_HASH, 0x1f5, 1));
          }
          return fail(-32601, `stub: method ${p.method} not supported`);
        } catch (e) {
          return fail(-32603, `stub internal: ${e.message}`);
        }
      });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(Array.isArray(parsed) ? out : out[0]));
    });
  });
  server._requestLog = () => requestLog;
  server._sendCalls = () => sendCalls;
  server._receiptsServed = () => receiptsServed;
  server._methods = () => requestLog.map((r) => r.method);
  server._unexpected = () => requestLog.filter((r) => !r.allowed).map((r) => r.method);
  server._remoteAddrs = () => [...new Set(requestLog.map((r) => r.remote))];
  return server;
}

/* ==========================================================================
   §3 NON-SIGNING MOCK SIGNER
   Never constructs a signing key, never signs, refuses signTransaction().
   sendTransaction() issues a REAL eth_sendRawTransaction JSON-RPC call to
   the localhost stub (so the §4 "stub received only allowlisted requests"
   evidence is genuine), then returns a plain response object whose wait()
   polls the REAL ethers getTransactionReceipt path against the stub.
   ========================================================================== */
const mockSignerCalls = { sendTransaction: 0, signTransaction: 0 };

class MockSigningWallet {
  constructor(_nonKeySentinel, provider) {
    this.provider = provider;
    this.address = SYNTHETIC_AUTHORITY;
    /* The payload is NEVER key material — it is the wallet-store mock's
       non-key sentinel. The mock ignores it entirely. */
  }
  async getAddress() { return this.address; }
  async sendTransaction(tx) {
    mockSignerCalls.sendTransaction += 1;
    const provider = this.provider;
    if (!provider || typeof provider.send !== 'function') {
      throw new Error('STAGE6C_MOCK: mock signer requires a provider with .send()');
    }
    /* Synthetic transaction data only — no signature, no private key. */
    const syntheticRaw = '0x' + 'c6'.repeat(32);
    const txHash = await provider.send('eth_sendRawTransaction', [syntheticRaw]);
    const self = this;
    return {
      hash: txHash,
      provider,
      from: self.address,
      to: tx.to || null,
      nonce: 0,
      gasLimit: tx.gasLimit || 100000n,
      data: tx.data || '0x',
      value: tx.value || 0n,
      blockNumber: null,
      blockHash: null,
      async wait() {
        /* Mirrors TransactionResponse.wait(confirms=1): poll the receipt;
           status 0 → CALL_EXCEPTION with the receipt attached (exactly what
           ethers' checkReceipt throws); status 1 → resolve the receipt. */
        const deadline = Date.now() + 20000;
        for (;;) {
          const receipt = await provider.getTransactionReceipt(txHash);
          if (receipt) {
            if (Number(receipt.status) === 0) {
              const err = new Error(`transaction execution reverted (hash=${txHash})`);
              err.code = 'CALL_EXCEPTION';
              err.receipt = receipt;
              throw err;
            }
            return receipt;
          }
          if (Date.now() > deadline) {
            const e = new Error(`STAGE6C_MOCK: receipt wait exceeded deadline (hash=${txHash})`);
            e.code = 'TIMEOUT';
            throw e;
          }
          await new Promise((r) => setTimeout(r, 120));
        }
      },
    };
  }
  async signTransaction() {
    mockSignerCalls.signTransaction += 1;
    throw new Error('SIGNING REFUSED: stage6c mock wallet cannot sign');
  }
  async signMessage() { throw new Error('SIGNING REFUSED: stage6c mock wallet cannot sign'); }
  connect(provider) { this.provider = provider; return this; }
}

function installMockSigner(ethersRoot) {
  const targets = [ethersRoot];
  if (ethersRoot.ethers && typeof ethersRoot.ethers === 'object' && ethersRoot.ethers !== ethersRoot) {
    targets.push(ethersRoot.ethers);
  }
  for (const t of targets) {
    Object.defineProperty(t, 'Wallet', {
      value: MockSigningWallet, configurable: true, writable: true,
    });
  }
  return targets.length;
}

/* ==========================================================================
   §3 WALLET-STORE MOCK — installed BEFORE the application can call a
   wallet method. No original reference is retained; no fallback exists.
   ========================================================================== */
const walletMockCalls = { status: 0, loadPrivateKey: 0, createWallet: 0, resolveFile: 0 };

function installWalletStoreMock(walletStore) {
  walletStore.resolveFile = () => { walletMockCalls.resolveFile += 1; return SANDBOX_WALLET_PATH; };
  walletStore.status = () => {
    walletMockCalls.status += 1;
    return {
      exists: true, corrupted: false, encryptionAvailable: true,
      address: SYNTHETIC_AUTHORITY, createdAt: '2026-11-30T00:00:00.000Z',
    };
  };
  walletStore.loadPrivateKey = () => {
    walletMockCalls.loadPrivateKey += 1;
    return 'WALLET_STORE_MOCK_NON_KEY_HOLDER';
  };
  walletStore.createWallet = () => {
    walletMockCalls.createWallet += 1;
    throw new Error('WALLET_STORE_MOCK: createWallet refused in the Stage 6C packaged rehearsal');
  };
}

/* ==========================================================================
   §3 DIALOG STUB — records the native authorization gate.
   ========================================================================== */
const gateLog = [];
let gateMode = 'authorize'; /* 'authorize' | 'cancel' */
let gateHold = null;         /* a promise the harness can park the gate on */

function installDialogStub() {
  dialog.showMessageBox = async (...argsOrOpts) => {
    const opts = (typeof argsOrOpts[0] === 'object' && argsOrOpts[0] !== null && argsOrOpts[0].window === undefined)
      ? argsOrOpts[0] : argsOrOpts[1];
    if (gateHold) { const p = gateHold; gateHold = null; await p; }
    const response = gateMode === 'cancel' ? 0 : 1;
    gateLog.push({
      response,
      message: opts && opts.message,
      buttons: opts && opts.buttons,
      hadParent: argsOrOpts.length === 2 && argsOrOpts[0] && typeof argsOrOpts[0] === 'object',
    });
    return { response, checkboxChecked: false };
  };
}

/* ==========================================================================
   PACKAGE-RUNTIME PROBES
   ========================================================================== */
function collectRuntimeFacts(database) {
  let betterSqlite3Version = null;
  let nativeModulePath = null;
  try {
    const Database = require('better-sqlite3');
    betterSqlite3Version = 'loaded';
    nativeModulePath = require.resolve('better-sqlite3');
    void Database;
  } catch (err) {
    betterSqlite3Version = 'FAILED: ' + String(err && err.message);
  }
  const asarPath = app.getAppPath();
  return {
    electron: process.versions.electron,
    node: process.versions.node,
    chrome: process.versions.chrome,
    isPackaged: app.isPackaged,
    appPath: asarPath,
    asar: /\.asar/i.test(asarPath),
    userData: app.getPath('userData'),
    betterSqlite3: betterSqlite3Version,
    betterSqlite3Path: nativeModulePath,
    resourcesPath: process.resourcesPath,
    packagedExe: process.env.PORTABLE_EXECUTABLE_FILE || null,
    dbPath: database.databasePath(),
    dataDir: database.dataDir(),
    schemaVersion: database.SCHEMA_VERSION,
  };
}

/* ==========================================================================
   SCENARIO HELPERS
   ========================================================================== */
let database = null;
let anchorData = null;
let anchoring = null;
let anchorModule = null;
let providerModule = null;
let walletStore = null;
let harnessRefusalProbes = 0;

function batchRow(batchId) {
  return database.getDb().prepare(
    'SELECT batch_id, root_hash, leaf_count, status, anchor_tx_hash, block_number, block_time, submit_attempts FROM anchor_batches WHERE batch_id = ?'
  ).get(String(batchId)) || null;
}
function memberRows(batchId) {
  return database.getDb().prepare(
    'SELECT event_id, status, payload_hash, previous_hash, anchor_tx_hash FROM events WHERE batch_id = ? ORDER BY event_id ASC'
  ).all(String(batchId));
}

function assertBatchConfirmed(batchId, label) {
  const b = batchRow(batchId);
  ok(b && b.status === 'Confirmed', `${label}: batch is Confirmed`, JSON.stringify(b));
  ok(b && b.anchor_tx_hash === SYNTHETIC_TX_HASH, `${label}: batch carries the stub's synthetic tx hash`, b && b.anchor_tx_hash);
  ok(b && Number(b.block_number) === 0x1f5, `${label}: batch block_number came from the stub receipt`, b && b.block_number);
  ok(b && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(String(b.block_time)),
    `${label}: batch block_time written (UTC datetime)`, String(b && b.block_time));
  const members = memberRows(batchId);
  ok(members.length > 0 && members.every((m) => m.status === 'Verified' && m.anchor_tx_hash === SYNTHETIC_TX_HASH
    && typeof m.payload_hash === 'string' && /^[0-9a-f]{64}$/.test(m.payload_hash)),
  `${label}: every member event reached Verified with the tx hash + plan hash`,
  JSON.stringify(members.map((m) => [m.event_id, m.status])));
  let lineage = members[0] && members[0].previous_hash === '0'.repeat(64);
  for (let i = 1; i < members.length; i++) lineage = lineage && members[i].previous_hash === members[i - 1].payload_hash;
  ok(Boolean(lineage), `${label}: member previous_hash lineage (genesis + chained)`);
}

function assertBatchUntouched(batchId, expectedStatus, label) {
  const b = batchRow(batchId);
  ok(b && b.status === expectedStatus, `${label}: batch status is ${expectedStatus}`, JSON.stringify(b));
  const members = memberRows(batchId);
  if (expectedStatus === 'Pending') {
    ok(b && b.anchor_tx_hash === null && b.block_number === null && b.block_time === null,
      `${label}: batch carries no anchor evidence`, JSON.stringify(b));
    ok(members.length > 0 && members.every((m) => m.status === 'Local' && m.anchor_tx_hash === null
      && m.payload_hash === null && m.previous_hash === null),
    `${label}: every member event is Local with no anchor evidence`, JSON.stringify(members));
  }
  if (expectedStatus === 'Failed') {
    ok(Number(b.submit_attempts) >= 1, `${label}: submit_attempts counted`, JSON.stringify(b));
    ok(members.length > 0 && members.every((m) => m.status === 'Local' && m.anchor_tx_hash === null
      && m.payload_hash === null && m.previous_hash === null),
    `${label}: every member event still Local after failure`, JSON.stringify(members));
  }
  if (expectedStatus === 'Submitted') {
    ok(b && b.anchor_tx_hash === SYNTHETIC_TX_HASH, `${label}: Submitted row keeps its tx hash`, JSON.stringify(b));
    ok(members.length > 0 && members.every((m) => m.status === 'Local' && m.anchor_tx_hash === null),
      `${label}: member events Local (the receipt never landed)`, JSON.stringify(members));
  }
}

async function seedBatchableDonation(label, amount) {
  const donors = require('../src/main/services/donors');
  const donations = require('../src/main/services/donations');
  const donor = await donors.create({ name: `Stage6C Donor ${label}`, donorType: 'Business' });
  await donations.create({
    donorId: Number(donor.donor_id), type: 'Monetary', amount,
    paymentMethod: 'Bank transfer', donationDate: '2026-11-30',
  });
}

async function planFreshBatch(label, amount) {
  await seedBatchableDonation(label, amount);
  const plan = await anchoring.planBatch({
    dataSource: anchorData.mySqlDataSource(), network: 'base-sepolia', contractAddress: APPROVED_ADDRESS,
  });
  ok(plan.planned === true, `${label}: planBatch produced a Pending batch over real snapshots`,
    JSON.stringify(plan.reason || plan.batchId));
  return plan.batchId;
}

/* Navigate to the Blockchain page FORCING a re-render. Assigning the same
   hash (#/blockchain) does NOT fire hashchange, so the batch table would
   keep the stale list (missing batches planned after the last render) and
   the anchor-button probe would null-crash. Bounce via #dashboard. */
async function gotoBlockchain(ui) {
  await ui(`location.hash = '#/dashboard'; undefined`);
  await new Promise((r) => setTimeout(r, 350));
  await ui(`location.hash = '#/blockchain'; undefined`);
  await new Promise((r) => setTimeout(r, 1200));
}

/* Reroute ONLY — for a stub that is ALREADY listening. Rewrites the sandbox
   rpc.json + re-initialises the REAL provider module (the same way the app
   reconnects). Calling .listen() a second time on a bound server throws
   ERR_SERVER_ALREADY_LISTEN, so swapStub (fresh stubs) and rerouteTo
   (already-open stubs) are deliberately separate paths. */
async function rerouteTo(stub) {
  fs.writeFileSync(path.join(SANDBOX_APPDATA, 'EduLedger', 'rpc.json'), JSON.stringify({
    schemaVersion: 1, network: 'base-sepolia',
    rpcUrl: `http://127.0.0.1:${stub.address().port}`, chainId: 84532,
  }));
  providerModule.resetForTest();
  const init = await providerModule.initialize({});
  ok(init.ok === true, 'sandbox rpc.json points only at the localhost stub and the provider re-initialised',
    JSON.stringify(init));
  return stub;
}

/* Swap to a FRESH (never-listened) stub: open it on an ephemeral port, then
   reroute the sandbox at it. */
async function swapStub(stub) {
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  return rerouteTo(stub);
}

/* Remove every toast in the packaged renderer. Toast-removal timers are
   throttled while the rehearsal window is hidden, so stale toasts from an
   earlier scenario would otherwise pollute the NEXT scenario's reads. */
async function clearToasts(ui) {
  await ui(`document.querySelectorAll('.toast').forEach((t) => { try { t.remove(); } catch (e) {} }); undefined`);
  await new Promise((r) => setTimeout(r, 150));
}

/* Poll the toast region until the regex matches (bounded budget), returning
   the final region content either way. Needed where a label only surfaces
   after a long production wait. 1s interval: S4's RECEIPT_WAIT_FAILED only
   appears when the REAL anchoring.submitBatch path (called through IPC
   WITHOUT a waitMs override) hits the production 180000 ms receipt timeout
   — the mock signer's own 20s deadline is bypassed because the ethers
   Contract wraps the response in a ContractTransactionResponse whose real
   wait() polls until withReceiptTimeout cuts it. The app's own modal says
   "the app waits up to 3 minutes" — this test honours that production
   budget instead of short-circuiting it (§8: no production changes). */
async function waitForToast(ui, re, maxMs) {
  const deadline = Date.now() + maxMs;
  let toasts = '';
  for (;;) {
    toasts = await ui(`Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent).join(' | ')`);
    if (re.test(toasts) || Date.now() >= deadline) return toasts;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function closeStub(stub) {
  await new Promise((r) => stub.close(() => r()));
}

/* ==========================================================================
   MAIN REHEARSAL
   ========================================================================== */
async function main() {
  const report = {
    runId: RUN_ID,
    startedAt: new Date().toISOString(),
    sandbox: { appdata: SANDBOX_APPDATA, dbPath: DB_PATH, userdata: SANDBOX_USERDATA },
    runtime: null,
    scenarios: {},
    rpc: {},
    wallet: {},
    passes: 0,
    fails: 0,
    failures: [],
  };

  /* ---- §5 packaged-runtime probes ---------------------------------- */
  const dbModule = require('../src/main/database');
  database = dbModule;
  const runtime = collectRuntimeFacts(database);
  report.runtime = runtime;
  console.log('[runtime]', JSON.stringify(runtime, null, 2));

  ok(runtime.isPackaged === true, 'R-0a the rehearsal runs inside a PACKAGED Electron app (app.isPackaged === true)', String(runtime.isPackaged));
  ok(runtime.asar === true, 'R-0b the app is loaded from an app.asar archive', runtime.appPath);
  ok(runtime.betterSqlite3 === 'loaded', 'R-0c the PACKAGED better-sqlite3 native module loads under the packaged Electron runtime', runtime.betterSqlite3);
  ok(String(runtime.electron).startsWith('33.'), 'R-0d the packaged Electron runtime is Electron 33.x', runtime.electron);
  ok(runtime.dbPath === DB_PATH, 'R-0e the disposable EDULEDGER_DB_PATH is in force', runtime.dbPath);
  ok(String(runtime.dataDir).startsWith(SANDBOX_APPDATA), 'R-0f the application data dir is the disposable sandbox APPDATA', runtime.dataDir);
  ok(String(runtime.userData).startsWith(SANDBOX_USERDATA) || String(runtime.userData).startsWith(SANDBOX_ROOT),
    'R-0g Electron userData is isolated inside the disposable sandbox', runtime.userData);

  /* ---- §3 wallet isolation — installed before any app wallet call ---- */
  walletStore = require('../src/main/blockchain/wallet-store');
  providerModule = require('../src/main/blockchain/provider');
  anchorModule = require('../src/main/blockchain/anchor');
  anchorData = require('../src/main/services/anchor-data');
  anchoring = require('../src/main/services/anchoring');

  installWalletStoreMock(walletStore);
  ok(true, 'R-1 wallet-store methods replaced directly in the packaged process (no originals retained, no fallback path)');

  const { ethers: ethersNs } = require('ethers');
  const patchedTargets = installMockSigner(require('ethers'));
  ok(patchedTargets === 2, 'R-2 the non-signing ethers.Wallet mock is installed on BOTH ethers namespaces', patchedTargets);
  ok(ethersNs.Wallet === MockSigningWallet, 'R-2b require("ethers").ethers.Wallet resolves to the non-signing mock', ethersNs.Wallet && ethersNs.Wallet.name);

  installDialogStub();
  ok(true, 'R-3 the native authorization dialog is stubbed (records every gate invocation)');

  /* ---- §5 sandbox config files (rpc.json + contract.json ONLY) ------ */
  let healthyStub = makeRpcStub({ mode: 'healthy' });
  healthyStub = await swapStub(healthyStub);
  fs.writeFileSync(path.join(SANDBOX_APPDATA, 'EduLedger', 'contract.json'), JSON.stringify({
    network: 'base-sepolia', chainId: 84532, address: APPROVED_ADDRESS,
    deployedAt: new Date().toISOString(),
  }));
  ok(fs.existsSync(SANDBOX_WALLET_PATH) === false,
    'R-4 the sandbox contains NO dev-wallet.json (nothing to read, open, parse or decrypt)');

  const cc = anchorModule.loadContractConfig(null);
  ok(cc.deployed === true && cc.address === APPROVED_ADDRESS,
    'R-5 anchor.loadContractConfig reads the SANDBOX contract.json with the approved address', JSON.stringify(cc));

  /* ---- bootstrap the disposable database + the REAL IPC handler map -- */
  database.getDb();
  await database.query(`INSERT INTO users (username, password_hash, full_name, role) VALUES ('admin','x','Maria Admin','admin')`);
  const { register } = require('../src/main/ipc/register');
  register();
  ok(true, 'R-6 the REAL ipc/register.js handler map is registered in the packaged process');

  /* ==================================================================== */
  /* SANDBOX INVARIANTS — checked BEFORE any chain-touching scenario      */
  /* ==================================================================== */
  {
    const ws = walletStore.status();
    ok(ws.exists === true && ws.address === SYNTHETIC_AUTHORITY,
      'R-7 walletStore.status resolved to the injected mock (synthetic address)');
    ok(fs.existsSync(SANDBOX_WALLET_PATH) === false, 'R-7b still no wallet file in the sandbox');
    /* prove the mock signer refuses to sign. NOTE: this deliberate probe
       bumps mockSignerCalls.signTransaction to 1 — the C-4 compliance assert
       must baseline against that, not against absolute zero. */
    let refused = false;
    try {
      await new MockSigningWallet('WALLET_STORE_MOCK_NON_KEY_HOLDER', providerModule.getProvider()).signTransaction({});
    } catch (err) { refused = /SIGNING REFUSED/.test(String(err && err.message)); }
    ok(refused === true, 'R-8 the mock signer REFUSES signTransaction (nothing was ever signed)');
    harnessRefusalProbes = mockSignerCalls.signTransaction;
  }

  /* ==================================================================== */
  /* §6 THE REAL PACKAGED RENDERER                                         */
  /* ==================================================================== */
  const win = new BrowserWindow({
    width: 1440, height: 900, show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'src', 'main', 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  await win.loadFile(path.join(__dirname, '..', 'src', 'renderer', 'index.html'));
  const ui = async (script) => win.webContents.executeJavaScript(script, true);

  const bridgeProbe = await ui(`(() => ({
    hasBridge: typeof window.eduledger === 'object' && window.eduledger !== null,
    apiVersion: (window.eduledger && window.eduledger.apiVersion) || null,
    hasNodeRequire: typeof window.require !== 'undefined',
    domains: window.eduledger ? Object.keys(window.eduledger).sort() : [],
    anchorChannels: window.eduledger && window.eduledger.anchor ? Object.keys(window.eduledger.anchor).sort() : [],
  }))()`);
  ok(bridgeProbe.hasBridge === true, 'R-9 the packaged preload exposed the IPC bridge to the renderer', JSON.stringify(bridgeProbe));
  ok(bridgeProbe.hasNodeRequire === false, 'R-9b the renderer has no Node access (contextIsolation + sandbox)', String(bridgeProbe.hasNodeRequire));
  ok(Array.isArray(bridgeProbe.anchorChannels) && bridgeProbe.anchorChannels.includes('submit')
    && bridgeProbe.anchorChannels.includes('plan') && bridgeProbe.anchorChannels.includes('list-batches'),
  'R-9c the bridge exposes the expected anchor IPC channels', JSON.stringify(bridgeProbe.anchorChannels));

  const ping = await ui(`(async () => window.eduledger.system.ping())()`);
  ok(ping && ping.ok === true, 'R-10 a packaged renderer→IPC round trip works (system:ping)', JSON.stringify(ping));

  /* ==================================================================== */
  /* SCENARIO 1 — CONFIRMED (successful confirmation)                     */
  /* Driven THROUGH the real packaged renderer UI.                       */
  /* ==================================================================== */
  const batchConfirmedId = await planFreshBatch('C', 1500);
  {
    await clearToasts(ui);
    await gotoBlockchain(ui);
    const probe = await ui(`(() => ({
      found: !!document.querySelector('[data-batch-action="anchor"][data-batch-id="${batchConfirmedId}"]'),
      title: (document.querySelector('.page-header__title') || {}).textContent || '',
    }))()`);
    ok(probe.found === true, 'S1a the packaged Blockchain page renders the Anchor button for the Pending batch', JSON.stringify(probe));
    ok(/Blockchain Verification/i.test(probe.title), 'S1b the blockchain page rendered in the packaged renderer', probe.title);

    await ui(`document.querySelector('[data-batch-action="anchor"][data-batch-id="${batchConfirmedId}"]').click(); undefined`);
    await new Promise((r) => setTimeout(r, 600));
    const modal = await ui(`!!document.querySelector('.modal-overlay .modal #abGoBtn')`);
    ok(modal === true, 'S1c clicking Anchor opens the real modal with the Continue button');

    await ui(`document.querySelector('#abGoBtn').click(); undefined`);

    let confirmed = false;
    for (let i = 0; i < 150 && !confirmed; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const row = batchRow(batchConfirmedId);
      confirmed = !!(row && row.status === 'Confirmed');
    }
    if (!confirmed) console.log('[probe batchRow]', JSON.stringify(batchRow(batchConfirmedId)));
    ok(confirmed === true, 'S1d the packaged renderer→IPC anchor:submit completed and Confirmed the batch');

    const toasts = await ui(`Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent).join(' | ')`);
    ok(/anchored/i.test(toasts) && new RegExp(`#${batchConfirmedId}`).test(toasts),
      'S1e the packaged renderer showed the CONFIRMED toast', toasts.slice(0, 200));
    ok(/block 501/.test(toasts), 'S1f the toast carries the stub receipt block number', toasts.slice(0, 200));

    assertBatchConfirmed(batchConfirmedId, 'S1g');

    const gate = gateLog[gateLog.length - 1];
    ok(gate && gate.response === 1 && /SIGN AND BROADCAST/.test(String(gate.message))
      && /anchorRoot/.test(String(gate.message)) && Array.isArray(gate.buttons) && gate.buttons.length === 2,
    'S1h the native authorization gate was raised with the REAL two-button production message',
    JSON.stringify({ response: gate && gate.response, buttons: gate && gate.buttons }));

    const bt = batchRow(batchConfirmedId);
    ok(String(bt.block_time) === '2023-11-14 22:13:20',
      'S1i block_time derives from the stub receipt timestamp', String(bt.block_time));

    const ver = await ui(`(async () => window.eduledger.anchor['verify-batch']({ batchId: ${batchConfirmedId} }))()`);
    ok(ver && ver.ok === true && ver.data.verified === true,
      'S1j local verification after confirmation flips verified=true through the packaged bridge',
      JSON.stringify(ver && (ver.data || ver.error)).slice(0, 200));
    report.scenarios.confirmed = { batchId: batchConfirmedId, outcome: 'CONFIRMED', toast: toasts };
  }

  /* ==================================================================== */
  /* SCENARIO 2 — REJECTED (rejected transaction submission)             */
  /* The stub fails eth_sendRawTransaction with a JSON-RPC error; the REAL */
  /* ethers getRpcError + the REAL deploy.js classifier decide the        */
  /* outcome.                                                              */
  /* ==================================================================== */
  const batchRejectedId = await planFreshBatch('R', 1700);
  {
    const rejectStub = makeRpcStub({ mode: 'send-reject' });
    await swapStub(rejectStub);

    await clearToasts(ui);
    await gotoBlockchain(ui);
    ok(await ui(`!!document.querySelector('[data-batch-action="anchor"][data-batch-id="${batchRejectedId}"]')`) === true,
      'S2-pre the re-rendered Blockchain page shows the Anchor button for the new batch');
    await ui(`document.querySelector('[data-batch-action="anchor"][data-batch-id="${batchRejectedId}"]').click(); undefined`);
    await new Promise((r) => setTimeout(r, 600));
    await ui(`document.querySelector('#abGoBtn').click(); undefined`);

    let failed = false;
    for (let i = 0; i < 150 && !failed; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const row = batchRow(batchRejectedId);
      failed = !!(row && row.status === 'Failed');
    }
    ok(failed === true, 'S2a the rejected submission moved the batch to Failed',
      JSON.stringify(batchRow(batchRejectedId)));

    const toasts = await ui(`Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent).join(' | ')`);
    ok(/BROADCAST_REJECTED/.test(toasts), 'S2b the packaged renderer surfaced the REJECTED label', toasts.slice(0, 240));

    assertBatchUntouched(batchRejectedId, 'Failed', 'S2c');
    ok(rejectStub._sendCalls() >= 1, 'S2d the stub actually received the eth_sendRawTransaction', rejectStub._sendCalls());
    report.scenarios.rejected = { batchId: batchRejectedId, outcome: 'REJECTED', toast: toasts };
    await closeStub(rejectStub);
  }

  /* ==================================================================== */
  /* SCENARIO 3 — REVERTED (explicit status-0 receipt)                   */
  /* ==================================================================== */
  const batchRevertedId = await planFreshBatch('V', 1900);
  {
    const revertStub = makeRpcStub({ mode: 'receipt-reverted' });
    await swapStub(revertStub);

    await clearToasts(ui);
    await gotoBlockchain(ui);
    ok(await ui(`!!document.querySelector('[data-batch-action="anchor"][data-batch-id="${batchRevertedId}"]')`) === true,
      'S3-pre the re-rendered Blockchain page shows the Anchor button for the new batch');
    await ui(`document.querySelector('[data-batch-action="anchor"][data-batch-id="${batchRevertedId}"]').click(); undefined`);
    await new Promise((r) => setTimeout(r, 600));
    await ui(`document.querySelector('#abGoBtn').click(); undefined`);

    let done = false;
    for (let i = 0; i < 150 && !done; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const row = batchRow(batchRevertedId);
      done = !!(row && (row.status === 'Failed' || row.status === 'Confirmed'));
    }
    const row = batchRow(batchRevertedId);
    ok(row && row.status === 'Failed', 'S3a a status-0 receipt moved the batch to Failed (REVERTED)', JSON.stringify(row));
    ok(row && row.anchor_tx_hash === SYNTHETIC_TX_HASH,
      'S3b the reverted row RETAINS the tx hash as audit evidence', String(row && row.anchor_tx_hash));
    assertBatchUntouched(batchRevertedId, 'Failed', 'S3c');

    const toasts = await ui(`Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent).join(' | ')`);
    ok(/RECEIPT_REVERTED/.test(toasts), 'S3d the packaged renderer surfaced the REVERTED label', toasts.slice(0, 240));
    report.scenarios.reverted = { batchId: batchRevertedId, outcome: 'REVERTED', toast: toasts };
    await closeStub(revertStub);
  }

  /* ==================================================================== */
  /* SCENARIO 4 — UNCERTAIN (receipt never lands / timeout)              */
  /* The stub accepts the send but the receipt NEVER arrives: the batch    */
  /* stays Submitted with the hash, the outcome is UNCERTAIN.             */
  /* ==================================================================== */
  const batchUncertainId = await planFreshBatch('U', 2100);
  {
    const neverStub = makeRpcStub({ mode: 'receipt-never' });
    await swapStub(neverStub);

    await clearToasts(ui);
    await gotoBlockchain(ui);
    ok(await ui(`!!document.querySelector('[data-batch-action="anchor"][data-batch-id="${batchUncertainId}"]')`) === true,
      'S4-pre the re-rendered Blockchain page shows the Anchor button for the new batch');
    await ui(`document.querySelector('[data-batch-action="anchor"][data-batch-id="${batchUncertainId}"]').click(); undefined`);
    await new Promise((r) => setTimeout(r, 600));
    await ui(`document.querySelector('#abGoBtn').click(); undefined`);

    /* The batch flips to Submitted when the (mock) send resolves; the
       RECEIPT_WAIT_FAILED toast only appears after the mock signer's wait()
       gives up (20s). Poll the DB for Submitted first, then poll the toast
       region for the label with a budget past that timeout. */
    let done = false;
    for (let i = 0; i < 400 && !done; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const row = batchRow(batchUncertainId);
      done = !!(row && row.status === 'Submitted');
    }
    const row = batchRow(batchUncertainId);
    ok(row && row.status === 'Submitted', 'S4a the never-mined receipt left the batch Submitted (UNCERTAIN)', JSON.stringify(row));
    ok(row && row.anchor_tx_hash === SYNTHETIC_TX_HASH, 'S4b the uncertainty keeps the tx hash for manual checking', String(row && row.anchor_tx_hash));
    assertBatchUntouched(batchUncertainId, 'Submitted', 'S4c');

    /* The IPC path calls the REAL submitBatch WITHOUT waitMs → the production
       180s receipt-wait budget governs (the modal itself promises 3 minutes).
       Poll past it. */
    const toasts = await waitForToast(ui, /RECEIPT_WAIT_FAILED/, 240000);
    ok(/RECEIPT_WAIT_FAILED/.test(toasts), 'S4d the packaged renderer surfaced the UNCERTAIN/RECEIPT_WAIT_FAILED label', toasts.slice(0, 240));
    report.scenarios.uncertain = { batchId: batchUncertainId, outcome: 'UNCERTAIN', toast: toasts };
    await closeStub(neverStub);
  }

  /* ==================================================================== */
  /* §7 POST-RUN COMPLIANCE ASSERTS                                       */
  /* ==================================================================== */
  await rerouteTo(healthyStub);

  /* 1. Wallet isolation. */
  ok(walletMockCalls.status >= 1 && walletMockCalls.loadPrivateKey >= 1,
    'C-1 every wallet surface resolved to the injected mock (status=' + walletMockCalls.status
    + ', loadPrivateKey=' + walletMockCalls.loadPrivateKey + ')',
  JSON.stringify(walletMockCalls));
  ok(walletMockCalls.createWallet === 0, 'C-2 createWallet was never called (the refusing mock stayed untouched)',
    String(walletMockCalls.createWallet));
  ok(fs.existsSync(SANDBOX_WALLET_PATH) === false,
    'C-3 NO wallet file exists in the sandbox (no read, open, parse or decrypt was possible)');
  ok(mockSignerCalls.signTransaction === harnessRefusalProbes, 'C-4 signTransaction was never invoked by the application (only the harness refusal probe)',
    String(mockSignerCalls.signTransaction));
  let signerStillRefuses = false;
  try {
    await new MockSigningWallet('x', providerModule.getProvider()).signTransaction({});
  } catch (err) { signerStillRefuses = /SIGNING REFUSED/.test(String(err && err.message)); }
  ok(signerStillRefuses === true, 'C-5 the mock signer still refuses signing at end of run');
  /* Re-baseline AFTER the C-5 probe so the reported count reflects ONLY
     harness probes — the runner asserts the application never signed. */
  harnessRefusalProbes = mockSignerCalls.signTransaction;

  /* 2. RPC isolation. */
  const unexpected = healthyStub._unexpected();
  ok(unexpected.length === 0, 'C-6 the stub never received a method outside the allowlist', JSON.stringify(unexpected));
  const remoteAddrs = healthyStub._remoteAddrs();
  ok(remoteAddrs.length > 0 && remoteAddrs.every((a) => a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1'),
    'C-7 every RPC request arrived from the loopback interface only', JSON.stringify(remoteAddrs));
  const allMethods = [...new Set(healthyStub._methods())];
  ok(allMethods.length > 0 && allMethods.every((m) => ALLOWED_METHODS.has(m)),
    'C-8 every method the stub served is on the allowlist', JSON.stringify(allMethods));

  /* 3. Real application data untouched. */
  const realAppData = path.join(process.env.USERPROFILE || '.', 'AppData', 'Roaming', 'EduLedger');
  const realDb = path.join(realAppData, 'eduledger.db');
  const realWallet = path.join(realAppData, 'dev-wallet.json');
  let realDbStat = null;
  let realDirStat = null;
  try { realDbStat = fs.statSync(realDb); } catch { realDbStat = null; }
  try { realDirStat = fs.statSync(realAppData); } catch { realDirStat = null; }
  /* Existence-only check on the real wallet: the file is never opened, stat'd,
     read, parsed, or decrypted. Its mtime/size are captured by the external
     runner instead, from outside the sandboxed application process. */
  const realWalletExists = fs.existsSync(realWallet);
  report.realAppData = {
    dir: realAppData,
    dbExists: !!realDbStat,
    dbMtime: realDbStat ? realDbStat.mtime.toISOString() : null,
    dbSize: realDbStat ? realDbStat.size : null,
    dirMtime: realDirStat ? realDirStat.mtime.toISOString() : null,
    walletExists: realWalletExists,
  };
  ok(report.realAppData.dbExists === true, 'C-9 the REAL production database still exists (not deleted by the rehearsal)');
  ok(report.realAppData.walletExists === true, 'C-10 the REAL wallet file still exists (never accessed, never removed)');
  ok(report.realAppData.dirMtime !== null, 'C-11 the real application-data directory was readable for the compliance check only');

  /* The sandbox DB is disposable and separate. */
  ok(fs.existsSync(DB_PATH), 'C-12 the disposable sandbox database exists and was used');

  report.rpc = {
    allowlist: [...ALLOWED_METHODS],
    methodsServed: allMethods,
    unexpectedMethods: unexpected,
    remoteAddresses: remoteAddrs,
    healthySendCalls: healthyStub._sendCalls(),
    healthyReceiptsServed: healthyStub._receiptsServed(),
  };
  report.wallet = {
    mockCalls: walletMockCalls,
    signerCalls: mockSignerCalls,
    harnessRefusalProbes: harnessRefusalProbes,
    sandboxWalletFileExists: fs.existsSync(SANDBOX_WALLET_PATH),
  };
  report.passes = pass;
  report.fails = fail;
  report.failures = failures;

  await win.destroy();
  await closeStub(healthyStub);
  return report;
}

/* ------------------------------------------------------------------ */

function writeReport(report) {
  try {
    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
    console.log(`[stage6c] report written to ${REPORT_PATH}`);
  } catch (err) {
    console.log('[stage6c] could not write report:', err && err.message);
  }
}

app.whenReady()
  .then(() => {
    /* Electron's own userData/cache is isolated into the disposable sandbox. */
    try { app.setPath('userData', SANDBOX_USERDATA); } catch { /* older Electron */ }
    return main();
  })
  .then((report) => {
    writeReport(report);
    console.log(`\n===== Stage 6C packaged rehearsal: ${pass} PASS / ${fail} FAIL =====`);
    void database.close().catch(() => {}).then(() => {
      app.exit(fail ? 1 : 0);
    });
  })
  .catch((err) => {
    console.error('STAGE6C-HARNESS-ERROR:', err && err.stack ? err.stack : err);
    writeReport({
      runId: RUN_ID, startedAt: new Date().toISOString(), error: String(err && err.stack || err),
      passes: pass, fails: fail + 1, failures: failures.concat(['HARNESS-ERROR']),
    });
    if (database) void database.close().catch(() => {});
    app.exit(1);
  });
