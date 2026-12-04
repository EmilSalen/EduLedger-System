/* EduLedger — events service (Stage 3A: sync transaction bodies).

   The ONLY writer of the events table. Summaries are aggregates — never
   personal text (no child names, no beneficiary references).

   recordWithTxn writes the event row and — for catalogue-anchored event
   types — the event_snapshots row (payload + SHA-256) in the SAME caller
   transaction. SQLite/better-sqlite3 is synchronous, so the function is
   synchronous too: it must be callable from a sync withTransaction
   callback with no fire-and-forget promise work. record() wraps it in its
   own transaction for standalone callers (also sync body). Entity types
   are cross-checked against the event catalogue. */

const { query, withTransaction } = require('../database');
const { buildEventPayload, hashPayload } = require('./hashing');
const catalogue = require('./event-catalogue');

/* Core writer. `txn` is the transaction-scoped query function handed out by
   withTransaction. Builds the payload from the allowlist, hashes it,
   inserts the event row, then inserts the snapshot row for anchored
   events. `at` is the event row's created_at, read back inside this
   transaction. SYNCHRONOUS — safe inside a withTransaction sync body. */
function recordWithTxn(txn, { eventType, entityId, summary, actorUserId = null, facts = null }) {
  const entry = catalogue.get(eventType);
  if (entry.entity === 'donor') {
    /* feed-only: no payload, no snapshot */
    const rows = txn(
      `INSERT INTO events (event_type, entity_type, entity_id, summary, actor_user_id, status)
       VALUES (?, ?, ?, ?, ?, 'Local')`,
      [eventType, entry.entity, entityId === undefined ? null : String(entityId), summary, actorUserId]
    );
    return { eventId: rows.insertId, payloadHash: null };
  }
  if (!facts) throw new Error(`${eventType}: anchored events require facts`);

  /* The envelope's "at" must be the event row's created_at, which the
     database assigns. So: insert the event row, read created_at back
     in-transaction, build the payload with the true timestamp, then insert
     the snapshot — all inside the caller's transaction. */
  const ins = txn(
    `INSERT INTO events (event_type, entity_type, entity_id, summary, actor_user_id, status)
     VALUES (?, ?, ?, ?, ?, 'Local')`,
    [eventType, entry.entity, entityId === undefined ? null : String(entityId), summary, actorUserId]
  );
  const eventId = ins.insertId;
  const meta = txn(
    'SELECT event_id, created_at, entity_type, entity_id, summary, actor_user_id, status FROM events WHERE event_id = ?',
    [String(eventId)]
  );
  const row = meta[0];
  if (!row) throw new Error(`${eventType}: event row ${eventId} vanished inside transaction`);
  const payload = buildEventPayload({
    event: { eventType, allowlist: entry.allowlist, requiredFields: entry.requiredFields },
    entity: entry.entity,
    recordId: row.entity_id,
    at: row.created_at,
    facts,
  });
  const payloadHash = hashPayload(payload);
  txn(
    `INSERT INTO event_snapshots (event_id, payload, payload_hash) VALUES (?, ?, ?)`,
    [String(eventId), payload, payloadHash]
  );
  return { eventId, payloadHash, payload };
}

/* Standalone wrapper — own transaction around recordWithTxn. */
function record({ eventType, entityType, entityId, summary, actorUserId = null, facts = null }) {
  const entry = catalogue.get(eventType);
  if (entityType !== entry.entity) {
    throw new Error(`event "${eventType}" must target entity "${entry.entity}", got "${entityType}"`);
  }
  return withTransaction((txn) => recordWithTxn(txn, { eventType, entityId, summary, actorUserId, facts }));
}

async function list(limit = 30) {
  return query(
    `SELECT e.event_id, e.event_type, e.entity_type, e.entity_id, e.summary,
            e.status, e.created_at, u.full_name AS actor
     FROM events e
     LEFT JOIN users u ON u.user_id = e.actor_user_id
     ORDER BY e.event_id DESC
     LIMIT ?`,
    [String(limit)]
  );
}

module.exports = { record, recordWithTxn, list };
