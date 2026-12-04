/* EduLedger — Stage 1 (blockchain prep) schema migration.
   Run: node scripts/migrate-stage1.js

   ADDITIVE + IDEMPOTENT + NON-DESTRUCTIVE:
     * creates event_snapshots and anchor_batches if missing
     * adds events.batch_id (+ index + FK) if missing
     * replaces the two events triggers with the hardened versions
     * adds the new triggers for snapshots and batches
   No DELETE, no TRUNCATE, no UPDATE of any existing row. */

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

function loadCreds() {
  const dataDir = process.env.APPDATA || path.join(require('os').homedir(), 'AppData', 'Roaming');
  const file = process.env.EDULEDGER_MYSQL_JSON || path.join(dataDir, 'EduLedger', 'mysql.json');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

async function main() {
  const creds = loadCreds();
  const conn = await mysql.createConnection({
    host: creds.host, port: creds.port, database: creds.database,
    user: creds.user, password: creds.password, charset: 'utf8mb4',
    multipleStatements: true,
  });

  const tables = (await conn.query(
    `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?`, [creds.database]))[0]
    .map((r) => r.TABLE_NAME || r.table_name);
  const eventsCols = (await conn.query(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'events'`, [creds.database]))[0]
    .map((r) => r.COLUMN_NAME || r.column_name);

  const steps = [];

  if (!tables.includes('anchor_batches')) {
    steps.push(`CREATE TABLE anchor_batches (
      batch_id       BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      root_hash      CHAR(64)     NOT NULL,
      leaf_count     INT UNSIGNED NOT NULL,
      first_event_id BIGINT UNSIGNED NOT NULL,
      last_event_id  BIGINT UNSIGNED NOT NULL,
      anchor_tx_hash CHAR(66)     NULL,
      block_number   BIGINT UNSIGNED NULL,
      block_time     DATETIME     NULL,
      network        VARCHAR(40)  NOT NULL,
      contract_address CHAR(42)   NULL,
      status         ENUM('Pending','Submitted','Confirmed','Failed') NOT NULL DEFAULT 'Pending',
      submit_attempts INT UNSIGNED NOT NULL DEFAULT 0,
      last_attempt_at DATETIME    NULL,
      created_at     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP
                                  ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (batch_id),
      UNIQUE KEY uq_batches_root (root_hash),
      KEY ix_batches_status (status),
      CONSTRAINT chk_batches_leafs CHECK (leaf_count > 0),
      CONSTRAINT chk_batches_range CHECK (last_event_id >= first_event_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  } else steps.push('-- skip: anchor_batches exists');

  if (!eventsCols.includes('batch_id')) {
    steps.push(`ALTER TABLE events
      ADD COLUMN batch_id BIGINT UNSIGNED NULL AFTER status,
      ADD KEY ix_events_batch (batch_id),
      ADD CONSTRAINT fk_events_batch FOREIGN KEY (batch_id)
        REFERENCES anchor_batches (batch_id) ON DELETE RESTRICT`);
  } else steps.push('-- skip: events.batch_id exists');

  if (!tables.includes('event_snapshots')) {
    steps.push(`CREATE TABLE event_snapshots (
      event_id     BIGINT UNSIGNED NOT NULL,
      payload      MEDIUMTEXT      NOT NULL,
      payload_hash CHAR(64)        NOT NULL,
      created_at   DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (event_id),
      CONSTRAINT fk_snap_event FOREIGN KEY (event_id)
        REFERENCES events (event_id) ON DELETE RESTRICT,
      CONSTRAINT chk_snap_hash CHECK (payload_hash REGEXP '^[0-9a-f]{64}$')
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  } else steps.push('-- skip: event_snapshots exists');

  // trigger replacement — always reapplied; touches no data
  steps.push(`DROP TRIGGER IF EXISTS trg_events_no_delete`);
  steps.push(`DROP TRIGGER IF EXISTS trg_events_before_update`);
  steps.push(`DROP TRIGGER IF EXISTS trg_events_before_insert`);
  steps.push(`DROP TRIGGER IF EXISTS trg_snapshots_no_update`);
  steps.push(`DROP TRIGGER IF EXISTS trg_snapshots_no_delete`);
  steps.push(`DROP TRIGGER IF EXISTS trg_batches_before_update`);
  steps.push(`DROP TRIGGER IF EXISTS trg_batches_before_insert`);
  steps.push(`DROP TRIGGER IF EXISTS trg_batches_no_delete_when_confirmed`);

  const trig = fs.readFileSync(path.join(__dirname, '..', 'database', 'schema.sql'), 'utf8');
  // pull the whole DELIMITER $$ ... DELIMITER ; block from schema.sql
  const blockStart = trig.indexOf('DELIMITER $$');
  const blockEnd = trig.indexOf('DELIMITER ;', blockStart);
  if (blockStart < 0 || blockEnd < 0) throw new Error('Could not locate trigger block in schema.sql');
  let trigSql = trig.slice(blockStart, blockEnd + 'DELIMITER ;'.length);

  for (const s of steps) {
    if (s.startsWith('--')) { console.log(s); continue; }
    try {
      await conn.query(s);
      console.log('OK :', s.split('\n')[0].slice(0, 72));
    } catch (err) {
      console.error('FAIL:', s.split('\n')[0].slice(0, 72));
      console.error('     ', err.message);
      process.exitCode = 1;
    }
  }

  // triggers: DELIMITER is a client directive — split off statements manually
  const statements = trigSql.replace(/^DELIMITER \$\$\s*/m, '').replace(/DELIMITER ;\s*$/m, '')
    .split(/\$\$\s*/).map((s) => s.trim()).filter(Boolean);
  console.log(`\nApplying ${statements.length} trigger statements from schema.sql...`);
  let trigFails = 0;
  for (const s of statements) {
    const name = (s.match(/CREATE TRIGGER (\S+)/) || [])[1];
    if (!name) continue; // only trigger statements are in this block
    try {
      await conn.query(`DROP TRIGGER IF EXISTS ${name}`);
      await conn.query(s);
      console.log('OK :', name);
    } catch (err) {
      trigFails += 1;
      console.error('FAIL:', name);
      console.error('     ', err.message);
    }
  }
  if (trigFails) process.exitCode = 1;

  const [trigList] = await conn.query(
    `SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? ORDER BY TRIGGER_NAME`, [creds.database]);
  console.log('\nTriggers now installed:');
  for (const t of trigList) console.log('  -', t.TRIGGER_NAME || t.trigger_name);

  await conn.end();
}

main().catch((err) => { console.error('MIGRATION ERROR:', err.message); process.exit(1); });
