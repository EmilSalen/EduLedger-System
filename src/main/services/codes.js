/* EduLedger — display-code helpers (DNR-0001, DON-2026-0042, …). */

function pad(n) { return String(n).padStart(4, '0'); }

function nextCode(prefix, year, id) {
  if (year) return `${prefix}-${year}-${pad(id)}`;
  return `${prefix}-${pad(id)}`;
}

module.exports = { nextCode, pad };
