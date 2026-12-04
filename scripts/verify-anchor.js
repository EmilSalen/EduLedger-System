/* EduLedger — Stage 3B-5 read-only deployment verification (plain node).

   Run: npm run verify:anchor

   Verifies an ALREADY-CONFIGURED EduLedgerAnchor deployment:
     1. contract.json exists and is a valid Base Sepolia record
        (CONTRACT_NOT_DEPLOYED with instructions otherwise).
     2. Real provider initialization with raw eth_chainId fail-closed check.
     3. Fresh assertNetworkIdentity immediately before the reads.
     4. anchorAuthority() — reported to the operator (compared against the
        dev wallet address only when that wallet exists; the authority is
        whatever the deployment recorded).
     5. The zero root is unanchored via isAnchored/anchoredTimestamp reads
        through the PRODUCTION client (anchor.lookupRoot — same code path
        as the Electron IPC channel).
     6. Runtime bytecode at the configured address is fetched and checked
        against the approved template with immutable-window masking.

   THIS SCRIPT NEVER SUBMITS A TRANSACTION, NEVER SIGNS ANYTHING, NEVER
   READS OR DECRYPTS ANY PRIVATE KEY, AND NEVER WRITES ANY FILE. It is
   strictly a read-side tool: it cannot create, fix, or deploy anything. */

process.env.NODE_ENV = 'test';

const ethers = require('ethers');
const providerModule = require('../src/main/blockchain/provider');
const anchor = require('../src/main/blockchain/anchor');
const walletStore = require('../src/main/blockchain/wallet-store');
const deploy = require('../src/main/blockchain/deploy');

const ZERO_ROOT = '0x' + '00'.repeat(32);

async function main() {
  const lines = [];
  const note = (s) => { lines.push(s); console.log(s); };

  /* 1. Configuration must already exist — never created here. */
  const cc = anchor.loadContractConfig();
  if (!cc.deployed) {
    note(`VERIFY_FAIL CONTRACT_NOT_CONFIGURED — ${cc.error}`);
    note('To configure: run a future AUTHORIZED deployment (npm run deploy:anchor -- --deploy …). This script never writes contract.json.');
    process.exit(1);
  }
  note(`config OK: ${cc.address} (deployedAt ${cc.deployedAt || 'unrecorded'})`);
  note(`approved hashes on record: creation ${cc.approvedCreationSha256 || '(none)'} / runtime ${cc.approvedRuntimeSha256 || '(none)'}`);
  if (cc.approvedCreationSha256 && cc.approvedCreationSha256 !== deploy.APPROVED.creationSha256) {
    note(`VERIFY_FAIL CONFIG_HASH_MISMATCH — contract.json creation hash does not match the approved record`);
    process.exit(1);
  }
  if (cc.approvedRuntimeSha256 && cc.approvedRuntimeSha256 !== deploy.APPROVED.runtimeSha256) {
    note(`VERIFY_FAIL CONFIG_HASH_MISMATCH — contract.json runtime hash does not match the approved record`);
    process.exit(1);
  }

  /* 2. Real provider init — fail-closed raw eth_chainId against Base Sepolia. */
  const init = await providerModule.initialize({});
  if (!init.ok) {
    note(`VERIFY_FAIL PROVIDER_BLOCKED — ${init.blockedReason}`);
    process.exit(1);
  }
  note(`network OK: chainId ${init.chainId} (${init.networkName})`);

  /* 3-5. Production read path: identity re-check inside every read. */
  const lookup = await anchor.lookupRoot(ZERO_ROOT);
  note(`authority OK: ${lookup.authority}`);
  note(`zero root OK: isAnchored=${lookup.isAnchored} anchoredTimestamp=${JSON.stringify(lookup.anchoredTimestamp)} (null expected)`);
  if (lookup.isAnchored) {
    note('VERIFY_FAIL ZERO_ROOT_ANCHORED — the zero root reports anchored; contract state is not a fresh deployment');
    process.exit(1);
  }
  if (lookup.anchoredTimestamp !== null) {
    note(`VERIFY_FAIL ZERO_ROOT_TIMESTAMP — anchoredTimestamp is ${JSON.stringify(lookup.anchoredTimestamp)}, expected null for an unanchored root`);
    process.exit(1);
  }

  /* 6. Runtime byte verification (masked immutable windows). */
  const approved = deploy.verifyApprovedArtifact({});
  const provider = providerModule.getProvider();
  const code = await provider.getCode(cc.address, 'latest');
  if (!code || code === '0x') {
    note(`VERIFY_FAIL NO_RUNTIME_CODE — ${cc.address} holds no code`);
    process.exit(1);
  }
  const fetched = Buffer.from(code.replace(/^0x/, ''), 'hex');
  const masked = deploy.verifyMaskedRuntime({
    templateRuntime: approved.runtimeBuf,
    entries: approved.entries,
    fetchedRuntime: fetched,
  });
  note(`runtime OK: masked hash matches the approved template (authority value ${masked.authorityValue})`);

  /* 7. Optional authority cross-check against the dev wallet, if it exists. */
  const ws = walletStore.status();
  if (ws.exists && ws.address) {
    if (ws.address.toLowerCase() === lookup.authority.toLowerCase()) {
      note('authority cross-check OK: dev wallet is the recorded anchor authority');
    } else {
      note(`authority note: dev wallet ${ws.address} is NOT the anchor authority (expected if a dedicated authority wallet was authorized later)`);
    }
  } else {
    note('authority cross-check skipped: no development wallet exists');
  }

  console.log(`\nverify-anchor: ALL READ-ONLY CHECKS PASSED (${lines.length} notes)`);
  console.log('This script submitted no transactions and touched no wallet secrets.');
  process.exit(0);
}

main().catch((err) => {
  const label = err && err.label ? err.label : 'UNLABELED_ERROR';
  console.error(`VERIFY_STOP ${label}: ${(err && err.detail) || (err && err.message) || String(err)}`);
  process.exit(1);
});
