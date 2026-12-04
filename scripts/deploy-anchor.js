/* EduLedger — Stage 3B-5 deployment launcher (MAIN process, Electron).

   DELIBERATE-INVOCATION TOOLING — this script's existence and installation
   do NOT authorize deployment. Deployment requires a separate, explicit
   project-owner authorization, and executes only when a human runs
   `npm run deploy:anchor -- --deploy …` with every operator number supplied
   (mandatory flags, no defaults) and answers the native confirmation gate.

   Modes:
     npm run deploy:anchor                     → offline preflight ONLY
                                                 (no RPC contact, no key,
                                                 no broadcast, no config)
     npm run deploy:anchor -- --deploy <flags> → authorized deployment

   No deployment action happens at require time or at application startup —
   this script only runs when explicitly invoked through npm. It is never
   imported by the application's main process.

   FAILURE-PHASE MAP (see deploy.js classifyDeploymentFailure):
     before sign        → PRE_BROADCAST (nothing on chain, no gas)
     definite RPC error → REJECTED (never mined, no gas)
     timeout/net error  → UNCERTAIN (tx MAY exist; NEVER rebroadcast)
     receipt, checks failed → CONFIRMED_BUT_UNVERIFIED (no rollback exists)
     verified, write failed → CONFIRMED_BUT_CONFIG_UNWRITTEN (manual recovery)
   All safeguard logic lives in src/main/blockchain/deploy.js (offline
   tested); this launcher only wires Electron specifics (safeStorage key
   decryption inside the main process, native confirmation dialogs). No
   secret is ever logged, shown twice, sent over IPC, or written to a file.
   The mnemonic is never touched here at all; the private key is decrypted
   ONLY after the A2 gate and only inside the main process. */

const { app, dialog, safeStorage } = require('electron');
const path = require('path');
const { ethers } = require('ethers');
const deploy = require('../src/main/blockchain/deploy');
const providerModule = require('../src/main/blockchain/provider');
const walletStore = require('../src/main/blockchain/wallet-store');

/* The approved artifact and the Foundry project ship inside this
   repository, so the launcher resolves them relative to itself rather
   than to a sibling checkout that may not exist. */
const REPO_ROOT = path.join(__dirname, '..');
const APPROVED_ARTIFACT_PATH = path.join(REPO_ROOT, 'contracts', 'approved', 'EduLedgerAnchor.json');
const CONTRACTS_DIR = path.join(REPO_ROOT, 'contracts');

/* The rebuild gate recompiles the contract with the pinned toolchain and
   byte-compares it against the approved template. */
const rebuildApprovedArtifact = () =>
  deploy.defaultRebuildApprovedArtifact({ contractsDir: CONTRACTS_DIR });

const FLAG_LABELS = {
  'tx-gas-limit': 'transaction gas limit (integer gas units)',
  'max-fee-gwei': 'maximum base fee ceiling in gwei (decimal)',
  'max-priority-fee-gwei': 'maximum priority fee in gwei (decimal)',
  'max-tx-cost-eth': 'maximum total transaction cost cap in ETH (decimal)',
  'funding-multiplier': 'funding reserve multiplier (integer, reserve = N x worst-case spend)',
};

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        args[a.slice(2, eq)] = a.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        args[a.slice(2)] = argv[++i];
      } else {
        args[a.slice(2)] = true;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

function requireFlags(args) {
  for (const [flag, label] of Object.entries(FLAG_LABELS)) {
    if (typeof args[flag] !== 'string' || args[flag] === '') {
      throw new deploy.StopError('BUDGET_MISSING_INPUT', `--${flag} (${label}) is mandatory — the tooling has no default budget values; nothing was contacted`);
    }
  }
}

const ETH = 10n ** 18n;
const weiToEthString = (wei) => {
  const whole = wei / ETH;
  const frac = (wei % ETH).toString().padStart(18, '0').replace(/0+$/, '') || '0';
  return `${whole}.${frac}`;
};

app.whenReady().then(async () => {
  const args = parseArgs(process.argv.slice(2));
  try {
    /* ---------------- PREFLIGHT (offline, no key, no network) ---------- */
    if (!args.deploy) {
      const preflight = await deploy.runOfflinePreflight({ artifactPath: APPROVED_ARTIFACT_PATH, walletStatus: walletStore.status({ safeStorage }), rebuild: rebuildApprovedArtifact });
      await dialog.showMessageBox({
        type: 'info',
        title: 'EduLedger deployment preflight (offline)',
        message: `Offline preflight passed ${preflight.checks.length} checks. Nothing was contacted, signed, or deployed.`,
        detail: preflight.checks.join('\n'),
        buttons: ['OK'],
        noLink: true,
      });
      console.log(`preflight OK: ${preflight.checks.join(', ')}`);
      app.quit();
      return;
    }

    /* ---------------- OPERATOR INPUTS (mandatory, no defaults) --------- */
    requireFlags(args);
    const gasLimit = BigInt(args['tx-gas-limit']);
    const maxFeePerGasWei = deploy.decimalToWei(args['max-fee-gwei'], 9, '--max-fee-gwei');
    const maxPriorityFeePerGasWei = deploy.decimalToWei(args['max-priority-fee-gwei'], 9, '--max-priority-fee-gwei');
    const maxTxCostWei = deploy.decimalToWei(args['max-tx-cost-eth'], 18, '--max-tx-cost-eth');
    const fundingMultiplier = BigInt(args['funding-multiplier']);

    const ws = walletStore.status({ safeStorage });
    if (!ws.exists || !ws.address) {
      throw new deploy.StopError('WALLET_NOT_CREATED', 'no development wallet metadata available; wallet creation is its own authorization');
    }

    const preflight = await deploy.runOfflinePreflight({ artifactPath: APPROVED_ARTIFACT_PATH, walletStatus: ws, rebuild: rebuildApprovedArtifact });
    const budget = deploy.validateBudget({
      gasLimit,
      maxFeePerGasWei,
      maxPriorityFeePerGasWei,
      maxFeeCeilingWei: maxFeePerGasWei,
      maxTxCostWei,
      fundingMultiplier,
      intrinsicGas: preflight.intrinsic,
    });

    /* ---------------- NETWORK PHASE (reads only, no signing yet) ------- */
    const init = await providerModule.initialize({});
    if (!init.ok) throw new deploy.StopError(init.blockedReason.split(':')[0], init.blockedReason);
    await providerModule.assertNetworkIdentity();
    const provider = providerModule.getProvider();

    const { nonce, predictedAddress } = await deploy.checkNonceAndPredictAddress({
      getTransactionCount: (a, b) => provider.getTransactionCount(a, b),
      getCode: (a, b) => provider.getCode(a, b),
      from: ws.address,
      ethers,
    });
    const balanceWei = await provider.getBalance(ws.address);
    deploy.validateBudget({
      gasLimit,
      maxFeePerGasWei,
      maxPriorityFeePerGasWei,
      maxFeeCeilingWei: maxFeePerGasWei,
      maxTxCostWei,
      fundingMultiplier,
      balanceWei,
      intrinsicGas: preflight.intrinsic,
    });

    /* ---------------- A2 GATE (before key access and signing) ---------- */
    const gate = await dialog.showMessageBox({
      type: 'warning',
      title: 'EduLedger — authorize ONE deployment transaction',
      message:
        `You are about to SIGN AND BROADCAST exactly one EIP-1559 CREATE transaction on Base Sepolia (chainId 84532).\n\n` +
        `From wallet:            ${ws.address}\n` +
        `Predicted contract:     ${predictedAddress}\n` +
        `Gas limit:              ${gasLimit}\n` +
        `Max fee:                ${args['max-fee-gwei']} gwei\n` +
        `Priority fee ceiling:   ${args['max-priority-fee-gwei']} gwei\n` +
        `Worst-case spend cap:   ${budget.maxSpendWei} wei = ${weiToEthString(budget.maxSpendWei)} ETH\n` +
        `Required funding (x${fundingMultiplier}): ${weiToEthString(budget.requiredFundingWei)} ETH\n` +
        `Current balance:        ${weiToEthString(balanceWei)} ETH`,
      detail:
        `Preflight checks passed:\n${preflight.checks.join('\n')}\n\n` +
        `Stop conditions active: protected artifact mismatch, sentinel change, ` +
        `fee ceiling excess, spend cap excess, funding shortfall, nonce divergence, ` +
        `occupied address, provenance mismatch, verification failure.\n\n` +
        `After broadcast: the tool NEVER rebroadcasts. An on-chain deployment ` +
        `can never be rolled back.\n\n` +
        `Cancel = do nothing at all. Authorize = proceed to key decryption and broadcast.`,
      buttons: ['Cancel — do nothing', 'Authorize and deploy'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (gate.response !== 1) {
      console.log('A2 gate: cancelled before signing — nothing was broadcast, nothing was written');
      app.quit();
      return;
    }

    /* ---------------- SIGN (key never leaves main process) ------------- */
    const privateKey = walletStore.loadPrivateKey({ safeStorage });
    const signer = new ethers.Wallet(privateKey, provider);
    const expected = {
      nonce,
      predictedAddress,
      fromAddress: signer.address,
      creationHex: preflight.creationHex,
      maxFeeCeilingWei: maxFeePerGasWei,
      gasLimit,
    };
    const txDraft = deploy.buildDeploymentTxDraft({
      nonce,
      gasLimit,
      maxFeePerGasWei,
      maxPriorityFeePerGasWei,
      creationHex: preflight.creationHex,
    });
    const signedTx = await signer.signTransaction(txDraft);
    deploy.verifySignedDeploymentTx({ signedTx, draft: txDraft, fromAddress: signer.address, ethers });

    /* ---------------- BROADCAST EXACTLY ONCE ----------------------------
       broadcastOnceGuarded runs precisely one attempt with the production
       waiter (deploy.js), which captures response.hash the instant
       broadcastTransaction resolves and re-attaches it to every receipt-wait
       failure. Definite rejection is recognized ONLY from actual RPC
       evidence (isRpcSendRejectionError: an eth_sendRawTransaction JSON-RPC
       error with no tx hash); transport failures, timeouts, and errors
       carrying a hash are UNCERTAIN with the hash retained. Nothing is ever
       retried or rebroadcast. */
    const broadcastOutcome = await deploy.broadcastOnceGuarded({
      signedTx,
      waiter: deploy.productionBroadcastWaiter({ provider }),
      rejectWhen: (probe) => deploy.isRpcSendRejectionError(probe.transportError),
    });
    if (!broadcastOutcome.ok) {
      const outcome = broadcastOutcome.classification;
      dialog.showErrorBox(
        `EduLedger deployment stopped — broadcast ${outcome.outcome}`,
        `${outcome.label}\n\n${outcome.guidance}` +
        (outcome.txHash ? `\n\nTransaction hash (check manually; DO NOT rebroadcast): ${outcome.txHash}` : ''),
      );
      console.error(`STOP BROADCAST_${outcome.outcome} ${outcome.label}: txHash=${outcome.txHash || 'unknown'}`);
      app.exitCode = 1;
      app.quit();
      return;
    }

    /* ---------------- D + F + E, in the audited order ------------------ */
    /* finalizeDeployment enforces: provenance -> masked runtime -> authority
       -> fresh root -> identity reconfirm -> atomic config write -> reload.
       Any verification failure throws BEFORE the config write. The confirmed
       receipt and tx hash are preserved in this scope so the catch below can
       classify every post-confirmation failure with full evidence — a
       later failure can never be reported as PRE_BROADCAST. */
    const confirmedTxHash = broadcastOutcome.txHash;
    const confirmedReceipt = broadcastOutcome.receipt;
    let finalized;
    try {
      finalized = await deploy.finalizeDeployment({
        ethers,
        provider,
        tx: broadcastOutcome.response,
        receipt: confirmedReceipt,
        expected,
        approved: {
          runtimeBuf: Buffer.from(preflight.runtimeHex, 'hex'),
          entries: preflight.entries,
        },
      });
    } catch (fErr) {
      const cls = deploy.classifyDeploymentFailure({ err: fErr, txHash: confirmedTxHash, receipt: confirmedReceipt });
      dialog.showErrorBox(
        `EduLedger deployment stopped — ${cls.outcome} / ${cls.label}`,
        `${(fErr && fErr.detail) || (fErr && fErr.message) || String(fErr)}\n\n${cls.guidance}` +
        (cls.txHash ? `\n\nTransaction hash (check manually; DO NOT rebroadcast): ${cls.txHash}` : ''),
      );
      console.error(`STOP ${cls.outcome} / ${cls.label}: ${(fErr && fErr.detail) || (fErr && fErr.message) || String(fErr)}`);
      app.exitCode = 1;
      app.quit();
      return;
    }

    console.log(`deployment verified: ${finalized.provenance.contractAddress} (tx ${finalized.provenance.txHash})`);
    await dialog.showMessageBox({
      type: 'info',
      title: 'EduLedger — deployment verified and configured',
      message: `Contract deployed and verified at ${finalized.provenance.contractAddress}\nTx: ${finalized.provenance.txHash}\nAuthority: ${finalized.authority}`,
      detail: 'contract.json was written atomically after ALL verification passed (no overwrite). Desktop app read-only checks will use it after app restart.',
      buttons: ['OK'],
      noLink: true,
    });
    app.quit();
  } catch (err) {
    /* Pre-broadcast failures and anything outside the regions above.
       Classification never infers a definite rejection from a missing
       hash, and never claims PRE_BROADCAST for an error that carries a
       transaction hash. */
    const cls = deploy.classifyDeploymentFailure({ err, txHash: (err && (err.transactionHash || err.hash)) || null });
    dialog.showErrorBox(
      `EduLedger deployment stopped — ${cls.outcome} / ${cls.label}`,
      `${(err && err.detail) || (err && err.message) || String(err)}\n\n${cls.guidance}` +
      (cls.txHash ? `\n\nTransaction hash (check manually; DO NOT rebroadcast): ${cls.txHash}` : ''),
    );
    console.error(`STOP ${cls.outcome} / ${cls.label}: ${(err && err.detail) || (err && err.message) || String(err)}`);
    app.exitCode = 1;
    app.quit();
  }
});
