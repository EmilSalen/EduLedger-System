/* ==========================================================================
   EduLedger — Base Sepolia provider (MAIN process only).
   Builds an ethers v6 JsonRpcProvider from %APPDATA%\EduLedger\rpc.json and
   verifies network identity FAIL-CLOSED with an EXPLICIT raw eth_chainId
   call (correction 1): staticNetwork stops ethers from silently adopting a
   changed chain, and eth_chainId is checked byte-for-byte against the
   expected 84532 (Base Sepolia) BEFORE any chain operation. A provider in
   the blocked state refuses every operation with a labeled error.
   No chain contact happens at require time — only when initialize() is
   called by an explicit user/main-process action.
   ========================================================================== */

const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');

const EXPECTED_CHAIN_ID = 84532n; /* Base Sepolia */
const EXPECTED_NETWORK_NAME = 'base-sepolia';
const SCHEMA_VERSION = 1;
const CONNECT_ATTEMPTS = 3;
const RETRY_DELAY_MS = 500;

function configPath(dataDir = null) {
  if (dataDir) return path.join(dataDir, 'rpc.json');
  const base = process.env.APPDATA || path.join(process.env.USERPROFILE || '.', 'AppData', 'Roaming');
  return path.join(base, 'EduLedger', 'rpc.json');
}

function loadConfig(dataDir = null) {
  const file = configPath(dataDir);
  if (!fs.existsSync(file)) {
    return { configured: false, error: `RPC_NOT_CONFIGURED: no rpc.json at ${file}` };
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { configured: false, error: 'RPC_CONFIG_INVALID: rpc.json is not valid JSON' };
  }
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    return { configured: false, error: `RPC_CONFIG_UNSUPPORTED: schemaVersion ${raw.schemaVersion} (expected ${SCHEMA_VERSION})` };
  }
  if (raw.network !== EXPECTED_NETWORK_NAME) {
    return { configured: false, error: `RPC_CONFIG_NETWORK_MISMATCH: network "${raw.network}" (expected "${EXPECTED_NETWORK_NAME}")` };
  }
  if (typeof raw.rpcUrl !== 'string' || !/^https?:\/\//.test(raw.rpcUrl)) {
    return { configured: false, error: 'RPC_CONFIG_INVALID: rpcUrl must be an http(s) URL' };
  }
  if (raw.chainId !== 84532) {
    return { configured: false, error: `RPC_CONFIG_CHAIN_MISMATCH: chainId ${raw.chainId} (expected 84532)` };
  }
  return { configured: true, rpcUrl: raw.rpcUrl };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Raw JSON-RPC over HTTP, independent of ethers — the explicit eth_chainId
   check mandated by the approval. Never returns a resolved chain that was
   not verified by THIS function. */
async function rawEthChainId(rpcUrl, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    if (!body || typeof body.result !== 'string' || !/^0x[0-9a-fA-F]+$/.test(body.result)) {
      throw new Error('malformed eth_chainId response');
    }
    return BigInt(body.result);
  } finally {
    clearTimeout(timer);
  }
}

/* Stateful module: initialize() builds+verifies; accessors refuse until it
   succeeds. All failures leave state = blocked with a labeled reason. */
let state = {
  provider: null,
  connected: false,
  blockedReason: 'PROVIDER_NOT_INITIALIZED: initialize() has not run',
  chainId: null,
  networkName: null,
};

async function initialize({ dataDir = null, ethersOverride = null } = {}) {
  const eth = ethersOverride || ethers;
  const cfg = loadConfig(dataDir);
  if (!cfg.configured) {
    state = { provider: null, connected: false, blockedReason: cfg.error, chainId: null, networkName: null };
    return { ok: false, blockedReason: cfg.error };
  }

  let lastErr = null;
  for (let attempt = 1; attempt <= CONNECT_ATTEMPTS; attempt++) {
    try {
      const chainId = await rawEthChainId(cfg.rpcUrl);
      if (chainId !== EXPECTED_CHAIN_ID) {
        const reason = `CHAIN_MISMATCH: RPC reports chainId ${chainId}, expected ${EXPECTED_CHAIN_ID} (${EXPECTED_NETWORK_NAME})`;
        state = { provider: null, connected: false, blockedReason: reason, chainId: chainId.toString(), networkName: null };
        return { ok: false, blockedReason: reason };
      }
      /* Identity proven — now build ethers with staticNetwork (no silent
         switching) and a matching Network object. */
      const network = new eth.Network(EXPECTED_NETWORK_NAME, EXPECTED_CHAIN_ID);
      state = {
        provider: new eth.JsonRpcProvider(cfg.rpcUrl, network, { staticNetwork: true }),
        connected: true,
        blockedReason: null,
        chainId: EXPECTED_CHAIN_ID.toString(),
        networkName: EXPECTED_NETWORK_NAME,
      };
      return { ok: true, chainId: EXPECTED_CHAIN_ID.toString(), networkName: EXPECTED_NETWORK_NAME };
    } catch (err) {
      lastErr = err;
      if (attempt < CONNECT_ATTEMPTS) await sleep(RETRY_DELAY_MS * attempt);
    }
  }
  const reason = `RPC_UNREACHABLE: eth_chainId failed after ${CONNECT_ATTEMPTS} attempts (${lastErr ? lastErr.message : 'unknown'})`;
  state = { provider: null, connected: false, blockedReason: reason, chainId: null, networkName: null };
  return { ok: false, blockedReason: reason };
}

/* Re-verify identity cheaply before sensitive operations. Throws (fail
   closed) unless a fresh raw eth_chainId still reports 84532. */
async function assertNetworkIdentity(timeoutMs = 10000) {
  if (!state.connected || !state.provider) {
    throw new Error(state.blockedReason || 'PROVIDER_BLOCKED: no provider');
  }
  const cfg = loadConfig();
  if (!cfg.configured) throw new Error(cfg.error);
  const chainId = await rawEthChainId(cfg.rpcUrl, timeoutMs);
  if (chainId !== EXPECTED_CHAIN_ID) {
    block(`CHAIN_MISMATCH: RPC now reports chainId ${chainId}, expected ${EXPECTED_CHAIN_ID}`);
  }
  return chainId;
}

function block(reason) {
  state = { provider: null, connected: false, blockedReason: reason, chainId: null, networkName: null };
  throw new Error(reason);
}

function getProvider() {
  if (!state.connected || !state.provider) {
    throw new Error(state.blockedReason || 'PROVIDER_BLOCKED');
  }
  return state.provider;
}

function currentStatus() {
  return {
    connected: state.connected,
    chainId: state.chainId,
    networkName: state.networkName,
    blockedReason: state.blockedReason,
    expectedChainId: EXPECTED_CHAIN_ID.toString(),
  };
}

function resetForTest() {
  state = { provider: null, connected: false, blockedReason: 'PROVIDER_NOT_INITIALIZED: initialize() has not run', chainId: null, networkName: null };
}

module.exports = {
  EXPECTED_CHAIN_ID,
  EXPECTED_NETWORK_NAME,
  configPath,
  loadConfig,
  rawEthChainId,
  initialize,
  assertNetworkIdentity,
  getProvider,
  currentStatus,
  resetForTest,
};
