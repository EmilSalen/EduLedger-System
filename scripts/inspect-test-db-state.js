/* EduLedger — READ-ONLY inspection of the eduledger_test sandbox state.
   Purpose: document the Stage 4 test blocker with evidence, without
   modifying anything. No SET, no DDL, no grants — SELECT-only.
   Run: node scripts/inspect-test-db-state.js */

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

(async () => {
  const dataDir = process.env.APPDATA || path.join(process.env.USERPROFILE || '.', 'AppData', 'Roaming');
  const cfg = JSON.parse(fs.readFileSync(
    process.env.EDULEDGER_MYSQL_JSON || path.join(dataDir, 'EduLedger', 'mysql.json'), 'utf8'));

  const conn = await mysql.createConnection({
    host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, charset: 'utf8mb4',
  });

  const q = async (sql, params) => (await conn.query(sql, params))[0];
  const show = (label, rows) => console.log(label + ':', JSON.stringify(rows));

  /* 1. Which database did we land in? (should be NULL — no default DB) */
  show('1. SELECT DATABASE()', await q('SELECT DATABASE() AS db'));

  /* 2. Does eduledger_test exist, and does it carry our marker? */
  const dbs = await q(`SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = 'eduledger_test'`);
  show('2a. eduledger_test exists', dbs);
  if (dbs.length) {
    const tables = await q(
      `SELECT TABLE_NAME FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = 'eduledger_test' ORDER BY TABLE_NAME`);
    console.log('2b. tables in eduledger_test:', tables.map((t) => t.TABLE_NAME).join(', ') || '(none)');

    const marker = await q(
      `SELECT marker FROM \`eduledger_test\`.\`eduledger_marker\` WHERE id = 1`).catch((e) => [{ err: e.message }]);
    show('2c. marker row', marker);

    const trig = await q(
      `SELECT TRIGGER_NAME FROM information_schema.TRIGGERS
       WHERE TRIGGER_SCHEMA = 'eduledger_test' ORDER BY TRIGGER_NAME`);
    console.log('2d. triggers in eduledger_test:', trig.map((t) => t.TRIGGER_NAME).join(', ') || '(none)');

    const donCount = await q(`SELECT COUNT(*) AS n FROM \`eduledger_test\`.\`donations\``).catch((e) => [{ err: e.message }]);
    show('2e. donations row count', donCount);
  }

  /* 3. Why trigger creation fails: the three relevant server variables */
  show('3a. log_bin', await q(`SELECT @@log_bin AS v`));
  show('3b. log_bin_trust_function_creators', await q(`SELECT @@log_bin_trust_function_creators AS v`));

  /* 4. Does the app user hold SUPER / SYSTEM_VARIABLES_ADMIN? */
  const grants = await q('SHOW GRANTS');
  console.log('4. SHOW GRANTS for current user:');
  for (const g of grants) console.log('   ' + Object.values(g)[0]);

  /* 5. The project (production) database, for comparison — triggers exist there */
  const projTrig = await q(
    `SELECT COUNT(*) AS n FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ?`, [cfg.database]);
  show(`5. trigger count in project db (${cfg.database})`, projTrig);

  await conn.end();
})().catch((e) => { console.error('FATAL:', e.message); process.exit(1); });
