/* EduLedger — distributions service (Stage 3A: SQLite).

   complete() is the guarded core: one BEGIN IMMEDIATE transaction, fully
   synchronous — under a single-connection write lock the four validations
   (1) planned status, (2) at least one item, (3) at least one Active
   beneficiary, (4) sufficient stock per item — cannot interleave with any
   other statement, replacing MySQL's FOR UPDATE row locks. Any failure ->
   full rollback. Completed rows are frozen by triggers.

   Stage 3A dialect changes: GROUP_CONCAT(CONCAT(...) SEPARATOR ', ') ->
   the SQLite operator+2-arg form; NOW() -> CURRENT_TIMESTAMP (schema
   stores 'YYYY-MM-DD HH:MM:SS'); transaction callbacks are synchronous
   (the wrapper rejects async callbacks), and every helper they call
   (codes.nextCode, events.recordWithTxn, catalogue builders, hashing) is
   synchronous — no fire-and-forget promise work inside any transaction. */

const { query, withTransaction } = require('../database');
const { nextCode } = require('./codes');
const { recordWithTxn } = require('./events');
const catalogue = require('./event-catalogue');

async function list({ status = null, limit = 100 } = {}) {
  const cond = [];
  const params = [];
  if (status) { cond.push('d.status = ?'); params.push(status); }
  const where = cond.length ? `WHERE ${cond.join(' AND ')}` : '';
  params.push(String(limit));
  return query(
    `SELECT d.distribution_id, d.distribution_code, d.title, d.distribution_date,
            d.status, d.completed_at, d.notes,
            u.full_name AS recorded_by_name,
            (SELECT COUNT(*) FROM distribution_beneficiaries db WHERE db.distribution_id = d.distribution_id) AS beneficiaries_count,
            (SELECT COALESCE(SUM(di.quantity), 0) FROM distribution_items di WHERE di.distribution_id = d.distribution_id) AS item_units,
            (SELECT GROUP_CONCAT(i.item_name || ' ×' || di.quantity, ', ')
               FROM distribution_items di JOIN inventory_items i ON i.inventory_id = di.inventory_id
              WHERE di.distribution_id = d.distribution_id) AS items_summary
     FROM distributions d
     JOIN users u ON u.user_id = d.recorded_by
     ${where}
     ORDER BY d.distribution_date DESC, d.distribution_id DESC
     LIMIT ?`,
    params
  );
}

async function get(distributionId) {
  const rows = await query(
    `SELECT d.*, u.full_name AS recorded_by_name FROM distributions d
     JOIN users u ON u.user_id = d.recorded_by
     WHERE d.distribution_id = ?`,
    [String(distributionId)]
  );
  const dist = rows[0] || null;
  if (!dist) return null;
  dist.items = await query(
    `SELECT di.id, di.inventory_id, di.quantity, i.item_name, i.sku, i.unit
     FROM distribution_items di JOIN inventory_items i ON i.inventory_id = di.inventory_id
     WHERE di.distribution_id = ?`,
    [String(distributionId)]
  );
  dist.beneficiaries = await query(
    `SELECT db.id, db.beneficiary_id, db.received_on, b.beneficiary_code, b.child_name, b.section, b.status
     FROM distribution_beneficiaries db JOIN beneficiaries b ON b.beneficiary_id = db.beneficiary_id
     WHERE db.distribution_id = ?`,
    [String(distributionId)]
  );
  return dist;
}

async function create({ title, distributionDate, items = [], beneficiaryIds = [], notes = null, actorUserId }) {
  if (!title || !distributionDate) throw new Error('Title and date are required.');
  if (!actorUserId) throw new Error('A recording user is required.');
  const id = await withTransaction((txn) => {
    const ins = txn(
      `INSERT INTO distributions (distribution_code, title, distribution_date, recorded_by, status, notes)
       VALUES ('', ?, ?, ?, 'Planned', ?)`,
      [title, distributionDate, String(actorUserId), notes]
    );
    const id = ins.insertId;
    txn('UPDATE distributions SET distribution_code = ? WHERE distribution_id = ?', [nextCode('DIST', new Date().getFullYear(), id), String(id)]);
    for (const item of items) {
      if (!(item.quantity > 0)) throw new Error('Distribution item quantities must be positive.');
      txn(
        `INSERT INTO distribution_items (distribution_id, inventory_id, quantity) VALUES (?, ?, ?)`,
        [String(id), String(item.inventoryId), String(item.quantity)]
      );
    }
    const unique = [...new Set(beneficiaryIds)];
    for (const benId of unique) {
      txn(
        `INSERT INTO distribution_beneficiaries (distribution_id, beneficiary_id) VALUES (?, ?)`,
        [String(id), String(benId)]
      );
    }
    /* distribution.planned — counts read back inside the same transaction
       from distribution_items / distribution_beneficiaries, never trusting
       caller arguments; title and all beneficiary identity excluded */
    const row = txn(
      'SELECT distribution_id, distribution_code, distribution_date FROM distributions WHERE distribution_id = ?',
      [String(id)]
    );
    const counts = txn(
      `SELECT (SELECT COUNT(*) FROM distribution_items WHERE distribution_id = ?) AS item_count,
              (SELECT COALESCE(SUM(quantity), 0) FROM distribution_items WHERE distribution_id = ?) AS item_units,
              (SELECT COUNT(*) FROM distribution_beneficiaries WHERE distribution_id = ?) AS beneficiary_count`,
      [String(id), String(id), String(id)]
    );
    recordWithTxn(txn, {
      eventType: 'distribution.planned',
      entityId: id,
      summary: `Distribution ${row[0].distribution_code} planned`,
      actorUserId,
      facts: catalogue.get('distribution.planned').build({
        distribution: row[0],
        itemCount: Number(counts[0].item_count),
        itemUnits: Number(counts[0].item_units),
        beneficiaryCount: Number(counts[0].beneficiary_count),
      }),
    });
    return id;
  });
  return get(id);
}

/* THE atomic completion. One synchronous BEGIN IMMEDIATE transaction;
   everything validates under the write lock (single connection, no
   interleaving — the FOR UPDATE equivalent). */
async function complete(distributionId, actorUserId) {
  return withTransaction((txn) => {
    // 1. check header (write lock already held by BEGIN IMMEDIATE)
    const head = txn(
      'SELECT distribution_id, distribution_code, status FROM distributions WHERE distribution_id = ?',
      [String(distributionId)]
    );
    const dist = head[0];
    if (!dist) throw new Error('Distribution not found.');
    if (dist.status !== 'Planned') {
      throw new Error(`Distribution is ${dist.status}, not Planned — cannot be processed.`);
    }

    // 2+4. items + stock check under the same write lock
    const itemRows = txn(
      `SELECT di.id, di.inventory_id, di.quantity, i.item_name, i.quantity_on_hand
       FROM distribution_items di
       JOIN inventory_items i ON i.inventory_id = di.inventory_id
       WHERE di.distribution_id = ?`,
      [String(distributionId)]
    );
    if (itemRows.length === 0) {
      throw new Error('Distribution has no items — add stock lines before completing.');
    }
    for (const row of itemRows) {
      if (row.quantity_on_hand < row.quantity) {
        throw new Error(`Insufficient stock: ${row.item_name} has ${row.quantity_on_hand}, needs ${row.quantity}.`);
      }
    }

    // 3. beneficiaries check
    const benRows = txn(
      `SELECT db.beneficiary_id FROM distribution_beneficiaries db
       JOIN beneficiaries b ON b.beneficiary_id = db.beneficiary_id
       WHERE db.distribution_id = ? AND b.status = 'Active'`,
      [String(distributionId)]
    );
    if (benRows.length === 0) {
      throw new Error('Distribution has no Active beneficiaries assigned.');
    }

    // 5. deduct stock
    for (const row of itemRows) {
      txn(
        'UPDATE inventory_items SET quantity_on_hand = quantity_on_hand - ? WHERE inventory_id = ?',
        [String(row.quantity), String(row.inventory_id)]
      );
    }

    // 6. movement records (append-only audit trail)
    for (const row of itemRows) {
      txn(
        `INSERT INTO inventory_movements (inventory_id, movement_type, quantity_delta, distribution_id, user_id)
         VALUES (?, 'Distribution', ?, ?, ?)`,
        [String(row.inventory_id), String(-row.quantity), String(distributionId), String(actorUserId)]
      );
    }

    // 7. per-child receipt stamps (LOCAL ONLY — never hashed)
    txn(
      'UPDATE distribution_beneficiaries SET received_on = CURRENT_TIMESTAMP WHERE distribution_id = ? AND received_on IS NULL',
      [String(distributionId)]
    );

    // 8. status flip — conditional; 0 rows means a concurrent caller won
    const upd = txn(
      `UPDATE distributions SET status = 'Completed', completed_at = CURRENT_TIMESTAMP, completed_by = ?
       WHERE distribution_id = ? AND status = 'Planned'`,
      [String(actorUserId), String(distributionId)]
    );
    if (upd.affectedRows === 0) {
      throw new Error('Distribution was completed concurrently.');
    }

    // 9. event — counts only, never personal text; snapshot written in the
    //    same transaction via recordWithTxn
    const completedAtRow = txn(
      'SELECT completed_at FROM distributions WHERE distribution_id = ?', [String(distributionId)]
    );
    const units = txn(
      'SELECT COALESCE(SUM(quantity), 0) AS item_units FROM distribution_items WHERE distribution_id = ?',
      [String(distributionId)]
    );
    recordWithTxn(txn, {
      eventType: 'distribution.completed',
      entityId: distributionId,
      summary: `Distribution ${dist.distribution_code} completed · ${benRows.length} children served`,
      actorUserId,
      facts: catalogue.get('distribution.completed').build({
        distribution: { distribution_code: dist.distribution_code },
        completedAt: completedAtRow[0].completed_at,
        itemUnits: Number(units[0].item_units),
        childrenServed: benRows.length,
      }),
    });

    return { distributionId, itemsDeducted: itemRows.length, beneficiariesServed: benRows.length };
  });
}

async function cancel(distributionId, actorUserId) {
  /* Stage 2: the status UPDATE and the event + snapshot are one atomic
     transaction. Guard, error text, and return value unchanged. */
  return withTransaction((txn) => {
    const upd = txn(
      `UPDATE distributions SET status = 'Cancelled', updated_at = CURRENT_TIMESTAMP WHERE distribution_id = ? AND status = 'Planned'`,
      [String(distributionId)]
    );
    if (upd.affectedRows === 0) throw new Error('Distribution not found, already completed/cancelled.');
    const dist = txn(
      'SELECT distribution_code FROM distributions WHERE distribution_id = ?', [String(distributionId)]
    );
    recordWithTxn(txn, {
      eventType: 'distribution.cancelled',
      entityId: distributionId,
      summary: `Distribution ${dist[0].distribution_code} cancelled`,
      actorUserId,
      facts: catalogue.get('distribution.cancelled').build({
        distribution: { distribution_code: dist[0].distribution_code },
      }),
    });
    return true;
  });
}

module.exports = { list, get, create, complete, cancel };
