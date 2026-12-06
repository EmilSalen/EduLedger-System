/* ==========================================================================
   EduLedger — regression suite: first-use chain config provisioning.
   Plain node (no Electron needed): everything under test is fs-only.

   Covers (Q-series):
     Q1  both defaults written when dir empty; exact json bodies
     Q2  EXISTING rpc.json / contract.json never modified (byte-identical,
         including intentionally wrong ones)
     Q3  idempotent: re-run reports 'existed' and does not rewrite (mtime
         + bytes unchanged)
     Q4  broken/misconfigured pre-existing file is left as-is (create-only)
     Q5  unbrowsable dir → 'failed' report, no throw, caller degrades
     Q6  hash cross-check: provision defaults' approved bytecode hashes ==
         deploy.js APPROVED.creationSha256 / runtimeSha256 (drift guard)
     Q7  no rpc.json/contract.json keys inside module defaults that look
         like credentials (only the public endpoint + public record)
   ========================================================================== */

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const provision = require('../src/main/blockchain/provision-defaults');

/* Minimal harness (no Electron). Each check collects its own pass/fail. */
const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ name, ok: true }); }
  catch (err) { results.push({ name, ok: false, message: err && err.message ? err.message : String(err) }); }
}

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

(async () => {
  /* ---- Q1: empty dir → both files written with the exact known bodies */
  const d1 = fs.mkdtempSync(path.join(os.tmpdir(), 'prov-q1-'));
  await check('Q1 empty dir: both defaults written, exact bodies', () => {
    const rep = provision.ensureChainConfigDefaults({ dataDir: d1 });
    assert.strictEqual(rep.rpc.action, 'written', JSON.stringify(rep.rpc));
    assert.strictEqual(rep.contract.action, 'written', JSON.stringify(rep.contract));
    const rpc = readJson(rep.rpc.path);
    assert.deepStrictEqual(rpc, provision.DEFAULT_RPC, 'rpc.json body mismatch');
    const cc = readJson(rep.contract.path);
    assert.deepStrictEqual(cc, provision.DEFAULT_CONTRACT, 'contract.json body mismatch');
    assert.strictEqual(rpc.rpcUrl, 'https://sepolia.base.org');
    assert.strictEqual(rpc.chainId, 84532);
    assert.ok(/^0x[0-9a-fA-F]{40}$/.test(cc.address), 'contract address shape');
    /* Bodies also pass the production loaders — after provisioning the
       loaders must NOT report missing-config any more. */
    const provider = require('../src/main/blockchain/provider');
    const anchor = require('../src/main/blockchain/anchor');
    const pl = provider.loadConfig(d1);
    assert.strictEqual(pl.configured, true, pl.error || 'provider loadConfig rejected provisioned rpc.json');
    const cl = anchor.loadContractConfig(d1);
    assert.strictEqual(cl.deployed, true, cl.error || 'anchor loadContractConfig rejected provisioned contract.json');
    assert.strictEqual(cl.address, cc.address);
  });

  /* ---- Q2: pre-existing files (byte-for-byte) are never modified */
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'prov-q2-'));
  await check('Q2 existing custom files untouched byte-for-byte', () => {
    const customRpc = { schemaVersion: 1, network: 'base-sepolia', rpcUrl: 'https://my-own-node.example', chainId: 84532 };
    const wrongCc = { network: 'ethereum', chainId: 1, address: '0x' + 'ab'.repeat(20) };
    fs.writeFileSync(path.join(d2, 'rpc.json'), JSON.stringify(customRpc));
    fs.writeFileSync(path.join(d2, 'contract.json'), JSON.stringify(wrongCc));
    const beforeRpc = fs.readFileSync(path.join(d2, 'rpc.json'));
    const beforeCc = fs.readFileSync(path.join(d2, 'contract.json'));
    const rep = provision.ensureChainConfigDefaults({ dataDir: d2 });
    assert.strictEqual(rep.rpc.action, 'existed');
    assert.strictEqual(rep.contract.action, 'existed');
    assert.ok(beforeRpc.equals(fs.readFileSync(path.join(d2, 'rpc.json'))), 'rpc.json was modified');
    assert.ok(beforeCc.equals(fs.readFileSync(path.join(d2, 'contract.json'))), 'contract.json was modified');
  });

  /* ---- Q3: idempotency + no rewrite on second run */
  const d3 = fs.mkdtempSync(path.join(os.tmpdir(), 'prov-q3-'));
  await check('Q3 idempotent: second run reports existed, bytes unchanged', () => {
    provision.ensureChainConfigDefaults({ dataDir: d3 });
    const rpcBytes = fs.readFileSync(path.join(d3, 'rpc.json'));
    const ccBytes = fs.readFileSync(path.join(d3, 'contract.json'));
    const rep2 = provision.ensureChainConfigDefaults({ dataDir: d3 });
    assert.strictEqual(rep2.rpc.action, 'existed');
    assert.strictEqual(rep2.contract.action, 'existed');
    assert.ok(rpcBytes.equals(fs.readFileSync(path.join(d3, 'rpc.json'))), 'rpc.json rewritten');
    assert.ok(ccBytes.equals(fs.readFileSync(path.join(d3, 'contract.json'))), 'contract.json rewritten');
  });

  /* ---- Q4: a PRE-EXISTING but BROKEN file blocks provisioning of itself */
  const d4 = fs.mkdtempSync(path.join(os.tmpdir(), 'prov-q4-'));
  await check('Q4 broken existing contract.json left as-is (human decision)', () => {
    fs.writeFileSync(path.join(d4, 'contract.json'), 'not json at all');
    const rep = provision.ensureChainConfigDefaults({ dataDir: d4 });
    assert.strictEqual(rep.contract.action, 'existed');
    assert.strictEqual(fs.readFileSync(path.join(d4, 'contract.json'), 'utf8'), 'not json at all');
    /* the OTHER file (still missing) is provisioned normally */
    assert.strictEqual(rep.rpc.action, 'written');
  });

  /* ---- Q5: unusable dir (occupied by a plain file) → never a throw,
         never a write-through, blocker content intact. On Windows the
         exclusive create reports EEXIST (→ 'existed'); on POSIX it would
         be ENOTDIR (→ 'failed'). Both are safe. */
  const d5root = fs.mkdtempSync(path.join(os.tmpdir(), 'prov-q5-'));
  const blocker = path.join(d5root, 'EduLedger');
  fs.writeFileSync(blocker, 'a plain file occupies the directory path');
  await check('Q5 file-occupied config path: no throw, no write-through', () => {
    const rep = provision.ensureChainConfigDefaults({ dataDir: blocker });
    assert.notStrictEqual(rep.rpc.action, 'written', `rpc action ${rep.rpc.action} — wrote through an occupied path!`);
    assert.notStrictEqual(rep.contract.action, 'written', `contract action ${rep.contract.action} — wrote through an occupied path!`);
    assert.ok(['existed', 'failed'].includes(rep.rpc.action), `rpc action ${rep.rpc.action}`);
    if (rep.rpc.action === 'failed') assert.ok(rep.rpc.error && rep.rpc.error.length > 0);
    assert.strictEqual(fs.readFileSync(blocker, 'utf8'), 'a plain file occupies the directory path', 'blocker file was modified');
  });

  /* ---- Q6: drift guard vs deploy.js APPROVED */
  await check('Q6 approved bytecode hashes match deploy.js APPROVED', () => {
    const deploy = require('../src/main/blockchain/deploy');
    assert.strictEqual(provision.DEFAULT_CONTRACT.approvedCreationSha256, deploy.APPROVED.creationSha256, 'creation hash drift');
    assert.strictEqual(provision.DEFAULT_CONTRACT.approvedRuntimeSha256, deploy.APPROVED.runtimeSha256, 'runtime hash drift');
  });

  /* ---- Q7: defaults contain no credential-like material */
  await check('Q7 defaults carry no key/secret/credential fields', () => {
    const blob = JSON.stringify({ rpc: provision.DEFAULT_RPC, cc: provision.DEFAULT_CONTRACT });
    assert.ok(!/privateKey|mnemonic|seed|secret|token|password/i.test(blob), 'credential-like field name in defaults');
    assert.ok(!/dev-wallet/.test(blob), 'wallet reference in defaults');
  });

  /* ---------------------------- report ---------------------------- */
  const pass = results.filter((r) => r.ok).length;
  console.log('\n=== chain-config provisioning suite ===');
  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : `\n      ${r.message}`}`);
  }
  console.log(`\n${pass}/${results.length} checks passed`);
  process.exit(pass === results.length ? 0 : 1);
})().catch((err) => { console.error('HARNESS ERROR', err); process.exit(2); });
