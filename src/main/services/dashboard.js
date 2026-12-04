/* EduLedger — dashboard + settings + misc aggregates (Stage 3A: SQLite).

   Monetary totals are summed at the application layer in BigInt cents
   (money.js) — never SUM(amount) in SQL, never REAL. The monthly cutoff
   uses the Asia/Manila business calendar (ph-date.js) computed in the
   application and bound as a parameter — SQLite never computes "now".
   ON DUPLICATE KEY UPDATE → ON CONFLICT DO UPDATE, with explicit
   updated_at (schema rule: no ON UPDATE CURRENT_TIMESTAMP). Non-monetary
   SUMs (INTEGER quantities/counts) stay in SQL — exact by type. */

const { query } = require('../database');
const { manilaToday, minusMonths } = require('./ph-date');
const { sumMoney, toCents, formatCents } = require('./money');

async function stats() {
  const [donations, donors, inventory, pending] = await Promise.all([
    query(
      `SELECT amount FROM donations
       WHERE status = 'Approved' AND donation_type = 'Monetary'`
    ),
    query(`SELECT COUNT(*) AS n FROM donors WHERE status = 'Active'`),
    query(`SELECT COALESCE(SUM(quantity_on_hand), 0) AS units, COUNT(*) AS items FROM inventory_items`),
    query(`SELECT COUNT(*) AS n FROM donations WHERE status = 'Pending'`),
  ]);
  return {
    totalDonations: sumMoney(donations.map((r) => r.amount)),
    activeDonors: donors[0].n,
    inventoryUnits: inventory[0].units,
    inventoryItems: inventory[0].items,
    pendingDonations: pending[0].n,
  };
}

async function donationMix() {
  return query(
    `SELECT c.name AS label, COALESCE(SUM(di.quantity), 0) AS value
     FROM donation_items di
     JOIN categories c ON c.category_id = di.category_id
     JOIN donations d ON d.donation_id = di.donation_id AND d.status = 'Approved'
     GROUP BY c.category_id ORDER BY value DESC`
  );
}

/* MySQL equivalent: GROUP BY DATE_FORMAT(donation_date,'%Y-%m') with
   donation_date >= DATE_SUB(CURDATE(), INTERVAL ? MONTH). Cutoff is the
   Manila calendar date minus N months (day clamped like MySQL), inclusivity
   preserved via >=. Only months containing rows are returned, ascending. */
async function monthlyDonations(months = 6) {
  const cutoff = minusMonths(manilaToday(), months);
  const rows = await query(
    `SELECT substr(donation_date, 1, 7) AS ym, amount
     FROM donations
     WHERE status = 'Approved' AND donation_type = 'Monetary'
       AND donation_date >= ?
     ORDER BY donation_date`,
    [cutoff]
  );
  const sums = new Map();
  for (const r of rows) {
    sums.set(r.ym, (sums.get(r.ym) ?? 0n) + toCents(r.amount));
  }
  return Array.from(sums, ([ym, cents]) => ({ ym, amount: formatCents(cents) }));
}

async function donationCounts() {
  const rows = await query(
    `SELECT status, COUNT(*) AS n FROM donations GROUP BY status`
  );
  const out = { Pending: 0, Approved: 0, Rejected: 0 };
  for (const row of rows) out[row.status] = row.n;
  return out;
}

async function inventoryHealth() {
  const rows = await query(
    `SELECT
       SUM(CASE WHEN quantity_on_hand = 0 THEN 1 ELSE 0 END) AS out_of_stock,
       SUM(CASE WHEN quantity_on_hand > 0 AND quantity_on_hand <= low_stock_threshold THEN 1 ELSE 0 END) AS low_stock,
       COUNT(*) AS total
     FROM inventory_items`
  );
  return rows[0];
}

async function beneficiaryStats() {
  const rows = await query(
    `SELECT COUNT(*) AS enrolled,
            SUM(CASE WHEN status = 'Active' THEN 1 ELSE 0 END) AS active,
            COUNT(DISTINCT section) AS sections
     FROM beneficiaries`
  );
  return rows[0];
}

async function distributionStats() {
  const rows = await query(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN status = 'Completed' THEN 1 ELSE 0 END) AS completed,
            SUM(CASE WHEN status = 'Planned' THEN 1 ELSE 0 END) AS planned
     FROM distributions`
  );
  const served = await query(
    `SELECT COUNT(DISTINCT db.beneficiary_id) AS children
     FROM distribution_beneficiaries db
     JOIN distributions d ON d.distribution_id = db.distribution_id
     WHERE d.status = 'Completed'`
  );
  return { ...rows[0], childrenServed: served[0].children };
}

/* ---- account (single actor, user_id 1) ---- */

/* The displayed identity lives in users row 1 — the same row the write
   paths stamp via DEV_ACTOR. Only the display name is editable; username,
   role, and the unusable password credential stay fixed. */
const SINGLE_ACTOR_ID = 1;

async function getAccount() {
  const rows = await query(
    `SELECT user_id, username, full_name, role, is_active
     FROM users WHERE user_id = ?`,
    [SINGLE_ACTOR_ID]
  );
  const row = rows[0];
  if (!row) throw new Error('Account row is missing (users.user_id=1).');
  return row;
}

async function saveAccount({ fullName }) {
  const current = await getAccount();
  const name = String(fullName ?? '').trim();
  if (!name) throw new Error('Display name is required.');
  if (name === current.full_name) return current;
  await query(
    `UPDATE users SET full_name = ? WHERE user_id = ?`,
    [name, SINGLE_ACTOR_ID]
  );
  return getAccount();
}

/* ---- organization + preferences (settings page) ---- */

async function getOrganization() {
  const rows = await query('SELECT * FROM organization WHERE id = 1');
  return rows[0] || null;
}

async function saveOrganization({ name, address = null, contactNumber = null }) {
  if (!name) throw new Error('Organization name is required.');
  await query(
    `INSERT INTO organization (id, name, address, contact_number)
     VALUES (1, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       address = excluded.address,
       contact_number = excluded.contact_number,
       updated_at = datetime('now')`,
    [name, address, contactNumber]
  );
  return getOrganization();
}

async function getPreferences(keys = []) {
  if (!keys.length) return query('SELECT pref_key, pref_value FROM app_preferences');
  const placeholders = keys.map(() => '?').join(',');
  return query(`SELECT pref_key, pref_value FROM app_preferences WHERE pref_key IN (${placeholders})`, keys);
}

async function savePreferences(pairs = {}) {
  for (const [key, value] of Object.entries(pairs)) {
    await query(
      `INSERT INTO app_preferences (pref_key, pref_value) VALUES (?, ?)
       ON CONFLICT(pref_key) DO UPDATE SET
         pref_value = excluded.pref_value,
         updated_at = datetime('now')`,
      [key, String(value)]
    );
  }
  return true;
}

module.exports = {
  stats, donationMix, monthlyDonations, donationCounts, inventoryHealth,
  beneficiaryStats, distributionStats,
  getOrganization, saveOrganization, getPreferences, savePreferences,
  getAccount, saveAccount,
};
