/* Stage 6C §7 — final-build integrity sweep (asar vs source).
   One-off verification script for the final release-stage6c build. */
const asar = require('@electron/asar');
const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..');
const asarPath = path.join(REPO, 'release-stage6c', 'win-unpacked', 'resources', 'app.asar');

/* extractFile's path form varies by @electron/asar version — use getRawHeader's
   already-parsed header object + its baseOffset instead of hand-parsing pickles. */
const rawHeader = asar.getRawHeader(asarPath);
function readAsarFile(rel) {
  const parts = rel.split('/');
  let node = rawHeader.header;
  for (const part of parts) {
    if (!node.files || !node.files[part]) throw new Error(`not in archive: ${rel}`);
    node = node.files[part];
  }
  if (node.files) throw new Error(`directory: ${rel}`);
  /* Empirically verified on this archive: file content begins 8 bytes past
     headerSize + offset (the header pickle's trailing size prefix). */
  const start = rawHeader.headerSize + 8 + Number(node.offset);
  const fd = fs.openSync(asarPath, 'r');
  const buf = Buffer.alloc(node.size);
  fs.readSync(fd, buf, 0, node.size, start);
  fs.closeSync(fd);
  return buf;
}

const files = [
  'src/main/blockchain/deploy.js',
  'src/main/services/anchoring.js',
  'src/main/services/anchor-workflows.js',
  'src/main/services/anchor-data.js',
  'src/main/services/anchor-batch.js',
  'src/main/blockchain/provider.js',
  'src/main/blockchain/anchor.js',
  'src/main/blockchain/preflight.js',
  'src/main/blockchain/wallet-store.js',
  'src/main/database/index.js',
  'src/main/ipc/register.js',
  'src/main/preload.js',
  'database/schema-sqlite.sql',
  'src/renderer/index.html',
  'src/renderer/js/pages/blockchain.js',
  'src/renderer/js/data/api.js',
  'scripts/stage6c-packaged-rehearsal.js',
  'package.json',
];

let identical = 0;
const diff = [];
const missing = [];
for (const f of files) {
  try {
    const packed = readAsarFile(f).toString('utf8');
    const local = fs.readFileSync(path.join(REPO, f), 'utf8');
    if (packed === local) identical++;
    else diff.push(f);
  } catch (e) {
    missing.push(`${f} (${e.message})`);
  }
}
console.log('IDENTICAL:', identical, '/', files.length);
if (diff.length) console.log('DIFF:', diff);
if (missing.length) console.log('MISSING:', missing);

const pkg = JSON.parse(readAsarFile('package.json').toString('utf8'));
const localPkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
console.log('packaged main:', pkg.main);
console.log('local main    :', localPkg.main);

const anchorPacked = readAsarFile('src/main/blockchain/anchor.js').toString('utf8');
console.log('approved address in packaged anchor.js:', anchorPacked.includes('0x09c9420628817f4c4f8b8a31fab2250664b01799'));

const native = path.join(REPO, 'release-stage6c', 'win-unpacked', 'resources', 'app.asar.unpacked',
  'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node');
console.log('better_sqlite3.node exists:', fs.existsSync(native),
  'size:', fs.existsSync(native) ? fs.statSync(native).size : null);

console.log('electron pin:', (localPkg.devDependencies && localPkg.devDependencies.electron) || (localPkg.dependencies && localPkg.dependencies.electron),
  '| better-sqlite3 pin:', localPkg.dependencies && localPkg.dependencies['better-sqlite3'],
  '| ethers pin:', localPkg.dependencies && localPkg.dependencies.ethers);

const exe = path.join(REPO, 'release-stage6c', 'win-unpacked', 'EduLedger-Stage6C.exe');
const st = fs.statSync(exe);
console.log('exe:', exe, '| size:', st.size, '| mtime:', st.mtime.toISOString());
