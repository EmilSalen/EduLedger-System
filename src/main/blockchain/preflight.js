/* ==========================================================================
   EduLedger — anchoring preflight (MAIN process only). Stage 6A.
   Read-only pre-broadcast safety checks for ONE planned anchorRoot(root)
   submission. Everything here is RPC-read-only by construction:

     * anchorAuthority()   — contract read (eth_call)
     * getBalance(addr)    — eth_getBalance
     * estimateGas(tx)     — eth_estimateGas (a simulation; reverts surface)
     * getFeeData()        — eth_gasPrice / eth_blockNumber
     * anchorRoot.staticCall(root) — a full simulation eth_call; its result
       is discarded. It can NOT broadcast anything and never touches a
       signer.

   No wallet files, no signer, no private key, no transaction submission,
   no database access, no fs access. Every check is dependency-injected so
   tests can drive all scenarios without a network. The caller decides what
   a failed check means — this module throws AnchoringError with a stable
   label and the batch's Pending state is untouched by construction (no
   caller of this module writes status).
   ========================================================================== */

const anchoring = require('../services/anchoring');

const { ethers } = require('ethers');

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX64_RE = /^[0-9a-fA-F]{64}$/;
const ROOT_RE = /^(0x)?[0-9a-fA-F]{64}$/;

/* Safety margin over the estimated tx cost: with Base Sepolia's volatile
   gas prices the estimate can drift upward between preflight and broadcast;
   without a margin a just-passing balance would produce an on-chain
   insufficient-funds failure (an uncertain out-of-gas situation we are
   trying to prevent). 20% is the standard headroom used by CLI tooling. */
const BALANCE_HEADROOM_NUM = 120n; /* 120% of estimated cost */
const BALANCE_HEADROOM_DEN = 100n;

const stop = (label, detail) => { throw new anchoring.AnchoringError(label, detail); };

function normalizeRoot(input) {
  if (typeof input !== 'string') stop('PREFLIGHT_ROOT_INVALID', 'root must be a hex string');
  const m = ROOT_RE.exec(input.trim());
  if (!m) stop('PREFLIGHT_ROOT_INVALID', 'root must be exactly 32 bytes of hex (64 hex chars)');
  return '0x' + input.trim().replace(/^0x/, '').toLowerCase();
}

/* ethers v6 revert-reason extraction. Prefers the typed custom error
   (AlreadyAnchored(bytes32,uint64) / NotAuthority(address) / EmptyRoot() /
   TimestampOutOfRange(uint256)) from the approved ABI, falls back to the
   raw reason string. Anything unparseable still yields a readable string —
   a preflight failure must never become an opaque crash. */
function describeRevert(err, iface) {
  const msg = String((err && err.message) || err);
  try {
    /* ethers v6 wraps reverts: message is
       "execution reverted (custom error: <sig>...)" etc. */
    if (err && err.revert && err.revert.args) {
      const sig = err.revert.name || 'unknown';
      const args = Array.from(err.revert.args).map((a) => String(a)).join(', ');
      return sig.length ? `${sig}(${args})` : msg;
    }
    if (iface) {
      /* try decoding an Error(string) reason embedded in data */
      if (err && err.data && typeof err.data === 'string' && err.data !== '0x') {
        try {
          const parsed = iface.parseError(err.data);
          if (parsed && parsed.name) return `${parsed.name}(${Array.from(parsed.args || []).map((a) => String(a)).join(', ')})`;
        } catch { /* fall through to raw message */ }
      }
    }
  } catch { /* fall through */ }
  return msg;
}

/* ------------------------------------------------------------------ */
/* The preflight                                                        */
/* ------------------------------------------------------------------ */

/* All parameters injected; nothing here reaches for fs / wallet files /
   the DB / a live provider on its own.

     submitter      — the address the tx WOULD be sent from (public only)
     rootHex        — the root the tx WOULD anchor (0x + 64 hex)
     provider       — read-only ethers Provider (getBalance, estimateGas,
                      getFeeData). Never a signer.
     contract       — read-side contract handle. Two surfaces:
                        anchorAuthority() -> Promise<address string>
                        anchorRoot(rootHex) — MUST be the ethers Contract
                        built WITHOUT a signer (a provider-only connect),
                        whose .staticCall(rootHex) performs a simulation.
     fromAddress    — the address estimateGas/staticCall should simulate
                      from (same as submitter; contracts built on a provider
                      cannot infer a from).
     data           — the ABI-encoded anchorRoot(root) calldata, used for
                      estimateGas.
     iface          — ethers Interface over the approved ABI (revert decode)

   Resolves { ok:true, details } or THROWS AnchoringError whose label is one
   of (all prefixed PREFLIGHT_):
     AUTHORITY_MISMATCH | AUTHORITY_READ_FAILED
     BALANCE_READ_FAILED | INSUFFICIENT_BALANCE
     GAS_ESTIMATE_FAILED | FEE_DATA_FAILED | INSUFFICIENT_FUNDS_FOR_GAS
     SIMULATION_REVERT | SIMULATION_FAILED | RPC_FAILURE (per-call) */
async function runPreflight({
  submitter, rootHex, provider, contract, fromAddress = null, data = null, iface = null,
}) {
  /* ---- input validation (fail closed before any RPC) ---------------- */
  if (!submitter || !ADDRESS_RE.test(submitter)) {
    stop('PREFLIGHT_SUBMITTER_INVALID', 'submitter must be a 0x + 40-hex address');
  }
  if (!rootHex || !ROOT_RE.test(rootHex)) {
    stop('PREFLIGHT_ROOT_INVALID', 'root must be 32 bytes of hex (0x prefix optional)');
  }
  const normRoot = '0x' + rootHex.replace(/^0x/, '').toLowerCase();
  if (!provider) stop('PREFLIGHT_PROVIDER_MISSING', 'a read-only provider is required');
  if (!contract || typeof contract.anchorAuthority !== 'function') {
    stop('PREFLIGHT_CONTRACT_MISSING', 'a read-side contract handle with anchorAuthority() is required');
  }
  if (typeof contract.anchorRoot === 'function' && typeof contract.anchorRoot.staticCall !== 'function') {
    stop('PREFLIGHT_CONTRACT_INVALID', 'contract.anchorRoot must expose .staticCall for simulation');
  }

  const from = fromAddress || submitter;
  const details = {
    submitter: submitter.toLowerCase(),
    root: normRoot,
    authority: null,
    balanceWei: null,
    gasEstimate: null,
    maxCostWei: null,
    simulated: false,
  };

  /* ---- 1. authority: contract's anchorAuthority() vs submitter ------ */
  let authority = null;
  try {
    authority = await contract.anchorAuthority();
    if (!authority || !ADDRESS_RE.test(authority)) {
      stop('AUTHORITY_READ_FAILED', `anchorAuthority() returned ${String(authority)}`);
    }
  } catch (err) {
    if (err instanceof anchoring.AnchoringError) throw err;
    if (err && err.message && /^PREFLIGHT_ROOT_INVALID/.test(err.message)) throw err;
    stop('AUTHORITY_READ_FAILED', `could not read anchorAuthority(): ${String((err && err.message) || err)}`);
  }
  details.authority = authority.toLowerCase();
  if (details.authority !== submitter.toLowerCase()) {
    stop(
      'AUTHORITY_MISMATCH',
      `wallet ${submitter} is NOT the contract authority ${authority} — ` +
      'a broadcast would revert with NotAuthority. Create/restore the authorized wallet, ' +
      'or update contract.json to a deployment whose authority matches.',
    );
  }
  details.authorityCheck = 'pass';

  /* ---- 2. funds: submitter balance vs estimated tx cost ------------- */
  let balanceWei = null;
  try {
    balanceWei = await provider.getBalance(submitter);
  } catch (err) {
    if (err && err.message && /INSUFFICIENT_BALANCE|INSUFFICIENT_FUNDS/.test(err.message)) throw err;
    stop('BALANCE_READ_FAILED', `could not read balance for ${submitter}: ${String((err && err.message) || err)}`);
  }
  details.balanceWei = balanceWei === null ? null : balanceWei.toString();

  /* ---- 3. gas: estimateGas + fee data -> max cost ------------------- */
  let gasEstimate = null;
  try {
    gasEstimate = await provider.estimateGas({
      from,
      to: contract.target || contract.address,
      data,
    });
  } catch (err) {
    /* estimateGas runs a simulation — a revert here is a REAL revert with a
       real reason, not a transport problem. Prefer the revert description. */
    const reason = describeRevert(err, iface);
    stop('GAS_ESTIMATE_FAILED', `estimateGas reverted or failed: ${reason}`);
  }
  details.gasEstimate = gasEstimate.toString();

  let fee = null;
  try {
    fee = await provider.getFeeData();
  } catch (err) {
    stop('FEE_DATA_FAILED', `could not read fee data: ${String((err && err.message) || err)}`);
  }
  /* EIP-1559 fields when present, legacy gasPrice otherwise. Take the max
     of the two fee paths so a pre-1559 or post-1559 node both pass. */
  const maxFee = (fee.maxFeePerGas !== null && fee.maxFeePerGas !== undefined)
    ? fee.maxFeePerGas
    : (fee.gasPrice !== null && fee.gasPrice !== undefined ? fee.gasPrice : null);
  if (maxFee === null) {
    stop('FEE_DATA_FAILED', 'provider returned no maxFeePerGas and no gasPrice');
  }
  const txCostWei = gasEstimate * maxFee;
  const requiredWei = (txCostWei * BALANCE_HEADROOM_NUM) / BALANCE_HEADROOM_DEN;
  details.maxCostWei = txCostWei.toString();
  details.requiredWei = requiredWei.toString();

  if (balanceWei < requiredWei) {
    stop(
      'INSUFFICIENT_BALANCE',
      `wallet balance ${balanceWei.toString()} wei is below the estimated tx cost ×1.2 ` +
      `(${requiredWei.toString()} wei = gas ${gasEstimate.toString()} × maxFee ${maxFee.toString()} wei). ` +
      'Fund the wallet (Base Sepolia test ETH) before anchoring.',
    );
  }
  details.balanceCheck = 'pass';

  /* ---- 4. simulation: anchorRoot.staticCall(root) ------------------- */
  try {
    await contract.anchorRoot.staticCall(normRoot, { from });
    details.simulated = true;
  } catch (err) {
    stop('SIMULATION_REVERT', `anchorRoot simulation reverted: ${describeRevert(err, iface)}`);
  }
  details.simulationCheck = 'pass';

  return { ok: true, details };
}

/* Builds a read-side contract + interface + calldata from the approved ABI
   and an initialized provider. Centralizes the "abi + address + provider,
   no signer" wiring both the app seam and the CLI seam need, so neither has
   to duplicate it. Returns { contract, iface, data }.

   address — contract address (string)       provider — ethers Provider
   rootHex — planned root (0x + 64 hex) */
function buildPreflightContext({ address, rootHex, provider, ethersLib = ethers }) {
  if (!address || !ADDRESS_RE.test(address)) {
    stop('PREFLIGHT_CONTRACT_MISSING', 'contract address is missing or malformed');
  }
  const normRoot = normalizeRoot(rootHex);
  const abi = require('./anchor').loadApprovedAbi();
  const iface = new ethersLib.Interface(abi);
  const contract = new ethersLib.Contract(address, abi, provider);
  const data = iface.encodeFunctionData('anchorRoot', [normRoot]);
  return { contract, iface, data };
}

module.exports = {
  runPreflight,
  buildPreflightContext,
  describeRevert,
  BALANCE_HEADROOM_NUM,
  BALANCE_HEADROOM_DEN,
};
