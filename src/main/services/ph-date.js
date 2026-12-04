/* EduLedger — Asia/Manila business-calendar helpers (Stage 3A).

   The business calendar is Asia/Manila, never UTC [user requirement Q2].
   SQLite date('now') is banned for business cutoffs: it computes UTC, and
   during Manila's early morning (00:00-08:00 PHT) that reads the previous
   calendar day.

   manilaToday(now)   — 'YYYY-MM-DD' for the Manila calendar day containing
                        instant `now`, built explicitly from
                        Intl.DateTimeFormat().formatToParts() parts (never
                        parsing the locale-formatted string).
   minusMonths(ymd,n) — MySQL DATE_SUB(ymd, INTERVAL n MONTH) semantics:
                        the day is clamped into the target month's length
                        (Mar 31 - 1 month = Feb 28, or Feb 29 in leap
                        years), year transitions included. Pure integer
                        arithmetic — no Date-object pitfalls (the JS year
                        0-99 remap, timezone normalization).

   Both are pure and synchronous; `now` is injectable so tests can simulate
   early-morning Manila instants without touching the system clock. */

const PH_ZONE = 'Asia/Manila';
const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_LENGTHS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function isLeapYear(y) {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

function daysInMonth(y, m) {
  if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12) {
    throw new Error(`daysInMonth: invalid year/month ${y}/${m}`);
  }
  return m === 2 && isLeapYear(y) ? 29 : MONTH_LENGTHS[m - 1];
}

/* Manila calendar date ('YYYY-MM-DD') for instant `now`. Fails loudly if
   ICU is missing a part rather than silently returning a UTC date. */
function manilaToday(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: PH_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (type) => {
    const p = parts.find((x) => x.type === type);
    if (!p) throw new Error(`manilaToday: Intl.DateTimeFormat returned no "${type}" part (ICU unavailable?)`);
    return p.value;
  };
  const ymd = `${get('year')}-${get('month')}-${get('day')}`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) {
    throw new Error(`manilaToday produced a non-YYYY-MM-DD value ${JSON.stringify(ymd)}`);
  }
  return ymd;
}

/* DATE_SUB(ymd, INTERVAL n MONTH) equivalent with MySQL's day clamping.
   Negative counts subtract backwards into the future, matching MySQL's
   negative INTERVAL handling. */
function minusMonths(ymd, n) {
  const m = YMD_RE.exec(ymd);
  if (!m) throw new Error(`minusMonths: expected YYYY-MM-DD, got ${JSON.stringify(ymd)}`);
  const count = Math.trunc(Number(n));
  if (!Number.isFinite(count)) {
    throw new Error(`minusMonths: month count must be a finite number, got ${JSON.stringify(n)}`);
  }
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const total = y * 12 + (mo - 1) - count;
  const targetYear = Math.floor(total / 12);
  const targetMonth = (((total % 12) + 12) % 12) + 1;
  const day = Math.min(d, daysInMonth(targetYear, targetMonth));
  const pad2 = (x) => String(x).padStart(2, '0');
  return `${String(targetYear).padStart(4, '0')}-${pad2(targetMonth)}-${pad2(day)}`;
}

module.exports = { manilaToday, minusMonths, daysInMonth, isLeapYear, PH_ZONE };
