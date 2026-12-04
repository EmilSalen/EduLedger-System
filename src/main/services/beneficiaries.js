/* EduLedger — beneficiaries service.
   Privacy rules enforced here:
   - Dev seeds are anonymized (is_anonymized = 1, placeholder names).
   - Real (non-anonymized) enrollment requires consent_given + consent_date
     + consent_recorded_by — the DB triggers reject anything weaker. */

const { query } = require('../database');
const { nextCode } = require('./codes');

async function list({ search = '', section = null, limit = 200 } = {}) {
  const q = `%${search.trim()}%`;
  const cond = [];
  const params = [];
  if (section) { cond.push('b.section = ?'); params.push(section); }
  const where = cond.length ? `AND ${cond.join(' AND ')}` : '';
  params.push(String(limit));
  return query(
    `SELECT b.beneficiary_id, b.beneficiary_code, b.child_name, b.birthdate,
            b.guardian_name, b.section, b.status, b.enrolled_on,
            b.consent_given, b.consent_date, b.consent_recorded_by, b.is_anonymized,
            COUNT(db.id) AS benefits_received,
            MAX(ds.distribution_date) AS last_benefit_date
     FROM beneficiaries b
     LEFT JOIN distribution_beneficiaries db ON db.beneficiary_id = b.beneficiary_id
     LEFT JOIN distributions ds ON ds.distribution_id = db.distribution_id AND ds.status = 'Completed'
     WHERE (? = '' OR b.child_name LIKE ? OR b.beneficiary_code LIKE ?) ${where}
     GROUP BY b.beneficiary_id
     ORDER BY b.beneficiary_id
     LIMIT ?`,
    [search, q, q, ...params]
  );
}

async function get(beneficiaryId) {
  const rows = await query('SELECT * FROM beneficiaries WHERE beneficiary_id = ?', [String(beneficiaryId)]);
  return rows[0] || null;
}

async function sections() {
  return query(
    `SELECT section, COUNT(*) AS children FROM beneficiaries
     WHERE section IS NOT NULL GROUP BY section ORDER BY section`
  );
}

/* consent_recorded_by stores the staff NAME as free text (single-user
   design) — the person who witnessed consent, no account lookup. */
function cleanStaffName(name) {
  if (typeof name === 'number') throw new Error('Consent recorded-by must be a staff name, not a numeric ID.');
  const trimmed = String(name ?? '').trim();
  if (!trimmed) throw new Error('Consent recorded-by staff name is required.');
  return trimmed;
}

/* enroll: isAnonymized defaults true. Real data requires consent fields. */
async function enroll({ childName, birthdate = null, guardianName = null, section = null, status = 'Active', enrolledOn = null, isAnonymized = true, consentGiven = 0, consentDate = null, consentRecordedBy = null, actorUserId = null }) {
  if (!childName) throw new Error('Child name (or anonymized placeholder) is required.');
  if (isAnonymized && (consentGiven || consentDate || consentRecordedBy)) {
    throw new Error('Anonymized records cannot carry consent bookkeeping.');
  }
  if (!isAnonymized && !(consentGiven && consentDate && consentRecordedBy)) {
    throw new Error('Non-anonymized enrollment requires consent_given, consent_date, and consent_recorded_by.');
  }
  const recordedByName = isAnonymized ? null : cleanStaffName(consentRecordedBy);
  const ins = await query(
    `INSERT INTO beneficiaries (beneficiary_code, child_name, birthdate, guardian_name, section, status, enrolled_on,
                                is_anonymized, consent_given, consent_date, consent_recorded_by)
     VALUES ('', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [childName, birthdate, guardianName, section, status, enrolledOn,
     isAnonymized ? 1 : 0, isAnonymized ? 0 : (consentGiven ? 1 : 0),
     consentDate, recordedByName]
  );
  const id = ins.insertId;
  await query('UPDATE beneficiaries SET beneficiary_code = ? WHERE beneficiary_id = ?', [nextCode('BEN', null, id), String(id)]);
  return get(id);
}

async function setState(beneficiaryId, status, actorUserId = null) {
  const allowed = ['Active', 'Inactive', 'Pending'];
  if (!allowed.includes(status)) throw new Error('Invalid status.');
  await query('UPDATE beneficiaries SET status = ? WHERE beneficiary_id = ?', [status, String(beneficiaryId)]);
  return get(beneficiaryId);
}

/* Anonymized → real transition once authorization exists (single UPDATE). */
async function recordConsent(beneficiaryId, consentDate, recordedBy, realName = null, guardianName = null, birthdate = null) {
  if (!consentDate || !recordedBy) throw new Error('Consent requires a date and recorder.');
  const recordedByName = cleanStaffName(recordedBy);
  const fields = ['is_anonymized = 0', 'consent_given = 1', 'consent_date = ?', 'consent_recorded_by = ?'];
  const params = [consentDate, recordedByName];
  if (realName) { fields.push('child_name = ?'); params.push(realName); }
  if (guardianName) { fields.push('guardian_name = ?'); params.push(guardianName); }
  if (birthdate) { fields.push('birthdate = ?'); params.push(birthdate); }
  params.push(String(beneficiaryId));
  await query(
    `UPDATE beneficiaries SET ${fields.join(', ')} WHERE beneficiary_id = ? AND is_anonymized = 1`,
    params
  );
  return get(beneficiaryId);
}

module.exports = { list, get, sections, enroll, setState, recordConsent };
