/* EduLedger — categories service. */

const { query } = require('../database');

async function list() {
  return query('SELECT category_id, name FROM categories ORDER BY name');
}

module.exports = { list };
