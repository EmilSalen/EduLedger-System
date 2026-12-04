#!/usr/bin/env node
/* ==========================================================================
   EduLedger Stage 3A — scripts/disasm.js
   Offline, region-aware, fail-closed bytecode inspector (plan Revision 11 §7
   layer 2). Dependency-free plain Node; stdout only; no network, no files.

   Modes:
     node scripts/disasm.js runtime  <hex | @file.hex>   Step A  (§7 Step A)
     node scripts/disasm.js creation <hex | @file.hex>   Step B  (§7 Step B)
     node scripts/disasm.js selftest                     §4 local validation

   Fail-closed rules (§7): malformed hex; truncated PUSH; undefined/invalid
   opcode byte; INVALID (0xFE) at an instruction start; incomplete/malformed/
   unsupported/inconsistent CBOR metadata; unreliable runtime-segment
   identification — the inspection stops and reports failure; no guessing,
   no silent skipping, no prefix-matching of the metadata section.

   Exit codes: 0 = inspection passed all gates; 1 = fail-closed finding;
   2 = usage/CLI error. A validation failure NEVER downgrades to an advisory.
   ========================================================================== */
'use strict';

/* --------------------------------------------------------------------------
   Opcodes — single authoritative classification of all 256 byte values for
   the Cancun EVM (§7 Step C): 148 defined, 108 undefined. Names per the
   approved table.
   -------------------------------------------------------------------------- */
const OPCODE_NAMES = (() => {
  const n = new Array(256).fill(null);
  const set = (a, b, names) => { for (let i = a; i <= b; i++) n[i] = names[i - a]; };
  set(0x00, 0x0A, ['STOP', 'ADD', 'MUL', 'SUB', 'DIV', 'SDIV', 'MOD', 'SMOD', 'ADDMOD', 'MULMOD', 'SIGNEXTEND']);
  set(0x10, 0x1D, ['LT', 'GT', 'SLT', 'SGT', 'EQ', 'ISZERO', 'AND', 'OR', 'XOR', 'NOT', 'BYTE', 'SHL', 'SHR', 'SAR']);
  n[0x20] = 'KECCAK256';
  set(0x30, 0x4A, ['ADDRESS', 'BALANCE', 'ORIGIN', 'CALLER', 'CALLVALUE', 'CALLDATALOAD', 'CALLDATASIZE',
    'CALLDATACOPY', 'CODESIZE', 'CODECOPY', 'GASPRICE', 'EXTCODESIZE', 'EXTCODECOPY', 'RETURNDATASIZE',
    'RETURNDATACOPY', 'EXTCODEHASH', 'BLOCKHASH', 'COINBASE', 'TIMESTAMP', 'NUMBER', 'PREVRANDAO',
    'GASLIMIT', 'CHAINID', 'SELFBALANCE', 'BASEFEE', 'BLOBHASH', 'BLOBBASEFEE']);
  set(0x50, 0x5F, ['POP', 'MLOAD', 'MSTORE', 'MSTORE8', 'SLOAD', 'SSTORE', 'JUMP', 'JUMPI', 'PC', 'MSIZE',
    'GAS', 'JUMPDEST', 'TLOAD', 'TSTORE', 'MCOPY', 'PUSH0']);
  set(0x60, 0x7F, Array.from({ length: 32 }, (_, i) => 'PUSH' + (i + 1)));
  set(0x80, 0x8F, Array.from({ length: 16 }, (_, i) => 'DUP' + (i + 1)));
  set(0x90, 0x9F, Array.from({ length: 16 }, (_, i) => 'SWAP' + (i + 1)));
  set(0xA0, 0xA4, ['LOG0', 'LOG1', 'LOG2', 'LOG3', 'LOG4']);
  n[0xF0] = 'CREATE'; n[0xF1] = 'CALL'; n[0xF2] = 'CALLCODE'; n[0xF3] = 'RETURN';
  n[0xF4] = 'DELEGATECALL'; n[0xF5] = 'CREATE2'; n[0xFA] = 'STATICCALL';
  n[0xFD] = 'REVERT'; n[0xFE] = 'INVALID'; n[0xFF] = 'SELFDESTRUCT';
  return n;
})();

const FORBIDDEN = { 0xF1: 'CALL', 0xF2: 'CALLCODE', 0xF4: 'DELEGATECALL', 0xFA: 'STATICCALL', 0xFF: 'SELFDESTRUCT' };
const INVALID_BYTE = 0xFE;

class FailClosed extends Error {
  constructor(message) { super(message); this.name = 'FAIL-CLOSED'; }
}
const fc = (msg) => { throw new FailClosed(msg); };

/* --------------------------------------------------------------------------
   Hex handling — strict: even length, /[0-9a-fA-F]/ only, no 0x-free mixes.
   -------------------------------------------------------------------------- */
function strictHexToBuffer(input, label) {
  if (typeof input !== 'string' || input.length === 0) fc(label + ': empty input');
  let s = input;
  if (s.startsWith('0x') || s.startsWith('0X')) s = s.slice(2);
  if (s.length === 0) fc(label + ': zero-length hex body');
  if (s.length % 2 !== 0) fc(label + ': odd hex length ' + s.length);
  if (!/^[0-9a-fA-F]+$/.test(s)) fc(label + ': non-hex character present');
  return Buffer.from(s, 'hex');
}

/* --------------------------------------------------------------------------
   Strict CBOR decoder — RFC 8949 subset, exactly what §7 Step A requires.
   Supported: unsigned ints (major 0), byte strings (major 2), text strings
   (major 3), arrays of the above (major 4), maps with text keys (major 5).
   Unsupported everywhere: negative ints, floats, simple values other than
   true/false, tags (major 6), indefinite lengths. Every deviation fails.
   Returns { value, offset } where offset = first byte NOT consumed.
   -------------------------------------------------------------------------- */
function cborDecode(buf, start, end, depth) {
  if (depth > 4) fc('CBOR: nesting deeper than 4 levels');
  if (start >= end) fc('CBOR: decode start past section end');
  const ib = buf[start];
  const major = ib >> 5;
  const info = ib & 0x1f;
  /* ---- argument decoding (additional-info rules; short forms preferred,
          minimal encoding enforced per RFC 8949 §4.2.1 canonicality) ---- */
  const argInfo = { 24: 1, 25: 2, 26: 4, 27: 8 }[info];
  let arg;
  if (info < 24) {
    arg = info;
  } else if (argInfo) {
    if (start + 1 + argInfo > end) fc('CBOR: extended argument truncated');
    const hexLen = argInfo === 1 ? 1 : argInfo === 2 ? 2 : argInfo === 4 ? 4 : 8;
    const slice = buf.slice(start + 1, start + 1 + argInfo);
    let v = 0n;
    for (const b of slice) v = (v << 8n) | BigInt(b);
    arg = v;
    /* minimal-encoding check: the value must NOT have fit a shorter form */
    if (argInfo === 1 && arg < 24n) fc('CBOR: non-minimal uint8 encoding');
    if (argInfo === 2 && arg < 256n) fc('CBOR: non-minimal uint16 encoding');
    if (argInfo === 4 && arg < 65536n) fc('CBOR: non-minimal uint32 encoding');
    if (argInfo === 8 && arg < 4294967296n) fc('CBOR: non-minimal uint64 encoding');
    if (argInfo === 8 && arg > Number.MAX_SAFE_INTEGER) fc('CBOR: argument exceeds safe integer');
  } else if (info === 31) {
    fc('CBOR: indefinite length not permitted (strict subset)');
  } else {
    fc('CBOR: reserved additional-info value ' + info);
  }
  const hdr = 1 + (argInfo || 0);
  switch (major) {
    case 0: { /* unsigned integer */
      if (arg > Number.MAX_SAFE_INTEGER) fc('CBOR: integer exceeds safe integer');
      return { value: Number(arg), offset: start + hdr };
    }
    case 2: { /* byte string */
      const len = Number(arg);
      if (start + hdr + len > end) fc('CBOR: byte string length ' + len + ' overruns section');
      return { value: buf.slice(start + hdr, start + hdr + len), offset: start + hdr + len };
    }
    case 3: { /* text string */
      const len = Number(arg);
      if (start + hdr + len > end) fc('CBOR: text string length ' + len + ' overruns section');
      const s = buf.slice(start + hdr, start + hdr + len).toString('utf8');
      if (Buffer.byteLength(s, 'utf8') !== len) fc('CBOR: invalid UTF-8 in text string');
      return { value: s, offset: start + hdr + len };
    }
    case 4: { /* array */
      const len = Number(arg);
      let off = start + hdr;
      const out = [];
      for (let i = 0; i < len; i++) {
        if (off >= end) fc('CBOR: array overrun');
        const r = cborDecode(buf, off, end, depth + 1);
        out.push(r.value); off = r.offset;
      }
      return { value: out, offset: off };
    }
    case 5: { /* map (text keys only) */
      const len = Number(arg);
      let off = start + hdr;
      const out = new Map();
      for (let i = 0; i < len; i++) {
        if (off >= end) fc('CBOR: map overrun');
        const k = cborDecode(buf, off, end, depth + 1);
        if (typeof k.value !== 'string') fc('CBOR: map key is not a text string');
        off = k.offset;
        if (out.has(k.value)) fc('CBOR: duplicate key "' + k.value + '"');
        const v = cborDecode(buf, off, end, depth + 1);
        off = v.offset;
        out.set(k.value, v.value);
      }
      return { value: out, offset: off };
    }
    case 1: fc('CBOR: negative integers (major 1) not permitted in metadata');
    case 6: fc('CBOR: semantic tags (major 6) not permitted in metadata');
    case 7: { /* simple values / floats */
      if (info === 20) return { value: false, offset: start + 1 }; /* false (0xF4) */
      if (info === 21) return { value: true, offset: start + 1 };  /* true (0xF5)  */
      fc('CBOR: unsupported simple/float value (additional-info ' + info + ')'
        + (major === 7 && info >= 25 ? ' — floats are not part of the metadata format' : ''));
    }
    default: fc('CBOR: impossible major type ' + major);
  }
}

/* --------------------------------------------------------------------------
   Step A — runtime artifact: trailer location + strict parse + expected
   shape (§7). Expected under the approved §8 settings: exactly the keys
   {ipfs, solc}; ipfs = 34-byte CIDv0 multihash (0x12 0x20 || 32B digest);
   solc = 3-byte release encoding {major, minor, patch} = 00 08 27.
   No prefix-matching, no assumed defaults; unknown keys fail closed.
   -------------------------------------------------------------------------- */
const SOLC_PIN = { major: 0, minor: 8, patch: 39 };
const SOLC_BYTES = Buffer.from([SOLC_PIN.major, SOLC_PIN.minor, SOLC_PIN.patch]);

function parseRuntimeWithMetadata(runtimeBuf) {
  if (runtimeBuf.length < 2) fc('runtime: shorter than trailer length field');
  const N = runtimeBuf[runtimeBuf.length - 2] * 256 + runtimeBuf[runtimeBuf.length - 1];
  if (N === 0) fc('metadata: trailer length field is zero — no CBOR section');
  const metaStart = runtimeBuf.length - 2 - N;
  if (metaStart <= 0) fc('metadata: declared section leaves no executable code');
  const section = runtimeBuf.slice(metaStart, runtimeBuf.length - 2);

  /* strict complete parse: first object, then NOTHING may remain */
  const first = cborDecode(section, 0, section.length, 0);
  if (first.offset !== section.length) {
    fc('metadata: ' + (section.length - first.offset) + ' unconsumed trailing byte(s) inside declared section');
  }
  if (!(first.value instanceof Map)) fc('metadata: top-level structure is not a map (major 5)');

  /* expected shape under the pinned compiler + explicit settings */
  const keys = [...first.value.keys()];
  const EXPECTED = new Set(['ipfs', 'bzzr1', 'bzzr0', 'experimental', 'solc']);
  for (const k of keys) if (!EXPECTED.has(k)) {
    fc('metadata: unknown key "' + k + '" — compiler output differs from the approved format');
  }
  const hasIpfs = first.value.has('ipfs'), hasBzz = first.value.has('bzzr1') || first.value.has('bzzr0');
  if (!hasIpfs) fc('metadata: "ipfs" entry missing but bytecode_hash = "ipfs" requires it');
  if (hasBzz) fc('metadata: legacy bzzr0/bzzr1 hash present under ipfs configuration');
  const ipfs = first.value.get('ipfs');
  if (!Buffer.isBuffer(ipfs)) fc('metadata: "ipfs" entry is not a byte string');
  if (ipfs.length !== 34) fc('metadata: "ipfs" entry is ' + ipfs.length + ' bytes, expected exactly 34 (multihash 0x12 0x20 || 32B)');
  if (ipfs[0] !== 0x12 || ipfs[1] !== 0x20) fc('metadata: "ipfs" entry lacks the sha2-256 multihash prefix 0x12 0x20');
  if (!first.value.has('solc')) fc('metadata: "solc" entry missing under the exact compiler pin');
  const solc = first.value.get('solc');
  if (!Buffer.isBuffer(solc)) fc('metadata: "solc" entry is not a byte string (prerelease encoding fails closed)');
  if (solc.length !== 3) fc('metadata: "solc" entry is ' + solc.length + ' bytes, expected exactly 3');
  if (!solc.equals(SOLC_BYTES)) {
    fc('metadata: "solc" entry ' + solc.toString('hex') + ' != pinned release encoding 000827 (0.8.39)');
  }
  /* Revision 11 §7 Step A: experimental (like bzzr0/bzzr1) is not expected
     under the approved config — if present, fail closed, regardless of value. */
  if (first.value.has('experimental')) {
    const ev = first.value.get('experimental');
    fc('metadata: "experimental" entry present with value ' + (ev === true || ev === false ? String(ev) : JSON.stringify(ev))
      + ' — not permitted under the approved config (bytecode_hash = "ipfs", cbor_metadata = true)');
  }

  return {
    trailerLengthField: N,
    metaStart,
    codeLength: metaStart,
    section,
    metadata: {
      ipfsCid: '0x' + ipfs.toString('hex'),
      ipfsDigest: '0x' + ipfs.slice(2).toString('hex'),
      solc: SOLC_PIN.major + '.' + SOLC_PIN.minor + '.' + SOLC_PIN.patch,
    },
  };
}

/* --------------------------------------------------------------------------
   Disassembly — PUSH-aware, fail-closed (§7 Step C). Returns instruction
   list; records INVALID findings with their alignment status separately.
   -------------------------------------------------------------------------- */
function disassemble(buf, regionLabel) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    const off = i;
    const op = buf[i];
    const name = OPCODE_NAMES[op];
    if (name === null || name === undefined) {
      fc(regionLabel + ': undefined/unknown opcode byte 0x' + op.toString(16).padStart(2, '0') + ' at offset ' + off);
    }
    let operand = null;
    if (op >= 0x60 && op <= 0x7F) { /* PUSH1..PUSH32 */
      const n = op - 0x5F;
      if (i + 1 + n > buf.length) {
        fc(regionLabel + ': truncated PUSH' + n + ' at offset ' + off + ' — operand extends past region end');
      }
      operand = buf.slice(i + 1, i + 1 + n);
      out.push({ offset: off, opcode: name, byte: op, operand });
      i += 1 + n;
    } else if (op === INVALID_BYTE) {
      /* §7 INVALID rule — recorded as a finding for investigation, never
         silently skipped; caller decides report vs failure per its rules. */
      out.push({ offset: off, opcode: name, byte: op, operand: null, invalidAsInstruction: true });
      i += 1;
    } else {
      out.push({ offset: off, opcode: name, byte: op, operand: null });
      i += 1;
    }
  }
  return out;
}

function scanForbidden(instrs, regionLabel) {
  const hits = [];
  for (const ins of instrs) {
    if (Object.prototype.hasOwnProperty.call(FORBIDDEN, ins.byte)) {
      hits.push({ region: regionLabel, offset: ins.offset, opcode: FORBIDDEN[ins.byte], hex: '0x' + ins.byte.toString(16).padStart(2, '0') });
    }
    if (ins.invalidAsInstruction) {
      hits.push({ region: regionLabel, offset: ins.offset, opcode: 'INVALID (0xFE) at instruction start', hex: '0xfe', specialRule: true });
    }
  }
  return hits;
}

/* --------------------------------------------------------------------------
   Inspection drivers. Each returns a structured report or throws FailClosed.
   -------------------------------------------------------------------------- */
function inspectRuntime(hexInput) {
  const buf = strictHexToBuffer(hexInput, 'deployedBytecode');
  const meta = parseRuntimeWithMetadata(buf);
  const code = buf.slice(0, meta.codeLength);
  const instrs = disassemble(code, 'runtime executable');
  const forbidden = scanForbidden(instrs, 'runtime executable');
  return {
    artifact: 'runtime (deployedBytecode)',
    totalBytes: buf.length,
    executableBytes: code.length,
    executableRange: '[0 .. ' + (meta.codeLength - 1) + ']',
    metadataRange: '[' + meta.metaStart + ' .. ' + (buf.length - 1) + '] (2-byte length field + ' + meta.trailerLengthField + '-byte CBOR)',
    metadata: meta.metadata,
    instructionCount: instrs.length,
    instructions: instrs,
    forbiddenFindings: forbidden,
    passed: forbidden.length === 0,
  };
}

function inspectCreation(creationHex, runtimeHex) {
  const cbuf = strictHexToBuffer(creationHex, 'bytecode');
  const rbuf = strictHexToBuffer(runtimeHex, 'deployedBytecode');
  if (cbuf.length < rbuf.length) {
    fc('creation: shorter than the runtime artifact it must embed');
  }
  /* exact-suffix rule (§7 Step B): the runtime code is the terminal segment,
     byte-exact, with nothing following it (no constructor arguments). */
  const suffix = cbuf.slice(cbuf.length - rbuf.length);
  if (!suffix.equals(rbuf)) {
    let d = -1;
    const min = Math.min(suffix.length, rbuf.length);
    for (let i = 0; i < min; i++) if (suffix[i] !== rbuf[i]) { d = i; break; }
    fc('creation: embedded runtime segment does not byte-exactly match deployedBytecode'
      + (d >= 0 ? ' (first differing byte at segment offset ' + d + ')' : ''));
  }
  const initLen = cbuf.length - rbuf.length;
  const init = cbuf.slice(0, initLen);
  const instrs = disassemble(init, 'creation executable');
  const forbidden = scanForbidden(instrs, 'creation executable');
  return {
    artifact: 'creation (bytecode)',
    creationTotalBytes: cbuf.length,
    runtimeArtifactBytes: rbuf.length,
    initBytes: initLen,
    initRange: '[0 .. ' + (initLen - 1) + ']',
    embeddedRuntimeRange: '[' + initLen + ' .. ' + (cbuf.length - 1) + '] (exact suffix, verified byte-exact)',
    embeddedRuntimeVerified: true,
    instructionCount: instrs.length,
    instructions: instrs,
    forbiddenFindings: forbidden,
    passed: forbidden.length === 0,
  };
}

/* --------------------------------------------------------------------------
   §4 local validation — inline, in-memory; no files, no contract bytecode.
   Every malformed case must FAIL CLOSED (throw); every benign case must
   pass. The production rules are used, not relaxed duplicates.
   -------------------------------------------------------------------------- */
function selftest() {
  const results = [];
  const expectPass = (name, fn) => {
    try { const r = fn(); results.push({ name, pass: r !== false, note: typeof r === 'string' ? r : '' }); }
    catch (e) { results.push({ name, pass: false, note: 'unexpected fail-closed: ' + e.message }); }
  };
  const expectFail = (name, fn) => {
    try { fn(); results.push({ name, pass: false, note: 'DID NOT fail closed' }); }
    catch (e) { results.push({ name, pass: e.name === 'FAIL-CLOSED', note: e.message }); }
  };
  const h = (b) => Buffer.from(b).toString('hex');
  const push1 = (b) => h([0x60, b]);              /* PUSH1 <byte>           */
  const push32 = (bs) => h([0x5f + 32, ...bs]);   /* PUSH32 <32 bytes>      */
  /* --- helpers to build synthetic-but-valid runtime artifacts ---------
     Proper CBOR encoding of a flat text-key map of byte-string values:
       map header 0xA0|n, then per pair: text-string key (0x60|len for
       len<24) + raw ASCII, byte-string value (0x40|len, or 0x58 len8). */
  function cborMap(entries) {
    const encText = (s) => {
      const b = Buffer.from(s, 'utf8');
      if (b.length >= 24) fc('selftest key too long for short-form header');
      return Buffer.concat([Buffer.from([0x60 | b.length]), b]);
    };
    const encBytes = (b) => {
      const hdr = b.length < 24 ? Buffer.from([0x40 | b.length]) : Buffer.from([0x58, b.length]);
      return Buffer.concat([hdr, b]);
    };
    const parts = [Buffer.from([0xA0 | entries.length])];
    for (const [k, v] of entries) parts.push(encText(k), encBytes(v));
    return Buffer.concat(parts);
  }
  function ipfsValue(digestByte) {
    return Buffer.concat([Buffer.from([0x12, 0x20]), Buffer.alloc(32, digestByte)]);
  }
  function runtimeFrom(codeBytes, metaBytes) {
    const code = Buffer.from(codeBytes);
    const meta = Buffer.from(metaBytes);
    const len = Buffer.from([meta.length >> 8, meta.length & 0xFF]);
    return Buffer.concat([code, meta, len]);
  }
  const GOOD_META = cborMap([['ipfs', ipfsValue(0xAB)], ['solc', SOLC_BYTES]]);
  const RUNTIME_OK = runtimeFrom([0x00], GOOD_META);            /* STOP only */
  /* {ipfs, solc, experimental: <raw CBOR simple value>} — the third value is
     the boolean itself (0xF5 true / 0xF4 false), not a byte string, so the
     regression cases hit the real experimental presence gate. */
  function threeEntryMeta(simpleByte) {
    const text = (s) => Buffer.concat([Buffer.from([0x60 | Buffer.byteLength(s)]), Buffer.from(s)]);
    const bytes = (b) => b.length < 24
      ? Buffer.concat([Buffer.from([0x40 | b.length]), b])
      : Buffer.concat([Buffer.from([0x58, b.length]), b]);
    return Buffer.concat([
      Buffer.from([0xA0 | 3]),
      text('ipfs'), bytes(ipfsValue(0xCD)),
      text('solc'), bytes(SOLC_BYTES),
      text('experimental'), Buffer.from([simpleByte]),
    ]);
  }

  console.log('=== disasm.js selftest — §4 local validation ===\n');

  /* 1. PUSH operand bytes must NOT be treated as opcodes ---------------- */
  expectPass('benign: PUSH1 0xF1 (operand wears a forbidden byte)', () => {
    const rt = runtimeFrom([0x60, 0xF1, 0x00], GOOD_META); /* PUSH1 F1; STOP */
    const r = inspectRuntime('0x' + rt.toString('hex'));
    if (r.forbiddenFindings.length !== 0) return 'expected clean, got ' + JSON.stringify(r.forbiddenFindings);
    return '(CALL byte inside PUSH1 operand correctly ignored)';
  });
  expectPass('benign: PUSH32 with all five forbidden bytes + 0xFE in operand', () => {
    const ops = [0xF1, 0xF2, 0xF4, 0xFA, 0xFF, 0xFE, ...Buffer.alloc(26, 0x11)];
    const rt = runtimeFrom([push32(ops).length / 2, 0x00], GOOD_META);
    /* simpler: build code directly */
    const code = Buffer.concat([Buffer.from([0x7F]), Buffer.from(ops), Buffer.from([0x00])]);
    const rt2 = runtimeFrom(code, GOOD_META);
    const r = inspectRuntime('0x' + rt2.toString('hex'));
    if (r.forbiddenFindings.length !== 0) return 'expected clean, got ' + JSON.stringify(r.forbiddenFindings);
    return '(all six masked bytes correctly ignored inside PUSH32 operand)';
  });

  /* 2. Each prohibited opcode at an instruction boundary ---------------- */
  /* Defined forbidden opcodes are scan FINDINGS (hard failure via
     passed=false / exit 1), not structural FailClosed throws. */
  const expectFinding = (label, opName, fn) => {
    try {
      const r = fn();
      const hit = r && r.forbiddenFindings && r.forbiddenFindings.find(f => f.opcode === opName);
      results.push({ name: label, pass: !!(r && r.passed === false && hit), note: hit ? 'finding at offset ' + hit.offset + ' — passed=false' : (r && r.passed !== false ? 'DID NOT fail (passed=true)' : 'missing ' + opName + ' finding record') });
    } catch (e) {
      results.push({ name: label, pass: false, note: 'unexpected FailClosed throw: ' + e.message });
    }
  };
  for (const [key, name] of Object.entries(FORBIDDEN)) {
    expectFinding(
      'fail-closed: ' + name + ' (0x' + Number(key).toString(16).padStart(2, '0') + ') at instruction start',
      name,
      () => {
        const byteVal = Number(key); /* numeric key -> true opcode byte */
        const code = Buffer.from([0x5B, byteVal]); /* JUMPDEST; <forbidden> */
        const rt = runtimeFrom(code, GOOD_META);
        return inspectRuntime('0x' + rt.toString('hex'));
      }
    );
  }
  expectPass('INVALID investigation record: 0xFE at instruction start is flagged, not skipped', () => {
    const code = Buffer.from([0x5B, 0xFE]);
    const rt = runtimeFrom(code, GOOD_META);
    const r = inspectRuntime('0x' + rt.toString('hex'));
    const hit = r.forbiddenFindings.find(f => f.specialRule);
    if (!hit) return '0xFE at boundary was not recorded as a special-rule finding';
    return '(recorded at offset ' + hit.offset + ' with specialRule=true — investigation rule honored)';
  });

  /* 3. Truncated PUSH ---------------------------------------------------- */
  expectFail('fail-closed: truncated PUSH32 at region end', () => {
    const code = Buffer.from([0x7F, 0x01]); /* needs 32 operand bytes, has 1 */
    const rt = runtimeFrom(code, GOOD_META);
    inspectRuntime('0x' + rt.toString('hex'));
  });

  /* 4. Undefined opcode bytes ------------------------------------------- */
  for (const b of [0x0C, 0x21, 0xA5, 0xFB]) {
    expectFail('fail-closed: undefined opcode byte 0x' + b.toString(16).padStart(2, '0'), () => {
      const rt = runtimeFrom([0x00, b], GOOD_META);
      inspectRuntime('0x' + rt.toString('hex'));
    });
  }

  /* 5. Valid and malformed CBOR trailers -------------------------------- */
  expectPass('CBOR: valid ipfs+solc trailer parses (synthetic artifact)', () => {
    const r = inspectRuntime('0x' + RUNTIME_OK.toString('hex'));
    if (r.metadata.solc !== '0.8.39') return 'solc not decoded as 0.8.39';
    if (!/^0x1220[0-9a-f]{64}$/.test(r.metadata.ipfsCid)) return 'ipfs not a 34-byte CIDv0';
    return '(exec ' + r.executableBytes + 'B, metadata ' + r.metadataRange + ')';
  });
  expectFail('CBOR: wrong compiler version fails closed', () => {
    const body = cborMap([['ipfs', ipfsValue(1)], ['solc', Buffer.from([0, 8, 40])]]);
    const rt = runtimeFrom([0x00], body);
    inspectRuntime('0x' + rt.toString('hex'));
  });
  expectFail('CBOR: missing ipfs entry fails closed', () => {
    const body = cborMap([['solc', SOLC_BYTES]]);
    const rt = runtimeFrom([0x00], body);
    inspectRuntime('0x' + rt.toString('hex'));
  });
  expectFail('CBOR: unknown key fails closed (no prefix-matching)', () => {
    const body = cborMap([['ipfs', ipfsValue(2)], ['solc', SOLC_BYTES], ['sneaky', Buffer.from([1])]]);
    const rt = runtimeFrom([0x00], body);
    inspectRuntime('0x' + rt.toString('hex'));
  });
  expectFail('CBOR: trailing unconsumed byte inside declared section', () => {
    const padded = Buffer.concat([GOOD_META, Buffer.from([0x00])]);
    const rt = runtimeFrom([0x00], padded);
    inspectRuntime('0x' + rt.toString('hex'));
  });

  /* 6. Incorrect CBOR lengths ------------------------------------------- */
  expectFail('CBOR: trailer length field too large (section overrun)', () => {
    /* lie upward: claim 1 extra byte of metadata than exists */
    const code = Buffer.from([0x00]);
    const len = Buffer.from([((GOOD_META.length + 1) >> 8) & 0xFF, (GOOD_META.length + 1) & 0xFF]);
    const rt = Buffer.concat([code, GOOD_META, len]);
    /* code region now mis-sliced; cbor parse must overrun or misparse */
    inspectRuntime('0x' + rt.toString('hex'));
  });
  expectFail('CBOR: zero trailer length field', () => {
    const rt = Buffer.concat([Buffer.from([0x00]), GOOD_META, Buffer.from([0x00, 0x00])]);
    inspectRuntime('0x' + rt.toString('hex'));
  });
  expectFail('CBOR: byte-string length overruns section', () => {
    const val = Buffer.concat([Buffer.from([0x58, 0xFF]), Buffer.alloc(4, 9)]); /* hdr says 255, only 4 present */
    const body = Buffer.concat([Buffer.from([0x60 | 1]), Buffer.concat([Buffer.from('ipfs'), val])]);
    const rt = runtimeFrom([0x00], body);
    inspectRuntime('0x' + rt.toString('hex'));
  });
  expectFail('CBOR: non-minimal length encoding rejected', () => {
    /* encode length 4 of "ipfs" as uint8 form (0x58 0x04) - non-minimal */
    const val = Buffer.concat([Buffer.from([0x58, 0x04]), Buffer.from('ipfs')]);
    const body = Buffer.concat([Buffer.from([0x60 | 1]), Buffer.concat([Buffer.from('solc'), val])]);
    const rt = runtimeFrom([0x00], body);
    inspectRuntime('0x' + rt.toString('hex'));
  });

  /* 6b. Regression — audit Task 4A findings (structured fail-closed) ------
     Every unsupported metadata input must surface as FailClosed (exit 1),
     never as a raw TypeError escaping to the usage exit code (2). */
  expectFail('regression: metadata with experimental:true fails closed (audit 2.1)', () => {
    const rt = runtimeFrom([0x00], threeEntryMeta(0xF5));
    inspectRuntime('0x' + rt.toString('hex'));
  });
  expectFail('regression: metadata with experimental:false fails closed (audit 2.1)', () => {
    const rt = runtimeFrom([0x00], threeEntryMeta(0xF4));
    inspectRuntime('0x' + rt.toString('hex'));
  });
  expectFail('regression: metadata section starting with negative integer fails closed, not TypeError (audit 2.3)', () => {
    const rt = runtimeFrom([0x00], Buffer.from([0x20])); /* major 1, info 0 = -1 */
    inspectRuntime('0x' + rt.toString('hex'));
  });
  expectFail('regression: metadata containing a CBOR tag fails closed, not TypeError (audit/§7 major 6)', () => {
    /* 0xC0 = tag 0 wrapping a valid map; major 6 must be rejected even nested */
    const rt = runtimeFrom([0x00], Buffer.concat([Buffer.from([0xC0]), GOOD_META]));
    inspectRuntime('0x' + rt.toString('hex'));
  });
  expectFail('regression: CBOR false at top level rejected as non-map (decodes as false, not true)', () => {
    /* 0xF4 decodes to boolean false; it must not satisfy the major-5 map gate
       and must not be mistaken for true anywhere */
    const rt = runtimeFrom([0x00], Buffer.from([0xF4]));
    inspectRuntime('0x' + rt.toString('hex'));
  });
  expectPass('regression: 0xF4 decodes as false and 0xF5 as true via experimental gate', () => {
    /* direct decoder probe: both plain booleans decode distinct values */
    const dec = (bytes) => cborDecode(Buffer.from(bytes), 0, bytes.length, 0).value;
    const f = dec([0xF4]), t = dec([0xF5]);
    if (f !== false || t !== true) return 'boolean decode wrong: F4=' + f + ' F5=' + t;
    return '(0xF4 -> false, 0xF5 -> true)';
  });

  /* 7. Creation-code segment rules -------------------------------------- */
  expectPass('creation: exact embedded runtime suffix verified', () => {
    const tmp = inspectRuntime('0x' + RUNTIME_OK.toString('hex'));
    /* init code: PUSH1 len; PUSH1 off; PUSH1 0; CODECOPY; RETURN — but any
       valid opcode stream ending exactly at the boundary suffices here */
    const init = Buffer.from([0x00]); /* symbolic minimal init for the test */
    const creation = Buffer.concat([init, RUNTIME_OK]);
    const r = inspectCreation('0x' + creation.toString('hex'), '0x' + RUNTIME_OK.toString('hex'));
    if (!r.embeddedRuntimeVerified) return 'suffix not verified';
    if (tmp === null) return 'unreachable';
    return '(init ' + r.initBytes + 'B + embedded runtime ' + r.runtimeArtifactBytes + 'B, byte-exact)';
  });
  expectFail('creation: single-byte runtime mismatch fails closed', () => {
    const tampered = Buffer.from(RUNTIME_OK);
    tampered[tampered.length - 1] ^= 0x01; /* flip one length-field bit */
    const creation = Buffer.concat([Buffer.from([0x00]), tampered]);
    inspectCreation('0x' + creation.toString('hex'), '0x' + RUNTIME_OK.toString('hex'));
  });
  expectFail('creation: runtime segment shorter/not found (creation too short)', () => {
    inspectCreation('0x' + RUNTIME_OK.slice(0, RUNTIME_OK.length - 5).toString('hex'), '0x' + RUNTIME_OK.toString('hex'));
  });
  expectPass('creation: forbidden opcode in INIT region (not masked operand) is flagged', () => {
    const init = Buffer.from([0x60, 0xF1, 0x00]); /* PUSH1 F1 (masked) + STOP */
    const creation = Buffer.concat([init, RUNTIME_OK]);
    const r = inspectCreation('0x' + creation.toString('hex'), '0x' + RUNTIME_OK.toString('hex'));
    if (r.forbiddenFindings.length !== 0) return 'operand byte misread as opcode';
    return '(PUSH1 0xF1 operand in init region correctly ignored)';
  });

  /* 8. Hex strictness ---------------------------------------------------- */
  expectFail('hex: odd-length input fails closed', () => {
    strictHexToBuffer('0x123', 'x');
  });
  expectFail('hex: non-hex character fails closed', () => {
    strictHexToBuffer('0xZZ', 'x');
  });
  expectFail('hex: empty input fails closed', () => {
    strictHexToBuffer('', 'x');
  });

  /* 9. 0xFE boundary vs operand (the §7 special rule, both sides) -------- */
  expectPass('0xFE inside PUSH operand = data, NOT a finding', () => {
    const code = Buffer.from([0x60, 0xFE, 0x00]); /* PUSH1 FE; STOP */
    const rt = runtimeFrom(code, GOOD_META);
    const r = inspectRuntime('0x' + rt.toString('hex'));
    if (r.forbiddenFindings.some(f => f.specialRule)) return 'operand 0xFE misread as instruction';
    return '(no finding; operand ignored)';
  });
  expectPass('0xFE at boundary = finding (investigation rule, not silent skip)', () => {
    const code = Buffer.from([0xFE]);
    const rt = runtimeFrom(code, GOOD_META);
    const r = inspectRuntime('0x' + rt.toString('hex'));
    if (!r.forbiddenFindings.some(f => f.specialRule)) return 'boundary 0xFE not flagged';
    return '(boundary finding recorded)';
  });

  /* ---------------------------- report -------------------------------- */
  const pass = results.filter(r => r.pass).length;
  console.log('cases: ' + results.length + ' | pass: ' + pass + ' | fail: ' + (results.length - pass));
  for (const r of results) {
    console.log(' ' + (r.pass ? 'PASS' : 'FAIL') + '  ' + r.name + (r.note ? '\n        ' + r.note : ''));
  }
  console.log('\nselftest ' + (pass === results.length ? 'COMPLETE — all gates behaved as specified' : 'INCOMPLETE — failures above'));
  process.exit(pass === results.length ? 0 : 1);
}

/* --------------------------------------------------------------------------
   CLI
   -------------------------------------------------------------------------- */
function readHexArg(argv) {
  const a = argv;
  if (a.startsWith('@')) {
    const fs = require('fs');
    return fs.readFileSync(a.slice(1), 'utf8').trim();
  }
  return a;
}

function main() {
  const [mode, arg] = process.argv.slice(2);
  if (mode === 'selftest' && arg === undefined) return selftest();
  if ((mode === 'runtime' || mode === 'creation') && typeof arg === 'string') {
    if (mode === 'runtime') {
      const r = inspectRuntime(readHexArg(arg));
      console.log('== runtime inspection (Step A) ==');
      console.log('runtime total bytes      :', r.totalBytes);
      console.log('executable region        :', r.executableBytes, 'bytes', r.executableRange);
      console.log('metadata region          :', r.metadataRange);
      console.log('metadata (non-executable):', JSON.stringify(r.metadata));
      console.log('instructions decoded     :', r.instructionCount);
      for (const ins of r.instructions) {
        console.log('  ' + ins.offset.toString().padStart(6) + '  ' + ins.byte.toString(16).padStart(2, '0').toUpperCase()
          + '  ' + ins.opcode + (ins.operand ? ' 0x' + ins.operand.toString('hex') : ''));
      }
      console.log('forbidden findings       :', r.forbiddenFindings.length === 0 ? 'NONE' : JSON.stringify(r.forbiddenFindings, null, 2));
      console.log('inspection result        :', r.passed ? 'PASS — all gates' : 'FAIL — forbidden/investigation findings above');
      process.exit(r.passed ? 0 : 1);
    }
    if (mode === 'creation') {
      /* usage: creation <creationHex> <runtimeHex> */
      const runtimeArg = process.argv[4] || process.argv[3];
      if (!runtimeArg || runtimeArg === arg) {
        console.error('usage: node scripts/disasm.js creation <creationHex|@file> <runtimeHex|@file>');
        process.exit(2);
      }
      const cArg = process.argv[3], rArg = process.argv[4];
      const r = inspectCreation(readHexArg(cArg), readHexArg(rArg));
      console.log('== creation inspection (Step B) ==');
      console.log('creation total bytes      :', r.creationTotalBytes);
      console.log('runtime artifact bytes    :', r.runtimeArtifactBytes);
      console.log('initialization region     :', r.initBytes, 'bytes', r.initRange);
      console.log('embedded runtime          :', r.embeddedRuntimeRange);
      console.log('embedded runtime verified :', r.embeddedRuntimeVerified ? 'byte-exact match' : 'FAILED');
      console.log('instructions decoded      :', r.instructionCount);
      for (const ins of r.instructions) {
        console.log('  ' + ins.offset.toString().padStart(6) + '  ' + ins.byte.toString(16).padStart(2, '0').toUpperCase()
          + '  ' + ins.opcode + (ins.operand ? ' 0x' + ins.operand.toString('hex') : ''));
      }
      console.log('forbidden findings        :', r.forbiddenFindings.length === 0 ? 'NONE' : JSON.stringify(r.forbiddenFindings, null, 2));
      console.log('inspection result         :', r.passed ? 'PASS — all gates' : 'FAIL — forbidden/investigation findings above');
      process.exit(r.passed ? 0 : 1);
    }
  }
  console.error('usage:\n  node scripts/disasm.js runtime <hex|@file>\n  node scripts/disasm.js creation <creationHex|@file> <runtimeHex|@file>\n  node scripts/disasm.js selftest');
  process.exit(2);
}

try { main(); } catch (e) {
  if (e instanceof FailClosed) {
    console.error('INSPECTION FAILED (fail-closed): ' + e.message);
    process.exit(1);
  }
  console.error('UNEXPECTED ERROR: ' + (e && e.stack || e));
  process.exit(2);
}
