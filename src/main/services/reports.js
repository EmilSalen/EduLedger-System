/* EduLedger — reports service (metadata only; actual PDF/CSV generation is a
   later stage). Files themselves live on disk; the DB stores paths. */

const { query } = require('../database');
const { nextCode } = require('./codes');

async function list(limit = 50) {
  return query(
    `SELECT r.report_id, r.report_code, r.report_name, r.period_label,
            r.period_start, r.period_end, r.format, r.generated_at,
            u.full_name AS generated_by_name
     FROM reports r
     LEFT JOIN users u ON u.user_id = r.generated_by
     ORDER BY r.generated_at DESC
     LIMIT ?`,
    [String(limit)]
  );
}

async function create({ reportName, periodLabel = null, periodStart = null, periodEnd = null, format, filePath = null, actorUserId = null }) {
  if (!['PDF', 'XLSX', 'CSV'].includes(format)) throw new Error('Format must be PDF, XLSX, or CSV.');
  const ins = await query(
    `INSERT INTO reports (report_code, report_name, period_label, period_start, period_end, format, file_path, generated_by)
     VALUES ('', ?, ?, ?, ?, ?, ?, ?)`,
    [reportName, periodLabel, periodStart, periodEnd, format, filePath, actorUserId ? String(actorUserId) : null]
  );
  const id = ins.insertId;
  await query('UPDATE reports SET report_code = ? WHERE report_id = ?', [nextCode('RPT', null, id), String(id)]);
  const rows = await query('SELECT * FROM reports WHERE report_id = ?', [String(id)]);
  return rows[0];
}

module.exports = { list, create };
