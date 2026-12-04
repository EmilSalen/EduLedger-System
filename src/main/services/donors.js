/* EduLedger — donors service. */

const { query } = require('../database');
const { nextCode } = require('./codes');
const { toCents, formatCents } = require('./money');

/* Must match donors.donor_type enum in database/schema.sql. */
const VALID_TYPES = ['Individual', 'Business', 'Corporate', 'Organization'];
const VALID_STATUSES = ['Active', 'Inactive'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validateDonorFields({ name, donorType, email, status }) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error('Donor name is required.');
  }
  if (name.trim().length > 160) {
    throw new Error('Donor name must be 160 characters or fewer.');
  }
  if (!VALID_TYPES.includes(donorType)) {
    throw new Error(`Donor type must be one of: ${VALID_TYPES.join(', ')}.`);
  }
  if (email && email.trim() && !EMAIL_RE.test(email.trim())) {
    throw new Error('Email address does not look valid.');
  }
  if (status !== undefined && !VALID_STATUSES.includes(status)) {
    throw new Error('Donor status must be Active or Inactive.');
  }
}

async function list({ search = '', limit = 100 } = {}) {
  const q = `%${search.trim()}%`;
  const rows = await query(
    `SELECT d.donor_id, d.donor_code, d.name, d.donor_type, d.contact_person,
            d.email, d.phone, d.address, d.status, d.created_at,
            COUNT(dn.donation_id) AS donations_count
     FROM donors d
     LEFT JOIN donations dn ON dn.donor_id = d.donor_id
     WHERE ? = '' OR d.name LIKE ? OR d.donor_type LIKE ?
        OR d.contact_person LIKE ?
     GROUP BY d.donor_id
     ORDER BY d.donor_id
     LIMIT ?`,
    [search, q, q, q, String(limit)]
  );
  /* total_given is aggregated in BigInt cents here, never SUM(amount) in
     SQL — SQLite would CAST the canonical TEXT to REAL (floating point). */
  if (rows.length) {
    const approved = await query(
      `SELECT donor_id, amount FROM donations
       WHERE status = 'Approved' AND donation_type = 'Monetary'
         AND donor_id IN (${rows.map((r) => String(r.donor_id)).join(', ')})`);
    const sums = new Map();
    for (const r of approved) sums.set(r.donor_id, (sums.get(r.donor_id) ?? 0n) + toCents(r.amount));
    for (const row of rows) row.total_given = formatCents(sums.get(row.donor_id) ?? 0n);
  }
  return rows;
}

async function get(donorId) {
  const rows = await query('SELECT * FROM donors WHERE donor_id = ?', [String(donorId)]);
  return rows[0] || null;
}

async function create({ name, donorType, contactPerson = null, email = null, phone = null, address = null, notes = null, actorUserId = null }) {
  validateDonorFields({ name, donorType, email });
  const ins = await query(
    `INSERT INTO donors (donor_code, name, donor_type, contact_person, email, phone, address, notes)
     VALUES ('', ?, ?, ?, ?, ?, ?, ?)`,
    [name.trim(), donorType, contactPerson, email, phone, address, notes]
  );
  const code = nextCode('DNR', null, ins.insertId);
  await query('UPDATE donors SET donor_code = ? WHERE donor_id = ?', [code, String(ins.insertId)]);
  const { record } = require('./events');
  await record({
    eventType: 'donor.registered', entityType: 'donor', entityId: ins.insertId,
    summary: `New donor registered: ${name}`, actorUserId,
  });
  return get(ins.insertId);
}

async function update(donorId, fields) {
  const allowed = ['name', 'donor_type', 'contact_person', 'email', 'phone', 'address', 'status', 'notes'];
  const camelToColumn = { name: 'name', donorType: 'donor_type', contactPerson: 'contact_person', email: 'email', phone: 'phone', address: 'address', status: 'status', notes: 'notes' };
  if (fields.name !== undefined || fields.donorType !== undefined || fields.email !== undefined || fields.status !== undefined) {
    const current = await get(donorId);
    if (!current) throw new Error('Donor not found.');
    validateDonorFields({
      name: fields.name !== undefined ? fields.name : current.name,
      donorType: fields.donorType !== undefined ? fields.donorType : current.donor_type,
      email: fields.email !== undefined ? fields.email : current.email,
      status: fields.status !== undefined ? fields.status : current.status,
    });
  }
  const sets = [];
  const params = [];
  for (const [key, column] of Object.entries(camelToColumn)) {
    if (key in fields) { sets.push(`${column} = ?`); params.push(key === 'name' && fields[key] !== null ? String(fields[key]).trim() : fields[key]); }
  }
  if (!sets.length) return get(donorId);
  params.push(String(donorId));
  await query(`UPDATE donors SET ${sets.join(', ')} WHERE donor_id = ?`, params);
  return get(donorId);
}

module.exports = { list, get, create, update, VALID_TYPES };
