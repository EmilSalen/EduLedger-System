/* EduLedger — hashing service (Stage 2 of the blockchain stage).
   Canonical payload construction, SHA-256 hashing/verification, allowlist
   and denylist privacy gates (Part 2), targeted monetary normalization
   (Part 3), and the v2 domain-separated Merkle root (Part 4).

   MERKLE ODD-LEVEL RULE — EduLedger's own rule, distinct from Bitcoin's:
   when a level has an odd node count, the FINAL NODE IS PROMOTED UNCHANGED
   to the next level. No duplication, no re-hash, no padding. (Bitcoin's
   duplicate-last convention would produce different roots for odd-sized
   levels; EduLedger does NOT use it.)

   SECURITY BASIS (Part 4): membership proofs and root comparisons are
   secure to the extent that (a) SHA-256 holds its standard assumptions
   (preimage / second-preimage / collision resistance) and (b) every
   producing and verifying party implements exactly these rules — the
   0x00 leaf prefix, 0x01 parent prefix, event_id ordering, and the
   odd-promotion rule. No absolute unforgeability claim is made.

   PIPELINE: builders (event-catalogue) → normalizeAndCanonicalize
   (targeted normalization: designated monetary fields only) → denylist
   backstop (Layer 3) → hashPayload. */

const crypto = require('crypto');

/* ------------------------------------------------------------------ */
/* Low-level primitives                                                */
/* ------------------------------------------------------------------ */

function sha256Hex(bufOrString) {
  return crypto.createHash('sha256').update(bufOrString).digest('hex');
}

/* Timing-safe comparison of two hex digests; returns false (never throws)
   for mismatched lengths or non-string inputs. */
function timingSafeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

/* ------------------------------------------------------------------ */
/* Targeted monetary normalization (Part 3)                            */
/* ------------------------------------------------------------------ */

/* The ONLY designated monetary field in Stage 2. A future monetary field
   would be added here explicitly — there is no global number→string pass. */
const MONETARY_FIELDS = ['amount'];

/* DECIMAL(12,2) in the schema: 12 total digits, 2 after the point →
   maximum 9,999,999,999.99 (ten integer digits). */
const MAX_DECIMAL12_2_SIGNED = '9999999999.99';

/* Strict plain-decimal grammar after trimming. Rejects empty strings,
   signs, commas, exponents, NaN text, and anything non-numeric. */
const DECIMAL_STRING_RE = /^\d+(\.\d+)?$/;

/* Compare two validated plain-decimal literals as decimals (string math,
   never floating point). Returns -1 | 0 | 1. */
function compareDecimalLiterals(x, y) {
  const [xi = '', xf = ''] = x.split('.');
  const [yi = '', yf = ''] = y.split('.');
  const xiTrim = xi.replace(/^0+(?=\d)/, '');
  const yiTrim = yi.replace(/^0+(?=\d)/, '');
  if (xiTrim.length !== yiTrim.length) return xiTrim.length < yiTrim.length ? -1 : 1;
  const c = xiTrim < yiTrim ? -1 : xiTrim > yiTrim ? 1 : 0;
  if (c !== 0) return c;
  const maxFrac = Math.max(xf.length, yf.length);
  const xp = xf.padEnd(maxFrac, '0');
  const yp = yf.padEnd(maxFrac, '0');
  return xp < yp ? -1 : xp > yp ? 1 : 0;
}

/* validate + normalize one monetary value to its canonical 2-dp string.
   Throws on any invalid input. Validation is independent of donation-level
   checks (positive amount required at creation; here we only exclude
   negatives, >2 decimals, non-numeric forms, and DECIMAL(12,2) overflow). */
function normalizeMoney(value) {
  if (typeof value === 'string') {
    const s = value.trim();
    if (!DECIMAL_STRING_RE.test(s)) {
      throw new Error(`invalid monetary string ${JSON.stringify(value)}`);
    }
    const [intPart, fracPart = ''] = s.split('.');
    if (fracPart.length > 2) {
      throw new Error(`monetary value ${value} has more than two decimal places — rejected, never rounded`);
    }
    if (intPart.length > 10 ||
        (intPart.length === 10 && compareDecimalLiterals(s, MAX_DECIMAL12_2_SIGNED) > 0)) {
      throw new Error(`monetary value ${value} exceeds DECIMAL(12,2) maximum 9999999999.99 — rejected, never rounded`);
    }
    return `${intPart}.${fracPart.padEnd(2, '0')}`;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('monetary value must be finite (NaN/Infinity rejected)');
    if (value < 0) throw new Error('monetary value must be non-negative');
    if (value > 9999999999.99) throw new Error(`monetary value ${value} exceeds DECIMAL(12,2) maximum — rejected, never rounded`);
    return normalizeMoney(String(value));
  }
  throw new Error(`monetary value must be a string or number, got ${typeof value}`);
}

/* ------------------------------------------------------------------ */
/* Canonical JSON (Part 3)                                             */
/* ------------------------------------------------------------------ */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
/* Field suffixes/wholes normalized to the standard date forms. Values arrive
   in these forms already via dateStrings:true, so this is a validating
   pass-through in practice. */
const DATE_FIELDS = ['donation_date', 'distribution_date', 'birthdate', 'enrolled_on'];
const DATETIME_FIELDS = ['reviewed_at', 'completed_at', 'received_on'];

/* Sorting comparator: numeric-looking keys in ascending numeric order,
   everything else lexicographic — deterministic across processes. */
function keyComparator(a, b) {
  const na = /^-?\d+$/.test(a) ? Number(a) : null;
  const nb = /^-?\d+$/.test(b) ? Number(b) : null;
  if (na !== null && nb !== null) return na - nb;
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeValue(field, value) {
  if (value === null) return null;
  if (MONETARY_FIELDS.includes(field)) return normalizeMoney(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (DATE_FIELDS.includes(field)) {
      if (!DATE_RE.test(value)) throw new Error(`field ${field} must be YYYY-MM-DD, got ${JSON.stringify(value)}`);
      return value;
    }
    if (DATETIME_FIELDS.includes(field)) {
      if (!DATETIME_RE.test(value)) throw new Error(`field ${field} must be YYYY-MM-DD HH:MM:SS, got ${JSON.stringify(value)}`);
      return value;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => normalizeValue(field, v));
  if (typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort(keyComparator)) {
      out[k] = normalizeValue(k, value[k]);
    }
    return out;
  }
  throw new Error(`unsupported value type for field ${field}: ${typeof value}`);
}

/* Recursively sort keys, apply targeted normalization, emit minimal JSON
   with NO whitespace. Integers/counts are never converted to strings. */
function canonicalizeObject(obj) {
  const out = {};
  for (const k of Object.keys(obj).sort(keyComparator)) {
    out[k] = normalizeValue(k, obj[k]);
  }
  return JSON.stringify(out);
}

/* ------------------------------------------------------------------ */
/* Layer 3 — denylist backstop (post-canonicalization)                 */
/* ------------------------------------------------------------------ */

/* Property NAMES banned from any payload at any nesting depth. Values are
   never scanned — only parsed JSON keys, so a legitimate value that merely
   contains one of these words never false-positives. */
const DENYLIST = [
  'child_name', 'guardian_name', 'section', 'email', 'phone',
  'contact_person', 'address',
  'birthdate', 'birth_date', 'date_of_birth',
  'name',
];

function assertNoDenylistedKeys(obj, path = '$') {
  if (obj === null || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) assertNoDenylistedKeys(obj[i], `${path}[${i}]`);
    return;
  }
  for (const key of Object.keys(obj)) {
    if (DENYLIST.includes(key)) {
      throw new Error(`denylisted property name "${key}" at ${path}.${key} — payload rejected`);
    }
    assertNoDenylistedKeys(obj[key], `${path}.${key}`);
  }
}

/* ------------------------------------------------------------------ */
/* Layers 1+2 — allowlist runner                                       */
/* ------------------------------------------------------------------ */

/* Layer 1: build a facts object field-by-field from an explicit permitted
   list. Only allowlisted columns are ever read out of the source row; any
   other present field is ignored (never copied, never logged). */
function buildFacts(allowlist, sourceRow) {
  const facts = {};
  for (const field of allowlist) {
    if (field in sourceRow) facts[field] = sourceRow[field];
  }
  return facts;
}

/* Layer 2: final-facts validation. Any key not on the event's allowlist
   throws — catches programmer error (a builder adding a stray column). */
function validateFactsAgainstAllowlist(allowlist, facts) {
  for (const key of Object.keys(facts)) {
    if (!allowlist.includes(key)) {
      throw new Error(`facts key "${key}" is not on the allowlist for this event — build rejected`);
    }
  }
  return facts;
}

/* ------------------------------------------------------------------ */
/* Payload construction + hashing                                      */
/* ------------------------------------------------------------------ */

const PAYLOAD_VERSION = 1;

/* Build the canonical payload string for one catalogue event.
   `event` is a catalogue entry ({ eventType, anchored, requiredFields, … }),
   `entity` one of the schema's entity types, `recordId` the business row id,
   `at` the event row's created_at read back in-transaction,
   `facts` the Layer-1-built object. Throws on any privacy or format fault. */
function buildEventPayload({ event, entity, recordId, at, facts }) {
  validateFactsAgainstAllowlist(event.allowlist, facts);
  for (const req of event.requiredFields) {
    if (facts[req] === undefined) {
      throw new Error(`${event.eventType}: required fact "${req}" missing`);
    }
  }
  if (!DATETIME_RE.test(at)) {
    throw new Error(`payload "at" must be YYYY-MM-DD HH:MM:SS, got ${JSON.stringify(at)}`);
  }
  const payload = {
    v: PAYLOAD_VERSION,
    entity,
    record_id: recordId,
    event: event.eventType,
    at,
    facts,
  };
  return canonicalizeObject(payload);
}

/* Layer 3 lives here: parse → walk → reject, then hash the exact bytes. */
function hashPayload(payloadString) {
  let parsed;
  try {
    parsed = JSON.parse(payloadString);
  } catch {
    throw new Error('payload is not valid JSON — cannot apply denylist backstop');
  }
  assertNoDenylistedKeys(parsed);
  return sha256Hex(Buffer.from(payloadString, 'utf8'));
}

/* verifyPayload: timing-safe, boolean-returning (never throws). */
function verifyPayload(payloadString, expectedHex) {
  try {
    return timingSafeHexEqual(hashPayload(payloadString), expectedHex);
  } catch {
    return false;
  }
}

/* validateCanonical: rejects re-serialized-unsorted, whitespace-added, or
   non-finite-containing payloads. Re-canonicalize and require byte equality. */
function validateCanonical(payloadString) {
  let parsed;
  try {
    parsed = JSON.parse(payloadString);
  } catch {
    throw new Error('payload is not valid JSON');
  }
  const keys = Object.keys(parsed);
  for (const k of keys) {
    if (!['v', 'entity', 'record_id', 'event', 'at', 'facts'].includes(k)) {
      throw new Error(`unknown envelope key "${k}"`);
    }
  }
  const recanonical = canonicalizeObject(parsed);
  if (recanonical !== payloadString) {
    throw new Error('payload is not canonical (keys unsorted or non-minimal whitespace)');
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* Merkle root — v2 domain-separated (Part 4)                          */
/* ------------------------------------------------------------------ */

const LEAF_PREFIX = Buffer.from([0x00]);
const PARENT_PREFIX = Buffer.from([0x01]);

/* hexInputs: lowercase 64-hex payload hashes in event_id ascending order.
   leaf = SHA256(0x00 ‖ raw32); parent = SHA256(0x01 ‖ left ‖ right);
   odd final node promoted unchanged. Returns lowercase hex. */
function merkleRoot(hexInputs) {
  if (!Array.isArray(hexInputs) || hexInputs.length === 0) {
    throw new Error('merkleRoot requires at least one hash');
  }
  for (const h of hexInputs) {
    if (typeof h !== 'string' || !/^[0-9a-f]{64}$/.test(h)) {
      throw new Error('merkleRoot requires lowercase 64-hex inputs');
    }
  }
  let level = hexInputs.map((h) => Buffer.from(
    sha256Hex(Buffer.concat([LEAF_PREFIX, Buffer.from(h, 'hex')])), 'hex'));
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      if (i + 1 === level.length) { next.push(level[i]); continue; } /* promote unchanged */
      next.push(Buffer.from(
        sha256Hex(Buffer.concat([PARENT_PREFIX, level[i], level[i + 1]])), 'hex'));
    }
    level = next;
  }
  return level[0].toString('hex');
}

module.exports = {
  sha256Hex,
  timingSafeHexEqual,
  MONETARY_FIELDS,
  normalizeMoney,
  canonicalizeObject,
  DENYLIST,
  assertNoDenylistedKeys,
  buildFacts,
  validateFactsAgainstAllowlist,
  buildEventPayload,
  hashPayload,
  verifyPayload,
  validateCanonical,
  merkleRoot,
};
