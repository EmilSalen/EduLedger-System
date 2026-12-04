/* ==========================================================================
   EduLedger — development wallet store (MAIN process only).
   Stores a development-only Ethereum wallet encrypted with Electron
   safeStorage (DPAPI on Windows). SECURITY RULES:
     * safeStorage.isEncryptionAvailable() is checked on EVERY path —
       unavailable encryption fails closed; there is no plaintext fallback.
     * Creation refuses to overwrite an existing wallet file.
     * The stored file is tagged purpose:"development-only"; loading refuses
       any other tag (the future school authority wallet must never pass
       through this store).
     * Nothing here ever writes secrets to log output; errors carry labels,
       never key or ciphertext material.
   The mnemonic exists only at creation time, inside the calling main-process
   script, and is never persisted nor sent over IPC.
   ========================================================================== */

const fs = require('fs');
const path = require('path');

const FILE_NAME = 'dev-wallet.json';
const REQUIRED_PURPOSE = 'development-only';
const SCHEMA_VERSION = 1;

/* Injectable cryptographer so plain-node tests can exercise the file logic
   without Electron; production passes the real electron.safeStorage API. */
const defaultCrypto = {
  isEncryptionAvailable: () => false,
  encryptString: () => { throw new Error('safeStorage not injected'); },
  decryptString: () => { throw new Error('safeStorage not injected'); },
};
const defaultRandomBytes = (n) => require('crypto').randomBytes(n);

function resolveFile(dataDir) {
  if (dataDir) return path.join(dataDir, FILE_NAME);
  const base = process.env.APPDATA || path.join(process.env.USERPROFILE || '.', 'AppData', 'Roaming');
  return path.join(base, 'EduLedger', FILE_NAME);
}

function readStore(file) {
  if (!fs.existsSync(file)) return null;
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new Error('dev wallet file is not valid JSON');
  }
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(`dev wallet schemaVersion ${raw.schemaVersion} not supported (expected ${SCHEMA_VERSION})`);
  }
  if (raw.purpose !== REQUIRED_PURPOSE) {
    throw new Error(`dev wallet file has unexpected purpose tag "${raw.purpose}" — refusing to use it (development-only store)`);
  }
  return raw;
}

/* Status is safe to expose: existence and metadata only — never secrets,
   never the filesystem path (this payload crosses IPC to the renderer;
   path access stays main-process-only via resolveFile). */
function status({ safeStorage = defaultCrypto, dataDir = null } = {}) {
  const file = resolveFile(dataDir);
  let store = null;
  try { store = readStore(file); } catch { store = { corrupt: true }; }
  return {
    exists: !!store,
    corrupted: !!(store && store.corrupt),
    encryptionAvailable: safeStorage.isEncryptionAvailable(),
    address: store && !store.corrupt ? store.address : null,
    createdAt: store && !store.corrupt ? store.createdAt : null,
  };
}

/* Create is an explicit, user-invoked action. Returns the generated
   mnemonic for the one-time display; the caller (main-process dialog script)
   must not log or persist it. The key is stored ONLY as safeStorage
   ciphertext. */
function createWallet({ ethers, safeStorage = defaultCrypto, randomBytes = defaultRandomBytes, dataDir = null } = {}) {
  if (!ethers || typeof ethers.Wallet !== 'function') {
    throw new Error('ethers.Wallet required');
  }
  const file = resolveFile(dataDir);
  if (!safeStorage.isEncryptionAvailable()) {
    /* Fail closed: no encryption, no wallet — never store plaintext. */
    throw new Error('ENCRYPTION_UNAVAILABLE: Electron safeStorage is not available; refusing to create a wallet without encryption');
  }
  if (fs.existsSync(file)) {
    throw new Error('WALLET_ALREADY_EXISTS: a development wallet already exists; delete its file explicitly to replace it');
  }

  const mnemonic = ethers.Mnemonic.fromPhrase(ethers.Wallet.createRandom().mnemonic.phrase);
  const wallet = ethers.HDNodeWallet.fromMnemonic(mnemonic, "m/44'/60'/0'/0/0");
  const ciphertext = safeStorage.encryptString(wallet.privateKey);
  const record = {
    schemaVersion: SCHEMA_VERSION,
    purpose: REQUIRED_PURPOSE,
    createdAt: new Date().toISOString(),
    address: wallet.address,
    encryptedPrivateKey: ciphertext.toString('base64'),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(record, null, 2), { mode: 0o600 });
  void randomBytes; /* reserved for future key-gen injection (ethers handles randomness internally) */
  return { address: wallet.address, mnemonic: mnemonic.phrase, file };
}

/* Load decrypts pointedly for signing tasks (later stages). This is the ONLY
   function that yields key material, and it must only ever be called from
   the main process. Renderer-facing code takes `status()` instead. */
function loadPrivateKey({ safeStorage = defaultCrypto, dataDir = null } = {}) {
  const file = resolveFile(dataDir);
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('ENCRYPTION_UNAVAILABLE: safeStorage unavailable; cannot decrypt dev wallet (fail closed)');
  }
  const store = readStore(file);
  if (!store) throw new Error('NO_DEV_WALLET: no development wallet file exists');
  if (store.corrupt) throw new Error('DEV_WALLET_CORRUPT: dev wallet file unreadable');
  try {
    return safeStorage.decryptString(Buffer.from(store.encryptedPrivateKey, 'base64'));
  } catch {
    /* label only — never include the undecryptable material */
    throw new Error('DEV_WALLET_DECRYPT_FAILED: safeStorage could not decrypt the stored key (wrong OS user or damaged store)');
  }
}

module.exports = { status, createWallet, loadPrivateKey, resolveFile, REQUIRED_PURPOSE, SCHEMA_VERSION };
