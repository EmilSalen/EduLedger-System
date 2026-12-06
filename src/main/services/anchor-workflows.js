/* ==========================================================================
   EduLedger — anchor workflows (MAIN process only).
   Turn the UI's batch actions into the SAME production chain runs the
   anchoring CLI performs:

     * provider connect  — provider.initialize() on explicit user action
                           (fixes the "Not connected" badge / root-verify
                           modal without any startup dial-out)
     * submit            — existing Pending batch → native authorize dialog
                           (the operator signs NOTHING from the renderer;
                           key material never leaves the main process)
                           → anchoring.submitBatch → confirmBatch.

   Chain discipline is untouched: ethers signer built from the approved ABI,
   wallet-store (safeStorage/DPAPI) + provider module, exactly-once
   broadcast via guard.send, receipt wait, block-timestamp enrichment.
   A busy lock serializes submissions — one gate dialog, one broadcast
   attempt at a time. Cancellation at the dialog is a clean no-op: the
   Pending batch stays Pending.
   ========================================================================== */

const { dialog } = require('electron');
const { ethers } = require('ethers');
const anchoring = require('./anchoring');
const providerModule = require('../blockchain/provider');
const walletStore = require('../blockchain/wallet-store');
const anchor = require('../blockchain/anchor');
const preflight = require('../blockchain/preflight');
const provisionDefaults = require('../blockchain/provision-defaults');
const { safeStorage } = require('electron');

/* Signing assets are prepared through the wallet-store + provider modules,
   mirroring the proven CLI chain seam. Never logs key material.

   Stage 6A: preflight (read-only RPC) runs BEFORE the private key is ever
   loaded or decrypted. It fails closed — any authority/balance/gas/
   simulation problem throws with a PREFLIGHT_ label BEFORE signing assets
   exist and BEFORE the batch's Pending state has any chance to move. */
async function buildChainSeam({ rootHex = null } = {}) {
  const ws = walletStore.status({ safeStorage });
  if (!ws.exists || !ws.address) {
    throw new anchoring.AnchoringError('WALLET_NOT_CREATED', 'no development wallet exists');
  }
  const cc = anchor.loadContractConfig(null);
  if (!cc.deployed) throw new anchoring.AnchoringError('CONTRACT_NOT_DEPLOYED', cc.error);
  const init = await providerModule.initialize({});
  if (!init.ok) throw new anchoring.AnchoringError(init.blockedReason.split(':')[0], init.blockedReason);
  await providerModule.assertNetworkIdentity();
  const provider = providerModule.getProvider();

  /* Preflight with the PUBLIC wallet address only — no key material is in
     scope yet. rootHex is optional only for callers with no root in hand
     (none exist today); a root-bearing submit path always passes it. */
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
      return contract.anchorRoot(rootHexArg);
    },
    async getBlockTimestamp(blockNumber) {
      const block = await provider.getBlock(blockNumber);
      return block ? Number(block.timestamp) : null;
    },
  };
}

/* --------------------------------------------------------------- */
/* Provider connect (explicit user action from the Blockchain page) */
/* --------------------------------------------------------------- */

async function connectProvider() {
  /* First-use machine setup: rpc.json/contract.json are machine-local and
     ship with neither the installer nor the repo, so a fresh PC correctly
     reports RPC_NOT_CONFIGURED / CONTRACT_NOT_DEPLOYED. Write the known-good
     PUBLIC defaults (public endpoint + public deployed-contract record)
     only when a file is absent — existing files are never modified, and
     failures degrade to the unchanged fail-closed load below. */
  const provisioned = provisionDefaults.ensureChainConfigDefaults({});
  const init = await providerModule.initialize({});
  return {
    ok: init.ok,
    provisioned: {
      rpc: provisioned.rpc.action,
      contract: provisioned.contract.action,
    },
    ...providerModule.currentStatus(),
  };
}

/* --------------------------------------------------------------- */
/* Submit an EXISTING Pending batch                                  */
/* --------------------------------------------------------------- */

let submitBusy = false;

/* Runs anchoring.submitBatch + confirmBatch for a batch that already exists
   (selected by id; its stored root is passed to submitBatch, which re-checks
   the row's Pending state and root match before anything is signed).

   Returns a plain, serializable result for IPC:
     { ok, cancelled } | { ok, outcome, label, detail, txHash }
     | { ok:true, batchId, txHash, blockNumber, blockTime, memberCount } */
async function submitExistingBatch({ batchId, dataSource, parentWindow = null }) {
  if (submitBusy) {
    throw new anchoring.AnchoringError('SUBMIT_BUSY', 'a submission is already in progress');
  }
  submitBusy = true;
  try {
    const batch = await dataSource.getBatch(batchId);
    if (!batch) throw new anchoring.AnchoringError('BATCH_NOT_FOUND', `batch ${batchId} does not exist`);
    if (batch.status !== 'Pending') {
      throw new anchoring.AnchoringError('BATCH_NOT_PENDING',
        `batch ${batchId} is ${batch.status}; only Pending batches can be submitted (a Submitted batch must be checked on an explorer, never rebroadcast)`);
    }

    const seam = await buildChainSeam({ rootHex: `0x${batch.root_hash}` });

    /* The same native gate the CLI shows. Cancel = clean no-op. */
    const gateOpts = {
      type: 'warning',
      title: 'EduLedger — authorize ONE anchoring transaction',
      message:
        `You are about to SIGN AND BROADCAST exactly one anchorRoot(root) transaction on ${batch.network}.\n\n` +
        `Batch:            ${batch.batch_id}\n` +
        `Root:             0x${batch.root_hash}\n` +
        `Events anchored:  ${batch.leaf_count} (${batch.first_event_id}..${batch.last_event_id})\n` +
        `Contract:         ${seam.contractAddress}\n` +
        `From wallet:      ${seam.address}`,
      detail: 'After broadcast: the app NEVER rebroadcasts. A Failed outcome leaves the batch Failed — a new batch is the only retry. Event statuses change ONLY after a confirmed receipt.',
      buttons: ['Cancel — do nothing', 'Authorize and anchor'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    };
    const gate = parentWindow && !parentWindow.isDestroyed()
      ? await dialog.showMessageBox(parentWindow, gateOpts)
      : await dialog.showMessageBox(gateOpts);
    if (gate.response !== 1) {
      return { ok: true, cancelled: true };
    }

    let used = false;
    const guard = {
      async send(impl) {
        if (used) throw new anchoring.AnchoringError('BROADCAST_REFUSED_DOUBLE', 'a broadcast was already attempted');
        used = true;
        return impl();
      },
    };

    const submitResult = await anchoring.submitBatch({
      batchId: batch.batch_id,
      rootHash: batch.root_hash,
      chain: { ...seam, isRpcSendRejectionError: require('../blockchain/deploy').isRpcSendRejectionError },
      guard,
      dataSource,
    });
    if (!submitResult.ok) {
      return {
        ok: true,
        cancelled: false,
        outcome: submitResult.outcome,
        label: submitResult.label,
        detail: submitResult.detail,
        txHash: submitResult.txHash || null,
      };
    }
    /* Enrich the receipt with the block timestamp before confirming. */
    if (submitResult.blockTimeEpoch === null || submitResult.blockTimeEpoch === undefined) {
      submitResult.blockTimeEpoch = await seam.getBlockTimestamp(submitResult.blockNumber);
    }
    const confirmed = await anchoring.confirmBatch({
      batchId: batch.batch_id,
      submitResult,
      dataSource,
    });
    return {
      ok: true,
      cancelled: false,
      batchId: confirmed.batchId,
      outcome: 'CONFIRMED',
      txHash: confirmed.txHash,
      blockNumber: confirmed.blockNumber,
      blockTime: confirmed.blockTime,
      memberCount: confirmed.memberCount,
    };
  } finally {
    submitBusy = false;
  }
}

function submitBusyState() {
  return submitBusy;
}

module.exports = {
  buildChainSeam,
  connectProvider,
  submitExistingBatch,
  submitBusyState,
};
