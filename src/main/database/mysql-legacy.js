/* EduLedger — MySQL connection layer (FROZEN ARCHIVE — Electron MAIN
   process only). Preserved untouched per implementation condition 10;
   the live database layer is the SQLite rewrite in index.js next to this
   file. Credentials came exclusively from %APPDATA%\EduLedger\mysql.json.
   The renderer never imports this module; it reached it only through
   whitelisted IPC handlers. */

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

let pool = null;

function credentialsPath() {
  const dataDir = process.env.APPDATA || path.join(process.env.USERPROFILE || '.', 'AppData', 'Roaming');
  return path.join(dataDir, 'EduLedger', 'mysql.json');
}

function loadCredentials() {
  const file = credentialsPath();
  if (!fs.existsSync(file)) {
    throw new Error(`MySQL credentials not found at ${file}. Run the setup step to create them.`);
  }
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const required = ['host', 'port', 'database', 'user', 'password'];
  for (const key of required) {
    if (raw[key] === undefined) throw new Error(`mysql.json missing "${key}"`);
  }
  return raw;
}

function getPool() {
  if (!pool) {
    const creds = loadCredentials();
    pool = mysql.createPool({
      host: creds.host,
      port: creds.port,
      database: creds.database,
      user: creds.user,
      password: creds.password,
      waitForConnections: true,
      connectionLimit: 10,
      charset: 'utf8mb4',
      timezone: 'Z',
      decimalNumbers: false,
      dateStrings: ['DATE', 'DATETIME'],
    });
  }
  return pool;
}

async function query(sql, params = []) {
  const [rows] = await getPool().execute(sql, params);
  return rows;
}

/* Runs fn inside a transaction. fn receives a txn-scoped query function
   whose connections all share the same session (needed for FOR UPDATE). */
async function withTransaction(fn) {
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    const txnQuery = async (sql, params = []) => {
      const [rows] = await conn.execute(sql, params);
      return rows;
    };
    const result = await fn(txnQuery);
    await conn.commit();
    return result;
  } catch (err) {
    try { await conn.rollback(); } catch { /* connection already broken */ }
    throw err;
  } finally {
    conn.release();
  }
}

async function ping() {
  const rows = await query('SELECT 1 AS ok');
  return rows[0].ok === 1;
}

async function close() {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

module.exports = { getPool, query, withTransaction, ping, close, credentialsPath };

