/* ==========================================================================
   EduLedger — read-only contract client (MAIN process only).
   Wraps the approved EduLedgerAnchor ABI in an ethers Contract bound to a
   provider ONLY — a signer is structurally impossible here (correction 3:
   no transaction surface exists in Stage 3B).

   Every read re-verifies raw eth_chainId (fail closed) BEFORE issuing the
   call, and carries a per-call timeout. The contract address comes from
   %APPDATA%\EduLedger\contract.json, written only by a deployment task that
   does not exist yet — until then every read reports CONTRACT_NOT_DEPLOYED.
   ========================================================================== */

const fs = require('fs');
const path = require('path');
const providerModule = require('./provider');

const CONTRACT_FILE = 'contract.json';
const READ_TIMEOUT_MS = 15000;
const ROOT_RE = /^(0x)?([0-9a-fA-F]{64})$/;

const ABI_PATH = path.join(__dirname, 'artifacts', 'EduLedgerAnchor.abi.json');

function loadApprovedAbi() {
  const wrapper = JSON.parse(fs.readFileSync(ABI_PATH, 'utf8'));
  if (!Array.isArray(wrapper.abi) || wrapper.abi.length === 0) {
    throw new Error('ABI_COPY_INVALID: approved ABI copy is empty or malformed');
  }
  return wrapper.abi;
}

function contractConfigPath(dataDir = null) {
  if (dataDir) return path.join(dataDir, CONTRACT_FILE);
  const base = process.env.APPDATA || path.join(process.env.USERPROFILE || '.', 'AppData', 'Roaming');
  return path.join(base, 'EduLedger', CONTRACT_FILE);
}

/* Deployment record is optional until the deployment task runs. */
function loadContractConfig(dataDir = null) {
  const file = contractConfigPath(dataDir);
  if (!fs.existsSync(file)) {
    return { deployed: false, error: 'CONTRACT_NOT_DEPLOYED: no contract.json (deployment has not happened)' };
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { deployed: false, error: 'CONTRACT_CONFIG_INVALID: contract.json is not valid JSON' };
  }
  if (raw.network !== providerModule.EXPECTED_NETWORK_NAME || Number(raw.chainId) !== 84532) {
    return { deployed: false, error: 'CONTRACT_CONFIG_NETWORK_MISMATCH: contract.json is not a Base Sepolia record' };
  }
  if (typeof raw.address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(raw.address)) {
    return { deployed: false, error: 'CONTRACT_CONFIG_INVALID: contract.json has no valid address' };
  }
  return { deployed: true, address: raw.address, deployedAt: raw.deployedAt || null,
    approvedCreationSha256: raw.approvedCreationSha256 || null,
    approvedRuntimeSha256: raw.approvedRuntimeSha256 || null };
}

/* Normalize a user-supplied root to strict 32-byte lowercase hex with 0x.
   Accepts both "ab…c" and "0xab…c" (64 hex chars each); group 2 is the pure
   hex body, which is why the prefix form can never degrade to "0x". */
function normalizeRoot(input) {
  if (typeof input !== 'string') throw new Error('ROOT_INVALID: root must be a hex string');
  const m = ROOT_RE.exec(input.trim());
  if (!m) throw new Error('ROOT_INVALID: root must be exactly 32 bytes of hex (64 hex chars)');
  return '0x' + m[2].toLowerCase();
}

/* Timer is cleared when the wrapped promise settles first so completed reads
   leave no pending timer behind; timeout behavior is unchanged. */
const withTimeout = (promise, ms, label) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`${label}_TIMEOUT: exceeded ${ms}ms`)), ms);
  promise.then(
    (v) => { clearTimeout(timer); resolve(v); },
    (e) => { clearTimeout(timer); reject(e); },
  );
});

/* Lazy singleton — rebuilt on demand so a blocked provider never leaves a
   stale contract object reachable. */
let contract = null;
let contractAddress = null;

function getReadContract({ ethers = null, dataDir = null } = {}) {
  const eth = ethers || require('ethers');
  const cc = loadContractConfig(dataDir);
  if (!cc.deployed) throw new Error(cc.error);
  if (!contract || contractAddress !== cc.address) {
    contract = new eth.Contract(cc.address, loadApprovedAbi(), providerModule.getProvider());
    contractAddress = cc.address;
  }
  return contract;
}

/* ------------------------------------------------------------------ */
/* The three approved reads. Each: identity re-check → call → timeout. */
/* ------------------------------------------------------------------ */

async function getAnchorAuthority() {
  await providerModule.assertNetworkIdentity();
  const c = getReadContract();
  const addr = await withTimeout(c.anchorAuthority(), READ_TIMEOUT_MS, 'READ');
  return { authority: addr };
}

async function getIsAnchored(root) {
  const norm = normalizeRoot(root);
  await providerModule.assertNetworkIdentity();
  const c = getReadContract();
  const v = await withTimeout(c.isAnchored(norm), READ_TIMEOUT_MS, 'READ');
  return { root: norm, isAnchored: Boolean(v) };
}

async function getAnchoredTimestamp(root) {
  const norm = normalizeRoot(root);
  await providerModule.assertNetworkIdentity();
  const c = getReadContract();
  const raw = await withTimeout(c.anchoredTimestamp(norm), READ_TIMEOUT_MS, 'READ');
  return { root: norm, anchoredTimestamp: raw.toString(), anchored: raw !== 0n };
}

/* Combined convenience for the UI's root lookup. */
async function lookupRoot(root) {
  const norm = normalizeRoot(root);
  const authority = (await getAnchorAuthority()).authority;
  const anchoredRes = await getIsAnchored(norm);
  const tsRes = await getAnchoredTimestamp(norm);
  return {
    root: norm,
    authority,
    isAnchored: anchoredRes.isAnchored,
    anchoredTimestamp: tsRes.anchored ? tsRes.anchoredTimestamp : null,
  };
}

function resetForTest() { contract = null; contractAddress = null; }

module.exports = {
  loadApprovedAbi,
  loadContractConfig,
  contractConfigPath,
  normalizeRoot,
  getReadContract,
  getAnchorAuthority,
  getIsAnchored,
  getAnchoredTimestamp,
  lookupRoot,
  resetForTest,
  READ_TIMEOUT_MS,
};
