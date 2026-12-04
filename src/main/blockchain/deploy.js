/* ==========================================================================
   EduLedger — Stage 3B-5 deployment tooling logic (MAIN process only).
   All deployment-tooling logic lives here so it can be exercised offline by
   scripts/test-deploy-tooling.js with injected fakes. scripts/deploy-anchor.js
   is a thin Electron launcher (safeStorage key decryption requires the main
   process); scripts/verify-anchor.js is a read-only plain-node CLIENT.

   NOTHING in this module contacts a network, reads a private key, or writes
   to any user directory at require time — every network/file/key action is a
   function invoked only by a deliberate caller.

   SAFEGUARD MAP (approved Stage 3B-5 plan):
     A. verifyApprovedArtifact / validateImmutableReferences / maskRuntime /
        verifyMaskedRuntime / runOfflinePreflight (+ build reproduction)
     B. validateBudget  (no defaults, no clamping — STOP on any excess)
     C. checkNonceAndPredictAddress (latest vs pending, occupancy)
     D. verifyDeploymentProvenance + SingleBroadcastGuard + broadcastOnceGuarded
        + productionBroadcastWaiter (never rebroadcast; the accepted tx hash
        survives every receipt-wait failure; transport ambiguity is
        UNCERTAIN, never REJECTED)
     F. verification reads (masked runtime, authority, fresh root) live ONLY
        inside finalizeDeployment — a single authoritative implementation
     E. writeContractConfigAtomic (exclusive tmp, no-overwrite, own-file cleanup)
        — invoked ONLY from finalizeDeployment, strictly AFTER every
        verification step (provenance, runtime, authority, fresh root,
        identity reconfirmation) has passed. A failed verification can never
        leave a freshly written contract.json, and a pre-existing one is
        never overwritten.
   Every failure path throws StopError with a stable label; there is no
   fallback, clamping, or partial state. classifyDeploymentFailure +
   RECOVERY_GUIDANCE map every post-signing failure class to explicit
   operator guidance (never rebroadcast; no on-chain rollback) across all
   five outcomes: PRE_BROADCAST, REJECTED, UNCERTAIN,
   CONFIRMED_BUT_UNVERIFIED, CONFIRMED_BUT_CONFIG_UNWRITTEN.
   ========================================================================== */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const providerModule = require('./provider');
const anchor = require('./anchor');

/* ------------------------------------------------------------------ */
/* Approved record (BYTECODE-SENTINEL-APPROVAL.md Section 3, Task 4G). */
/* ------------------------------------------------------------------ */

const APPROVED = {
  artifactFileSha256: 'fc7b1fd3964da1686604b81cbc4b1c378aabaf9f0772adf4db7b7438fba44b9c',
  creationSha256: 'c34803fbb95b547f04a460270d1396f01fb4d73da70ed825a34522f0d5220657',
  runtimeSha256: '429595a475db2cb8661a2e2cf0b2bcb7360be8e4b485f51045569a0235e789fd',
  creationBytes: 817,
  runtimeBytes: 767,
  /* Narrow approval scope: exactly these offsets, exactly these bytes.
     terminator/terminatorOffset bind each sentinel to the approved context
     (after an unconditional RETURN / JUMP). */
  sentinels: [
    { region: 'creation', length: 817, byte: 0xfe, offset: 49, terminator: 0xf3, terminatorOffset: 48 },
    { region: 'runtime', length: 767, byte: 0xfe, offset: 713, terminator: 0x56, terminatorOffset: 712 },
  ],
};

/* blockchain/ -> main/ -> src/ -> EduLedger-Desktop/ -> C:\Users\ejsal\ */
const CONTRACTS_DIR = path.join(__dirname, '..', '..', '..', '..', 'EduLedger-Contracts');
const DEFAULT_ARTIFACT_PATH = path.join(CONTRACTS_DIR, 'out', 'EduLedgerAnchor.sol', 'EduLedgerAnchor.json');

const READ_TIMEOUT_MS = 30000;
const DEPLOY_TX_WAIT_MS = 180000;

class StopError extends Error {
  constructor(label, detail) {
    super(`${label}: ${detail}`);
    this.name = 'StopError';
    this.label = label;
    this.detail = detail;
  }
}
const stop = (label, detail) => { throw new StopError(label, detail); };

/* ------------------------------------------------------------------ */
/* Small utils                                                         */
/* ------------------------------------------------------------------ */

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function isHex64(s) {
  return typeof s === 'string' && /^[0-9a-fA-F]{64}$/.test(s);
}

/* Strict decimal -> wei. No floats, no exponents, no silent rounding.
   unitDecimals: gwei=9, eth=18. */
function decimalToWei(s, unitDecimals, label) {
  if (typeof s !== 'string' || !new RegExp(`^\\d+(\\.\\d{1,${unitDecimals}})?$`).test(s.trim())) {
    stop(label, `"${s}" is not a non-negative decimal with at most ${unitDecimals} decimals`);
  }
  const t = s.trim();
  const dot = t.indexOf('.');
  const int = dot === -1 ? t : t.slice(0, dot);
  const frac = dot === -1 ? '' : t.slice(dot + 1);
  return BigInt(int + frac.padEnd(unitDecimals, '0'));
}

const withTimeout = (promise, ms, label) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new StopError(`${label}_TIMEOUT`, `exceeded ${ms}ms`)), ms);
  promise.then(
    (v) => { clearTimeout(timer); resolve(v); },
    (e) => { clearTimeout(timer); reject(e); },
  );
});

/* Attach an already-known transaction hash to a thrown error. Once
   broadcastTransaction has resolved, the hash exists no matter how the
   receipt wait ends — the operator must see it in every failure dialog.

   The direct property write is attempted first and VERIFIED (a frozen or
   non-extensible object throws; some hosts may accept and drop). failure
   values that cannot carry the property (primitives, null) or where the
   write did not stick return a NEW wrapper error that carries:
     - transactionHash on the wrapper itself
     - the original message text
     - the original value as { cause } (Error cause, ES2022)
   Hash evidence is never silently discarded. */
function attachTxHash(err, txHash) {
  if (!txHash) return err;
  if (err !== null && err !== undefined && (typeof err === 'object' || typeof err === 'function')) {
    try {
      err.transactionHash = txHash;
      if (err.transactionHash === txHash) return err;
    } catch { /* frozen / non-extensible / setter rejected — wrap below */ }
  }
  const message = typeof err === 'object' && err !== null && typeof err.message === 'string' && err.message
    ? err.message
    : String(err);
  const wrapped = new Error(message, { cause: err });
  wrapped.name = err instanceof Error ? err.name : 'BroadcastRejection';
  if (err instanceof StopError) wrapped.label = err.label;
  wrapped.transactionHash = txHash;
  return wrapped;
}

/* ------------------------------------------------------------------ */
/* A. Approved artifact verification                                   */
/* ------------------------------------------------------------------ */

/* Structural validation of deployedBytecode.immutableReferences, read from
   the artifact (never hard-coded offsets): every entry must be a positive,
   in-bounds window; no two windows anywhere may overlap. */
function validateImmutableReferences(refs, runtimeLen) {
  if (!refs || typeof refs !== 'object' || Array.isArray(refs)) {
    stop('ARTIFACT_INVALID_REFS_MISSING', 'deployedBytecode.immutableReferences missing or not an object');
  }
  const keys = Object.keys(refs);
  if (keys.length === 0) stop('ARTIFACT_INVALID_REFS_INVALID', 'immutableReferences has no keys');
  const entries = [];
  for (const key of keys) {
    if (!/^\d+$/.test(key)) stop('ARTIFACT_INVALID_REFS_INVALID', `immutable id "${key}" is not a non-negative integer string`);
    const list = refs[key];
    if (!Array.isArray(list) || list.length === 0) {
      stop('ARTIFACT_INVALID_REFS_INVALID', `immutable id ${key} has no reference entries`);
    }
    for (const ref of list) {
      if (!ref || typeof ref !== 'object') {
        stop('ARTIFACT_INVALID_REFS_INVALID', `immutable id ${key} has a non-object reference`);
      }
      const { start, length } = ref;
      if (!Number.isInteger(start) || start < 0) {
        stop('ARTIFACT_INVALID_REFS_INVALID', `immutable id ${key} start "${start}" is not a non-negative integer`);
      }
      if (!Number.isInteger(length) || length <= 0) {
        stop('ARTIFACT_INVALID_REFS_INVALID', `immutable id ${key} length "${length}" is not a positive integer`);
      }
      if (start + length > runtimeLen) {
        stop('ARTIFACT_INVALID_REFS_INVALID', `immutable id ${key} window [${start},${length}) exceeds runtime length ${runtimeLen}`);
      }
      entries.push({ id: key, start, length });
    }
  }
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const a = entries[i]; const b = entries[j];
      if (a.start < b.start + b.length && b.start < a.start + a.length) {
        stop('ARTIFACT_INVALID_REFS_INVALID', `immutable windows overlap: id ${a.id}[${a.start},+${a.length}) vs id ${b.id}[${b.start},+${b.length})`);
      }
    }
  }
  return entries;
}

/* Full artifact verification (Safeguard A). A whole-file SHA-256 equality to
   the approved record proves byte identity, which subsumes "no changed or
   additional INVALID": any mutation — moved or extra 0xFE at an instruction
   boundary included — changes the hash and is rejected here before every
   other check. The explicit sentinel/terminator byte checks additionally
   bind the two approved offsets to the approved record. Returns the exact
   creation/runtime buffers plus the artifact-declared immutable windows. */
function verifyApprovedArtifact({ artifactPath = DEFAULT_ARTIFACT_PATH, fsImpl = fs } = {}) {
  let raw;
  try {
    raw = fsImpl.readFileSync(artifactPath);
  } catch (err) {
    stop('ARTIFACT_READ', `${artifactPath} (${err.message})`);
  }
  const fileSha = sha256Hex(raw);
  if (fileSha !== APPROVED.artifactFileSha256) {
    stop('ARTIFACT_FILE_HASH_MISMATCH', `artifact sha256 ${fileSha}, expected ${APPROVED.artifactFileSha256}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch (err) {
    stop('ARTIFACT_PARSE', `not valid JSON (${err.message})`);
  }
  const bc = parsed && parsed.bytecode && parsed.bytecode.object;
  const dbc = parsed && parsed.deployedBytecode && parsed.deployedBytecode.object;
  if (typeof bc !== 'string' || typeof dbc !== 'string') {
    stop('ARTIFACT_BYTECODE_MISSING', 'bytecode.object / deployedBytecode.object missing');
  }
  let creation; let runtime;
  try {
    creation = Buffer.from(bc.replace(/^0x/, ''), 'hex');
    runtime = Buffer.from(dbc.replace(/^0x/, ''), 'hex');
  } catch (err) {
    stop('ARTIFACT_PARSE', `bytecode is not hex (${err.message})`);
  }
  if (creation.length !== APPROVED.creationBytes || runtime.length !== APPROVED.runtimeBytes) {
    stop('ARTIFACT_LENGTH_MISMATCH', `creation ${creation.length}B / runtime ${runtime.length}B, expected ${APPROVED.creationBytes}B / ${APPROVED.runtimeBytes}B`);
  }
  const creationSha = sha256Hex(creation);
  const runtimeSha = sha256Hex(runtime);
  if (creationSha !== APPROVED.creationSha256) {
    stop('ARTIFACT_CREATION_HASH_MISMATCH', `creation sha256 ${creationSha}, expected ${APPROVED.creationSha256}`);
  }
  if (runtimeSha !== APPROVED.runtimeSha256) {
    stop('ARTIFACT_RUNTIME_HASH_MISMATCH', `runtime sha256 ${runtimeSha}, expected ${APPROVED.runtimeSha256}`);
  }
  /* Approved sentinels at the exact approved offsets, with approved context. */
  for (const s of APPROVED.sentinels) {
    const buf = s.region === 'creation' ? creation : runtime;
    if (buf.length !== s.length) stop('ARTIFACT_SENTINEL_MISMATCH', `${s.region} length ${buf.length}, expected ${s.length}`);
    if (buf[s.offset] !== s.byte) {
      stop('ARTIFACT_SENTINEL_MISMATCH', `${s.region}[${s.offset}] = 0x${buf[s.offset].toString(16)}, approved 0xFE`);
    }
    if (buf[s.terminatorOffset] !== s.terminator) {
      stop('ARTIFACT_SENTINEL_CONTEXT_MISMATCH', `${s.region}[${s.terminatorOffset}] = 0x${buf[s.terminatorOffset].toString(16)}, approved terminator 0x${s.terminator.toString(16).toUpperCase()}`);
    }
  }
  /* The runtime must be the exact contiguous suffix of the creation code
     (Task 4B's creation-to-runtime suffix correspondence). */
  const suffixIdx = creation.indexOf(runtime);
  if (suffixIdx === -1 || suffixIdx + runtime.length !== creation.length) {
    stop('ARTIFACT_RUNTIME_SUFFIX', `runtime is not the contiguous suffix of creation (indexOf=${suffixIdx})`);
  }
  const refs = parsed.deployedBytecode.immutableReferences;
  const entries = validateImmutableReferences(refs, runtime.length);
  return { creationBuf: creation, runtimeBuf: runtime, refs, entries, artifactFileSha256: fileSha };
}

/* ------------------------------------------------------------------ */
/* A/F. Masked runtime + immutable value verification                  */
/* ------------------------------------------------------------------ */

/* Zero out every approved immutable window. Used to compare chain-deployed
   runtime (immutables patched) against the approved all-zero template. */
function maskRuntime(runtimeBuf, entries) {
  const masked = Buffer.from(runtimeBuf);
  for (const e of entries) masked.fill(0, e.start, e.start + e.length);
  return masked;
}

/* Safeguards A+F: the fetched runtime's immutable windows must hold
   (a) 12 zero bytes + a non-zero 20-byte address, (b) the expected authority
   when provided, and (c) one identical value across all windows; every other
   byte must match the approved template (masked hash equality). */
function verifyMaskedRuntime({ templateRuntime, entries, fetchedRuntime, expectedAuthorityAddress = null }) {
  if (!Buffer.isBuffer(fetchedRuntime) || fetchedRuntime.length !== templateRuntime.length) {
    stop('POSTDEPLOY_RUNTIME_LENGTH', `fetched runtime ${fetchedRuntime && fetchedRuntime.length}B, template ${templateRuntime.length}B`);
  }
  let windowValue = null;
  for (const e of entries) {
    const win = fetchedRuntime.subarray(e.start, e.start + e.length);
    for (let i = 0; i < 12; i++) {
      if (win[i] !== 0) stop('POSTDEPLOY_IMMUTABLE_SHAPE', `window [${e.start},+${e.length}) byte ${i} is 0x${win[i].toString(16)}, expected 0x00 padding`);
    }
    const addr = win.subarray(12);
    if (addr.every((b) => b === 0)) stop('POSTDEPLOY_IMMUTABLE_SHAPE', `window [${e.start},+${e.length}) holds a zero address`);
    const hex = '0x' + addr.toString('hex');
    if (expectedAuthorityAddress && hex.toLowerCase() !== expectedAuthorityAddress.toLowerCase()) {
      stop('POSTDEPLOY_IMMUTABLE_VALUE', `window [${e.start},+${e.length}) holds ${hex}, expected ${expectedAuthorityAddress}`);
    }
    if (windowValue !== null && hex.toLowerCase() !== windowValue) {
      stop('POSTDEPLOY_IMMUTABLE_INCONSISTENT', `window [${e.start},+${e.length}) holds ${hex}, another window holds ${windowValue}`);
    }
    windowValue = hex.toLowerCase();
  }
  const masked = maskRuntime(fetchedRuntime, entries);
  const maskedSha = sha256Hex(masked);
  if (maskedSha !== sha256Hex(templateRuntime)) {
    stop('POSTDEPLOY_RUNTIME_MISMATCH', `masked runtime sha256 ${maskedSha}, template ${sha256Hex(templateRuntime)}`);
  }
  return { authorityValue: windowValue, maskedMatchesTemplate: true };
}

/* ------------------------------------------------------------------ */
/* B. Transaction budget and fee ceiling                               */
/* ------------------------------------------------------------------ */

/* EIP-3860 + Yellow-Paper C_new breakdown for the CREATE transaction built
   from the approved creation bytecode. Code deposit is 200 gas PER BYTE of
   deployed runtime (G_codedeposit), charged during execution and included
   so the budget covers the true worst case. */
function computeIntrinsicGas({ creationBuf, runtimeLen }) {
  let calldataZeros = 0;
  for (const byte of creationBuf) if (byte === 0) calldataZeros++;
  const calldataNonZeros = creationBuf.length - calldataZeros;
  const calldata = BigInt(calldataZeros * 4 + calldataNonZeros * 16);
  const base = 21000n;
  const create = 32000n;
  const initcodeWords = BigInt(Math.ceil(creationBuf.length / 32));
  const initcode = initcodeWords * 2n;
  const codeDeposit = BigInt(runtimeLen) * 200n;
  return {
    base, calldata, create, initcode, codeDeposit,
    total: base + calldata + create + initcode + codeDeposit,
  };
}

/* Safeguard B, exactly as approved: the operator supplies every number.
   Nothing is defaulted, nothing is clamped — any violation stops the run. */
function validateBudget({
  gasLimit, maxFeePerGasWei, maxPriorityFeePerGasWei,
  maxFeeCeilingWei, maxTxCostWei, fundingMultiplier, balanceWei, intrinsicGas,
}) {
  const lbl = 'BUDGET_INVALID_INPUT';
  /* Accept bigint or integer-number; strings and fractions are invalid (no
     silent parsing). A present balance of 0 is a REAL value (shortfall),
     while an absent balance skips the reserve check. */
  const asBig = (v, { positive = true } = {}) => {
    let b = null;
    if (typeof v === 'bigint') b = v;
    else if (Number.isInteger(v)) b = BigInt(v);
    else return null;
    if (b < 0n) return null;
    if (positive && b === 0n) return null;
    return b;
  };
  const gas = asBig(gasLimit);
  const maxFee = asBig(maxFeePerGasWei);
  const prio = asBig(maxPriorityFeePerGasWei, { positive: false });
  const ceiling = asBig(maxFeeCeilingWei);
  const txCap = asBig(maxTxCostWei);
  const multiplier = asBig(fundingMultiplier);
  let balance = null;
  if (balanceWei !== undefined && balanceWei !== null) {
    balance = asBig(balanceWei, { positive: false });
    if (balance === null) stop(lbl, `balanceWei ${balanceWei} must be a non-negative integer`);
  }
  if (gas === null) stop(lbl, `gasLimit ${gasLimit} must be a positive integer`);
  if (maxFee === null) stop(lbl, `maxFeePerGasWei ${maxFeePerGasWei} must be a positive integer`);
  if (prio === null) stop(lbl, `maxPriorityFeePerGasWei ${maxPriorityFeePerGasWei} must be a non-negative integer`);
  if (ceiling === null) stop(lbl, `maxFeeCeilingWei ${maxFeeCeilingWei} must be a positive integer`);
  if (txCap === null) stop(lbl, `maxTxCostWei ${maxTxCostWei} must be a positive integer`);
  if (multiplier === null) stop(lbl, `fundingMultiplier ${fundingMultiplier} must be a positive integer`);
  if (prio > maxFee) stop('BUDGET_PRIORITY_FEE_EXCEEDS_MAX', `priority ${prio} wei exceeds max fee ${maxFee} wei`);
  if (maxFee > ceiling) stop('BUDGET_FEE_CEILING_EXCEEDED', `maxFeePerGas ${maxFee} wei exceeds the approved ceiling ${ceiling} wei — refusing to clamp`);
  const maxSpend = gas * maxFee;
  if (maxSpend > txCap) stop('BUDGET_TX_COST_EXCEEDED', `maxSpend gasLimit(${gas}) x maxFeePerGas(${maxFee}) = ${maxSpend} wei exceeds the approved cap ${txCap} wei`);
  const gasFloor = intrinsicGas.total;
  if (gas < gasFloor) stop('BUDGET_GAS_LIMIT_BELOW_INTRINSIC', `gasLimit ${gas} is below the computed creation intrinsic gas ${gasFloor}`);
  const requiredReserve = multiplier * maxSpend;
  if (balance !== null && balance < requiredReserve) {
    stop('BUDGET_INSUFFICIENT_FUNDING', `balance ${balance} wei is below the required reserve ${multiplier} x ${maxSpend} = ${requiredReserve} wei`);
  }
  return { maxSpendWei: maxSpend, requiredFundingWei: requiredReserve, gasLimitWei: gas, maxFeeWei: maxFee };
}

/* ------------------------------------------------------------------ */
/* B2. Deployment transaction draft and signed-transaction check        */
/* ------------------------------------------------------------------ */

/* Builds the EXACT object the launcher signs. This is an EIP-1559 (type 2)
   CREATE: to=null, every field already in wei as BigInt. The property keys
   here are load-bearing: ethers v6 Transaction.from silently DROPS unknown
   keys, so a misspelled gas field (e.g. maxPriorityFeePerGasWei) would
   produce a transaction with tip 0 without any error. callers must pass the
   DRAFT (not a literal) to signTransaction so a key regression is caught
   here, offline, instead of by the chain. */
function buildDeploymentTxDraft({ nonce, gasLimit, maxFeePerGasWei, maxPriorityFeePerGasWei, creationHex }) {
  if (maxPriorityFeePerGasWei === undefined || maxPriorityFeePerGasWei === null) {
    stop('TX_DRAFT_MISSING_PRIORITY_FEE', 'maxPriorityFeePerGasWei is required — the tooling never defaults the priority fee');
  }
  if (maxFeePerGasWei === undefined || maxFeePerGasWei === null) {
    stop('TX_DRAFT_MISSING_MAX_FEE', 'maxFeePerGasWei is required — the tooling never defaults the max fee');
  }
  if (gasLimit === undefined || gasLimit === null) {
    stop('TX_DRAFT_MISSING_GAS_LIMIT', 'gasLimit is required — the tooling never defaults the gas limit');
  }
  if (typeof creationHex !== 'string' || !/^[0-9a-fA-F]+$/.test(creationHex)) {
    stop('TX_DRAFT_INVALID_CREATION', 'creationHex must be the approved creation bytecode hex (no 0x prefix)');
  }
  return {
    type: 2,
    to: null,
    nonce,
    gasLimit,
    maxFeePerGas: maxFeePerGasWei,
    maxPriorityFeePerGas: maxPriorityFeePerGasWei,
    chainId: 84532,
    data: '0x' + creationHex,
  };
}

/* Structural check of a SIGNED deployment transaction: the signer returned
   bytes that really carry the draft's exact fee fields (BigInt-exact), the
   type-2/CREATE/chainId identity, and byte-identical creation input.
   Catches a signer-side field drop BEFORE the single broadcast. */
function verifySignedDeploymentTx({ signedTx, draft, fromAddress, ethers: eth }) {
  if (typeof signedTx !== 'string' || !/^0x[0-9a-fA-F]+$/.test(signedTx)) {
    stop('SIGNED_TX_INVALID', 'signer did not return a hex transaction payload');
  }
  const parsed = eth.Transaction.from(signedTx);
  if (Number(parsed.type) !== 2) stop('SIGNED_TX_TYPE', `signed type ${parsed.type}, expected 2 (EIP-1559)`);
  if (parsed.to !== null) stop('SIGNED_TX_TO_NOT_NULL', `signed tx targets ${parsed.to} — deployment must be a plain CREATE`);
  if (BigInt(parsed.chainId) !== 84532n) stop('SIGNED_TX_CHAIN_ID', `signed chainId ${parsed.chainId}, expected 84532`);
  if (BigInt(parsed.nonce) !== BigInt(draft.nonce)) stop('SIGNED_TX_NONCE', `signed nonce ${parsed.nonce}, expected draft ${draft.nonce}`);
  if (BigInt(parsed.gasLimit) !== BigInt(draft.gasLimit)) stop('SIGNED_TX_GAS_LIMIT', `signed gasLimit ${parsed.gasLimit}, expected draft ${draft.gasLimit}`);
  if (BigInt(parsed.maxFeePerGas) !== BigInt(draft.maxFeePerGas)) {
    stop('SIGNED_TX_MAX_FEE', `signed maxFeePerGas ${parsed.maxFeePerGas}, expected draft ${draft.maxFeePerGas} — a fee field was dropped or altered`);
  }
  if (BigInt(parsed.maxPriorityFeePerGas) !== BigInt(draft.maxPriorityFeePerGas)) {
    stop('SIGNED_TX_PRIORITY_FEE', `signed maxPriorityFeePerGas ${parsed.maxPriorityFeePerGas}, expected draft ${draft.maxPriorityFeePerGas} — a fee field was dropped, misspelled, or altered`);
  }
  if (String(parsed.from).toLowerCase() !== String(fromAddress).toLowerCase()) {
    stop('SIGNED_TX_FROM', `signed from ${parsed.from}, expected ${fromAddress}`);
  }
  if (String(parsed.data).toLowerCase() !== String(draft.data).toLowerCase()) {
    stop('SIGNED_TX_INPUT', 'signed tx input is not byte-identical to the approved creation bytecode');
  }
  return parsed;
}

/* ------------------------------------------------------------------ */
/* C. Nonce handling and CREATE address prediction                     */
/* ------------------------------------------------------------------ */

/* Settle-then-act, per the approved plan corrections. Latest and pending counts are
   read separately; any divergence stops the run (never estimate). The
   current nonce need not be zero. The CREATE address is derived from the
   settled nonce and must hold no code. Provider access is injected. */
async function checkNonceAndPredictAddress({ getTransactionCount, getCode, from, ethers: eth }) {
  const latest = await getTransactionCount(from, 'latest');
  const pending = await getTransactionCount(from, 'pending');
  if (latest !== pending) {
    stop('NONCE_PENDING_DIVERGENCE', `latest nonce ${latest} != pending nonce ${pending} — unconfirmed activity exists; wait for settlement`);
  }
  const predicted = eth.getCreateAddress({ from, nonce: latest });
  const code = await getCode(predicted, 'latest');
  if (code !== '0x' && code !== '') {
    stop('DEPLOY_ADDRESS_OCCUPIED', `predicted CREATE address ${predicted} already holds ${Buffer.from(code.slice(2) || '', 'hex').length} bytes of code`);
  }
  return { nonce: latest, predictedAddress: predicted };
}

/* ------------------------------------------------------------------ */
/* D. Transaction provenance and single-broadcast guard                */
/* ------------------------------------------------------------------ */

/* One broadcast per run, forever. used is set BEFORE the attempt so a
   throwing or hung broadcast can never be retried (uncertainty rule). */
class SingleBroadcastGuard {
  constructor(broadcast) {
    this.broadcast = broadcast;
    this.used = false;
  }
  async send(rawSignedTx) {
    if (this.used) stop('BROADCAST_REFUSED_DOUBLE', 'a broadcast was already attempted; never rebroadcast after uncertainty');
    this.used = true;
    return this.broadcast(rawSignedTx);
  }
}

/* The REAL broadcast boundary the launcher runs. Exactly one attempt via the
   guard; on failure it classifies with full evidence instead of a bare
   error, so an ambiguous transport failure can never masquerade as a
   definite rejection:
     - the waiter resolves                -> { ok, response, receipt, txHash }
     - tx hash already returned, then wait
       fails/times out                     -> { ok:false, classification }
                                              UNCERTAIN, txHash RETAINED
     - transport throws with no hash:     -> { ok:false, classification }
       UNCERTAIN. Never REJECTED from a
       missing hash alone.
     - definite rejection: ONLY when the
       caller's rejectWhen test (backed by
       isRpcSendRejectionError-style actual
       RPC evidence) is true — never
       inferred from a missing hash. A
       JSON-RPC error thrown by
       eth_sendRawTransaction carries no
       hash, so the evidence and the
       UNRELIABILITY of receipt coexist;
       the launcher wires the transport
       error into the probe when the
       waiter throws.
   The guard burns its single use before the attempt, so a second send is
   structurally impossible. */
/* Production waiter, wired verbatim by deploy-anchor.js. The tx hash is
   captured from the response the instant broadcastTransaction resolves and
   re-attached to EVERY downstream failure (receipt-wait timeout, receipt-wait
   rejection, unusable receipt, transport error after accept) so the guard's
   catch still sees it. No test-only hook: this is the launcher's real path. */
function productionBroadcastWaiter({ provider, withTimeout: wt = withTimeout, readTimeoutMs = READ_TIMEOUT_MS } = {}) {
  if (!provider || typeof provider.broadcastTransaction !== 'function') {
    stop('BROADCAST_WAITER_INVALID_PROVIDER', 'a provider with broadcastTransaction is required');
  }
  return async function waiter(signedTx) {
    let response;
    try {
      response = await provider.broadcastTransaction(signedTx);
    } catch (err) {
      /* the send itself failed — nothing accepted, no hash can exist yet */
      throw err;
    }
    /* The RPC ACCEPTED the raw tx past this line: the hash is real. */
    const txHash = (response && (response.hash || response.transactionHash)) || null;
    if (!txHash) {
      stop('RECEIPT_WAIT_NO_TX_HASH', 'broadcastTransaction resolved without a transaction hash — refusing to continue without anchor evidence');
    }
    let receipt;
    try {
      receipt = await wt(response.wait(), readTimeoutMs, 'RECEIPT_WAIT');
    } catch (err) {
      throw attachTxHash(err, txHash);
    }
    if (!receipt || typeof receipt !== 'object' || receipt.status === undefined || receipt.status === null) {
      const unusable = new StopError('RECEIPT_WAIT_UNUSABLE', `receipt has no status (wait() resolved with ${String(receipt)})`);
      throw attachTxHash(unusable, txHash);
    }
    return { response, receipt, txHash };
  };
}

async function broadcastOnceGuarded({ signedTx, waiter, rejectWhen = null }) {
  const guard = new SingleBroadcastGuard(waiter);
  let response, receipt, txHash = null;
  try {
    const result = await guard.send(signedTx);
    response = result.response;
    receipt = result.receipt;
    txHash = (result && (result.txHash || (response && (response.hash || response.transactionHash)) || (receipt && (receipt.transactionHash || receipt.hash)))) || null;
  } catch (err) {
    /* Hash evidence rides on the error itself (productionBroadcastWaiter
       attaches it after acceptance). Definite rejection is consulted FIRST,
       on the actual transport error thrown by broadcastTransaction: a JSON-RPC
       eth_sendRawTransaction rejection carries no hash, so rejection evidence
       and hash-retention can never conflict. Anything else is UNCERTAIN. */
    const known = (err && (err.transactionHash || err.hash)) || null;
    if (rejectWhen && rejectWhen({ response: null, receipt: null, txHash: known, signedTx, transportError: err }) === true) {
      return { ok: false, classification: { outcome: 'REJECTED', label: 'BROADCAST_REJECTED', txHash: null, guidance: RECOVERY_GUIDANCE.REJECTED }, txHash: null };
    }
    return { ok: false, classification: classifyBroadcastAttemptError({ err, txHash: known }) };
  }
  /* The waiter RESOLVED: the RPC accepted the raw transaction, so this can
     never be a definite rejection — no rejectWhen consultation past this
     point. Hash + receipt flow back to the caller. */
  return { ok: true, response, receipt, txHash };
}

/* The rejection predicate for a REAL ethers JsonRpcProvider error thrown by
   eth_sendRawTransaction. Recognizes three authentic ethers v6 shapes, and
   NOTHING else is evidence of rejection:
     1. BAD_DATA missing-response wrapping (error object embedded in the
        message as a quoted JSON body).
     2. could-not-coalesce wrapping (err.payload carries the JSON-RPC
        payload; err.error carries the JSON-RPC error object).
     3. UNSUPPORTED-style wrapping (err.info.payload + err.info.error).
   The structured channels require a MATCHING pair — a payload naming the
   raw send AND a JSON-RPC error object with a numeric code, taken from the
   SAME wrapper level — so a payload and error plucked from different
   levels can never fabricate evidence. Guarded: a hash-bearing error is
   post-acceptance (never rejection evidence) and the failed operation must
   present itself as eth_sendRawTransaction. Shapes without a method-
   identifying payload (e.g. send-path INSUFFICIENT_FUNDS: info={error}
   only) cannot establish the send operation and classify UNCERTAIN. */
function isRpcSendRejectionError(err) {
  if (!err) return false;
  /* a tx hash means the RPC accepted the send — never rejection evidence */
  if (err.transactionHash || err.hash) return false;
  const msg = String(err.message || '');
  /* the failed operation must present itself as the raw send */
  if (!msg.includes('eth_sendRawTransaction')) return false;
  /* channel 1: message-embedded quoted JSON-RPC error body */
  if (/"error"\s*:\s*\{/.test(msg)) return true;
  /* channel 2: matching pair — err.payload.method + err.error.code */
  if (err.payload && typeof err.payload === 'object'
      && err.payload.method === 'eth_sendRawTransaction'
      && err.error && typeof err.error === 'object'
      && typeof err.error.code === 'number') return true;
  /* channel 2b: matching pair — err.info.payload.method + err.info.error.code */
  if (err.info && typeof err.info === 'object'
      && err.info.payload && typeof err.info.payload === 'object'
      && err.info.payload.method === 'eth_sendRawTransaction'
      && err.info.error && typeof err.info.error === 'object'
      && typeof err.info.error.code === 'number') return true;
  return false;
}

/* Classify a broadcast-attempt failure into the taxonomy. Identifies the
   well-known ambiguous constellations before the generic classifier runs:
     - a waiter timeout (withTimeout *_TIMEOUT label)   -> UNCERTAIN
     - caught error carrying an actual tx hash          -> UNCERTAIN (hash kept)
     - anything else                                    -> classifyDeploymentFailure
       (whose own hash-presence rule now also maps hash-bearing
       receipt-less failures to UNCERTAIN)
   Honest transport ambiguity is NEVER classified REJECTED here. */
function classifyBroadcastAttemptError({ err, txHash }) {
  const e = err || {};
  const knownHash = txHash || (e && (e.transactionHash || e.hash)) || null;
  if (e instanceof StopError && /_TIMEOUT$/.test(e.label)) {
    return { outcome: 'UNCERTAIN', label: e.label, txHash: knownHash, guidance: RECOVERY_GUIDANCE.UNCERTAIN };
  }
  if (knownHash) {
    return { outcome: 'UNCERTAIN', label: 'BROADCAST_ERROR_WITH_HASH', txHash: knownHash, guidance: RECOVERY_GUIDANCE.UNCERTAIN };
  }
  return classifyDeploymentFailure({ err: e, txHash: knownHash });
}

/* Verify the on-chain deployment record against the exact transaction we
   chose (Safeguard D). Every field is exact-match; anything else stops. */
function verifyDeploymentProvenance({ tx, receipt, expected }) {
  if (Number(tx.type) !== 2) {
    stop('PROVENANCE_TX_TYPE', `transaction type ${tx.type}, expected 2 (EIP-1559)`);
  }
  if (tx.to !== null && tx.to !== undefined) {
    stop('PROVENANCE_TO_NOT_NULL', `destination ${tx.to} — deployment must be a plain CREATE (to=null)`);
  }
  if (BigInt(tx.chainId) !== 84532n) {
    stop('PROVENANCE_CHAIN_ID', `tx.chainId ${tx.chainId}, expected 84532 (Base Sepolia)`);
  }
  if (BigInt(tx.nonce) !== BigInt(expected.nonce)) {
    stop('PROVENANCE_NONCE', `tx.nonce ${tx.nonce}, expected ${expected.nonce}`);
  }
  if (String(tx.from).toLowerCase() !== String(expected.fromAddress).toLowerCase()) {
    stop('PROVENANCE_SENDER', `tx.from ${tx.from}, expected ${expected.fromAddress}`);
  }
  if (String(tx.data).toLowerCase() !== ('0x' + String(expected.creationHex).toLowerCase())) {
    stop('PROVENANCE_INPUT', `tx.input is not byte-identical to the approved creation bytecode`);
  }
  if (maxFeeOf(tx) > BigInt(expected.maxFeeCeilingWei)) {
    stop('PROVENANCE_FEE_CEILING', `tx.maxFeePerGas ${maxFeeOf(tx)} exceeds approved ceiling ${expected.maxFeeCeilingWei}`);
  }
  if (tx.maxPriorityFeePerGas === undefined) {
    stop('PROVENANCE_TX_TYPE', 'EIP-1559 tx is missing maxPriorityFeePerGas');
  }
  if (BigInt(tx.gasLimit) !== BigInt(expected.gasLimit)) {
    stop('PROVENANCE_GAS_LIMIT', `tx.gasLimit ${tx.gasLimit}, expected ${expected.gasLimit}`);
  }
  if (Number(receipt.status) !== 1) {
    stop('RECEIPT_REVERTED', `receipt.status ${receipt.status} — deployment transaction reverted`);
  }
  if (String(receipt.contractAddress || '').toLowerCase() !== String(expected.predictedAddress).toLowerCase()) {
    stop('PROVENANCE_CONTRACT_ADDRESS', `receipt.contractAddress ${receipt.contractAddress}, expected predicted ${expected.predictedAddress}`);
  }
  const gasUsed = BigInt(receipt.gasUsed);
  if (gasUsed <= 0n || gasUsed > BigInt(receipt.gasLimit ?? expected.gasLimit)) {
    stop('RECEIPT_GAS_USED', `receipt.gasUsed ${gasUsed} outside (0, gasLimit ${expected.gasLimit}]`);
  }
  if (String(receipt.transactionHash || receipt.hash || '').toLowerCase() !== String(tx.hash).toLowerCase()) {
    stop('PROVENANCE_TX_HASH', `receipt covers ${receipt.transactionHash || receipt.hash}, expected ${tx.hash}`);
  }
  return {
    txHash: tx.hash,
    contractAddress: String(receipt.contractAddress).toLowerCase(),
    blockNumber: receipt.blockNumber,
    gasUsed,
  };
}

function maxFeeOf(tx) {
  return typeof tx.maxFeePerGas === 'bigint' ? tx.maxFeePerGas : BigInt(tx.maxFeePerGas);
}

/* ------------------------------------------------------------------ */
/* E. Safe contract.json creation (atomic, never overwrite)            */
/* ------------------------------------------------------------------ */

const CONFIG_ALLOWED_KEYS = ['network', 'chainId', 'address', 'deployedAt', 'approvedCreationSha256', 'approvedRuntimeSha256'];

function validateConfigRecord(record) {
  if (!record || typeof record !== 'object') stop('CONFIG_RECORD_INVALID', 'record is not an object');
  const keys = Object.keys(record);
  const missing = CONFIG_ALLOWED_KEYS.filter((k) => !keys.includes(k));
  const extra = keys.filter((k) => !CONFIG_ALLOWED_KEYS.includes(k));
  if (missing.length) stop('CONFIG_RECORD_INVALID', `missing fields: ${missing.join(', ')}`);
  if (extra.length) stop('CONFIG_RECORD_INVALID', `unexpected fields: ${extra.join(', ')}`);
  if (record.network !== providerModule.EXPECTED_NETWORK_NAME) {
    stop('CONFIG_RECORD_INVALID', `network "${record.network}" is not "${providerModule.EXPECTED_NETWORK_NAME}"`);
  }
  if (Number(record.chainId) !== 84532) stop('CONFIG_RECORD_INVALID', `chainId ${record.chainId} is not 84532`);
  if (typeof record.address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(record.address)) {
    stop('CONFIG_RECORD_INVALID', `address "${record.address}" is not a 20-byte hex address`);
  }
  if (typeof record.deployedAt !== 'string' || Number.isNaN(Date.parse(record.deployedAt))) {
    stop('CONFIG_RECORD_INVALID', `deployedAt "${record.deployedAt}" is not an ISO-8601 timestamp`);
  }
  if (!isHex64(record.approvedCreationSha256)) stop('CONFIG_RECORD_INVALID', 'approvedCreationSha256 is not 64 hex chars');
  if (!isHex64(record.approvedRuntimeSha256)) stop('CONFIG_RECORD_INVALID', 'approvedRuntimeSha256 is not 64 hex chars');
}

/* Ordered, fail-closed write of contract.json:
   1. validate record            -> CONFIG_RECORD_INVALID
   2. resolve path via anchor.contractConfigPath
   3. final exists?              -> CONFIG_EXISTS (never overwrite)
   4. exclusive tmp  (wx)        -> CONFIG_WRITE_FAILED, tmp removed by owner
   5. write + fsync + close
   6. re-check final absent      -> CONFIG_EXISTS (race lost; tmp removed)
   7. rename tmp -> final
   8. read back + byte-equal     -> CONFIG_WRITE_VERIFY
   Only the file IT created is ever cleaned up; any pre-existing file in the
   directory is untouched. Atomicity window on Windows: rename cannot be made
   no-replace portably; the single-operator desktop context plus the step-6
   re-check bounds it, and is recorded as a limitation. */
function writeContractConfigAtomic({ dataDir = null, record, fsImpl = fs } = {}) {
  validateConfigRecord(record);
  const file = anchor.contractConfigPath(dataDir);
  const dir = path.dirname(file);
  if (fsImpl.existsSync(file)) {
    stop('CONFIG_EXISTS', `${file} already exists; the deployment tooling never overwrites a contract configuration`);
  }
  const text = `${JSON.stringify(record, null, 2)}\n`;
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  let fd;
  try {
    fd = fsImpl.openSync(tmp, 'wx', 0o600);
    fsImpl.writeFileSync(fd, text);
    try { fsImpl.fsyncSync(fd); } catch { /* fsync not supported on every FS/platform; content is written */ }
  } catch (err) {
    if (fd !== undefined) { try { fsImpl.closeSync(fd); } catch { /* already closed */ } }
    try { fsImpl.unlinkSync(tmp); } catch { /* nothing to clean */ }
    stop('CONFIG_WRITE_FAILED', `temporary file ${path.basename(tmp)} (${err.message})`);
  }
  try {
    fsImpl.closeSync(fd);
  } catch { /* already closed */ }
  if (fsImpl.existsSync(file)) {
    try { fsImpl.unlinkSync(tmp); } catch { /* own tmp best-effort */ }
    stop('CONFIG_EXISTS', `${file} was created concurrently; refusing to overwrite (temporary file removed)`);
  }
  try {
    fsImpl.renameSync(tmp, file);
  } catch (err) {
    try { fsImpl.unlinkSync(tmp); } catch { /* own tmp best-effort */ }
    stop('CONFIG_WRITE_FAILED', `rename into place (${err.message})`);
  }
  let back;
  try {
    back = fsImpl.readFileSync(file, 'utf8');
  } catch (err) {
    stop('CONFIG_WRITE_VERIFY', `read-back failed (${err.message}) — do not trust this configuration`);
  }
  if (back !== text) {
    stop('CONFIG_WRITE_VERIFY', 'read-back differs from the validated record — do not trust this configuration');
  }
  return { file, record: JSON.parse(back) };
}

/* Confirms the written file is the exact record through the PRODUCTION
   config reader (partial JSON or wrong shape fails closed here). */
function reloadAndConfirmConfig({ dataDir = null, expected } = {}) {
  const cc = anchor.loadContractConfig(dataDir);
  if (!cc.deployed) stop('CONFIG_RELOAD_MISMATCH', cc.error || 'configuration did not reload as deployed');
  if (cc.address.toLowerCase() !== expected.address.toLowerCase()) {
    stop('CONFIG_RELOAD_MISMATCH', `reloaded address ${cc.address}, expected ${expected.address}`);
  }
  if (cc.approvedCreationSha256 !== expected.approvedCreationSha256 || cc.approvedRuntimeSha256 !== expected.approvedRuntimeSha256) {
    stop('CONFIG_RELOAD_MISMATCH', 'reloaded approved hashes do not match the deployment record');
  }
  return cc;
}

/* ------------------------------------------------------------------ */
/* A. Build reproduction (offline, future authorized run only)         */
/* ------------------------------------------------------------------ */

/* Recompiles the contract into a temp directory with the pinned toolchain
   and byte-compares the fresh bytecode objects against the approved
   template. Never touches the real out/ directory. forge must already have
   solc 0.8.39 installed — any tool failure stops (fail closed). */
function defaultRebuildApprovedArtifact({ contractsDir = CONTRACTS_DIR, fsImpl = fs, spawn = spawnSync } = {}) {
  let tmpOut;
  try {
    tmpOut = fsImpl.mkdtempSync(path.join(os.tmpdir(), 'eduledger-rebuild-'));
  } catch (err) {
    stop('BUILD_TOOL_UNAVAILABLE', `temp build dir (${err.message})`);
  }
  try {
    const run = spawn('forge', ['build', '--force', '--quiet', '--out', tmpOut], { cwd: contractsDir, encoding: 'utf8' });
    if (run.error) stop('BUILD_TOOL_UNAVAILABLE', `forge could not run (${run.error.message})`);
    if (run.status !== 0) {
      stop('BUILD_TOOL_UNAVAILABLE', `forge build exited ${run.status} — ensure solc 0.8.39 is pinned and installed (stderr: ${(run.stderr || '').slice(-300)})`);
    }
    const freshPath = path.join(tmpOut, 'EduLedgerAnchor.sol', 'EduLedgerAnchor.json');
    let fresh;
    try {
      fresh = JSON.parse(fsImpl.readFileSync(freshPath, 'utf8'));
    } catch (err) {
      stop('BUILD_TOOL_UNAVAILABLE', `fresh artifact unreadable (${err.message})`);
    }
    const freshCreation = Buffer.from(String(fresh.bytecode.object).replace(/^0x/, ''), 'hex');
    const freshRuntime = Buffer.from(String(fresh.deployedBytecode.object).replace(/^0x/, ''), 'hex');
    return { creationBuf: freshCreation, runtimeBuf: freshRuntime };
  } finally {
    try { fsImpl.rmSync(tmpOut, { recursive: true, force: true }); } catch { /* temp best-effort */ }
  }
}

/* ------------------------------------------------------------------ */
/* Preflight (offline; guarded network phase is the launcher's job)    */
/* ------------------------------------------------------------------ */

async function runOfflinePreflight({
  artifactPath = DEFAULT_ARTIFACT_PATH,
  rpcDataDir = null,
  walletStatus,
  rebuild = defaultRebuildApprovedArtifact,
  fsImpl = fs,
} = {}) {
  const checks = [];
  const approved = verifyApprovedArtifact({ artifactPath, fsImpl });
  checks.push('ARTIFACT_APPROVED_HASHES');
  checks.push('ARTIFACT_SENTINELS_AT_APPROVED_OFFSETS');
  checks.push('ARTIFACT_IMMUTABLE_REFS_VALID');

  const rpc = providerModule.loadConfig(rpcDataDir);
  if (!rpc.configured) stop(rpc.error.split(':')[0], rpc.error);
  checks.push('RPC_CONFIG_PRESENT');

  const cc = anchor.loadContractConfig(rpcDataDir);
  if (cc.deployed) stop('CONTRACT_CONFIG_EXISTS', `contract.json already points at ${cc.address}; tooling never redeploys over a configuration`);
  if (!String(cc.error || '').startsWith('CONTRACT_NOT_DEPLOYED')) stop(String(cc.error || 'CONTRACT_UNKNOWN').split(':')[0], cc.error);
  checks.push('CONTRACT_CONFIG_ABSENT');

  const ws = walletStatus || {};
  if (!ws.encryptionAvailable) stop('ENCRYPTION_UNAVAILABLE', 'wallet encryption unavailable; refusing preflight for a deployment that would need the key');
  if (!ws.exists) stop('WALLET_NOT_CREATED', 'no development wallet exists; run wallet creation first (its own authorization)');
  if (ws.corrupted) stop('DEV_WALLET_CORRUPT', 'development wallet file is unreadable');
  checks.push('DEV_WALLET_PRESENT');

  /* Build reproduction is the expensive gate; it runs only after every cheap
     offline gate has passed, and is injectable so offline contexts (tests,
     machines without forge) can substitute an equivalent determinstic
     reproduction of the approved bytes. */
  const fresh = rebuild();
  if (sha256Hex(fresh.creationBuf) !== APPROVED.creationSha256 || sha256Hex(fresh.runtimeBuf) !== APPROVED.runtimeSha256) {
    stop('BUILD_REPRODUCTION_MISMATCH', 'recompiled bytecode does not match the approved template — recomputation or source drift');
  }
  checks.push('BUILD_REPRODUCED_OFFLINE');

  const intrinsic = computeIntrinsicGas({ creationBuf: approved.creationBuf, runtimeLen: approved.runtimeBuf.length });
  checks.push('INTRINSIC_GAS_COMPUTED');
  return {
    checks,
    creationHex: approved.creationBuf.toString('hex'),
    runtimeHex: approved.runtimeBuf.toString('hex'),
    entries: approved.entries,
    refs: approved.refs,
    intrinsic,
    rpcUrl: rpc.rpcUrl,
    creationSha256: APPROVED.creationSha256,
    runtimeSha256: APPROVED.runtimeSha256,
  };
}

/* ------------------------------------------------------------------ */
/* F. Post-deployment verification — the ONLY implementation lives in   */
/*    finalizeDeployment below (verification reads, config write last). */
/* ------------------------------------------------------------------ */

/* Verification-stage error labels (raised by finalizeDeployment AFTER the
   broadcast was accepted; provenance/receipt labels fire when the confirmed
   receipt's fields disagree with our planned transaction). A config-write
   failure AFTER verification owns its own class. */
const VERIFICATION_FAILURE_LABELS = [
  'PROVENANCE_TX_TYPE',
  'PROVENANCE_TO_NOT_NULL',
  'PROVENANCE_CHAIN_ID',
  'PROVENANCE_NONCE',
  'PROVENANCE_SENDER',
  'PROVENANCE_INPUT',
  'PROVENANCE_FEE_CEILING',
  'PROVENANCE_GAS_LIMIT',
  'RECEIPT_REVERTED',
  'RECEIPT_GAS_USED',
  'PROVENANCE_CONTRACT_ADDRESS',
  'PROVENANCE_TX_HASH',
  'POSTDEPLOY_CODE_EMPTY',
  'POSTDEPLOY_RUNTIME_LENGTH',
  'POSTDEPLOY_IMMUTABLE_SHAPE',
  'POSTDEPLOY_IMMUTABLE_VALUE',
  'POSTDEPLOY_IMMUTABLE_INCONSISTENT',
  'POSTDEPLOY_RUNTIME_MISMATCH',
  'POSTDEPLOY_AUTHORITY_MISMATCH',
  'POSTDEPLOY_FRESH_ROOT_ANCHORED',
  'POSTDEPLOY_TIMESTAMP_UNEXPECTED',
  'IDENTITY_RECONFIRM_FAILED',
];

/* Config-persist/reload errors, raised ONLY after verification succeeded. */
const CONFIG_PERSISTENCE_PREFIXES = ['CONFIG_WRITE_FAILED', 'CONFIG_EXISTS', 'CONFIG_WRITE_VERIFY', 'CONFIG_RELOAD_MISMATCH'];

/* StopError labels that can ONLY be raised BEFORE a broadcast attempt
   begins (offline artifact/budget/preflight stages, provider identity and
   nonce settlement reads, key loading, signing, and signed-tx
   verification). Each is pinned to a call site that runs strictly before
   the A2 gate in deploy-anchor.js. Post-signing labels (PROVENANCE_*,
   RECEIPT_*, POSTDEPLOY_*, IDENTITY_RECONFIRM_FAILED, BROADCAST_*,
   CONFIG_*) are deliberately ABSENT: an unattributable label in the
   outer catch falls to UNCERTAIN rather than risking a false "nothing was
   broadcast" claim. */
const PRE_BROADCAST_LABELS = [
  'BUDGET_PRIORITY_FEE_EXCEEDS_MAX',
  'BUDGET_FEE_CEILING_EXCEEDED',
  'BUDGET_TX_COST_EXCEEDED',
  'BUDGET_GAS_LIMIT_BELOW_INTRINSIC',
  'BUDGET_INSUFFICIENT_FUNDING',
  'BUDGET_MISSING_INPUT',
  'TX_DRAFT_MISSING_PRIORITY_FEE',
  'TX_DRAFT_MISSING_MAX_FEE',
  'TX_DRAFT_MISSING_GAS_LIMIT',
  'TX_DRAFT_INVALID_CREATION',
  'SIGNED_TX_INVALID',
  'SIGNED_TX_TYPE',
  'SIGNED_TX_TO_NOT_NULL',
  'SIGNED_TX_CHAIN_ID',
  'SIGNED_TX_NONCE',
  'SIGNED_TX_GAS_LIMIT',
  'SIGNED_TX_MAX_FEE',
  'SIGNED_TX_PRIORITY_FEE',
  'SIGNED_TX_FROM',
  'SIGNED_TX_INPUT',
  'NONCE_PENDING_DIVERGENCE',
  'DEPLOY_ADDRESS_OCCUPIED',
  'WALLET_NOT_CREATED',
  'ENCRYPTION_UNAVAILABLE',
  'DEV_WALLET_CORRUPT',
  'DEV_WALLET_DECRYPT_FAILED',
  'RPC_NOT_CONFIGURED',
  'RPC_CONFIG_INVALID',
  'RPC_CONFIG_UNSUPPORTED',
  'RPC_CONFIG_NETWORK_MISMATCH',
  'RPC_CONFIG_CHAIN_MISMATCH',
  'RPC_UNREACHABLE',
  'CHAIN_MISMATCH',
];

/* Explicit classification of every failure class. `outcome` is one of:
     PRE_BROADCAST            — the failure is RELIABLY known to have
                                happened before any broadcast attempt
                                (signing, budget, nonce, artifact, wallet
                                stages). Nothing was sent; nothing on chain.
     REJECTED                 — a DEFENSIVELY established definite rejection
                                (labeled BROADCAST_REJECTED, or RPC evidence
                                via broadcastOnceGuarded's rejectWhen);
                                never inferred from a missing hash
     UNCERTAIN                — a broadcast attempt WAS begun but ended
                                inconclusively: timeout, connection loss,
                                fetch/socket failure, RPC died mid-flight,
                                unknown-label error, OR ANY failure that
                                carries a transaction hash without a
                                confirmed receipt — the tx MAY exist on
                                chain. NEVER rebroadcast. Never described
                                as "nothing was broadcast".
     CONFIRMED_BUT_UNVERIFIED — confirmed receipt present but provenance,
                                runtime, authority, fresh-root, or identity
                                verification failed
     CONFIRMED_BUT_CONFIG_UNWRITTEN — fully verified on chain but contract.json
                                could not be written/verified/reloaded (the
                                only local-file failure class)
   Receipt evidence decides the confirmed classes: when the caller passes the
   actual receipt of the confirmed deployment, verification-stage and
   config-persistence failures map to their own outcomes INSTEAD of the
   absence-of-receipt fallbacks. The raw tx hash is attached whenever known.
   A transaction hash WITHOUT a confirmed receipt is ALWAYS UNCERTAIN: a hash
   can only exist after an RPC accepted a broadcast. Unknown error labels are
   never treated as proof that nothing was broadcast.
   This tooling NEVER rebroadcasts and CAN NEVER roll back an on-chain
   deployment. */
function classifyDeploymentFailure({ err, txHash = null, receipt = null }) {
  const e = err || {};
  const label = e.label || 'UNLABELED_ERROR';
  const stopErr = e instanceof StopError;
  const knownHash = txHash || (e && (e.transactionHash || e.hash)) || null;
  const confirmed = !!(receipt && receipt.status !== undefined && Number(receipt.status) === 1);

  if (confirmed && stopErr && CONFIG_PERSISTENCE_PREFIXES.some((p) => label === p || label.startsWith(p + '__'))) {
    return { outcome: 'CONFIRMED_BUT_CONFIG_UNWRITTEN', label, txHash: knownHash, guidance: RECOVERY_GUIDANCE.CONFIRMED_BUT_CONFIG_UNWRITTEN };
  }
  if (confirmed && (VERIFICATION_FAILURE_LABELS.includes(label) || (stopErr && CONFIG_PERSISTENCE_PREFIXES.some((p) => label === p || label.startsWith(p + '__'))))) {
    return { outcome: 'CONFIRMED_BUT_UNVERIFIED', label, txHash: knownHash, guidance: RECOVERY_GUIDANCE.CONFIRMED_BUT_UNVERIFIED };
  }
  /* A known tx hash with no confirmed receipt is UNCERTAIN, whatever the
     label: the hash can only exist because a broadcast was attempted and
     possibly accepted. This overrides every non-confirmed fallback below. */
  if (knownHash) {
    return { outcome: 'UNCERTAIN', label: stopErr ? label : 'BROADCAST_ERROR_WITH_HASH', txHash: knownHash, guidance: RECOVERY_GUIDANCE.UNCERTAIN };
  }
  if (stopErr && /_TIMEOUT$/.test(label)) {
    return { outcome: 'UNCERTAIN', label, txHash: null, guidance: RECOVERY_GUIDANCE.UNCERTAIN };
  }
  if (stopErr && label === 'BROADCAST_REJECTED') {
    return { outcome: 'REJECTED', label, txHash: null, guidance: RECOVERY_GUIDANCE.REJECTED };
  }
  /* PRE_BROADCAST only for the reliably pre-broadcast stages: the launcher
     calls the classifier on this path only before any broadcast attempt has
     begun (signing/budget/nonce/wallet/artifact failures). An inconclusive
     result from an attempt that DID begin can never reach here with no
     hash: the broadcast boundary wraps those in UNCERTAIN above. */
  if (stopErr && PRE_BROADCAST_LABELS.includes(label)) {
    return { outcome: 'PRE_BROADCAST', label, txHash: null, guidance: RECOVERY_GUIDANCE.PRE_BROADCAST };
  }
  if (stopErr) {
    /* Unknown StopError label, no hash: the launcher only classifies here
       before the broadcast attempt, but honesty Requires refusing to CLAIM
       "nothing was broadcast" for an unattributable label — UNCERTAIN is
       the safe answer. */
    return { outcome: 'UNCERTAIN', label, txHash: null, guidance: RECOVERY_GUIDANCE.UNCERTAIN };
  }
  /* Non-StopError (network exception during send/wait, fetch failed, socket
     reset, ethers internals, …) is NEVER inferred as a definite rejection or
     as a pre-broadcast state — treated as UNCERTAIN; the tx may exist. */
  return { outcome: 'UNCERTAIN', label, txHash: knownHash, guidance: RECOVERY_GUIDANCE.UNCERTAIN };
}

const RECOVERY_GUIDANCE = {
  PRE_BROADCAST: 'Nothing was broadcast. The failure happened before any chain contact with a signed transaction — no funds moved (gas is only consumed by an included transaction). Sign and broadcast only after the labeled cause is fixed.',
  REJECTED: 'The RPC definitively rejected the transaction (it was never mined and consumed no gas from this wallet). Fix the labeled cause, then restart the whole flow from preflight; the tooling will build a fresh transaction.',
  UNCERTAIN: 'STOP — the broadcast outcome is UNKNOWN (timeout or connection failure). The transaction MAY still be mined. DO NOT rebroadcast from this tooling or any wallet: with the same nonce and identical fields a second broadcast is only a duplicate, and with different parameters you would deploy a DIFFERENT contract. Manual recovery: (1) wait several minutes, (2) check the transaction hash and the wallet nonce/transactions on a public Base Sepolia block explorer or via eth_getTransactionByHash, (3) if the tx exists and succeeded — the contract IS deployed at the predicted address; resume at step 7 of the manual recovery procedure below WITHOUT re-sending, (4) if the tx does not exist or failed — funds were not consumed by a CREATE; re-run the full authorized deployment flow from preflight.',
  CONFIRMED_BUT_UNVERIFIED: 'STOP — the transaction IS confirmed on chain, but at least one verification check failed (provenance, runtime bytes, authority, or fresh-root state). The deployment CANNOT be rolled back — there is no undo for an on-chain deployment. DO NOT attempt to redeploy to "fix" it. Manual assessment: (1) record the transaction hash, contract address, and failing label, (2) wait for the explorer to index and re-run `npm run verify:anchor`-style read-only checks manually (an eventually-consistent RPC is a common false failure), (3) if verification still fails, the deployed bytecode or authority differs from the approved record — treat the deployment as void: do NOT write contract.json, do NOT let the application use this address, and record the incident. Funds spent are not recoverable.',
  CONFIRMED_BUT_CONFIG_UNWRITTEN: 'The deployment is FULLY VERIFIED on chain, but contract.json could not be written AND re-verified successfully locally. This is purely a local-file problem — the chain state is correct, and an already-mined deployment cannot be rolled back and does not need to be repeated. DO NOT redeploy and DO NOT let any other deployment write a second contract. Manual recovery (two cases): (A) IF %APPDATA%\\EduLedger\\contract.json DOES NOT EXIST — create it with EXACTLY this JSON: { "network": "base-sepolia", "chainId": 84532, "address": "<verified contract address>", "deployedAt": "<ISO-8601 timestamp of the deployment>", "approvedCreationSha256": "<the approved creation hash>", "approvedRuntimeSha256": "<the approved runtime hash>" }, using the confirmed address and tx hash shown in this dialog; OR re-run ONLY the finalize step with the verified values (the atomic writer still refuses to overwrite any pre-existing file). (B) IF %APPDATA%\\EduLedger\\contract.json ALREADY EXISTS — the write happened but a read-back/reload verification failed: do NOT create a second file; open the existing file, compare every field (network, chainId 84532, address, deployedAt, approvedCreationSha256, approvedRuntimeSha256) against the values shown in this dialog and the approved hashes, correct ONLY mismatched values, and re-run `npm run verify:anchor`; if the file is partially written or unreadable, move it aside (never overwrite in place) and then follow case (A). In both cases `npm run verify:anchor` re-verifies the whole configuration read-only. The confirmed deployment address and transaction hash shown in this dialog are the record of truth on chain; nothing about this write can put funds at risk: contract.json only tells the read-only application client where to look.',
};

/* Full post-confirmation pipeline in the corrected order. Config writing
   happens strictly LAST; any earlier failure propagates as a StopError with
   no contract.json written. assertNetworkIdentity defaults to the
   production raw eth_chainId reconfirmation and is injectable so offline
   tests can stand in for the initialized provider. Returns everything the
   launcher needs to show the operator. */
async function finalizeDeployment({
  ethers: eth,
  provider,
  tx,
  receipt,
  expected,
  approved,
  dataDir = null,
  assertIdentity = () => providerModule.assertNetworkIdentity(),
}) {
  /* D — provenance first: the receipt must claim to be OUR transaction. */
  const provenance = verifyDeploymentProvenance({ tx, receipt, expected });
  /* F1 — runtime code (masked against approved template). */
  const code = await withTimeout(provider.getCode(provenance.contractAddress, 'latest'), READ_TIMEOUT_MS, 'POSTDEPLOY');
  if (!code || code === '0x') stop('POSTDEPLOY_CODE_EMPTY', `${provenance.contractAddress} has no runtime code`);
  const runtimeBuf = Buffer.from(code.replace(/^0x/, ''), 'hex');
  const masked = verifyMaskedRuntime({
    templateRuntime: approved.runtimeBuf,
    entries: approved.entries,
    fetchedRuntime: runtimeBuf,
    expectedAuthorityAddress: expected.fromAddress,
  });
  /* F2 — actual anchorAuthority() read. */
  const contract = new eth.Contract(provenance.contractAddress, anchor.loadApprovedAbi(), provider);
  const authority = await withTimeout(contract.anchorAuthority(), READ_TIMEOUT_MS, 'POSTDEPLOY');
  if (String(authority).toLowerCase() !== String(expected.fromAddress).toLowerCase()) {
    stop('POSTDEPLOY_AUTHORITY_MISMATCH', `anchorAuthority() returned ${authority}, expected ${expected.fromAddress}`);
  }
  /* F3 — fresh-root read-only checks. */
  const freshRoot = '0x' + crypto.randomBytes(32).toString('hex');
  const anchored = await withTimeout(contract.isAnchored(freshRoot), READ_TIMEOUT_MS, 'POSTDEPLOY');
  if (anchored) stop('POSTDEPLOY_FRESH_ROOT_ANCHORED', `fresh root ${freshRoot} reports anchored — contract state is not what was deployed`);
  const ts = await withTimeout(contract.anchoredTimestamp(freshRoot), READ_TIMEOUT_MS, 'POSTDEPLOY');
  if (ts !== 0n) stop('POSTDEPLOY_TIMESTAMP_UNEXPECTED', `fresh root timestamp ${ts}, expected 0`);
  /* F4 — identity reconfirmation LAST, immediately before the write. */
  try {
    await assertIdentity();
  } catch (err) {
    stop('IDENTITY_RECONFIRM_FAILED', `eth_chainId reconfirmation failed: ${(err && err.detail) || (err && err.message) || String(err)}`);
  }

  /* E — config write ONLY after every verification succeeded. Never
     overwrites; a pre-existing configuration fails CONFIG_EXISTS here after
     (not before) full on-chain verification, which is the correct place:
     the deployment exists whether or not the config can be written. */
  const record = {
    network: providerModule.EXPECTED_NETWORK_NAME,
    chainId: 84532,
    address: provenance.contractAddress,
    deployedAt: new Date().toISOString(),
    approvedCreationSha256: APPROVED.creationSha256,
    approvedRuntimeSha256: APPROVED.runtimeSha256,
  };
  let written;
  try {
    written = writeContractConfigAtomic({ dataDir, record });
  } catch (err) {
    /* Tag the failing stage so the classifier (with the confirmed receipt)
       assigns CONFIRMED_BUT_CONFIG_UNWRITTEN, not CONFIRMED_BUT_UNVERIFIED. */
    const cause = err && err.label ? err.label : 'UNKNOWN';
    stop(`CONFIG_WRITE_FAILED__CONFIRMED_BUT_CONFIG_UNWRITTEN[${cause}]`,
      `Deployment IS confirmed and verified at ${provenance.contractAddress} (tx ${provenance.txHash}) ` +
      `but contract.json could not be written: ${(err && err.detail) || (err && err.message) || String(err)}. ` +
      `THE DEPLOYMENT CANNOT BE ROLLED BACK. ${RECOVERY_GUIDANCE.CONFIRMED_BUT_CONFIG_UNWRITTEN}`);
  }
  try {
    reloadAndConfirmConfig({ dataDir, expected: record });
  } catch (err) {
    const cause = err && err.label ? err.label : 'UNKNOWN';
    stop(`CONFIG_WRITE_FAILED__CONFIRMED_BUT_CONFIG_UNWRITTEN[RELOAD_${cause}]`,
      `Deployment IS confirmed and verified at ${provenance.contractAddress} (tx ${provenance.txHash}) ` +
      `and contract.json was written, but the production reload check failed: ` +
      `${(err && err.detail) || (err && err.message) || String(err)}. ` +
      `THE DEPLOYMENT CANNOT BE ROLLED BACK. ${RECOVERY_GUIDANCE.CONFIRMED_BUT_CONFIG_UNWRITTEN}`);
  }

  return {
    provenance, authority, maskedRuntime: masked, freshRoot, record,
    configFile: written.file,
  };
}

module.exports = {
  APPROVED,
  CONTRACTS_DIR,
  DEFAULT_ARTIFACT_PATH,
  DEPLOY_TX_WAIT_MS,
  CONFIG_ALLOWED_KEYS,
  RECOVERY_GUIDANCE,
  StopError,
  sha256Hex,
  decimalToWei,
  withTimeout,
  validateImmutableReferences,
  verifyApprovedArtifact,
  maskRuntime,
  verifyMaskedRuntime,
  computeIntrinsicGas,
  validateBudget,
  checkNonceAndPredictAddress,
  SingleBroadcastGuard,
  verifyDeploymentProvenance,
  writeContractConfigAtomic,
  reloadAndConfirmConfig,
  defaultRebuildApprovedArtifact,
  runOfflinePreflight,
  classifyDeploymentFailure,
  classifyBroadcastAttemptError,
  broadcastOnceGuarded,
  productionBroadcastWaiter,
  attachTxHash,
  PRE_BROADCAST_LABELS,
  isRpcSendRejectionError,
  buildDeploymentTxDraft,
  verifySignedDeploymentTx,
  finalizeDeployment,
};
