/* EduLedger — inventory service (Stage 3B: SQLite sync transactions).

   Transaction bodies are SYNCHRONOUS (better-sqlite3): no await, no
   promise work inside withTransaction. FOR UPDATE is gone — BEGIN
   IMMEDIATE already holds the single-connection write lock for the whole
   body, so the read-validate-write sequence in adjust() cannot interleave
   with any other statement. */

const { query, withTransaction } = require('../database');
const { nextCode } = require('./codes');
const { recordWithTxn } = require('./events');
const catalogue = require('./event-catalogue');

async function list({ search = '', limit = 200 } = {}) {
  const q = `%${search.trim()}%`;
  return query(
    `SELECT i.inventory_id, i.sku, i.item_name, i.quantity_on_hand, i.unit,
            i.item_condition, i.low_stock_threshold, i.updated_at,
            c.name AS category_name, di.donation_item_id,
            dn.donation_code AS source_donation_code
     FROM inventory_items i
     LEFT JOIN categories c ON c.category_id = i.category_id
     LEFT JOIN donation_items di ON di.donation_item_id = i.source_donation_item_id
     LEFT JOIN donations dn ON dn.donation_id = di.donation_id
     WHERE ? = '' OR i.item_name LIKE ? OR i.sku LIKE ? OR c.name LIKE ?
     ORDER BY i.inventory_id DESC
     LIMIT ?`,
    [search, q, q, q, String(limit)]
  );
}

async function get(inventoryId) {
  const rows = await query('SELECT * FROM inventory_items WHERE inventory_id = ?', [String(inventoryId)]);
  return rows[0] || null;
}

async function movements(inventoryId, limit = 50) {
  return query(
    `SELECT m.movement_id, m.movement_type, m.quantity_delta, m.reason, m.created_at,
            d.donation_code, ds.distribution_code, u.full_name AS actor
     FROM inventory_movements m
     LEFT JOIN donations d ON d.donation_id = m.donation_id
     LEFT JOIN distributions ds ON ds.distribution_id = m.distribution_id
     LEFT JOIN users u ON u.user_id = m.user_id
     WHERE m.inventory_id = ?
     ORDER BY m.movement_id DESC
     LIMIT ?`,
    [String(inventoryId), String(limit)]
  );
}

/* Manual adjustment (never for intake/distribution — those run inside their
   own transactions). Requires a reason; the movement row is the audit trail. */
async function adjust(inventoryId, newQuantity, reason, actorUserId) {
  if (!reason || !reason.trim()) throw new Error('Adjustment requires a reason.');
  if (!Number.isInteger(newQuantity) || newQuantity < 0) {
    throw new Error('Quantity must be a non-negative integer.');
  }
  return withTransaction((txn) => {
    /* No FOR UPDATE: the BEGIN IMMEDIATE write lock spans the whole
       synchronous body, so the read-validate-write sequence cannot
       interleave with any other statement. */
    const rows = txn('SELECT sku, quantity_on_hand FROM inventory_items WHERE inventory_id = ?', [String(inventoryId)]);
    const item = rows[0];
    if (!item) throw new Error('Inventory item not found.');
    const delta = newQuantity - item.quantity_on_hand;
    if (delta === 0) throw new Error('No change to apply.');
    txn(
      `INSERT INTO inventory_movements (inventory_id, movement_type, quantity_delta, reason, user_id)
       VALUES (?, 'Adjustment', ?, ?, ?)`,
      [String(inventoryId), String(delta), reason.trim(), String(actorUserId)]
    );
    txn('UPDATE inventory_items SET quantity_on_hand = ? WHERE inventory_id = ?', [String(newQuantity), String(inventoryId)]);
    /* inventory.adjusted — facts from the locked SELECT; no reason (free
       text stays in inventory_movements only) */
    recordWithTxn(txn, {
      eventType: 'inventory.adjusted',
      entityId: inventoryId,
      summary: `Stock adjusted: ${item.sku} ${item.quantity_on_hand} → ${newQuantity}`,
      actorUserId,
      facts: catalogue.get('inventory.adjusted').build({
        inventory: {
          sku: item.sku,
          old_quantity: item.quantity_on_hand,
          new_quantity: newQuantity,
          quantity_delta: delta,
        },
      }),
    });
    return true;
  });
}

async function createManual({ itemName, categoryId = null, quantity, unit, itemCondition = 'New', lowStockThreshold = 20, actorUserId = null }) {
  if (!itemName || !(quantity > 0) || !unit) throw new Error('Item name, positive quantity, and unit are required.');
  return withTransaction((txn) => {
    const ins = txn(
      `INSERT INTO inventory_items (sku, item_name, category_id, quantity_on_hand, unit, item_condition, low_stock_threshold)
       VALUES ('', ?, ?, ?, ?, ?, ?)`,
      [itemName, categoryId ? String(categoryId) : null, String(quantity), unit, itemCondition, String(lowStockThreshold)]
    );
    const id = ins.insertId;
    txn('UPDATE inventory_items SET sku = ? WHERE inventory_id = ?', [nextCode('INV', null, id), String(id)]);
    txn(
      `INSERT INTO inventory_movements (inventory_id, movement_type, quantity_delta, reason, user_id)
       VALUES (?, 'Intake', ?, 'Manual opening stock', ?)`,
      [String(id), String(quantity), String(actorUserId)]
    );
    return id;
  }).then((id) => get(id));
}

module.exports = { list, get, movements, adjust, createManual };
