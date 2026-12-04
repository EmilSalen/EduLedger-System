/* EduLedger — SQL scanner regression test (no database connection).
   Run: node scripts/test-scanner.js
   Covers: the real schema parses clean (no false positives); legitimate
   NEW./OLD. aliases pass (plain and quoted digit-initial columns); a
   trigger mixing a legit alias with a database-qualified reference is
   REJECTED; database-qualified refs followed by whitespace, '(' , ')',
   ',', or end-of-statement are REJECTED; quoted digit-initial identifiers
   (`123db`.`table`) are REJECTED. */
const fs = require('fs');
const path = require('path');
const { scanSchema } = require('../database/test-db');

let fails = 0;
const t = (name, fn) => {
  try { fn(); console.log(`PASS  ${name}`); }
  catch (e) { fails++; console.log(`FAIL  ${name} → ${e.message}`); }
};
const rejectsWith = (sql, re) => {
  let err = null;
  try { scanSchema(sql, ''); } catch (e) { err = e; }
  if (!err || !re.test(err.message)) {
    throw new Error(err ? `wrong error: ${err.message}` : 'scanner accepted the statement');
  }
};
const accepts = (sql) => {
  try { scanSchema(sql, ''); } catch (e) { throw new Error(`false positive: ${e.message}`); }
};

const trigger = (name, body) => [
  'DELIMITER $',
  `CREATE TRIGGER ${name} BEFORE UPDATE ON events FOR EACH ROW`,
  'BEGIN',
  body,
  'END$',
  'DELIMITER ;',
].join('\n');

const LEGIT = trigger('trg_regression_ok',
  "  IF NEW.status = 'Local' AND OLD.status = 'Anchored' THEN\n" +
  "    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'illegal transition';\n" +
  '  END IF;');

const LEGIT2 = trigger('trg_regression_quoted_col',
  '  IF NEW.`123odd_col` IS NOT NULL THEN\n' +
  "    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'digit-initial quoted column';\n" +
  '  END IF;');

const MIXED = trigger('trg_regression_mixed',
  "  IF NEW.status = 'Local' THEN\n" +
  '    UPDATE evil_db.secret_table SET stolen = 1;\n' +
  '  END IF;');

const MIXED2 = trigger('trg_regression_masked_quoted',
  '  IF NEW.`123odd_col` IS NOT NULL THEN\n' +
  '    UPDATE evil_db2.secret_table SET stolen = 1;\n' +
  '  END IF;');

const FINALPOS = 'CREATE VIEW lnk AS SELECT * FROM eduledger.donations';
const PAREN = 'CREATE VIEW bonus AS SELECT * FROM (SELECT donation_id FROM evil_db.donations) AS z';
const COMMA = 'CREATE VIEW pair AS SELECT * FROM evil_db.donations,evil_db.donors';
const QUOTEDNUM = 'SELECT * FROM `123db`.`table` LIMIT 1';

/* 1. the real schema must scan with exactly the known 32 statements */
t('schema.sql parses clean (32 statements, no false positives)', () => {
  const n = scanSchema(fs.readFileSync(
    path.join(__dirname, '..', 'database', 'schema.sql'), 'utf8'), '').length;
  if (n !== 32) throw new Error(`expected 32 statements, got ${n}`);
});
/* 2. legitimate trigger aliases … */
t('legit NEW./OLD. trigger accepted (plain columns)', () => accepts(LEGIT));
t('legit NEW. trigger accepted (quoted digit-initial column)', () => accepts(LEGIT2));
/* 3. … no longer exempt a db-qualified ref in the same statement */
t('legit NEW. ref + evil_db ref in one trigger → REJECTED', () =>
  rejectsWith(MIXED, /database-qualified[\s\S]*evil_db/));
t('legit NEW.`col` ref + evil_db2 ref in one trigger → REJECTED', () =>
  rejectsWith(MIXED2, /database-qualified[\s\S]*evil_db2/));
/* 4. delimiter coverage: end-of-statement, ')', ',' */
t('db-qualified ref at end-of-statement → REJECTED', () =>
  rejectsWith(FINALPOS, /database-qualified/));
t('db-qualified ref before ")" → REJECTED', () =>
  rejectsWith(PAREN, /database-qualified[\s\S]*evil_db/));
t('db-qualified ref before "," → REJECTED', () =>
  rejectsWith(COMMA, /database-qualified[\s\S]*evil_db/));
/* 5. quoted digit-initial identifiers are detected */
t('`123db`.`table` → REJECTED', () =>
  rejectsWith(QUOTEDNUM, /database-qualified[\s\S]*123db/));

console.log(fails === 0 ? '\nscanner regression suite — all green' : `\n${fails} FAILED`);
process.exit(fails ? 1 : 0);
