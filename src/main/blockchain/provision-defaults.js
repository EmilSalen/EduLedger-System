/* ==========================================================================
   EduLedger — first-use chain config provisioning (MAIN process only).

   rpc.json and contract.json are machine-local operational records and are
   deliberately excluded from the package and the repository (.gitignore).
   On a machine that has never had them the blockchain page correctly fails
   closed (RPC_NOT_CONFIGURED / CONTRACT_NOT_DEPLOYED); this module gives
   the explicit Connect-provider action a safe starting point by writing
   the KNOWN-GOOD defaults when — and only when — the file does not exist:

     * rpc.json      → the PUBLIC Base Sepolia endpoint (sepolia.base.org,
                       the same value committed in config-examples/rpc.json
                       .example and forge-std StdChains — not a credential)
     * contract.json → the already-deployed EduLedgerAnchor record. The
                       address is PUBLIC on-chain data (visible on BaseScan),
                       and the two approved-bytecode hashes come straight
                       from deploy.js APPROVED (already in the repository).

   Rules:
     - create-only: an existing file is NEVER read-modified-or-overwritten
       (open with flag 'wx'; any pre-existing state wins, including a
       broken one — fixing misconfigurations is a human decision);
     - never touches dev-wallet.json or any wallet material;
     - all failures are returned, never thrown — the caller continues into
       the normal fail-closed load, so a read-only APPDATA degrades to the
       exact pre-fix behaviour instead of a new crash path;
     - does NO network access itself: identity still proven by provider.js
       raw eth_chainId after these files exist.
   ========================================================================== */

const fs = require('fs');
const path = require('path');

const DEFAULT_RPC = {
  schemaVersion: 1,
  network: 'base-sepolia',
  rpcUrl: 'https://sepolia.base.org',
  chainId: 84532,
};

/* The live deployment record (deployed 2026-11-23, transaction visible on
   Base Sepolia). Hashes must equal deploy.js APPROVED.creationSha256 /
   APPROVED.runtimeSha256 — asserted by scripts/test-chain-config-provision.js
   so the two copies cannot silently drift. */
const DEPLOYED_CONTRACT = {
  address: '0x09c9420628817f4c4f8b8a31fab2250664b01799',
  deployedAt: '2026-11-23T23:12:22.584Z',
  approvedCreationSha256: 'c34803fbb95b547f04a460270d1396f01fb4d73da70ed825a34522f0d5220657',
  approvedRuntimeSha256: '429595a475db2cb8661a2e2cf0b2bcb7360be8e4b485f51045569a0235e789fd',
};

const DEFAULT_CONTRACT = {
  network: 'base-sepolia',
  chainId: 84532,
  address: DEPLOYED_CONTRACT.address,
  deployedAt: DEPLOYED_CONTRACT.deployedAt,
  approvedCreationSha256: DEPLOYED_CONTRACT.approvedCreationSha256,
  approvedRuntimeSha256: DEPLOYED_CONTRACT.approvedRuntimeSha256,
};

function dataBaseDir(dataDir) {
  if (dataDir) return dataDir;
  const base = process.env.APPDATA || path.join(process.env.USERPROFILE || '.', 'AppData', 'Roaming');
  return path.join(base, 'EduLedger');
}

/* Write path/file only if it does not exist (exclusive create). Returns
   { action: 'written' | 'existed' | 'failed', path, error? }. */
function createIfMissing(dir, file, contentObject) {
  const full = path.join(dir, file);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(full, `${JSON.stringify(contentObject, null, 2)}\n`, { flag: 'wx', encoding: 'utf8' });
    return { action: 'written', path: full };
  } catch (err) {
    if (err && err.code === 'EEXIST') return { action: 'existed', path: full };
    return { action: 'failed', path: full, error: `${(err && err.code) || 'WRITE_FAILED'}: ${(err && err.message) || String(err)}` };
  }
}

/* Ensure both config files exist with the known-good defaults. Never
   throws. Result is a report for the caller/UI; existing (even wrong)
   files are left exactly as they are. */
function ensureChainConfigDefaults({ dataDir = null } = {}) {
  const dir = dataBaseDir(dataDir);
  const rpc = createIfMissing(dir, 'rpc.json', DEFAULT_RPC);
  const contract = createIfMissing(dir, 'contract.json', DEFAULT_CONTRACT);
  return { dir, rpc, contract };
}

module.exports = {
  DEFAULT_RPC,
  DEFAULT_CONTRACT,
  dataBaseDir,
  createIfMissing,
  ensureChainConfigDefaults,
};
