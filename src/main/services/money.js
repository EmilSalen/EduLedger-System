/* EduLedger — exact monetary arithmetic (SQLite migration, plan Concern 2).
   Canonical storage: two-decimal strings ("1234.50"), matching MySQL's
   DECIMAL(12,2) text form. All aggregation happens here in BigInt cents —
   never SUM() over TEXT in SQL, never floating point. */

/* At most 2 fractional digits: MySQL 8 strict mode REJECTS DECIMAL(12,2)
   inserts with more precision rather than silently rounding [condition 5],
   so admission must reject them too instead of the old slice-truncate. */
const MONEY_RE = /^-?\d+(\.\d{1,2})?$/;

/* MySQL DECIMAL(12,2): at most 10 integer digits (cap 9999999999.99).
   Per-VALUE admission bound only — aggregation happens after admission and
   is intentionally uncapped (mirrors MySQL SUM overflow-free arithmetic). */
const MAX_ABS_CENTS = 999999999999n;

/* strict validation + BigInt cents. Returns bigint. Negative allowed only
   where the caller permits it (movement deltas use integers, not money). */
function toCents(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`non-finite monetary value: ${value}`);
    value = value.toFixed(2);
  }
  if (typeof value !== 'string' || !MONEY_RE.test(value.trim())) {
    throw new Error(`invalid monetary string ${JSON.stringify(value)}`);
  }
  const s = value.trim();
  const neg = s.startsWith('-');
  const [intPart, fracPart = ''] = (neg ? s.slice(1) : s).split('.');
  if (intPart.length > 10) {
    throw new Error(`monetary value ${s} exceeds DECIMAL(12,2) maximum 9999999999.99`);
  }
  const frac2 = fracPart.padEnd(2, '0').slice(0, 2);
  const cents = BigInt(intPart) * 100n + BigInt(frac2);
  if (cents > MAX_ABS_CENTS) {
    throw new Error(`monetary value ${s} exceeds DECIMAL(12,2) maximum 9999999999.99`);
  }
  return neg ? -cents : cents;
}

/* BigInt cents -> canonical two-decimal string. */
function formatCents(cents) {
  const neg = cents < 0n;
  const abs = neg ? -cents : cents;
  const int = abs / 100n;
  const frac = abs % 100n;
  return `${neg ? '-' : ''}${int}.${frac.toString().padStart(2, '0')}`;
}

/* Exact sum of any mix of canonical strings / numbers. */
function sumMoney(values) {
  let total = 0n;
  for (const v of values) total += toCents(v);
  return formatCents(total);
}

/* Single-value canonicalization: "5" -> "5.00", "0.1" -> "0.10",
   "1234.50" unchanged. Uses hashing.normalizeMoney's grammar via toCents
   round-trip so storage stays byte-identical to historical payloads. */
function canonicalMoney(value) {
  return formatCents(toCents(value));
}

module.exports = { toCents, formatCents, sumMoney, canonicalMoney };
