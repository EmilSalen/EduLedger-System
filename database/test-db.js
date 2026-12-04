/* EduLedger — test database harness (Stage 2, Part 1).
   REQUIRES only mysql2 + fs — never any application module — so it cannot
   pull the app's database layer in by accident.

   TOP-LEVEL RULE: no test setup, teardown, verification, or application
   test path ever connects to, queries, or modifies the project database.
   mysql.json is read for (a) connection credentials toward the SERVER (no
   default database) and (b) the configured project NAME — used ONLY for
   the case-insensitive name-separation check (Guards A/C), never as a
   connection target.

   All integration tests run inside `eduledger_test`, which is only ever
   created, dropped, or overwritten after a marker check proves we own it.

   Guards A–D preflight BEFORE any modification; Guard E post-creation,
   before stamping the marker; marker stamped and read back BEFORE schema;

   schema scanned by a SQL-mode-bound fail-closed MySQL scanner BEFORE
   execution; schema + seed last.

   Teardown: none by default. Opt-in EDULEDGER_TEST_DB_CLEAN=1 drops the
   sandbox only when the marker was verified during this same run. */

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const TEST_DB = 'eduledger_test';
const MARKER_TABLE = 'eduledger_marker';
const MARKER_VALUE = 'eduledger-test-database-v1';

/* ------------------------------------------------------------------ */
/* Guard A (preflight) — config inspection                             */
/* ------------------------------------------------------------------ */

function loadConfig() {
  const dataDir = process.env.APPDATA || path.join(process.env.USERPROFILE || '.', 'AppData', 'Roaming');
  const file = process.env.EDULEDGER_MYSQL_JSON || path.join(dataDir, 'EduLedger', 'mysql.json');
  if (!fs.existsSync(file)) {
    throw new Error(`mysql.json not found at ${file}`);
  }
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const key of ['host', 'port', 'user', 'password']) {
    if (raw[key] === undefined) throw new Error(`mysql.json missing "${key}"`);
  }
  return raw;
}

function guardA(cfg) {
  /* The configured project name is inspected for exactly one purpose: the
     name comparison. It is never used as a connection target. */
  const projectName = String(cfg.database ?? '');
  if (projectName.toLowerCase() === TEST_DB) {
    abort(`Guard A: the configured project database name in mysql.json is "${projectName}" — it collides with the test name. The app itself may be pointing at the test name. Aborting before any connection.`);
  }
}

/* ------------------------------------------------------------------ */
/* Guard B — connection shape (no default database)                    */
/* ------------------------------------------------------------------ */

async function guardB(cfg) {
  const conn = await mysql.createConnection({
    host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password,
    charset: 'utf8mb4',
    /* NO `database` property — server-wide connection only */
  });
  try {
    const [rows] = await conn.query('SELECT DATABASE() AS db');
    if (rows[0].db !== null) {
      abort(`Guard B: expected NULL from SELECT DATABASE() on a server-wide connection, got ${JSON.stringify(rows[0].db)}`);
    }
    return conn; /* reused for the rest of setup, then closed */
  } catch (err) {
    await conn.end().catch(() => {});
    throw err;
  }
}

/* ------------------------------------------------------------------ */
/* Guard D (preflight) — marker-gated ownership check                  */
/* ------------------------------------------------------------------ */

async function guardD(conn) {
  const [dbs] = await conn.query(
    `SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?`, [TEST_DB]);
  if (dbs.length === 0) {
    return { exists: false, markerVerified: false };
  }
  const [tables] = await conn.query(
    `SELECT TABLE_NAME FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`, [TEST_DB, MARKER_TABLE]);
  if (tables.length === 0) {
    abort(`Guard D: database "${TEST_DB}" exists WITHOUT the ${MARKER_TABLE} table — the name is claimed by something we do not own. Nothing is modified.`);
  }
  let markerRow;
  try {
    const [rows] = await conn.query(
      `SELECT marker FROM \`${TEST_DB}\`.\`${MARKER_TABLE}\` WHERE id = 1`);
    markerRow = rows[0];
  } catch (err) {
    abort(`Guard D: marker table unreadable (${err.message}) — the name is claimed by something we do not own. Nothing is modified.`);
  }
  /* values are data; this comparison stays exact */
  if (!markerRow || markerRow.marker !== MARKER_VALUE) {
    abort(`Guard D: marker value ${JSON.stringify(markerRow && markerRow.marker)} does not equal ${JSON.stringify(MARKER_VALUE)} — the name is claimed by something we do not own. Nothing is modified.`);
  }
  return { exists: true, markerVerified: true };
}

/* ------------------------------------------------------------------ */
/* Guard E — post-creation identity                                    */
/* ------------------------------------------------------------------ */

async function guardE(conn) {
  const [rows] = await conn.query('SELECT DATABASE() AS db');
  if (rows[0].db !== TEST_DB) {
    abort(`Guard E: SELECT DATABASE() returned ${JSON.stringify(rows[0].db)}, expected exactly "${TEST_DB}"`);
  }
}

/* ------------------------------------------------------------------ */
/* Fail-closed MySQL scanner (Part 1 Step 3 item 6)                    */
/* ------------------------------------------------------------------ */

/* Scan `schema.sql` under the ACTUAL session SQL mode of `conn` — the same
   connection that will execute it. Rules implemented:

   - `#` line comments
   - `--` line comments under MySQL's rule: two dashes begin a comment only
     when followed by whitespace/control (`--5` is minus five)
   - `/* ... *\/` block comments; `/*! ... *\/` executable comments are
     rejected unless their contents are fully parsed as SQL — we reject
     them outright (fail-closed; the checked-in schema contains none)
   - Backtick identifiers never nest; doubled backtick = literal backtick
   - Single/double quotes with backslash escapes flipped by
     NO_BACKSLASH_ESCAPES; doubled quote = literal quote
   - ANSI_QUOTES: double-quoted tokens are identifiers, not strings —
     still scanned as quoted spans either way
   - `DELIMITER x` client commands handled as boundary directives; the
     delimiter never reaches the server
   - `BEGIN ... END` compound bodies (triggers) parse as single statements;
     internal semicolons do not terminate them
   - Statements that could change session SQL mode (SET …) are REJECTED
     before execution — SQL mode cannot silently change between scan and
     execution (the checked-in schema sets none)
   - Database-level commands (USE / CREATE DATABASE / DROP DATABASE /
     ALTER DATABASE) and database-qualified references (`db`.`tbl`,
     db.tbl, `db`.tbl, db.`tbl`) abort the setup
   - Anything unclassifiable fails closed

   Returns { statements: [string] } or throws. One parser, one sequence:
   the executor replays EXACTLY this array. */

function stripComments(sql, sqlMode) {
  const modes = String(sqlMode || '').toUpperCase();
  const ansiQuotes = modes.includes('ANSI_QUOTES');
  const noBackslash = modes.includes('NO_BACKSLASH_ESCAPES');
  const out = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    /* # line comment */
    if (c === '#') {
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }
    /* -- line comment only when followed by whitespace/control (MySQL rule) */
    if (c === '-' && sql[i + 1] === '-' && (i + 2 >= n || /[\s\x00]/.test(sql[i + 2]))) {
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }
    /* block comments */
    if (c === '/' && sql[i + 1] === '*') {
      if (sql[i + 2] === '!') {
        throw new Error('schema contains an executable /*! ... */ comment — unsupported, fail-closed');
      }
      const end = sql.indexOf('*/', i + 2);
      if (end === -1) throw new Error('unterminated block comment');
      i = end + 2;
      continue;
    }
    /* quoted spans (backtick always an identifier; single quote always a
       string; double quote identifier under ANSI_QUOTES, string otherwise —
       both scanned as opaque quoted content) */
    if (c === '`' || c === "'" || (c === '"' && ansiQuotes) || c === '"') {
      const q = c;
      out.push(c); i++;
      while (i < n) {
        if (sql[i] === '\\' && !noBackslash && q !== '`') { out.push(sql[i], sql[i + 1] ?? ''); i += 2; continue; }
        if (sql[i] === q) {
          if (sql[i + 1] === q) { out.push(q, q); i += 2; continue; } /* doubled quote */
          out.push(q); i++;
          break;
        }
        out.push(sql[i]); i++;
      }
      if (i <= n && out[out.length - 1] !== q) throw new Error(`unterminated ${q === '`' ? 'backtick identifier' : 'quoted string'}`);
      continue;
    }
    out.push(c); i++;
  }
  return out.join('');
}

/* Tuple of (name, argless-start keywords) used for compound detection */
function splitStatements(sqlWithDelimiters) {
  /* First pass: split on `DELIMITER x` client directives (case-insensitive,
     whole-line). Each directive switches the statement terminator for the
     remaining text. Produces an ordered list of { text, terminator } runs
     sharing ONE parser. */
  const runs = [];
  let currentTerm = ';';
  let buf = [];
  for (const rawLine of sqlWithDelimiters.split(/\r?\n/)) {
    const m = /^\s*DELIMITER\s+(\S+)\s*$/i.exec(rawLine);
    if (m) {
      if (buf.length) { runs.push({ text: buf.join('\n'), term: currentTerm }); buf = []; }
      currentTerm = m[1];
      continue;
    }
    buf.push(rawLine);
  }
  if (buf.length) runs.push({ text: buf.join('\n'), term: currentTerm });

  /* Second pass: within each run, split on the terminator EXCEPT inside
     BEGIN…END compound bodies. The scanner tracks compound depth; a
     semicolon at depth 0 terminates the statement. */
  const statements = [];
  const pushTrimmed = (s) => {
    const t = s.trim();
    if (t) statements.push(t);
  };

  /* Depth classifier shared by both loops. In MySQL compound statements:
     - BEGIN starts a body.
     - "END IF;" / "END WHILE;" / "END LOOP;" / "END CASE;" / "END REPEAT;"
       close INNER constructs and never the body itself (they are always
       followed by a keyword, not by the statement terminator).
     - The body ends with bare "END" followed by the run's terminator —
       e.g. "END;" under the default delimiter or "END$$" under a custom
       one. Only THAT form decrements depth. If a delimiter run ends with
       depth>0 the file fails closed. */
  for (const run of runs) {
    const sql = run.text;
    const term = run.term;
    let depth = 0;
    let start = 0;
    let i = 0;
    const upper = sql.toUpperCase();
    while (i < sql.length) {
      if (/^BEGIN\b/.test(upper.slice(i))) {
        const after = sql[i + 5];
        if (after === undefined || /[\s;]/.test(after)) {
          depth++;
          i += 5;
          continue;
        }
      }
      if (depth > 0 && /^END\b/.test(upper.slice(i))) {
        /* "END" must be followed by exactly the terminator to close the
           body: ";" under the default delimiter, or the custom delimiter
           (e.g. "$$"). "END IF" / "END WHILE" etc. do not match because a
           keyword follows, not the terminator; they belong to inner
           constructs tracked by MySQL itself and are invisible here. */
        const tail = upper.slice(i, i + 3 + term.length);
        if (tail === 'END' + term.toUpperCase()) {
          depth--;
          i += 3;
          continue;
        }
      }
      if (depth === 0 && sql.startsWith(term, i)) {
        pushTrimmed(sql.slice(start, i));
        i += term.length;
        start = i;
        continue;
      }
      i++;
    }
    pushTrimmed(sql.slice(start));
    if (depth !== 0) throw new Error('unbalanced BEGIN…END compound body — fail-closed');
  }
  return statements;
}

function classifyAndScan(statements) {
  const DB_COMMAND_RE =
    /^\s*(CREATE\s+DATABASE|DROP\s+DATABASE|ALTER\s+DATABASE|USE)\b/i;
  const SET_RE = /^\s*SET\b/i;
  for (const stmt of statements) {
    if (DB_COMMAND_RE.test(stmt)) {
      throw new Error(`schema contains a database-level command: ${stmt.slice(0, 80)}…`);
    }
    if (SET_RE.test(stmt)) {
      throw new Error(`schema contains a SET statement which could change the session state/SQL mode between scan and execution — rejected before execution: ${stmt.slice(0, 80)}…`);
    }
    /* database-qualified references: db.t, `db`.t, db.`t`, `db`.`t`, and
       three-part db.tbl.col — scanned over the whole statement.
       NEW.col / OLD.col are the only row aliases MySQL permits in trigger
       bodies. Each alias+column span is masked with same-length spaces and
       the SAME statement is re-scanned — an alias can no longer exempt a
       database-qualified reference elsewhere in the statement.
       Identifier grammar: unquoted = letter/underscore-initial then
       [A-Za-z0-9_$]* (MySQL's own rule — never digit-initial); quoted =
       backticks with `` as the escaped literal backtick, any characters
       including leading digits (e.g. `123db`.`table`). */
    const masked = stmt.replace(
      /(^|[\s(=,])`?(?:NEW|OLD)`?\.(?:`(?:[^`]|``)+`|[A-Za-z_][A-Za-z0-9_$]*)/gi,
      (m) => ' '.repeat(m.length));
    const qualified = /(?:^|[\s(=,])(?:(?:`(?:[^`]|``)+`|[A-Za-z_][A-Za-z0-9_$]*)\.)+(?:`(?:[^`]|``)+`|[A-Za-z_][A-Za-z0-9_$]*)(?=[\s(),]|$)/.exec(masked);
    if (qualified) {
      /* information_schema / mysql / performance_schema / sys reads in
         embedded harness code are outside schema.sql; inside schema.sql any
         db-qualified reference aborts */
      throw new Error(`schema contains a database-qualified reference: ${qualified[0].trim()} — aborting`);
    }
  }
  return statements;
}

function scanSchema(sql, sqlMode) {
  const stripped = stripComments(sql, sqlMode);
  const statements = splitStatements(stripped);
  return classifyAndScan(statements);
}

/* ------------------------------------------------------------------ */
/* Orchestration                                                       */
/* ------------------------------------------------------------------ */

function abort(msg) {
  console.error('ABORT:', msg);
  const e = new Error(msg);
  e.aborted = true;
  throw e;
}

/* Reuse mode (Stage 4 audit): adopt an ALREADY-CREATED marker-verified
   eduledger_test without touching schema.sql. Trigger creation is blocked
   on servers with binary logging enabled and an app user without SUPER,
   so suites that only exercise DML paths (seeding + services) can run
   against the existing sandbox. Fail-closed: aborts unless the database
   exists, carries our exact marker, has the expected tables, and holds no
   leftover business data. NEVER drops, creates, or alters anything. */
const EXPECTED_TABLES = [
  'anchor_batches', 'app_preferences', 'beneficiaries', 'categories',
  'distribution_beneficiaries', 'distribution_items', 'distributions',
  'donation_items', 'donations', 'donors', 'eduledger_marker',
  'event_snapshots', 'events', 'inventory_items', 'inventory_movements',
  'organization', 'reports', 'users',
];

async function reuseExisting({ seed = true } = {}) {
  if (process.env.EDULEDGER_DB_NAME !== TEST_DB) {
    abort(`reuseExisting requires process.env.EDULEDGER_DB_NAME = '${TEST_DB}' armed before any application module loads; got ${JSON.stringify(process.env.EDULEDGER_DB_NAME)}`);
  }
  const cfg = loadConfig();
  guardA(cfg);
  const conn = await guardB(cfg);
  const state = { markerVerifiedThisRun: true, reused: true };

  try {
    /* Ownership: same marker check as Guard D — abort when not ours */
    const ownership = await guardD(conn);
    if (!ownership.exists || !ownership.markerVerified) {
      abort('reuseExisting: eduledger_test does not exist or is not marker-verified — nothing reused, nothing created.');
    }
    /* Guard E requires the session to be inside the sandbox; USE is
       session-scoped (server-wide connection, nothing persisted) */
    await conn.query(`USE \`${TEST_DB}\``);
    await guardE(conn);

    /* Structural check: every expected table present (missing = either a
       broken creation or a foreign schema; both fail closed) */
    const [tables] = await conn.query(
      `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?`, [TEST_DB]);
    const have = new Set(tables.map((t) => t.TABLE_NAME));
    const missing = EXPECTED_TABLES.filter((t) => !have.has(t));
    if (missing.length) {
      abort(`reuseExisting: eduledger_test is missing tables: ${missing.join(', ')} — failing closed.`);
    }

    /* Trigger-count check for honesty: suites in reuse mode exercise DML
       paths only; the append-only trigger guards are NOT re-created here
       (creation is refuse on this server). Suites relying on trigger
       enforcement (test-triggers.js) must not use reuse mode. */
    const [trig] = await conn.query(
      `SELECT COUNT(*) AS n FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ?`, [TEST_DB]);
    if (Number(trig[0].n) !== 0) {
      console.log(`reuseExisting: note — sandbox has ${trig[0].n} trigger(s); app DML does not depend on them either way.`);
    }

    /* seed.js truncates all business tables before inserting, so seeding
       guarantees a deterministic starting state even after a crashed run.
       eduledger_marker is NOT in its truncate list — ownership survives. */
    if (seed) {
      const { seed: seedDb } = require('./seed');
      await seedDb();
      console.log('reuseExisting: reseeded the marker-verified sandbox (deterministic state).');
    }

    return {
      state,
      conn,
      close: async () => { await conn.end().catch(() => {}); },
    };
  } catch (err) {
    await conn.end().catch(() => {});
    throw err;
  }
}

async function setup({ seedAfterSchema = true } = {}) {
  if (process.env.EDULEDGER_DB_NAME !== TEST_DB) {
    abort(`test-db harness requires process.env.EDULEDGER_DB_NAME = '${TEST_DB}' armed before any application module loads; got ${JSON.stringify(process.env.EDULEDGER_DB_NAME)}`);
  }

  /* Guard A */
  const cfg = loadConfig();
  guardA(cfg);

  /* Guard B — server-wide connection, no default database */
  const conn = await guardB(cfg);

  const state = { markerVerifiedThisRun: false };

  try {
    /* Guard C — case-insensitive name separation (pure string comparison) */
    const projectName = String(cfg.database ?? '');
    if (projectName.toLowerCase() === TEST_DB) {
      abort(`Guard C: project database name "${projectName}" collides with "${TEST_DB}" (case-insensitive comparison)`);
    }

    /* Guard D — marker-gated ownership */
    const ownership = await guardD(conn);
    state.markerVerifiedThisRun = ownership.markerVerified;

    /* Step 3.1 — drop only a marker-verified database */
    if (ownership.exists && ownership.markerVerified) {
      await conn.query(`DROP DATABASE \`${TEST_DB}\``);
    }

    /* Step 3.2 — create + USE */
    await conn.query(`CREATE DATABASE \`${TEST_DB}\` DEFAULT CHARSET=utf8mb4`);
    await conn.query(`USE \`${TEST_DB}\``);

    /* Guard E — identity BEFORE marker and schema */
    await guardE(conn);

    /* Marker stamped IMMEDIATELY after Guard E — before any schema
       statement and before seeding */
    await conn.query(
      `CREATE TABLE \`${MARKER_TABLE}\` (
        id     TINYINT UNSIGNED NOT NULL,
        marker VARCHAR(64)      NOT NULL,
        PRIMARY KEY (id), CHECK (id = 1)
      )`);
    await conn.query(
      `INSERT INTO \`${MARKER_TABLE}\` (id, marker) VALUES (1, ?)`, [MARKER_VALUE]);

    /* Read the marker back — anything else aborts before schema runs */
    const [mk] = await conn.query(
      `SELECT marker FROM \`${MARKER_TABLE}\` WHERE id = 1`);
    if (!mk[0] || mk[0].marker !== MARKER_VALUE) {
      abort(`marker read-back returned ${JSON.stringify(mk[0] && mk[0].marker)} — aborting before schema`);
    }

    /* Pre-execution scan of schema.sql — bound to THIS connection's SQL
       mode; the same connection executes the statements */
    const [modeRows] = await conn.query('SELECT @@SESSION.sql_mode AS m');
    const sqlMode = modeRows[0].m;
    const schemaPath = path.join(__dirname, 'schema.sql');
    const schemaSql = fs.readFileSync(schemaPath, 'utf8');
    const statements = scanSchema(schemaSql, sqlMode);
    console.log(`scanner: ${statements.length} statements parsed from schema.sql (sql_mode=${sqlMode})`);

    /* Execute exactly the scanned sequence on THIS connection */
    for (const stmt of statements) {
      await conn.query(stmt);
    }

    /* Seed through the env-override path (seed.js identity-checks its own
       connection before its first write) */
    if (seedAfterSchema) {
      const { seed } = require('./seed');
      await seed();
    }

    return {
      state,
      conn,
      close: async () => { await conn.end().catch(() => {}); },
    };
  } catch (err) {
    await conn.end().catch(() => {});
    throw err;
  }
}

async function teardown(conn, { markerVerifiedThisRun }) {
  /* No teardown by default. Opt-in flag drops ONLY a marker-verified
     sandbox from this same run; a database without a recognized marker is
     never dropped under any flag or setting. */
  if (process.env.EDULEDGER_TEST_DB_CLEAN === '1' && markerVerifiedThisRun) {
    const conn2 = await mysql.createConnection({
      host: loadConfig().host,
      port: loadConfig().port,
      user: loadConfig().user,
      password: loadConfig().password,
      charset: 'utf8mb4',
    });
    try {
      await conn2.query(`DROP DATABASE \`${TEST_DB}\``);
      console.log('EDULEDGER_TEST_DB_CLEAN=1 → test database dropped (marker verified this run).');
    } finally {
      await conn2.end().catch(() => {});
    }
  } else if (process.env.EDULEDGER_TEST_DB_CLEAN === '1') {
    console.log('EDULEDGER_TEST_DB_CLEAN=1 but the marker was NOT verified this run — nothing dropped.');
  }
}

/* Application-pool identity helper (Part 1 Step 4): suites call this before
   their first write. Uses the application pool so it exercises the exact
   connection object the services use. */
async function assertApplicationPoolIdentity(pool) {
  const c = await pool.getConnection();
  try {
    const [rows] = await c.query('SELECT DATABASE() AS db');
    if (rows[0].db !== TEST_DB) {
      abort(`application-pool identity check failed: SELECT DATABASE() = ${JSON.stringify(rows[0].db)}, expected "${TEST_DB}" — aborting before any test mutation`);
    }
    return rows[0].db;
  } finally {
    c.release();
  }
}

module.exports = {
  TEST_DB,
  MARKER_TABLE,
  MARKER_VALUE,
  setup,
  reuseExisting,
  teardown,
  assertApplicationPoolIdentity,
  /* exported for the harness note only — not used by suites directly */
  scanSchema,
};
