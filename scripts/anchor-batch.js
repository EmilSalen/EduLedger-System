/* EduLedger — anchoring CLI (MAIN-process-style plain node wiring).

   Modes:
     node scripts/anchor-batch.js                 → OFFLINE plan only:
                                                    select → recompute →
                                                    Merkle plan → create the
                                                    Pending batch. NO network,
                                                    NO key, NO broadcast.
     node scripts/anchor-batch.js --submit        → the REAL anchoring run:
                                                    connects the approved
                                                    contract ABI + wallet + RPC
                                                    + guard and broadcasts
                                                    anchorRoot(root) EXACTLY
                                                    ONCE, waits for the
                                                    receipt, confirms batch +
                                                    events on-chain evidence.
                                                    Requires separate explicit
                                                    operator authorization.
     node scripts/anchor-batch.js --verify N      → local verification only:
                                                    recompute the batch root
                                                    from current snapshots and
                                                    compare with the batch's
                                                    anchored root (tamper
                                                    detection). No chain, no
                                                    key.
     node scripts/anchor-batch.js --verify-record N → same, single event.

   DELIBERATE-INVOCATION TOOLING. Nothing here runs at app startup; the app's
   main process never imports this file. Like deploy-anchor.js, submission is
   gated behind an explicit flag AND a native confirmation gate.

   Transaction bodies are SYNCHRONOUS (better-sqlite3): no await inside
   db.withTransaction — the async callback guard would reject an async body.

   All business logic lives in src/main/services/anchoring.js; all chain
   discipline (single broadcast, receipt evidence) mirrors deploy.js's
   guards. protected files are NOT touched: this CLI never modifies
   deploy.js, the contract artifacts, sentinel offsets, approval records,
   wallet-store.js, provider.js, or anchor.js — it only USES them. */

const { dialog } = require('electron');
const { ethers } = require('ethers');
const anchoring = require('../src/main/services/anchoring');
const hashing = require('../src/main/services/hashing');
const db = require('../src/main/database');
const providerModule = require('../src/main/blockchain/provider');
const walletStore = require('../src/main/blockchain/wallet-store');
const anchor = require('../src/main/blockchain/anchor');
const preflight = require('../src/main/blockchain/preflight');
const deploy = require('../src/main/blockchain/deploy');
const { safeStorage } = require('electron');

/* ------------------------------------------------------------------ */
/* DataSource — production SQLite backed (swappable for tests)         */
/* ------------------------------------------------------------------ */

function mySqlDataSource() {
  return {
    async selectAnchorableEvents() {
      return db.query(
        `SELECT e.event_id, e.event_type, e.entity_type, e.entity_id, e.status,
                s.payload, s.payload_hash, s.created_at AS snapshot_created_at
         FROM events e
         JOIN event_snapshots s ON s.event_id = e.event_id
         WHERE e.status = 'Local' AND e.batch_id IS NULL
         ORDER BY e.event_id ASC`);
    },
    async insertBatch(row, members) {
      return db.withTransaction((txn) => {
        const ins = txn(
          `INSERT INTO anchor_batches
             (root_hash, leaf_count, first_event_id, last_event_id,
              network, contract_address, status)
          VALUES (?, ?, ?, ?, ?, ?, 'Pending')`,
          [String(row.root_hash), String(row.leaf_count),
           String(row.first_event_id), String(row.last_event_id),
           String(row.network), row.contract_address]);
        const batchId = ins.insertId;
        for (const m of members) {
          txn(
            `UPDATE events SET batch_id = ? WHERE event_id = ? AND batch_id IS NULL`,
            [String(batchId), String(m.event_id)]);
        }
        return { batchId };
      });
    },
    async setBatchTxHash(batchId, txHash) {
      await db.query(
        `UPDATE anchor_batches SET anchor_tx_hash = ? WHERE batch_id = ? AND anchor_tx_hash IS NULL`,
        [String(txHash), String(batchId)]);
    },
    async updateBatchStatus(batchId, status, txHash) {
      if (status === 'Failed') {
        await db.query(
          `UPDATE anchor_batches SET status = 'Failed',
             submit_attempts = submit_attempts + 1,
             last_attempt_at = CURRENT_TIMESTAMP
           WHERE batch_id = ?`,
          [String(batchId)]);
      } else if (status === 'Submitted') {
        await db.query(
          `UPDATE anchor_batches SET status = 'Submitted',
             submit_attempts = submit_attempts + 1,
             last_attempt_at = CURRENT_TIMESTAMP
           WHERE batch_id = ? AND anchor_tx_hash = ?`,
          [String(batchId), String(txHash)]);
      } else {
        throw new anchoring.AnchoringError('CLI_STATUS_UNEXPECTED', `updateBatchStatus(${status}) is not a CLI state`);
      }
    },
    async confirmBatchRow(batchId, { txHash, blockNumber, blockTime }) {
      await db.query(
        `UPDATE anchor_batches
         SET status = 'Confirmed', anchor_tx_hash = ?,
             block_number = ?, block_time = ?
         WHERE batch_id = ?`,
        [String(txHash), String(blockNumber), String(blockTime), String(batchId)]);
    },
    async getBatchMembers(batchId) {
      /* Plan-derived hashes: events.payload_hash is still NULL at confirm
         time (it is written by anchorBatchEvents) — the plan validated
         event_snapshots.payload_hash, and previous_hash is the prior
         member's payload_hash in event_id order (genesis for the first). */
      const rows = await db.query(
        `SELECT e.event_id, s.payload_hash
         FROM events e
         JOIN event_snapshots s ON s.event_id = e.event_id
         WHERE e.batch_id = ?
         ORDER BY e.event_id ASC`,
        [String(batchId)]);
      return rows.map((r, i) => ({
        event_id: r.event_id,
        payload_hash: String(r.payload_hash),
        previous_hash: i === 0 ? anchoring.GENESIS_PREVIOUS_HASH : String(rows[i - 1].payload_hash),
      }));
    },
    async anchorBatchEvents(batchId, { txHash, members }) {
      await db.withTransaction((txn) => {
        for (const m of members) {
          /* One UPDATE carries every required column at once:
             status + payload_hash + previous_hash + anchor_tx_hash. */
          txn(
            `UPDATE events
             SET status = 'Anchored',
                 payload_hash = ?, previous_hash = ?, anchor_tx_hash = ?
             WHERE event_id = ? AND batch_id = ? AND status = 'Local'`,
            [String(m.payload_hash), String(m.previous_hash), String(txHash),
             String(m.event_id), String(batchId)]);
          txn(
            `UPDATE events SET status = 'Verified'
             WHERE event_id = ? AND status = 'Anchored'
               AND payload_hash IS NOT NULL AND previous_hash IS NOT NULL
               AND anchor_tx_hash IS NOT NULL`,
            [String(m.event_id)]);
        }
      });
    },
    async getBatch(batchId) {
      const rows = await db.query(
        `SELECT batch_id, root_hash, leaf_count, status, network, contract_address
         FROM anchor_batches WHERE batch_id = ?`,
        [String(batchId)]);
      return rows[0] || null;
    },
    async getBatchMemberSnapshots(batchId) {
      return db.query(
        `SELECT e.event_id, s.payload, s.payload_hash
         FROM events e
         JOIN event_snapshots s ON s.event_id = e.event_id
         WHERE e.batch_id = ?
         ORDER BY e.event_id ASC`,
        [String(batchId)]);
    },
    async getEvent(eventId) {
      const rows = await db.query(
        `SELECT event_id, batch_id, status FROM events WHERE event_id = ?`,
        [String(eventId)]);
      return rows[0] || null;
    },
    async getEventSnapshot(eventId) {
      const rows = await db.query(
        `SELECT event_id, payload, payload_hash FROM event_snapshots WHERE event_id = ?`,
        [String(eventId)]);
      return rows[0] || null;
    },
  };
}

/* ------------------------------------------------------------------ */
/* Chain seam — real wiring (only reached with --submit)               */
/* ------------------------------------------------------------------ */

/* Builds the anchorRoot response from the approved ABI + initialized
   provider + decrypted wallet. Broadcasts EXACTLY ONCE via the guard the
   caller passes (anchoring.submitBatch). Never contacts anything unless
   the operator chose --submit.

   Stage 6A: preflight (read-only RPC: authority, balance, gas, staticCall
   simulation) runs BEFORE the private key is loaded or decrypted. Any
   preflight failure throws a PREFLIGHT_ labeled AnchoringError and the
   Pending batch stays Pending (no Failed write — no tx hash ever existed). */
async function buildChainSeam({ rootHex = null } = {}) {
  const ws = walletStore.status({ safeStorage });
  if (!ws.exists || !ws.address) {
    throw new anchoring.AnchoringError('WALLET_NOT_CREATED', 'run wallet creation first (its own authorization)');
  }
  const cc = anchor.loadContractConfig(null);
  if (!cc.deployed) throw new anchoring.AnchoringError('CONTRACT_NOT_DEPLOYED', cc.error);
  const init = await providerModule.initialize({});
  if (!init.ok) throw new anchoring.AnchoringError(init.blockedReason.split(':')[0], init.blockedReason);
  await providerModule.assertNetworkIdentity();
  const provider = providerModule.getProvider();

  /* Preflight with the PUBLIC wallet address only — key material is not in
     scope until the checks have passed. */
  const ctx = preflight.buildPreflightContext({
    address: cc.address, rootHex, provider,
  });
  const pf = await preflight.runPreflight({
    submitter: ws.address,
    rootHex,
    provider,
    contract: ctx.contract,
    fromAddress: ws.address,
    data: ctx.data,
    iface: ctx.iface,
  });

  const privateKey = walletStore.loadPrivateKey({ safeStorage });
  const signer = new ethers.Wallet(privateKey, provider);
  const contract = new ethers.Contract(cc.address, anchor.loadApprovedAbi(), signer);
  return {
    address: signer.address,
    contractAddress: cc.address,
    preflight: pf.details,
    async anchorRootTx(rootHexArg) {
      /* Returns the ethers v6 ContractTransaction: .hash + .wait(). */
      return contract.anchorRoot(rootHexArg);
    },
    async getBlockTimestamp(blockNumber) {
      const block = await provider.getBlock(blockNumber);
      return block ? Number(block.timestamp) : null;
    },
  };
}

/* ------------------------------------------------------------------ */
/* Modes                                                               */
/* ------------------------------------------------------------------ */

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i === -1) return null;
  const v = process.argv[i + 1];
  return (v && !v.startsWith('--')) ? v : true;
}

(async () => {
  let exitCode = 0;
  try {
    const chain = process.env.EDULEDGER_NETWORK_NAME || 'base-sepolia';

    if (arg('--verify-record')) {
      const evId = Number(arg('--verify-record'));
      if (!Number.isInteger(evId) || evId <= 0) throw new anchoring.AnchoringError('CLI_ARG_INVALID', '--verify-record needs an event id');
      const res = await anchoring.verifyRecordLocal({ eventId: evId, dataSource: mySqlDataSource() });
      console.log(JSON.stringify(res, null, 2));
      if (!res.verified) exitCode = 1;
    } else if (arg('--verify')) {
      const bId = Number(arg('--verify'));
      if (!Number.isInteger(bId) || bId <= 0) throw new anchoring.AnchoringError('CLI_ARG_INVALID', '--verify needs a batch id');
      const res = await anchoring.verifyBatchLocal({ batchId: bId, dataSource: mySqlDataSource() });
      console.log(JSON.stringify(res, null, 2));
      if (!res.verified) exitCode = 1;
    } else if (arg('--submit')) {
      /* ---------- REAL SUBMISSION (separate authorization) ---------- */
      const ds = mySqlDataSource();
      const planned = await anchoring.planBatch({ dataSource: ds, network: chain });
      if (!planned.planned) {
        console.error(`plan failed: ${planned.reason}`);
        if (planned.selectionRejections) console.error(JSON.stringify(planned.selectionRejections, null, 2));
        process.exit(1);
      }
      console.log(`planned batch ${planned.batchId}: root=0x${planned.plan.rootHash} leaves=${planned.plan.leafCount} events=[${planned.plan.firstEventId}..${planned.plan.lastEventId}]`);

      const seam = await buildChainSeam({ rootHex: `0x${planned.plan.rootHash}` });
      const gate = await dialog.showMessageBox({
        type: 'warning',
        title: 'EduLedger — authorize ONE anchoring transaction',
        message:
          `You are about to SIGN AND BROADCAST exactly one anchorRoot(root) transaction on ${chain}.\n\n` +
          `Batch:            ${planned.batchId}\n` +
          `Root:             0x${planned.plan.rootHash}\n` +
          `Events anchored:  ${planned.plan.leafCount} (${planned.plan.firstEventId}..${planned.plan.lastEventId})\n` +
          `Contract:         ${seam.contractAddress}\n` +
          `From wallet:      ${seam.address}`,
        detail: 'After broadcast: the tool NEVER rebroadcasts. A Failed outcome leaves the batch Failed — a new batch is the only retry. Event statuses change ONLY after a confirmed receipt.',
        buttons: ['Cancel — do nothing', 'Authorize and anchor'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (gate.response !== 1) {
        console.log('gate: cancelled before signing — nothing was broadcast. The Pending batch stays Pending (it can still be submitted later).');
        process.exit(0);
      }

      let used = false;
      const guard = { async send(impl) { if (used) throw new anchoring.AnchoringError('BROADCAST_REFUSED_DOUBLE', 'a broadcast was already attempted'); used = true; return impl(); } };
      const submitResult = await anchoring.submitBatch({
        batchId: planned.batchId,
        rootHash: planned.plan.rootHash,
        chain: seam,
        guard,
        dataSource: ds,
      });
      if (!submitResult.ok) {
        console.error(`STOP ${submitResult.outcome} ${submitResult.label}: ${submitResult.detail}` +
          (submitResult.txHash ? `\nTransaction hash (check manually; DO NOT rebroadcast): ${submitResult.txHash}` : ''));
        process.exit(2);
      }
      /* Enrich the receipt with the block timestamp before confirming. */
      if (submitResult.blockTimeEpoch === null || submitResult.blockTimeEpoch === undefined) {
        submitResult.blockTimeEpoch = await seam.getBlockTimestamp(submitResult.blockNumber);
      }
      const confirmed = await anchoring.confirmBatch({ batchId: planned.batchId, submitResult, dataSource: ds });
      console.log(`CONFIRMED batch ${confirmed.batchId} — tx ${confirmed.txHash} block ${confirmed.blockNumber} — ${confirmed.memberCount} events Anchored→Verified.`);
      console.log(`Verify any time (offline inspection): node scripts/anchor-batch.js --verify ${confirmed.batchId}`);
    } else {
      /* ---------- OFFLINE PLAN ONLY (default) ---------- */
      const ds = mySqlDataSource();
      const planned = await anchoring.planBatch({ dataSource: ds, network: chain });
      console.log(JSON.stringify(planned, null, 2));
      if (!planned.planned) process.exit(1);
      console.log(`\nOFFLINE PLAN COMPLETE — batch ${planned.batchId} is Pending. Nothing was broadcast.`);
      console.log('The real submission (separate authorization): node scripts/anchor-batch.js --submit');
    }
  } catch (err) {
    console.error(`ANCHORING_STOPPED: ${(err && err.detail) || (err && err.message) || err}`);
    if (err && err.label) console.error(`label: ${err.label}`);
    exitCode = exitCode || 1;
  }
  db.close().catch(() => {}).finally(() => process.exit(exitCode));
})();
