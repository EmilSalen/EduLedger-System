/* ==========================================================================
   EduLedger — anchor data access (MAIN process only).
   The SQLite dataSource for the anchoring service + the read-side queries
   the Blockchain page's batch management UI needs.

   Separated from scripts/anchor-batch.js so the app's IPC handlers can use
   the same production code paths that CLI anchoring uses (planBatch /
   submitBatch / confirmBatch / verifyBatchLocal). This module is data ONLY:
   no chain contact, no key material, no dialogs.

   Transaction bodies are SYNCHRONOUS (better-sqlite3): no await, no
   promise work inside withTransaction.

   Event selection carries AND e.batch_id IS NULL — once an event joins a
   batch (Batch 1 or 2), planning again can never re-select it (which would
   collide with anchor_batches.uq_batches_root on the old root and abort).
   ========================================================================== */

const { query, withTransaction } = require('../database');
const anchoring = require('./anchoring');

/* ------------------------------------------------------------------ */
/* Batch reads (UI list + detail)                                      */
/* ------------------------------------------------------------------ */

function listBatches(limit = 50) {
  return query(
    `SELECT batch_id, root_hash, leaf_count, first_event_id, last_event_id,
            anchor_tx_hash, block_number, block_time, network,
            contract_address, status, submit_attempts, last_attempt_at,
            created_at
     FROM anchor_batches
     ORDER BY batch_id DESC
     LIMIT ?`,
    [String(limit)]
  );
}

function getBatch(batchId) {
  return query(
    `SELECT batch_id, root_hash, leaf_count, first_event_id, last_event_id,
            anchor_tx_hash, block_number, block_time, network,
            contract_address, status, submit_attempts, last_attempt_at,
            created_at
     FROM anchor_batches
     WHERE batch_id = ?`,
    [String(batchId)]
  ).then((rows) => rows[0] || null);
}

function batchMembers(batchId) {
  return query(
    `SELECT e.event_id, e.event_type, e.entity_type, e.entity_id, e.summary,
            e.status, e.payload_hash, e.previous_hash, e.anchor_tx_hash,
            e.created_at
     FROM events e
     WHERE e.batch_id = ?
     ORDER BY e.event_id ASC`,
    [String(batchId)]
  );
}

/* How many snapshot-backed Local events are currently selectable for a NEW
   batch (the planner's own filter, mirrored for the UI's Create button
   state — so the button can honestly disable when nothing is eligible). */
function eligibleEventCount() {
  return query(
    `SELECT COUNT(*) AS n
     FROM events e
     JOIN event_snapshots s ON s.event_id = e.event_id
     WHERE e.status = 'Local' AND e.batch_id IS NULL`
  ).then((rows) => Number(rows[0].n));
}

/* ------------------------------------------------------------------ */
/* Production dataSource for anchoring.(planBatch|submitBatch|...)      */
/* Mirrors mySqlDataSource in scripts/anchor-batch.js (SQLite), with the */
/* batch_id IS NULL guard on selection.                                 */
/* ------------------------------------------------------------------ */

function mySqlDataSource() {
  return {
    async selectAnchorableEvents() {
      return query(
        `SELECT e.event_id, e.event_type, e.entity_type, e.entity_id, e.status,
                s.payload, s.payload_hash, s.created_at AS snapshot_created_at
         FROM events e
         JOIN event_snapshots s ON s.event_id = e.event_id
         WHERE e.status = 'Local' AND e.batch_id IS NULL
         ORDER BY e.event_id ASC`);
    },
    async insertBatch(row, members) {
      return withTransaction((txn) => {
        const ins = txn(
          `INSERT INTO anchor_batches
             (root_hash, leaf_count, first_event_id, last_event_id,
              network, contract_address, status)
          VALUES (?, ?, ?, ?, ?, ?, 'Pending')`,
          [String(row.root_hash), String(row.leaf_count),
           String(row.first_event_id), String(row.last_event_id),
           String(row.network), row.contract_address]);
        const batchId = ins.insertId;
        for (const m of members) {
          txn(
            `UPDATE events SET batch_id = ? WHERE event_id = ? AND batch_id IS NULL`,
            [String(batchId), String(m.event_id)]);
        }
        return { batchId };
      });
    },
    async setBatchTxHash(batchId, txHash) {
      await query(
        `UPDATE anchor_batches SET anchor_tx_hash = ? WHERE batch_id = ? AND anchor_tx_hash IS NULL`,
        [String(txHash), String(batchId)]);
    },
    async updateBatchStatus(batchId, status, txHash) {
      if (status === 'Failed') {
        await query(
          `UPDATE anchor_batches SET status = 'Failed',
             submit_attempts = submit_attempts + 1,
             last_attempt_at = CURRENT_TIMESTAMP
           WHERE batch_id = ?`,
          [String(batchId)]);
      } else if (status === 'Submitted') {
        await query(
          `UPDATE anchor_batches SET status = 'Submitted',
             submit_attempts = submit_attempts + 1,
             last_attempt_at = CURRENT_TIMESTAMP
           WHERE batch_id = ? AND anchor_tx_hash = ?`,
          [String(batchId), String(txHash)]);
      } else {
        throw new anchoring.AnchoringError('STATUS_UNEXPECTED', `updateBatchStatus(${status}) is not a supported state`);
      }
    },
    async confirmBatchRow(batchId, { txHash, blockNumber, blockTime }) {
      await query(
        `UPDATE anchor_batches
         SET status = 'Confirmed', anchor_tx_hash = ?,
             block_number = ?, block_time = ?
         WHERE batch_id = ?`,
        [String(txHash), String(blockNumber), String(blockTime), String(batchId)]);
    },
    async getBatchMembers(batchId) {
      /* Plan-derived hashes: events.payload_hash is still NULL at confirm
         time (anchorBatchEvents writes it) — validated snapshot hashes and
         id-order lineage stand in here, exactly as the CLI does. */
      const rows = await query(
        `SELECT e.event_id, s.payload_hash
         FROM events e
         JOIN event_snapshots s ON s.event_id = e.event_id
         WHERE e.batch_id = ?
         ORDER BY e.event_id ASC`,
        [String(batchId)]);
      return rows.map((r, i) => ({
        event_id: r.event_id,
        payload_hash: String(r.payload_hash),
        previous_hash: i === 0 ? anchoring.GENESIS_PREVIOUS_HASH : String(rows[i - 1].payload_hash),
      }));
    },
    async anchorBatchEvents(batchId, { txHash, members }) {
      await withTransaction((txn) => {
        for (const m of members) {
          txn(
            `UPDATE events
             SET status = 'Anchored',
                 payload_hash = ?, previous_hash = ?, anchor_tx_hash = ?
             WHERE event_id = ? AND batch_id = ? AND status = 'Local'`,
            [String(m.payload_hash), String(m.previous_hash), String(txHash),
             String(m.event_id), String(batchId)]);
          txn(
            `UPDATE events SET status = 'Verified'
             WHERE event_id = ? AND status = 'Anchored'
               AND payload_hash IS NOT NULL AND previous_hash IS NOT NULL
               AND anchor_tx_hash IS NOT NULL`,
            [String(m.event_id)]);
        }
      });
    },
    async getBatch(batchId) {
      const rows = await query(
        `SELECT batch_id, root_hash, leaf_count, status, network, contract_address
         FROM anchor_batches WHERE batch_id = ?`,
        [String(batchId)]);
      return rows[0] || null;
    },
    async getBatchMemberSnapshots(batchId) {
      return query(
        `SELECT e.event_id, s.payload, s.payload_hash
         FROM events e
         JOIN event_snapshots s ON s.event_id = e.event_id
         WHERE e.batch_id = ?
         ORDER BY e.event_id ASC`,
        [String(batchId)]);
    },
    async getEvent(eventId) {
      const rows = await query(
        `SELECT event_id, batch_id, status FROM events WHERE event_id = ?`,
        [String(eventId)]);
      return rows[0] || null;
    },
    async getEventSnapshot(eventId) {
      const rows = await query(
        `SELECT event_id, payload, payload_hash FROM event_snapshots WHERE event_id = ?`,
        [String(eventId)]);
      return rows[0] || null;
    },
  };
}

module.exports = {
  listBatches,
  getBatch,
  batchMembers,
  eligibleEventCount,
  mySqlDataSource,
};
