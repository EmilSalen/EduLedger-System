/* ==========================================================================
   EduLedger — anchoring service (Stage 5: the record→chain bridge).

   The ONLY writer of anchor_batches, and the only code that moves events
   along Local → Anchored → Verified. All hashing/canonicalization reuses
   hashing.js and the event catalogue — nothing about payload construction
   is re-implemented here. All chain signing/broadcast discipline reuses
   deploy.js's SingleBroadcastGuard + productionBroadcastWaiter shapes via
   injected seams — this module NEVER contacts a network at require time
   and never reads key material itself.

   WORKFLOW (one batch, the full record→chain bridge):
     1. selectEvents        — eligible Local events FROM event_snapshots
                              (an event without a snapshot row can never be
                              anchored — seeded feed rows are invisible here)
     2. recomputeSnapshotHashes — hash the stored payload bytes; a mismatch
                              between the recomputed hash and the stored
                              payload_hash REJECTS the event (tampered or
                              corrupt snapshot — never anchored)
     3. buildBatchPlan      — Merkle root via hashing.merkleRoot over the
                              validated payload hashes in event_id order
     4. createBatch         — one anchor_batches row (Pending, no anchor
                              evidence — mirrors trg_batches_before_insert)
                              + batch_id stamped onto member event rows
     5. submitBatch         — builds the EIP-1559 anchorRoot(root) call via
                              the injected signer/contract seams (the real
                              wiring lives in scripts/anchor-batch.js),
                              broadcasts EXACTLY ONCE via the single-broadcast
                              guard, waits for the receipt
     6. confirmBatch        — ONLY after a status===1 receipt with matching
                              block data: batch row gets anchor_tx_hash +
                              block_number + block_time + Confirmed, and
                              member events get anchor_tx_hash + batch link
                              + Anchored (all three hash columns in the same
                              UPDATE, per trg_events_before_update)
     7. verifyBatch / verifyRecord — local root recomputation from the
                              snapshot bytes vs the batch's anchored root:
                              unchanged records verify (pass); any payload or
                              snapshot tampering changes the recomputed root
                              and fails verification (detects tampering)

   STATUS DISCIPLINE (mirrors the schema's triggers exactly, because the
   sandbox database has NO triggers installed — these are the application-
   level counterparts, tested in scripts/test-anchoring.js):
     * events: Local→Anchored requires payload_hash + previous_hash +
       anchor_tx_hash + batch_id in ONE update; Anchored→Verified requires
       hashes intact; Verified is terminal; Local→Verified is illegal;
       hash columns immutable once set; batch_id set-once, never cleared.
     * anchor_batches: inserts are Pending with no anchor evidence;
       Submitted/Confirmed require anchor_tx_hash; Confirmed requires
       block_number; identity columns (root, leaf count, range, network)
       frozen after insert; Confirmed terminal; tx hash immutable once set.
     * A transaction failure (revert, rejection, timeout, uncertainty) never
       marks any event Anchored and never confirms a batch — the batch row
       is moved to Failed / left Submitted-with-tx-hash, events stay Local.

   PRIVACY: this module hashes event_snapshots bytes only. It never reads
   beneficiaries, never encodes entity payloads beyond what recordWithTxn
   already sealed, and never logs payload contents.
   ========================================================================== */

const crypto = require('crypto');
const { merkleRoot, sha256Hex, timingSafeHexEqual } = require('./hashing');

/* ------------------------------------------------------------------ */
/* Small utils                                                         */
/* ------------------------------------------------------------------ */

const HEX64_RE = /^[0-9a-f]{64}$/;
const TX_HASH_RE = /^0x[0-9a-f]{64}$/;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

class AnchoringError extends Error {
  constructor(label, detail) {
    super(`${label}: ${detail}`);
    this.name = 'AnchoringError';
    this.label = label;
    this.detail = detail;
  }
}
const stop = (label, detail) => { throw new AnchoringError(label, detail); };

/* DateTime 'YYYY-MM-DD HH:MM:SS' in UTC, for block_time (matches the
   pool's dateStrings:'DATETIME' textual form). */
function utcDateTime(epochSeconds) {
  const d = new Date(Number(epochSeconds) * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ` +
    `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

/* Deterministic previous_hash for a member event: the payload hash of the
   PRECEDING member in the batch, or the all-zeros chain start for the first
   member. (The events.previous_hash column documents in-batch lineage; the
   on-chain root binds the whole batch either way.) */
const GENESIS_PREVIOUS_HASH = '0'.repeat(64);

/* ------------------------------------------------------------------ */
/* 1. Event selection — snapshot-grounded Local events only            */
/* ------------------------------------------------------------------ */

/* `dataSource.selectAnchorableEvents()` must return rows of:
     { event_id, event_type, entity_type, entity_id, status,
       payload, payload_hash, snapshot_created_at }
   — the JOIN of events (status='Local', event_type in the anchored
   catalogue) with event_snapshots. Feed-only types (donor.registered, which
   has no snapshot) and already-annotated events never appear. */
function selectEvents({ rows }) {
  if (!Array.isArray(rows)) stop('SELECT_INVALID_INPUT', 'rows must be an array');
  const catalogue = require('./event-catalogue');
  const anchoredTypes = new Set(catalogue.anchoredEvents().map((e) => e.eventType));
  const eligible = [];
  const rejected = [];
  for (const row of rows) {
    const id = Number(row.event_id);
    if (!Number.isInteger(id) || id <= 0) {
      rejected.push({ event_id: row.event_id, reason: 'SELECT_INVALID_EVENT_ID' });
      continue;
    }
    if (row.status !== 'Local') {
      rejected.push({ event_id: id, reason: 'SELECT_NOT_LOCAL' });
      continue;
    }
    if (!anchoredTypes.has(row.event_type)) {
      rejected.push({ event_id: id, reason: 'SELECT_TYPE_NOT_ANCHORABLE' });
      continue;
    }
    if (typeof row.payload !== 'string' || row.payload.length === 0) {
      /* No snapshot payload: unAnchorable (seeded rows). */
      rejected.push({ event_id: id, reason: 'SELECT_NO_SNAPSHOT' });
      continue;
    }
    if (typeof row.payload_hash !== 'string' || !HEX64_RE.test(row.payload_hash)) {
      rejected.push({ event_id: id, reason: 'SELECT_SNAPSHOT_HASH_INVALID' });
      continue;
    }
    eligible.push({
      event_id: id,
      event_type: row.event_type,
      entity_type: row.entity_type,
      entity_id: row.entity_id,
      payload: row.payload,
      payload_hash: row.payload_hash.toLowerCase(),
    });
  }
  eligible.sort((a, b) => a.event_id - b.event_id); /* deterministic order */
  return { eligible, rejected };
}

/* ------------------------------------------------------------------ */
/* 2. Snapshot-hash recomputation (tamper gate before anchoring)        */
/* ------------------------------------------------------------------ */

/* Re-hash the stored payload bytes through the SAME pipeline
   (denylist backstop + SHA-256) and compare with the stored hash. Any
   mismatch means the snapshot was altered after write — the event is
   rejected, never anchored. */
function recomputeSnapshotHashes({ events, allowNone = false }) {
  if (!Array.isArray(events) || events.length === 0) {
    stop('RECOMPUTE_EMPTY', 'at least one snapshot-backed event is required');
  }
  const validated = [];
  const rejected = [];
  for (const ev of events) {
    let recomputed = null;
    try {
      recomputed = sha256Hex(Buffer.from(ev.payload, 'utf8'));
    } catch (err) {
      rejected.push({ event_id: ev.event_id, reason: 'RECOMPUTE_HASH_FAILED', detail: String(err && err.message || err) });
      continue;
    }
    if (!timingSafeHexEqual(recomputed, ev.payload_hash)) {
      rejected.push({ event_id: ev.event_id, reason: 'SNAPSHOT_HASH_MISMATCH' });
      continue;
    }
    validated.push(ev);
  }
  if (validated.length === 0 && !allowNone) {
    stop('RECOMPUTE_ALL_REJECTED', `no snapshot passed hash validation (${rejected.length} rejected)`);
  }
  return { validated, rejected };
}

/* ------------------------------------------------------------------ */
/* 3. Batch plan — Merkle root via the existing implementation          */
/* ------------------------------------------------------------------ */

/* Root over validated payload hashes, event_id ascending (the ordering
   hashing.merkleRoot's callers rely on). Returns the full plan the batch
   row and tamper verification both consume. */
function buildBatchPlan({ events }) {
  if (!Array.isArray(events) || events.length === 0) {
    stop('PLAN_EMPTY', 'at least one validated event is required');
  }
  const ordered = [...events].sort((a, b) => a.event_id - b.event_id);
  const hashes = ordered.map((e) => e.payload_hash);
  for (const h of hashes) {
    if (!HEX64_RE.test(h)) stop('PLAN_HASH_INVALID', `payload hash ${h} is not 64 lowercase hex chars`);
  }
  const rootHash = merkleRoot(hashes); /* throws on any malformed input */
  return {
    rootHash,
    leafCount: ordered.length,
    firstEventId: ordered[0].event_id,
    lastEventId: ordered[ordered.length - 1].event_id,
    members: ordered.map((e, i) => ({
      event_id: e.event_id,
      payload_hash: e.payload_hash,
      previous_hash: i === 0 ? GENESIS_PREVIOUS_HASH : ordered[i - 1].payload_hash,
    })),
  };
}

/* ------------------------------------------------------------------ */
/* 4. Batch creation — application-level anchor_batches insert rules    */
/* ------------------------------------------------------------------ */

/* Mirrors trg_batches_before_insert: Pending, no anchor evidence, formats
   valid. `dataSource.insertBatch(row)` must return { batch_id }. */
function validateBatchInsertRow(row) {
  if (row.status !== 'Pending') stop('BATCH_INSERT_NOT_PENDING', 'new batches must be Pending');
  if (row.anchor_tx_hash !== null && row.anchor_tx_hash !== undefined) {
    stop('BATCH_INSERT_TX_EVIDENCE', 'new batches cannot carry anchor evidence');
  }
  if (row.block_number !== null && row.block_number !== undefined) {
    stop('BATCH_INSERT_BLOCK_EVIDENCE', 'new batches cannot carry block evidence');
  }
  if (!HEX64_RE.test(row.root_hash)) stop('BATCH_ROOT_INVALID', 'root_hash must be 64 hex chars');
  if (!Number.isInteger(row.leaf_count) || row.leaf_count <= 0) {
    stop('BATCH_LEAF_COUNT_INVALID', 'leaf_count must be a positive integer');
  }
  if (!Number.isInteger(row.first_event_id) || !Number.isInteger(row.last_event_id) ||
      row.last_event_id < row.first_event_id) {
    stop('BATCH_RANGE_INVALID', 'event range invalid');
  }
  if (typeof row.network !== 'string' || row.network.length === 0 || row.network.length > 40) {
    stop('BATCH_NETWORK_INVALID', 'network must be a 1-40 char string');
  }
  if (row.contract_address !== null && row.contract_address !== undefined &&
      !ADDRESS_RE.test(row.contract_address)) {
    stop('BATCH_CONTRACT_ADDRESS_INVALID', 'contract_address must be 0x + 40 hex chars');
  }
}

async function createBatch({ plan, network, contractAddress, dataSource }) {
  if (!dataSource || typeof dataSource.insertBatch !== 'function') {
    stop('DATASOURCE_INVALID', 'insertBatch is required');
  }
  const row = {
    root_hash: plan.rootHash,
    leaf_count: plan.leafCount,
    first_event_id: plan.firstEventId,
    last_event_id: plan.lastEventId,
    network,
    contract_address: contractAddress || null,
    status: 'Pending',
    anchor_tx_hash: null,
    block_number: null,
    block_time: null,
  };
  validateBatchInsertRow(row);
  const { batchId } = await dataSource.insertBatch(row, plan.members);
  return { batchId, row };
}

/* ------------------------------------------------------------------ */
/* 5. Submission — sign + broadcast ONCE, through injected seams        */
/* ------------------------------------------------------------------ */

/* Application-level lifecycle mirror of trg_batches_before_update for the
   states the anchoring flow itself writes. */
function validateBatchUpdate(from, to) {
  /* Failed is terminal here: a retry builds a NEW batch (fresh root over
     the possibly-grown event set) — the failed row stays as the audit
     record and is never mutated further. */
  const allowed = {
    Pending: ['Pending', 'Submitted', 'Failed'],
    Submitted: ['Submitted', 'Confirmed', 'Failed'],
    Confirmed: ['Confirmed'], /* terminal */
    Failed: ['Failed'], /* terminal */
  };
  if (!allowed[from] || !allowed[from].includes(to)) {
    stop('BATCH_TRANSITION_ILLEGAL', `anchor_batches: ${from} → ${to} is not a legal transition`);
  }
}

/* The submit step receives EVERYTHING injected — this module never builds
   an ethers provider, never loads a wallet, never touches %APPDATA%.
   Required seams:
     chain = {
       anchorRootTx(rootHex32With0x) -> Promise<response>   // signs + broadcasts
       — the response must expose .hash and .wait() like an ethers v6
       ContractTransaction. scripts/anchor-batch.js builds this from the
       approved ABI + wallet-store + provider + deploy.SingleBroadcastGuard
       equivalent discipline.
     }
     guard  = { send(impl) }                                 // single-broadcast guard
     waitMs = receipt-wait timeout in ms

   SOLO responsibility here: hash evidence retention + receipt discipline.
   Any failure BEFORE a tx hash exists -> batch stays Pending.
   Any failure AFTER a tx hash exists -> batch becomes Submitted (with the
   hash), NEVER Confirmed, events stay Local, and the outcome is UNCERTAIN:
   the caller must check the hash on an explorer; this tooling never
   rebroadcasts the batch (a fresh batch is the only retry path). */
async function submitBatch({ batchId, rootHash, chain, guard, waitMs = 180000, dataSource }) {
  if (!chain || typeof chain.anchorRootTx !== 'function') {
    stop('CHAIN_SEAM_INVALID', 'chain.anchorRootTx is required');
  }
  if (!guard || typeof guard.send !== 'function') {
    stop('GUARD_SEAM_INVALID', 'guard.send is required (single broadcast per run)');
  }
  /* Accept both the schema's bare 64-hex form (anchor_batches.root_hash
     CHAR(64)) and the contract call's 0x-prefixed bytes32 form; the chain
     seam always receives the 0x form. */
  const body = typeof rootHash === 'string' ? rootHash.trim().replace(/^0x/, '') : null;
  if (!body || !HEX64_RE.test(body)) stop('ROOT_INVALID', 'root must be 64 hex chars (0x prefix optional)');
  const normRoot = '0x' + body.toLowerCase();

  /* Only a Pending batch may submit — a Submitted batch is already on
     chain-or-uncertain (NEVER rebroadcast), Confirmed/Failed are terminal. */
  if (typeof dataSource.getBatch === 'function') {
    const batch = await dataSource.getBatch(batchId);
    if (!batch) stop('SUBMIT_BATCH_NOT_FOUND', `batch ${batchId} does not exist`);
    if (batch.status !== 'Pending') {
      stop('SUBMIT_BATCH_NOT_PENDING', `batch ${batchId} is ${batch.status}; only Pending batches can submit (a Submitted batch must be checked on an explorer, never rebroadcast)`);
    }
    if (batch.root_hash.toLowerCase() !== body.toLowerCase()) {
      stop('SUBMIT_ROOT_MISMATCH', `batch ${batchId} root ${batch.root_hash} does not match the passed root — refusing to anchor a different tree`);
    }
  }

  /* No provisional status write: the schema forbids Submitted without a tx
     hash, so the batch stays Pending until the broadcast is ACCEPTED (hash
     in hand), then Pending→Submitted runs with the hash in the same step. */

  let response = null;
  let txHash = null;
  try {
    const result = await guard.send(() => chain.anchorRootTx(normRoot));
    response = result.response !== undefined ? result.response : result;
    txHash = (response && (response.hash || response.transactionHash)) || null;
  } catch (err) {
    /* Broadcast attempt began; no hash came back. deploy.js's taxonomy:
       hash-less failures are UNCERTAIN unless RPC rejection evidence exists
       (an actual eth_sendRawTransaction JSON-RPC error) — never infer
       "nothing was sent" from a missing hash alone. The DB records Failed
       (the single submit attempt is spent); events stay Local; the caller
       must check an explorer before assuming anything. */
    const definiteRejection = typeof chain.isRpcSendRejectionError === 'function' && chain.isRpcSendRejectionError(err);
    await dataSource.updateBatchStatus(batchId, 'Failed', null);
    return {
      ok: false,
      outcome: definiteRejection ? 'REJECTED' : 'UNCERTAIN',
      label: definiteRejection ? 'BROADCAST_REJECTED' : 'BROADCAST_FAILED_NO_TX_HASH',
      detail: String((err && err.message) || err),
      txHash: null,
    };
  }
  if (!txHash) {
    /* seam resolved without a hash — evidence-less failure, same handling */
    await dataSource.updateBatchStatus(batchId, 'Failed', null);
    return {
      ok: false,
      outcome: 'UNCERTAIN',
      label: 'BROADCAST_NO_TX_HASH',
      detail: 'anchorRootTx resolved without a transaction hash',
      txHash: null,
    };
  }

  /* The RPC accepted the tx: hash is real. Pending→Submitted with the hash
     (satisfying "Submitted rows require anchor_tx_hash" by construction). */
  validateBatchUpdate('Pending', 'Submitted');
  await dataSource.setBatchTxHash(batchId, txHash);
  await dataSource.updateBatchStatus(batchId, 'Submitted', txHash);

  /* Receipt wait. Any failure keeps the batch Submitted (hash retained),
     events Local — the operator verifies the hash manually; never retry.
     EXCEPT a confirmed revert: ethers v6 wait() THROWS CALL_EXCEPTION with
     the receipt attached when the receipt's status is exactly 0
     (provider.js checkReceipt). Only a numeric status of exactly 0 on the
     thrown error's receipt is a CONFIRMED on-chain revert (no Number()
     coercion — strings/null/undefined stay uncertain): the batch moves to
     Failed WITH the tx hash retained as audit evidence, events stay Local.
     Timeouts and every other failure carry no such receipt and remain
     UNCERTAIN / RECEIPT_WAIT_FAILED with the batch Submitted. */
  let receipt;
  try {
    receipt = await withReceiptTimeout(response.wait(), waitMs);
  } catch (err) {
    const rcpt = (err && typeof err === 'object' && err.receipt && typeof err.receipt === 'object')
      ? err.receipt : null;
    if (rcpt !== null && rcpt.status === 0) {
      validateBatchUpdate('Submitted', 'Failed');
      await dataSource.updateBatchStatus(batchId, 'Failed', txHash);
      return {
        ok: false,
        outcome: 'REVERTED',
        label: 'RECEIPT_REVERTED',
        detail: `receipt status ${rcpt.status} (wait() rejected with CALL_EXCEPTION)`,
        txHash,
      };
    }
    return {
      ok: false,
      outcome: 'UNCERTAIN',
      label: 'RECEIPT_WAIT_FAILED',
      detail: String((err && err.message) || err),
      txHash,
    };
  }
  if (!receipt || typeof receipt !== 'object' || receipt.status === undefined || receipt.status === null) {
    return {
      ok: false,
      outcome: 'UNCERTAIN',
      label: 'RECEIPT_UNUSABLE',
      detail: `receipt has no status (${String(receipt)})`,
      txHash,
    };
  }
  if (Number(receipt.status) !== 1) {
    /* Definite on-chain revert: batch Failed (hash stays as audit evidence;
       events stay Local). */
    validateBatchUpdate('Submitted', 'Failed');
    await dataSource.updateBatchStatus(batchId, 'Failed', txHash);
    return {
      ok: false,
      outcome: 'REVERTED',
      label: 'RECEIPT_REVERTED',
      detail: `receipt.status ${receipt.status}`,
      txHash,
    };
  }
  return {
    ok: true,
    outcome: 'CONFIRMED',
    receipt,
    txHash,
    blockNumber: receipt.blockNumber,
    blockTimeEpoch: receipt.blockTimestamp !== undefined && receipt.blockTimestamp !== null
      ? Number(receipt.blockTimestamp)
      : null,
  };
}

function withReceiptTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new AnchoringError('RECEIPT_TIMEOUT', `exceeded ${ms}ms`)), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

/* ------------------------------------------------------------------ */
/* 6. Confirmation — statuses move ONLY on a confirmed receipt          */
/* ------------------------------------------------------------------ */

/* Called exclusively after submitBatch returned ok:true. One atomic
   application-level commit, in the order the schema dictates:
     1. batch: Pending/Submitted → Confirmed with tx hash + block evidence
        (Submitted→Confirmed requires anchor_tx_hash + block_number)
     2. per event: Local → Anchored with payload_hash + previous_hash +
        anchor_tx_hash + batch_id IN THE SAME UPDATE (trigger rule), then
        Anchored → Verified with hashes intact (the batch's root is on
        chain; verification itself runs below — here we stop at Anchored;
        verifyBatchLocal flips to Verified)
   Events are Anchored only in step 2, strictly after the batch write
   succeeded. If the batch write throws, events stay Local and the error
   propagates — a partial state is impossible at the event level. */
async function confirmBatch({ batchId, submitResult, dataSource }) {
  if (!submitResult || !submitResult.ok || submitResult.outcome !== 'CONFIRMED') {
    stop('CONFIRM_INVALID_INPUT', 'confirmBatch requires a confirmed submit result');
  }
  const { txHash, blockNumber, blockTimeEpoch } = submitResult;
  if (!TX_HASH_RE.test(txHash)) stop('CONFIRM_TX_HASH_INVALID', 'tx hash must be 0x + 64 hex chars');
  const blockNumberInt = Number(blockNumber);
  if (!Number.isSafeInteger(blockNumberInt) || blockNumberInt <= 0) {
    stop('CONFIRM_BLOCK_NUMBER_INVALID', 'confirmed receipt must carry a positive block number');
  }
  const blockTime = blockTimeEpoch !== null ? utcDateTime(blockTimeEpoch) : null;
  if (blockTimeEpoch !== null && blockTime === null) {
    stop('CONFIRM_BLOCK_TIME_INVALID', 'block timestamp out of range');
  }

  validateBatchUpdate('Submitted', 'Confirmed');
  /* trigger parity BEFORE any write: confirming requires block evidence;
     the timestamp is fetched by the real chain seam (eth_getBlockReceipt)
     and an epochless receipt must not leave a half-confirmed batch row. */
  if (blockTime === null) {
    stop('CONFIRM_BLOCK_TIME_MISSING', 'receipt carries no block timestamp; fetch it before confirming');
  }
  await dataSource.confirmBatchRow(batchId, { txHash, blockNumber: blockNumberInt, blockTime });
  /* Member hashes come from the anchorBatchEvents call itself: events are
     still Local at confirm time (previous_hash/payload_hash in the events
     table are NULL until this very write), so reading them back would see
     NULLs. The authoritative member list is the one the batch was created
     with — passed in from the plan; when not supplied, the source must
     provide members with the plan-derived hashes. */
  const members = await dataSource.getBatchMembers(batchId);
  if (!Array.isArray(members) || members.length === 0) {
    stop('CONFIRM_MEMBERS_MISSING', `batch ${batchId} has no member events`);
  }
  for (const m of members) {
    if (!HEX64_RE.test(m.payload_hash)) {
      stop('CONFIRM_MEMBER_HASH_INVALID', `event ${m.event_id} payload_hash missing/invalid — the caller must supply plan hashes via getBatchMembers`);
    }
    if (m.previous_hash === null || m.previous_hash === undefined) {
      /* derive genesis/previous from id order when the source returns raw rows */
      m.previous_hash = m.derived_previous_hash !== undefined && m.derived_previous_hash !== null
        ? m.derived_previous_hash
        : (m.position === 0 ? GENESIS_PREVIOUS_HASH : null);
      if (!m.previous_hash) {
        stop('CONFIRM_MEMBER_HASH_INVALID', `event ${m.event_id} previous_hash missing — the caller must supply plan-derived hashes via getBatchMembers`);
      }
    }
    if (!HEX64_RE.test(m.previous_hash)) {
      stop('CONFIRM_MEMBER_HASH_INVALID', `event ${m.event_id} previous_hash invalid`);
    }
  }
  await dataSource.anchorBatchEvents(batchId, { txHash, members });
  return { batchId, txHash, blockNumber: blockNumberInt, blockTime, memberCount: members.length };
}

/* ------------------------------------------------------------------ */
/* 7. Local verification — root recomputation and tamper detection      */
/* ------------------------------------------------------------------ */

/* Recompute the batch root from CURRENT snapshot bytes of the member
   events and compare with the anchored root. Unchanged records → match
   (verifiable). Any change to any snapshot payload, or a deleted/replaced
   snapshot row (missing member), → a different root → TAMPERING DETECTED.
   Runs entirely offline over dataSource rows. */
async function verifyBatchLocal({ batchId, dataSource, expectedRoot = null }) {
  const batch = await dataSource.getBatch(batchId);
  if (!batch) stop('VERIFY_BATCH_NOT_FOUND', `batch ${batchId} does not exist`);
  if (!HEX64_RE.test(batch.root_hash)) stop('VERIFY_ROOT_INVALID', 'batch root_hash is malformed');

  const members = await dataSource.getBatchMemberSnapshots(batchId);
  const problems = [];
  if (!Array.isArray(members) || members.length === 0) {
    problems.push({ kind: 'NO_MEMBERS', detail: 'no snapshot rows joined for this batch' });
  } else {
    if (members.length !== batch.leaf_count) {
      problems.push({ kind: 'MEMBER_COUNT_CHANGED', detail: `snapshots ${members.length}, batch recorded ${batch.leaf_count}` });
    }
    for (const m of members) {
      if (typeof m.payload !== 'string' || m.payload.length === 0) {
        problems.push({ kind: 'SNAPSHOT_MISSING', event_id: m.event_id });
        continue;
      }
      if (typeof m.payload_hash !== 'string' || !HEX64_RE.test(m.payload_hash)) {
        problems.push({ kind: 'SNAPSHOT_HASH_INVALID', event_id: m.event_id });
      }
    }
    const present = members.filter((m) => typeof m.payload === 'string' && m.payload.length > 0);
    if (present.length === members.length && members.length > 0) {
      /* Re-hash the snapshot PAYLOAD BYTES, not the stored payload_hash
         column. A tamper that edits payload bytes removes the stored hash's
         trustworthiness — only a fresh hash of the current bytes proves
         what the tree leaves were. */
      const recomputedHashes = new Map();
      for (const m of present) {
        try {
          recomputedHashes.set(m.event_id, sha256Hex(Buffer.from(m.payload, 'utf8')));
        } catch (err) {
          problems.push({ kind: 'ROOT_RECOMPUTE_FAILED', event_id: m.event_id, detail: String(err && err.message || err) });
        }
      }
      for (const m of present) {
        const re = recomputedHashes.get(m.event_id);
        if (re && !timingSafeHexEqual(re, String(m.payload_hash).toLowerCase())) {
          problems.push({
            kind: 'SNAPSHOT_HASH_MISMATCH',
            event_id: m.event_id,
            detail: `payload re-hash ${re} differs from stored payload_hash ${m.payload_hash} — record was modified`,
          });
        }
      }
      let recomputedRoots = null;
      if (recomputedHashes.size === present.length) {
        try {
          recomputedRoots = merkleRoot(present.map((m) => recomputedHashes.get(m.event_id)));
        } catch (err) {
          problems.push({ kind: 'ROOT_RECOMPUTE_FAILED', detail: String(err && err.message || err) });
        }
      }
      if (recomputedRoots) {
        if (!timingSafeHexEqual(recomputedRoots, batch.root_hash)) {
          problems.push({
            kind: 'ROOT_MISMATCH',
            detail: `recomputed root ${recomputedRoots} differs from anchored root ${batch.root_hash} — records were modified or snapshots tampered`,
          });
        }
        if (expectedRoot && !timingSafeHexEqual(recomputedRoots, expectedRoot.replace(/^0x/, '').toLowerCase())) {
          problems.push({
            kind: 'ONCHAIN_ROOT_MISMATCH',
            detail: `local root ${recomputedRoots} differs from expected on-chain root ${expectedRoot}`,
          });
        }
      }
    }
  }
  return {
    batchId,
    rootHash: batch.root_hash,
    verified: problems.length === 0,
    problems,
  };
}

/* Single-record verification: the record's snapshot payload re-hashes to
   its stored payload_hash (unchanged record) — and, when the record's event
   belongs to a Confirmed batch, the whole-batch root still recomputes to
   the anchored root. Modified record => exactly one of these fails. */
async function verifyRecordLocal({ eventId, dataSource, expectedRoot = null }) {
  const snap = await dataSource.getEventSnapshot(eventId);
  if (!snap) {
    return { eventId, verified: false, problems: [{ kind: 'SNAPSHOT_MISSING', event_id: eventId }] };
  }
  const problems = [];
  let recomputed = null;
  try {
    recomputed = sha256Hex(Buffer.from(snap.payload, 'utf8'));
  } catch (err) {
    problems.push({ kind: 'RECOMPUTE_HASH_FAILED', detail: String(err && err.message || err) });
  }
  if (recomputed && !timingSafeHexEqual(recomputed, String(snap.payload_hash).toLowerCase())) {
    problems.push({
      kind: 'RECORD_MODIFIED',
      detail: `payload re-hash ${recomputed} differs from stored payload_hash ${snap.payload_hash}`,
    });
  }
  const ev = await dataSource.getEvent(eventId);
  if (ev && ev.batch_id !== null && ev.batch_id !== undefined) {
    if (recomputed && problems.length === 0) {
      const batchCheck = await verifyBatchLocal({ batchId: ev.batch_id, dataSource, expectedRoot });
      if (!batchCheck.verified) {
        problems.push(...batchCheck.problems.map((p) => ({ ...p, via: 'batch' })));
      }
    }
  }
  return { eventId, verified: problems.length === 0, problems };
}

/* ------------------------------------------------------------------ */
/* One-call orchestrator (offline plan phase — no chain, no key)        */
/* ------------------------------------------------------------------ */

/* The safe half of the workflow: select → recompute → plan → create the
   Pending batch. Returns everything submitBatch needs. Chain contact
   happens only in submitBatch with explicit seams — this function never
   touches network or keys. */
async function planBatch({ dataSource, network, contractAddress = null }) {
  const rows = await dataSource.selectAnchorableEvents();
  const { eligible, rejected: selRejected } = selectEvents({ rows });
  if (eligible.length === 0) {
    /* Surface selection rejections verbatim — the operator must see WHY */
    return { planned: false, reason: 'NO_ELIGIBLE_EVENTS', selectionRejections: selRejected };
  }
  const { validated, rejected: hashRejected } = recomputeSnapshotHashes({ events: eligible, allowNone: true });
  if (validated.length === 0) {
    return { planned: false, reason: 'NO_VALID_SNAPSHOTS', hashRejections: hashRejected };
  }
  const plan = buildBatchPlan({ events: validated });
  const { batchId } = await createBatch({ plan, network, contractAddress, dataSource });
  return {
    planned: true,
    batchId,
    plan,
    selectionRejections: selRejected,
    hashRejections: hashRejected,
  };
}

module.exports = {
  GENESIS_PREVIOUS_HASH,
  HEX64_RE,
  TX_HASH_RE,
  AnchoringError,
  selectEvents,
  recomputeSnapshotHashes,
  buildBatchPlan,
  validateBatchInsertRow,
  createBatch,
  validateBatchUpdate,
  submitBatch,
  confirmBatch,
  verifyBatchLocal,
  verifyRecordLocal,
  planBatch,
  utcDateTime,
};
