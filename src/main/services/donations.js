/* EduLedger — donations service (Stage 3B: SQLite sync transactions),
   including the approval → stock-intake transaction: approving a Physical
   donation creates one inventory row per donation item plus an Intake
   movement, atomically.

   Transaction bodies are SYNCHRONOUS (better-sqlite3): no await, no
   promise work inside withTransaction. FOR UPDATE is gone — BEGIN
   IMMEDIATE already holds the single-connection write lock. NOW() →
   CURRENT_TIMESTAMP. Monetary amounts are canonicalized to the 2-dp
   string form via money.js before INSERT (the schema CHECK admits only
   canonical values; >2 decimals are rejected, never rounded). */

const { query, withTransaction } = require('../database');
const { nextCode } = require('./codes');
const { recordWithTxn } = require('./events');
const catalogue = require('./event-catalogue');
const { canonicalMoney } = require('./money');

const VALID_TYPES = ['Monetary', 'Physical'];
const VALID_METHODS = ['Cash', 'Bank transfer', 'GCash', 'Other'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function assertTypeValue(type, amount, paymentMethod) {
  if (!VALID_TYPES.includes(type)) throw new Error('Donation type must be Monetary or Physical.');
  if (type === 'Monetary') {
    const n = Number(amount);
    if (!Number.isFinite(n) || !(n > 0)) throw new Error('Monetary donations require a positive amount.');
    if (n > 9999999999.99) throw new Error('Amount exceeds the maximum of 9,999,999,999.99.');
    if (!VALID_METHODS.includes(paymentMethod)) {
      throw new Error(`Payment method must be one of: ${VALID_METHODS.join(', ')}.`);
    }
  } else if (amount !== undefined && amount !== null) {
    throw new Error('Physical donations cannot carry an amount.');
  }
}

function assertValidDate(donationDate) {
  if (typeof donationDate !== 'string' || !DATE_RE.test(donationDate) || Number.isNaN(Date.parse(donationDate))) {
    throw new Error('Donation date must be a valid date (YYYY-MM-DD).');
  }
}

async function list({ search = '', type = null, status = null, limit = 100 } = {}) {
  const q = `%${search.trim()}%`;
  const cond = [];
  const params = [];
  if (type) { cond.push('d.donation_type = ?'); params.push(type); }
  if (status) { cond.push('d.status = ?'); params.push(status); }
  cond.push("(? = '' OR d.donation_code LIKE ? OR dr.name LIKE ?)");
  params.push(search, q, q);
  const where = cond.length ? `WHERE ${cond.join(' AND ')}` : '';
  params.push(String(limit));
  return query(
    `SELECT d.donation_id, d.donation_code, d.donation_type, d.amount, d.payment_method,
            d.donation_date, d.status, d.rejection_reason, d.created_at,
            d.donor_id, dr.name AS donor_name,
            (SELECT COUNT(*) FROM donation_items di WHERE di.donation_id = d.donation_id) AS item_count,
            (SELECT COALESCE(SUM(di.quantity), 0) FROM donation_items di WHERE di.donation_id = d.donation_id) AS item_units
     FROM donations d
     JOIN donors dr ON dr.donor_id = d.donor_id
     ${where}
     ORDER BY d.donation_date DESC, d.donation_id DESC
     LIMIT ?`,
    params
  );
}

async function get(donationId) {
  const rows = await query(
    `SELECT d.*, dr.name AS donor_name FROM donations d
     JOIN donors dr ON dr.donor_id = d.donor_id
     WHERE d.donation_id = ?`,
    [String(donationId)]
  );
  const donation = rows[0] || null;
  if (donation) {
    donation.items = await query(
      `SELECT di.*, c.name AS category_name
       FROM donation_items di
       LEFT JOIN categories c ON c.category_id = di.category_id
       WHERE di.donation_id = ?`,
      [String(donationId)]
    );
  }
  return donation;
}

async function create({ donorId, type, amount = null, paymentMethod = null, donationDate, items = [], actorUserId = null }) {
  assertTypeValue(type, amount, paymentMethod);
  assertValidDate(donationDate);
  if (!items || !Array.isArray(items)) items = [];
  if (type === 'Physical' && (!items.length)) {
    throw new Error('Physical donations require at least one item.');
  }
  if (type === 'Monetary' && items.length) {
    throw new Error('Monetary donations cannot carry item lines.');
  }
  for (const item of items) {
    if (!item || typeof item.description !== 'string' || !item.description.trim() || item.description.trim().length > 160) {
      throw new Error('Every item needs a description (1-160 characters).');
    }
    if (item.unit !== undefined && item.unit !== null && String(item.unit).trim().length > 20) {
      throw new Error('Item unit must be 20 characters or fewer.');
    }
    if (!Number.isInteger(Number(item.quantity)) || !(Number(item.quantity) > 0)) {
      throw new Error('Every donation item needs a whole positive quantity.');
    }
  }

  /* Canonicalize BEFORE the transaction so nothing async-adjacent happens
     around money: '~' strings stay strings, numbers (renderer path)
     become canonical 2-dp strings; >2 decimals are rejected here, never
     rounded (approved money policy). assertTypeValue has already
     validated positivity and the 9999999999.99 cap. */
  let storedAmount = null;
  if (type === 'Monetary') storedAmount = canonicalMoney(String(amount));

  return withTransaction((txn) => {
    const idNum = Number(donorId);
    if (!Number.isInteger(idNum) || idNum <= 0) throw new Error('A valid donor is required.');
    const donorRows = txn('SELECT donor_id FROM donors WHERE donor_id = ?', [String(idNum)]);
    if (!donorRows.length) throw new Error('Selected donor no longer exists — pick a donor from the list.');

    const ins = txn(
      `INSERT INTO donations (donation_code, donor_id, donation_type, amount, payment_method, donation_date, received_by, status)
       VALUES ('', ?, ?, ?, ?, ?, ?, 'Pending')`,
      [String(donorId), type, storedAmount, paymentMethod, donationDate, actorUserId]
    );
    const id = ins.insertId;
    txn('UPDATE donations SET donation_code = ? WHERE donation_id = ?', [nextCode('DON', new Date().getFullYear(), id), String(id)]);
    for (const item of items) {
      let categoryId = item.categoryId ? Number(item.categoryId) : null;
      if (categoryId !== null) {
        if (!Number.isInteger(categoryId)) throw new Error('Item category is invalid.');
        const catRows = txn('SELECT category_id FROM categories WHERE category_id = ?', [String(categoryId)]);
        if (!catRows.length) throw new Error(`Item category for "${item.description.trim()}" no longer exists — pick again from the list.`);
      }
      const unit = item.unit === undefined || item.unit === null || !String(item.unit).trim() ? 'pcs' : String(item.unit).trim();
      txn(
        `INSERT INTO donation_items (donation_id, description, category_id, quantity, unit)
         VALUES (?, ?, ?, ?, ?)`,
        [String(id), item.description.trim(), categoryId === null ? null : String(categoryId), String(Number(item.quantity)), unit]
      );
    }
    /* donation.created — counts read back in the same transaction, never
       trusted from caller arguments; facts allowlist-built per Part 2 */
    const row = txn(
      `SELECT donation_id, donation_code, donation_type, amount, payment_method, donation_date
       FROM donations WHERE donation_id = ?`, [String(id)]);
    const counts = txn(
      `SELECT COUNT(*) AS item_count, COALESCE(SUM(quantity), 0) AS item_units
       FROM donation_items WHERE donation_id = ?`, [String(id)]);
    recordWithTxn(txn, {
      eventType: 'donation.created',
      entityId: id,
      summary: `Donation ${row[0].donation_code} recorded`,
      actorUserId,
      facts: catalogue.get('donation.created').build({
        donation: row[0],
        itemCount: Number(counts[0].item_count),
        itemUnits: Number(counts[0].item_units),
      }),
    });
    return id;
  }).then((id) => get(id));
}

/* Approval of a PHYSICAL donation = stock intake, atomic. */
async function approve(donationId, actorUserId) {
  return withTransaction((txn) => {
    /* No FOR UPDATE: BEGIN IMMEDIATE holds the single write lock for the
       whole body — no other statement can interleave between this read
       and the status flip below. */
    const rows = txn('SELECT donation_id, donation_code, donation_type, status FROM donations WHERE donation_id = ?', [String(donationId)]);
    const donation = rows[0];
    if (!donation) throw new Error('Donation not found.');
    if (donation.status !== 'Pending') throw new Error(`Donation is already ${donation.status}.`);

    if (donation.donation_type === 'Physical') {
      const items = txn('SELECT donation_item_id, description, category_id, quantity, unit FROM donation_items WHERE donation_id = ?', [String(donationId)]);
      for (const item of items) {
        const invIns = txn(
          `INSERT INTO inventory_items (sku, item_name, category_id, source_donation_item_id, quantity_on_hand, unit, item_condition)
           VALUES ('', ?, ?, ?, ?, ?, 'New')`,
          [item.description, item.category_id, String(item.donation_item_id), String(item.quantity), item.unit]
        );
        txn('UPDATE inventory_items SET sku = ? WHERE inventory_id = ?', [nextCode('INV', null, invIns.insertId), String(invIns.insertId)]);
        txn(
          `INSERT INTO inventory_movements (inventory_id, movement_type, quantity_delta, donation_id, user_id)
           VALUES (?, 'Intake', ?, ?, ?)`,
          [String(invIns.insertId), String(item.quantity), String(donationId), String(actorUserId)]
        );
      }
    }

    txn(
      `UPDATE donations SET status = 'Approved', reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP
       WHERE donation_id = ? AND status = 'Pending'`,
      [String(actorUserId), String(donationId)]
    );
    const reviewRow = txn(
      'SELECT reviewed_at FROM donations WHERE donation_id = ?', [String(donationId)]);
    recordWithTxn(txn, {
      eventType: 'donation.approved',
      entityId: donationId,
      summary: `Donation ${donation.donation_code} approved`,
      actorUserId,
      facts: catalogue.get('donation.approved').build({
        donation: { donation_code: donation.donation_code },
        reviewedAt: reviewRow[0].reviewed_at,
      }),
    });
    return true;
  });
}

async function reject(donationId, reason, actorUserId) {
  if (typeof reason !== 'string' || !reason.trim()) throw new Error('Rejection requires a reason.');
  if (reason.trim().length > 255) throw new Error('Rejection reason must be 255 characters or fewer.');
  /* Stage 2: the UPDATE and the event + snapshot are now one atomic
     transaction (previously two separate non-transactional statements). */
  return withTransaction((txn) => {
    const rows = txn(
      `UPDATE donations SET status = 'Rejected', rejection_reason = ?, reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP
       WHERE donation_id = ? AND status = 'Pending'`,
      [reason.trim(), String(actorUserId), String(donationId)]
    );
    if (rows.affectedRows === 0) throw new Error('Donation not found or not pending.');
    const don = txn(
      'SELECT donation_code, reviewed_at FROM donations WHERE donation_id = ?', [String(donationId)]);
    recordWithTxn(txn, {
      eventType: 'donation.rejected',
      entityId: donationId,
      summary: `Donation ${don[0].donation_code} rejected — ${reason.trim().slice(0, 120)}`,
      actorUserId,
      facts: catalogue.get('donation.rejected').build({
        donation: { donation_code: don[0].donation_code },
        reviewedAt: don[0].reviewed_at,
      }),
    });
    return true;
  });
}

module.exports = { list, get, create, approve, reject, VALID_TYPES, VALID_METHODS };
