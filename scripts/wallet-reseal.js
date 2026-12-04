/* ==========================================================================
   EduLedger — one-off dev-wallet key RE-SEAL (main tooling, no network).
   Root cause this fixes: safeStorage ciphertext is bound to the os_crypt
   profile key of the app NAME that created it. `npm run wallet:create`
   runs under dev Electron (app name "Electron"), so the stored key is
   sealed with %APPDATA%\Electron\Local State's profile key, and the
   packaged app (app name "EduLedger") cannot decrypt it.
   This script re-encrypts the SAME private key with the EduLedger profile
   key: no new wallet, same address, no broadcast.

   SECURITY: the private key exists only inside this process's memory.
   Nothing is printed or logged except labels, lengths, key fingerprints,
   and the (public) wallet address. Profile keys pass through a stdin/stdout
   pipe to PowerShell DPAPI and are never written anywhere.
   ========================================================================== */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const APPDATA = process.env.APPDATA;
const WALLET_PATH = path.join(APPDATA, 'EduLedger', 'dev-wallet.json');
const LS_PATHS = {
  Electron: path.join(APPDATA, 'Electron', 'Local State'),
  EduLedger: path.join(APPDATA, 'EduLedger', 'Local State'),
};

/* C#-free DPAPI unwrap via PowerShell (CurrentUser first, LocalMachine
   fallback). Payload in via stdin, unwrapped key out via stdout. */
const PS_CODE = [
  "$ErrorActionPreference='Stop'",
  "$b64=[Console]::In.ReadLine()",
  "[byte[]]$raw=[Convert]::FromBase64String($b64)",
  "if($raw.Length -le 5){throw 'payload too short'}",
  "$prefix=[Text.Encoding]::ASCII.GetString($raw[0..4])",
  "if($prefix -ne 'DPAPI'){throw ('unexpected prefix ' + $prefix)}",
  "[byte[]]$enc=New-Object byte[] ($raw.Length-5)",
  "[Array]::Copy($raw,5,$enc,0,$enc.Length)",
  "Add-Type -AssemblyName System.Security",
  "$scope=[System.Security.Cryptography.DataProtectionScope]::CurrentUser",
  "try { $un=[System.Security.Cryptography.ProtectedData]::Unprotect($enc,$null,$scope) } catch { $scope=[System.Security.Cryptography.DataProtectionScope]::LocalMachine; $un=[System.Security.Cryptography.ProtectedData]::Unprotect($enc,$null,$scope) }",
  "[Console]::Out.Write([Convert]::ToBase64String($un))",
].join('; ');

function dpapiUnwrap(base64Blob, label) {
  return new Promise((resolve, reject) => {
    const enc = Buffer.from(PS_CODE, 'utf16le').toString('base64');
    const child = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-EncodedCommand', enc,
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => {
      const keyB64 = out.trim();
      if (code !== 0 || !keyB64) {
        return reject(new Error(`dpapiUnwrap(${label}) failed: exit ${code} ${err.slice(0, 200)}`));
      }
      const key = Buffer.from(keyB64, 'base64');
      if (key.length !== 32) {
        return reject(new Error(`dpapiUnwrap(${label}): key length ${key.length}, expected 32`));
      }
      resolve(key);
    });
    child.stdin.write(base64Blob + '\n');
    child.stdin.end();
  });
}

function gcmDecrypt(key, nonce, ct, tag) {
  const d = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}
function gcmEncrypt(key, pt) {
  const nonce = crypto.randomBytes(12);
  const e = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const ct = Buffer.concat([e.update(pt), e.final()]);
  return Buffer.concat([Buffer.from('v10', 'ascii'), nonce, ct, e.getAuthTag()]);
}
function fp(buf) { return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12); }

/* Parses Chromium os_crypt v10 blobs: 'v10' || nonce(12) || ct || tag(16) */
function parseV10(blob, label) {
  if (blob.length < 3 + 12 + 16 || blob.slice(0, 3).toString('ascii') !== 'v10') {
    throw new Error(`${label}: not a v10 os_crypt blob`);
  }
  return { nonce: blob.slice(3, 15), ct: blob.slice(15, blob.length - 16), tag: blob.slice(-16) };
}

(async () => {
  const log = (m) => console.log(m);

  /* 1. Read both Local State files and unwrap their profile keys. */
  const keys = {};
  for (const [name, lsPath] of Object.entries(LS_PATHS)) {
    const ls = JSON.parse(fs.readFileSync(lsPath, 'utf8'));
    const b64 = ls.os_crypt && ls.os_crypt.encrypted_key;
    if (!b64) throw new Error(`${name}: Local State has no os_crypt.encrypted_key`);
    keys[name] = await dpapiUnwrap(b64, name); /* key material — never printed */
    log(`${name} profile key unwrapped: fp=${fp(keys[name])}`);
  }

  /* 2. Load the dev wallet and decrypt its stored key with the ORIGIN
        profile key (the app name that created it). */
  const originalRaw = fs.readFileSync(WALLET_PATH);
  const originalSha = crypto.createHash('sha256').update(originalRaw).digest('hex').toUpperCase();
  const record = JSON.parse(originalRaw.toString('utf8'));
  if (record.schemaVersion !== 1 || record.purpose !== 'development-only') {
    throw new Error('wallet record tags unexpected — refusing to touch it');
  }
  const blob = Buffer.from(record.encryptedPrivateKey, 'base64');
  const { nonce, ct, tag } = parseV10(blob, 'dev-wallet');
  const pk = gcmDecrypt(keys.Electron, nonce, ct, tag); /* private key in RAM only */
  log(`original blob: len=${blob.length} decrypt=OK`);

  /* 3. Integrity: the recovered key must derive the stored address. */
  const { ethers } = require('ethers');
  const derived = new ethers.Wallet(pk.toString('utf8')).address;
  if (derived.toLowerCase() !== String(record.address).toLowerCase()) {
    throw new Error('ABORT: derived address mismatch — refusing to rewrite wallet');
  }
  log(`integrity: derived address matches stored address ${record.address}`);

  /* 4. Re-encrypt the SAME key with the EduLedger profile key. */
  const newBlob = gcmEncrypt(keys.EduLedger, pk);

  /* 5. Self-verify the new blob before touching the file (scrub AFTER). */
  const v = parseV10(newBlob, 'new-blob');
  const pk2 = gcmDecrypt(keys.EduLedger, v.nonce, v.ct, v.tag);
  const derived2 = new ethers.Wallet(pk2.toString('utf8')).address;
  const same = pk2.toString('utf8') === pk.toString('utf8');
  pk.fill(0); /* scrub plaintext from memory */
  pk2.fill(0);
  if (!same || derived2.toLowerCase() !== String(record.address).toLowerCase()) {
    throw new Error('ABORT: new blob self-verification failed');
  }
  log(`new blob: len=${newBlob.length} self-verify=OK (${derived2})`);

  /* 6. Backup, then atomic replace. */
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = `${WALLET_PATH}.backup-${stamp}`;
  fs.copyFileSync(WALLET_PATH, backupPath);
  log(`backup: ${backupPath} sha256=${originalSha}`);

  const newRecord = {
    schemaVersion: record.schemaVersion,
    purpose: record.purpose,
    createdAt: record.createdAt,
    address: record.address,
    encryptedPrivateKey: newBlob.toString('base64'),
  };
  const tmpPath = `${WALLET_PATH}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(newRecord, null, 2), { mode: 0o600 });
  fs.renameSync(tmpPath, WALLET_PATH);

  /* 7. Re-read from disk and verify the file as written. */
  const onDisk = JSON.parse(fs.readFileSync(WALLET_PATH, 'utf8'));
  const d = parseV10(Buffer.from(onDisk.encryptedPrivateKey, 'base64'), 'on-disk');
  const pk3 = gcmDecrypt(keys.EduLedger, d.nonce, d.ct, d.tag);
  const ok3 = new ethers.Wallet(pk3.toString('utf8')).address.toLowerCase()
    === String(onDisk.address).toLowerCase();
  pk3.fill(0);
  if (!ok3) throw new Error('ABORT: on-disk wallet failed verification');
  log('on-disk verify: OK');
  log('RESEAL-DONE');
})().catch((e) => {
  console.error('RESEAL-FAILED: ' + e.message);
  process.exit(1);
});
