/* EduLedger — blockchain module tests (plain node, no Electron, no network).
   Run: node scripts/test-blockchain.js

   Post-audit corrected harness: every check body EXECUTES, async bodies are
   AWAITED, both sync throws and async rejections are recorded as FAIL, the
   tally is computed only after everything settles, and the process exits
   nonzero on any failure. The T0 self-tests prove the harness catches
   failures — including a deliberate async rejection.

   Each stage appends its sections here. Only stubbed/offline code paths are
   exercised — nothing in this script ever contacts a blockchain network.
   The provider's network identity is faked by monkeypatching the module
   OBJECT surface (visible across the require boundary); anchor.js's config
   path is exercised for real via a temp-dir APPDATA override. */

process.env.NODE_ENV = 'test';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const assert = require('assert');
const ethers = require('ethers');

const results = [];

/* Run body; record PASS/FAIL. A rejected promise lands in the same catch as
   a sync throw. A non-function body is a harness-misuse FAIL — that exact
   shape is what auto-passed 15 dead tests before the correction. */
async function check(name, body, sink = results) {
  let entry;
  if (typeof body !== 'function') {
    entry = { name, pass: false, detail: 'HARNESS_MISUSE: check body is not a function' };
  } else {
    try {
      const out = body();                    /* sync value or promise */
      if (out instanceof Promise) await out; /* async rejection -> catch */
      entry = { name, pass: true, detail: '' };
    } catch (err) {
      entry = { name, pass: false, detail: String((err && err.message) || err) };
    }
  }
  sink.push(entry);
  if (sink === results) {
    console.log(`${entry.pass ? 'PASS' : 'FAIL'}  ${name}${entry.pass ? '' : '  -- ' + entry.detail}`);
  }
  return entry;
}

function failNow(name, detail) {
  results.push({ name, pass: false, detail: String(detail) });
  console.log(`FAIL  ${name}  -- ${detail}`);
}

/* ------------------------------------------------------------------ */
/* T0 — harness self-tests (deliberate failures in isolated sinks)     */
/* ------------------------------------------------------------------ */

async function testHarness() {
  await check('T0a harness records async rejection as FAIL', async () => {
    const sink = [];
    const entry = await check('deliberate async failure', async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      throw new Error('deliberate-async-rejection');
    }, sink);
    assert.strictEqual(sink.length, 1, 'entry missing from isolated sink');
    assert.strictEqual(entry.pass, false, 'rejected async body recorded as pass');
    assert.ok(entry.detail.includes('deliberate-async-rejection'), entry.detail);
  });

  await check('T0b harness records sync throw as FAIL', async () => {
    const sink = [];
    const entry = await check('deliberate sync failure', () => { assert.strictEqual(1, 2); }, sink);
    assert.strictEqual(entry.pass, false, 'throwing body recorded as pass');
    assert.ok(entry.detail.includes('Expected values to be strictly equal'), entry.detail);
  });

  await check('T0c harness records resolved async body as PASS', async () => {
    const sink = [];
    const entry = await check('deliberate async success', async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }, sink);
    assert.strictEqual(entry.pass, true, 'resolved async body not recorded as pass');
  });

  await check('T0d harness flags non-function body as FAIL, never PASS', async () => {
    const sink = [];
    const entry = await check('deliberate misuse: string instead of body', 'not a function', sink);
    assert.strictEqual(entry.pass, false, 'non-function body recorded as pass');
    assert.ok(entry.detail.startsWith('HARNESS_MISUSE'), entry.detail);
  });
}

/* ------------------------------------------------------------------ */
/* 3B-1 — ABI provenance                                               */
/* ------------------------------------------------------------------ */

/* The approved artifact ships inside this repository (contracts/approved/),
   so the suite runs from a clean clone with no external Foundry checkout. */
const ARTIFACT_PATH = path.join(__dirname, '..', 'contracts', 'approved', 'EduLedgerAnchor.json');
const ABI_COPY = path.join(__dirname, '../src/main/blockchain/artifacts/EduLedgerAnchor.abi.json');

const APPROVED = {
  artifactFileSha256: 'fc7b1fd3964da1686604b81cbc4b1c378aabaf9f0772adf4db7b7438fba44b9c',
  creationSha256: 'c34803fbb95b547f04a460270d1396f01fb4d73da70ed825a34522f0d5220657',
  runtimeSha256: '429595a475db2cb8661a2e2cf0b2bcb7360be8e4b485f51045569a0235e789fd',
};

/* topic0 hash of the canonical signature RootAnchored(bytes32,uint64),
   which is pinned by the protected source (EduLedgerAnchor.sol line 29).
   Recomputable with any keccak256 implementation; verified 2026-11-22
   against the approved artifact via ethers.Interface. */
const ROOT_ANCHORED_TOPIC0 = '0xa3d8eabe76baf0e57734818e21fc5f9df5c62422b941e0fbb058d1f2655677a6';

async function testAbiProvenance() {
  const rawSource = fs.readFileSync(ARTIFACT_PATH);
  const sourceSha = crypto.createHash('sha256').update(rawSource).digest('hex');
  await check('B1.1 approved artifact file unchanged', async () => {
    assert.strictEqual(sourceSha, APPROVED.artifactFileSha256, `artifact sha256 is ${sourceSha}`);
  });

  const copy = JSON.parse(fs.readFileSync(ABI_COPY, 'utf8'));
  await check('B1.2 ABI copy has 11 entries', async () => {
    assert.strictEqual(copy.abi.length, 11, `entry count ${copy.abi.length}`);
  });

  const names = copy.abi.filter((e) => e.type === 'function').map((e) => e.name).sort();
  await check('B1.3 approved read surface present', async () => {
    assert.deepStrictEqual(names,
      ['anchorAuthority', 'anchorRoot', 'anchoredAt', 'anchoredTimestamp', 'isAnchored']);
  });

  await check('B1.4 RootAnchored event present with indexed bytes32 root', async () => {
    const ev = copy.abi.find((e) => e.type === 'event' && e.name === 'RootAnchored');
    assert(ev, 'RootAnchored event missing');
    assert.strictEqual(ev.inputs.length, 2, `inputs ${ev.inputs.length}`);
    assert.strictEqual(ev.inputs[0].type, 'bytes32');
    assert.strictEqual(ev.inputs[0].indexed, true);
    assert.strictEqual(ev.inputs[1].type, 'uint64');
  });

  await check('B1.4b RootAnchored topic identical to approved artifact', async () => {
    const artifactAbi = JSON.parse(fs.readFileSync(ARTIFACT_PATH, 'utf8')).abi;
    const fromCopy = new ethers.Interface(copy.abi).getEvent('RootAnchored').topicHash;
    const fromArtifact = new ethers.Interface(artifactAbi).getEvent('RootAnchored').topicHash;
    assert.strictEqual(fromCopy, fromArtifact, `copy ${fromCopy} vs artifact ${fromArtifact}`);
  });

  await check('B1.5 provenance records approved runtime hash', async () => {
    assert.strictEqual(copy.provenance.approvedRuntimeBytecodeSha256, APPROVED.runtimeSha256);
  });
  await check('B1.6 provenance records approved creation hash', async () => {
    assert.strictEqual(copy.provenance.approvedCreationBytecodeSha256, APPROVED.creationSha256);
  });
  await check('B1.7 provenance records approved artifact file hash', async () => {
    assert.strictEqual(copy.provenance.sourceArtifactFileSha256, APPROVED.artifactFileSha256);
  });

  await check('B1.8 ethers installed', async () => {
    assert(require.resolve('ethers').includes('ethers'), 'ethers not resolvable');
  });
  await check('B1.9 ethers is v6', async () => {
    assert.strictEqual(typeof ethers.JsonRpcProvider, 'function', `ethers ${ethers.version}`);
  });
  await check('B1.10 ABI parses in ethers Interface (11 fragments)', async () => {
    assert.strictEqual(new ethers.Interface(copy.abi).fragments.length, 11);
  });
}

/* ------------------------------------------------------------------ */
/* 3B-2 — wallet store (file logic with injectable crypto, temp dir)   */
/* ------------------------------------------------------------------ */

async function testWalletStore() {
  const store = require('../src/main/blockchain/wallet-store');

  /* Stub cryptographer modeling electron.safeStorage's contract: output of
     encryptString always decrypts; foreign input throws (like real DPAPI). */
  const KEY = Buffer.from('test-cryptographer-key-32-bytes-xxxx', 'utf8').subarray(0, 32);
  const MAGIC = Buffer.from('EStest:', 'utf8');
  const xorCipher = (buf) => Buffer.from(buf.map((b, i) => b ^ KEY[i % KEY.length]));
  const stubStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (s) => xorCipher(Buffer.concat([MAGIC, Buffer.from(s, 'utf8')])),
    decryptString: (buf) => {
      const plain = xorCipher(buf);
      if (!plain.subarray(0, MAGIC.length).equals(MAGIC)) {
        throw new Error('stub: input was not produced by this encryptor');
      }
      return plain.subarray(MAGIC.length).toString('utf8');
    },
  };
  const unavailable = { ...stubStorage, isEncryptionAvailable: () => false };

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eduledger-wallet-test-'));
  try {
    /* B2.1 status with nothing on disk */
    const st0 = store.status({ safeStorage: stubStorage, dataDir: tmp });
    await check('B2.1 empty status: not exists, encryption available, no path leak', async () => {
      assert.strictEqual(st0.exists, false, `exists ${st0.exists}`);
      assert.strictEqual(st0.encryptionAvailable, true, `encryptionAvailable ${st0.encryptionAvailable}`);
      assert.strictEqual(Object.prototype.hasOwnProperty.call(st0, 'file'), false,
        'status() must not expose the filesystem path (renderer-facing payload)');
    });

    /* B2.2 fail closed when encryption unavailable */
    let threw = null;
    try { store.createWallet({ ethers, safeStorage: unavailable, dataDir: tmp }); } catch (e) { threw = e; }
    await check('B2.2 create fails closed without encryption', async () => {
      assert(threw, 'create did not throw without encryption');
      assert.ok(threw.message.startsWith('ENCRYPTION_UNAVAILABLE'), threw && threw.message);
    });
    await check('B2.3 no file written on failed create', async () => {
      assert.strictEqual(fs.existsSync(store.resolveFile(tmp)), false, 'wallet file exists after failed create');
    });

    /* B2.4 create round-trip */
    const created = store.createWallet({ ethers, safeStorage: stubStorage, dataDir: tmp });
    await check('B2.4 create returns address + 12-word mnemonic + file', async () => {
      assert.ok(/^0x[0-9a-fA-F]{40}$/.test(created.address), `address ${created.address}`);
      assert.strictEqual(typeof created.mnemonic, 'string', 'mnemonic missing');
      assert.strictEqual(created.mnemonic.split(' ').length, 12,
        `mnemonic words ${created.mnemonic ? created.mnemonic.split(' ').length : 'none'} (ethers v6 default)`);
      assert.strictEqual(created.file, store.resolveFile(tmp), 'returned file path mismatch');
    });

    /* B2.5 written record holds no plaintext mnemonic */
    const onDisk = JSON.parse(fs.readFileSync(store.resolveFile(tmp), 'utf8'));
    await check('B2.5 store file has no plaintext mnemonic', async () => {
      assert.ok(!JSON.stringify(onDisk).includes(created.mnemonic), 'mnemonic appears in store file');
    });

    /* B2.6 stored record holds no readable key material (ciphertext only) */
    await check('B2.6 store file has no readable private key material', async () => {
      const asText = fs.readFileSync(store.resolveFile(tmp), 'utf8');
      const pk = store.loadPrivateKey({ safeStorage: stubStorage, dataDir: tmp });
      assert.ok(!/0x[0-9a-fA-F]{64}/.test(asText), 'file text contains a private-key-shaped 0x-64hex literal');
      assert.ok(!asText.includes(pk), 'file text contains the decrypted key (with 0x)');
      assert.ok(!asText.includes(pk.replace(/^0x/, '')), 'file text contains the decrypted key (without 0x)');
    });

    /* B2.7 no-overwrite */
    threw = null;
    try { store.createWallet({ ethers, safeStorage: stubStorage, dataDir: tmp }); } catch (e) { threw = e; }
    await check('B2.7 second create refuses (WALLET_ALREADY_EXISTS)', async () => {
      assert(threw, 'second create did not throw');
      assert.ok(threw.message.startsWith('WALLET_ALREADY_EXISTS'), threw && threw.message);
    });

    /* B2.8 status exposes address, never key material nor path */
    const st1 = store.status({ safeStorage: stubStorage, dataDir: tmp });
    await check('B2.8 status after create: exists + address, no key fields, no path', async () => {
      assert.strictEqual(st1.exists, true, `exists ${st1.exists}`);
      assert.strictEqual(st1.address, created.address, `address ${st1.address}`);
      assert.ok(!('encryptedPrivateKey' in st1), 'status exposes encryptedPrivateKey');
      assert.ok(!('mnemonic' in st1), 'status exposes mnemonic');
      assert.ok(!('privateKey' in st1), 'status exposes privateKey');
      assert.ok(!('file' in st1), 'status exposes filesystem path');
    });

    /* B2.9 load returns a key that derives to the stored address */
    await check('B2.9 load round-trips to stored address', async () => {
      const pk = store.loadPrivateKey({ safeStorage: stubStorage, dataDir: tmp });
      const wallet = new ethers.Wallet(pk);
      assert.strictEqual(wallet.address, created.address, `${wallet.address} vs ${created.address}`);
    });

    /* B2.10 wrong-purpose tag refused (school wallet can never pass) */
    const wrongFile = store.resolveFile(tmp);
    const wrong = JSON.parse(fs.readFileSync(wrongFile, 'utf8'));
    wrong.purpose = 'school-authority';
    fs.writeFileSync(wrongFile, JSON.stringify(wrong));
    threw = null;
    try { store.loadPrivateKey({ safeStorage: stubStorage, dataDir: tmp }); } catch (e) { threw = e; }
    await check('B2.10 non-development purpose tag refused', async () => {
      assert(threw, 'wrong purpose tag not refused');
      assert.ok(threw.message.includes('development-only'), threw && threw.message);
    });

    /* B2.11 corrupt file: status reports, load refuses with label */
    fs.writeFileSync(wrongFile, '{not json');
    const st2 = store.status({ safeStorage: stubStorage, dataDir: tmp });
    await check('B2.11 status flags corrupted file', async () => {
      assert.strictEqual(st2.corrupted, true, `corrupted ${st2.corrupted}`);
      assert.strictEqual(st2.exists, true, `exists ${st2.exists}`);
    });
    threw = null;
    try { store.loadPrivateKey({ safeStorage: stubStorage, dataDir: tmp }); } catch (e) { threw = e; }
    await check('B2.12 load labels corrupt file without content', async () => {
      assert(threw, 'corrupt file did not throw');
      assert.ok(threw.message.startsWith('dev wallet file is not valid JSON'), threw && threw.message);
    });

    /* B2.13 decrypt failure surfaces as labeled error, not ciphertext.
       (Rebuild the record rather than parse the deliberately-corrupt file
       left by B2.12.) */
    fs.writeFileSync(store.resolveFile(tmp), JSON.stringify({
      schemaVersion: store.SCHEMA_VERSION,
      purpose: store.REQUIRED_PURPOSE,
      createdAt: new Date().toISOString(),
      address: created.address,
      encryptedPrivateKey: Buffer.from('garbage-not-decryptable').toString('base64'),
    }));
    threw = null;
    try { store.loadPrivateKey({ safeStorage: stubStorage, dataDir: tmp }); } catch (e) { threw = e; }
    await check('B2.13 decrypt failure is labeled DEV_WALLET_DECRYPT_FAILED', async () => {
      assert(threw, 'undecryptable store did not throw');
      assert.ok(threw.message.startsWith('DEV_WALLET_DECRYPT_FAILED'), threw && threw.message);
      assert.ok(!threw.message.includes('garbage'), 'error message embeds ciphertext material');
    });

    /* B2.14 default (uninjected) cryptographer fails closed — the real
       safeStorage-absent development contract, exercised on both paths. */
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'eduledger-wallet-uninjected-'));
    try {
      let e1 = null;
      try { store.createWallet({ ethers, dataDir: fresh }); } catch (err) { e1 = err; }
      let e2 = null;
      try { store.loadPrivateKey({ dataDir: fresh }); } catch (err) { e2 = err; }
      await check('B2.14 default (uninjected) safeStorage fails closed on create and load', async () => {
        assert(e1, 'create did not throw with default cryptographer');
        assert.ok(e1.message.startsWith('ENCRYPTION_UNAVAILABLE'), e1 && e1.message);
        assert(e2, 'load did not throw with default cryptographer');
        assert.ok(e2.message.startsWith('ENCRYPTION_UNAVAILABLE'), e2 && e2.message);
      });
    } finally {
      fs.rmSync(fresh, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------------ */
/* 3B-4 — anchor client (root validation, config gating, stub reads)   */
/* ------------------------------------------------------------------ */

async function testAnchorClient() {
  const anchor = require('../src/main/blockchain/anchor');
  const providerModule = require('../src/main/blockchain/provider');

  /* B4.1-B4.3 normalizeRoot — including the C2 regression (no 0x prefix) */
  await check('B4.1 normalizeRoot accepts 0x-prefixed/whitespace forms to lowercase', async () => {
    assert.strictEqual(anchor.normalizeRoot('AB'.repeat(32)), '0x' + 'ab'.repeat(32));
    assert.strictEqual(anchor.normalizeRoot('0x' + 'CD'.repeat(32)), '0x' + 'cd'.repeat(32));
    assert.strictEqual(anchor.normalizeRoot('  ' + 'ef'.repeat(32) + ' '), '0x' + 'ef'.repeat(32));
  });
  await check('B4.1b normalizeRoot accepts 64-hex WITHOUT 0x prefix (C2 regression)', async () => {
    assert.strictEqual(anchor.normalizeRoot('ab'.repeat(32)), '0x' + 'ab'.repeat(32),
      'unprefixed 64-hex input must normalize, not throw TypeError');
    assert.strictEqual(anchor.normalizeRoot('CD'.repeat(32)), '0x' + 'cd'.repeat(32),
      'unprefixed uppercase 64-hex must lowercase-normalize');
  });
  await check('B4.2 normalizeRoot rejects bad lengths and junk', async () => {
    for (const bad of ['', '00', 'zz'.repeat(32), 'ab'.repeat(31), 'ab'.repeat(33), null, 42, '0x']) {
      let threw = false;
      try { anchor.normalizeRoot(bad); } catch { threw = true; }
      assert(threw, `accepted ${JSON.stringify(String(bad).slice(0, 20))}`);
    }
  });
  await check('B4.3 zero root is valid input for reads', async () => {
    assert.strictEqual(anchor.normalizeRoot('0'.repeat(64)), '0x' + '0'.repeat(64));
  });

  /* B4.4-B4.7 contract config gating (direct calls, offline) */
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anchor-cfg-'));
  const cc0 = anchor.loadContractConfig(emptyDir);
  await check('B4.4 undeployed contract fails closed with CONTRACT_NOT_DEPLOYED', async () => {
    assert.strictEqual(cc0.deployed, false, `deployed ${cc0.deployed}`);
    assert.ok(cc0.error.startsWith('CONTRACT_NOT_DEPLOYED'), cc0.error);
  });
  {
    const f = path.join(emptyDir, 'contract.json');
    fs.writeFileSync(f, JSON.stringify({ network: 'ethereum', chainId: 1, address: '0x' + '11'.repeat(20) }));
    await check('B4.5 wrong-network contract record refused', async () => {
      assert.ok(anchor.loadContractConfig(emptyDir).error.startsWith('CONTRACT_CONFIG_NETWORK_MISMATCH'));
    });
    fs.writeFileSync(f, JSON.stringify({ network: 'base-sepolia', chainId: 84532, address: 'not-an-address' }));
    await check('B4.6 malformed address refused', async () => {
      assert.ok(anchor.loadContractConfig(emptyDir).error.startsWith('CONTRACT_CONFIG_INVALID'));
    });
    fs.writeFileSync(f, JSON.stringify({ network: 'base-sepolia', chainId: 84532, address: '0x' + '22'.repeat(20), deployedAt: '2026-11-23T00:00:00Z' }));
    const good = anchor.loadContractConfig(emptyDir);
    await check('B4.7 valid config accepted with address', async () => {
      assert.strictEqual(good.deployed, true, `deployed ${good.deployed}`);
      assert.strictEqual(good.address, '0x' + '22'.repeat(20), `address ${good.address}`);
    });
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }

  /* B4.8-B4.18: the three reads against a stub contract (no network).
     anchor.js resolves config via process.env.APPDATA at call time, so a
     temp override exercises the PRODUCTION config path — no internal
     monkeypatching of anchor.js (which CommonJS export reassignment could
     not reach anyway). Provider identity is patched on the module OBJECT,
     which anchor.js calls through, so the patch is visible across modules. */
  providerModule.resetForTest();
  anchor.resetForTest();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anchor-reads-'));
  const calls = [];
  const sentinelProvider = { sentinel: 'no network socket lies behind this object' };
  const stubContract = {
    anchorAuthority: async () => { calls.push('anchorAuthority'); return '0x' + '44'.repeat(20); },
    isAnchored: async (root) => { calls.push(['isAnchored', root]); return root === '0x' + 'ab'.repeat(32); },
    anchoredTimestamp: async (root) => {
      calls.push(['anchoredTimestamp', root]);
      return root === '0x' + 'ab'.repeat(32) ? 1766400000n : 0n;
    },
  };

  let realAssert = null;
  let realGet = null;
  const prevAppData = process.env.APPDATA;

  try {
    process.env.APPDATA = dir;
    fs.mkdirSync(path.join(dir, 'EduLedger'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'EduLedger', 'contract.json'), JSON.stringify({
      network: 'base-sepolia', chainId: 84532, address: '0x' + '33'.repeat(20), deployedAt: '2026-11-23T00:00:00Z',
      approvedCreationSha256: APPROVED.creationSha256,
      approvedRuntimeSha256: APPROVED.runtimeSha256,
    }));

    realAssert = providerModule.assertNetworkIdentity;
    realGet = providerModule.getProvider;
    providerModule.assertNetworkIdentity = async () => 84532n;
    providerModule.getProvider = () => sentinelProvider;

    /* Bind once through injected ethers; the production config path
       (APPDATA override) resolves the address. The cached contract then
       serves every subsequent no-arg read call. */
    let bound = null;
    class FakeContract {
      constructor(address, abi, provider) {
        bound = { address, abiLength: abi.length, provider };
        return stubContract; /* all instances share the stub surface */
      }
    }
    anchor.getReadContract({ ethers: { Contract: FakeContract } });

    await check('B4.8 stub contract bound via production config path with approved ABI', async () => {
      assert(bound, 'FakeContract constructor never ran');
      assert.strictEqual(bound.address, '0x' + '33'.repeat(20), `address ${bound.address}`);
      assert.strictEqual(bound.abiLength, 11, `abi entries ${bound.abiLength}`);
      assert.strictEqual(bound.provider, sentinelProvider, 'provider not the patched sentinel');
    });

    await check('B4.9 anchorAuthority read works', async () => {
      const r = await anchor.getAnchorAuthority();
      assert.strictEqual(r.authority, '0x' + '44'.repeat(20), JSON.stringify(r));
    });
    await check('B4.10 isAnchored true for anchored root', async () => {
      const r = await anchor.getIsAnchored('0x' + 'AB'.repeat(32));
      assert.strictEqual(r.isAnchored, true, JSON.stringify(r));
      assert.strictEqual(r.root, '0x' + 'ab'.repeat(32), `root ${r.root}`);
    });
    await check('B4.11 isAnchored false for unseen root', async () => {
      const r = await anchor.getIsAnchored('cd'.repeat(32));
      assert.strictEqual(r.isAnchored, false, JSON.stringify(r));
    });
    await check('B4.12 anchoredTimestamp returns numeric string when anchored', async () => {
      const r = await anchor.getAnchoredTimestamp('ab'.repeat(32));
      assert.strictEqual(r.anchored, true, JSON.stringify(r));
      assert.strictEqual(r.anchoredTimestamp, '1766400000', `ts ${r.anchoredTimestamp}`);
    });
    await check('B4.13 anchoredTimestamp anchored=false when zero', async () => {
      const r = await anchor.getAnchoredTimestamp('0x' + 'cd'.repeat(32));
      assert.strictEqual(r.anchored, false, JSON.stringify(r));
      assert.strictEqual(r.anchoredTimestamp, '0', `ts ${r.anchoredTimestamp}`);
    });
    await check('B4.14 lookupRoot combines all three', async () => {
      const r = await anchor.lookupRoot('ab'.repeat(32));
      assert.strictEqual(r.authority, '0x' + '44'.repeat(20), JSON.stringify(r));
      assert.strictEqual(r.isAnchored, true, `isAnchored ${r.isAnchored}`);
      assert.strictEqual(r.anchoredTimestamp, '1766400000', `ts ${r.anchoredTimestamp}`);
    });
    await check('B4.15 invalid root rejected before any identity check or call', async () => {
      calls.length = 0;
      let threw = null;
      try { await anchor.lookupRoot('nope'); } catch (e) { threw = e; }
      assert(threw, 'lookupRoot accepted an invalid root');
      assert.ok(threw.message.startsWith('ROOT_INVALID'), threw && threw.message);
      assert.strictEqual(calls.length, 0, 'contract method ran despite invalid root');
    });
    await check('B4.16 every read re-verifies network identity', async () => {
      let n = 0;
      providerModule.assertNetworkIdentity = async () => { n += 1; return 84532n; };
      await anchor.getAnchorAuthority();
      await anchor.getIsAnchored('ab'.repeat(32));
      await anchor.getAnchoredTimestamp('ab'.repeat(32));
      assert.strictEqual(n, 3, `identity checked ${n} times for 3 reads`);
    });

    await check('B4.17 RootAnchored topic0 pinned to canonical signature hash', async () => {
      const iface = new ethers.Interface(anchor.loadApprovedAbi());
      const topic = iface.getEvent('RootAnchored').topicHash;
      assert.strictEqual(topic, ROOT_ANCHORED_TOPIC0, `topic ${topic}`);
    });

    await check('B4.18 no leaked read timers after completed reads', async () => {
      await anchor.getIsAnchored('ab'.repeat(32)); /* one more fully-settled read */
      await new Promise((resolve) => setImmediate(resolve)); /* drain microtasks */
      const active = process.getActiveResourcesInfo().filter((s) => s === 'Timeout').length;
      assert.strictEqual(active, 0, `${active} pending timer(s) left behind by reads`);
    });
  } finally {
    if (realAssert) providerModule.assertNetworkIdentity = realAssert;
    if (realGet) providerModule.getProvider = realGet;
    process.env.APPDATA = prevAppData;
    fs.rmSync(dir, { recursive: true, force: true });
    anchor.resetForTest();
    providerModule.resetForTest();
  }

  /* B4.19: with NO deploy record reachable, a full read pipeline fails
     closed before any contract call (production no-deploy path). */
  await check('B4.19 reads fail closed CONTRACT_NOT_DEPLOYED via production path', async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'anchor-nodeploy-'));
    const save = process.env.APPDATA;
    const ia = providerModule.assertNetworkIdentity;
    providerModule.assertNetworkIdentity = async () => 84532n;
    process.env.APPDATA = empty;
    try {
      let threw = null;
      try { await anchor.lookupRoot('ab'.repeat(32)); } catch (err) { threw = err; }
      assert(threw, 'lookupRoot did not throw without a deploy record');
      assert.ok(threw.message.startsWith('CONTRACT_NOT_DEPLOYED'), threw && threw.message);
    } finally {
      providerModule.assertNetworkIdentity = ia;
      process.env.APPDATA = save;
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });
}

/* ------------------------------------------------------------------ */

async function main() {
  await testHarness();
  try { await testAbiProvenance(); } catch (err) { failNow('SECTION testAbiProvenance crashed', (err && err.message) || err); }
  try { await testWalletStore(); } catch (err) { failNow('SECTION testWalletStore crashed', (err && err.message) || err); }
  try { await testAnchorClient(); } catch (err) { failNow('SECTION testAnchorClient crashed', (err && err.message) || err); }
}

main().then(() => {
  const failedCount = results.filter((r) => !r.pass).length;
  console.log(`\ntest-blockchain: ${results.length - failedCount}/${results.length} passed${failedCount ? `  (${failedCount} FAILED)` : ''}`);
  process.exit(failedCount === 0 ? 0 : 1);
}).catch((err) => {
  console.error(`\nHARNESS CRASH (unhandled): ${(err && err.stack) || err}`);
  process.exit(2);
});
