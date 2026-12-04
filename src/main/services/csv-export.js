/* ==========================================================================
   EduLedger — CSV export workflows (MAIN process only).
   Donations + Distributions export through the native Save dialog; file
   writing happens here, never in the renderer. Data comes from the SAME
   service list functions the pages display, so filters the renderer passes
   are applied against the same fields it shows.

   Security rules:
   - renderer only names the operation (donations | distributions) and the
     active page filter; it gets no filesystem access and never sends paths
   - the Save dialog is the only write destination; cancellation is a no-op
   - showOverwriteConfirmation makes any overwrite an explicit OS choice
   - CSV cells are escaped per RFC 4180; formula-prefixed cells (= + - @)
     are neutralized with a leading apostrophe; UTF-8 BOM for Excel
   ========================================================================== */

const { app, dialog } = require('electron');
const fs = require('fs');
const path = require('path');
const database = require('../database');
const donations = require('./donations');
const distributions = require('./distributions');

const CSV_FILTERS = [{ name: 'CSV (comma-separated values)', extensions: ['csv'] }];

function defaultDialogDir() {
  try { return app.getPath('documents'); } catch { return app.getPath('home'); }
}

function csvName(kind) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `EduLedger-${kind}-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.csv`;
}

/* RFC 4180: quote fields containing comma, quote, CR or LF; double the
   quotes. Everything is stringified — numbers keep their exact stored
   value (SQLite stores centavos as integers; the shared money formatter
   follows), dates stay ISO text. */
function csvCell(value) {
  if (value === null || value === undefined) return '';
  let s = String(value);
  /* Formula-injection guard: a leading = + - @ inside a quoted cell is
     still executed by Excel/LibreOffice/Sheets. Prefix with a single
     quote so the cell displays as text. Applied BEFORE quoting so the
     apostrophe lands inside the quotes. */
  if (/^[=+\-@]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function csvRow(cells) {
  return cells.map(csvCell).join(',');
}

function csvDocument(header, rows) {
  /* \r\n line endings per RFC 4180; BOM first so Excel detects UTF-8. */
  return '﻿' + [csvRow(header), ...rows.map(csvRow)].join('\r\n') + '\r\n';
}

/* ---------------------------------------------------------------- donations */
/* Same shape as the page's table: reference, donor, type, amount (monetary)
   or item summary (physical), date, status. The list service already joins
   donor names and item counts. */
async function buildDonationsCsv(filterType) {
  const rows = await donations.list({ type: filterType || undefined, limit: 100000 });
  if (!rows.length) {
    const what = filterType ? filterType.toLowerCase() + ' ' : '';
    throw new Error(`No ${what}donations to export${filterType ? ` (filter: ${filterType})` : ''}. Export cancelled — no file was written.`);
  }
  const header = ['Reference', 'Donor', 'Type', 'Amount (PHP)', 'Payment method', 'Item summary', 'Donation date', 'Status'];
  const lines = rows.map((d) => [
    d.donation_code,
    d.donor_name,
    d.donation_type,
    d.donation_type === 'Monetary' ? (d.amount ?? '') : '',
    d.payment_method || '',
    d.item_count > 0 ? `${d.item_units} units / ${d.item_count} lines` : '',
    d.donation_date,
    d.status,
  ]);
  return { header, lines, count: rows.length };
}

/* ----------------------------------------------------------- distributions */
async function buildDistributionsCsv(filterStatus) {
  const rows = await distributions.list({ status: filterStatus || undefined, limit: 100000 });
  if (!rows.length) {
    const what = filterStatus ? filterStatus.toLowerCase() + ' ' : '';
    throw new Error(`No ${what}distributions to export${filterStatus ? ` (filter: ${filterStatus})` : ''}. Export cancelled — no file was written.`);
  }
  const header = ['Reference', 'Title', 'Distribution date', 'Status', 'Beneficiaries served', 'Item summary', 'Recorded by'];
  const lines = rows.map((d) => [
    d.distribution_code,
    d.title,
    d.distribution_date,
    d.status,
    d.beneficiaries_count,
    d.items_summary || '',
    d.recorded_by_name || '',
  ]);
  return { header, lines, count: rows.length };
}

/* Dialog + write. The renderer passes { kind: 'donations' | 'distributions',
   filter } — never a path. Used title includes a human word ("Donations"). */
const KINDS = {
  donations: { title: 'Donations', build: buildDonationsCsv },
  distributions: { title: 'Distributions', build: buildDistributionsCsv },
};

async function exportViaDialog(parentWindow, kind, filter, statusFilter) {
  const def = KINDS[kind];
  if (!def) throw new Error('Unknown export type.');
  /* both pages name their filter differently; accept either argument name */
  const activeFilter = filter ?? statusFilter;

  const { header, lines, count } = await def.build(activeFilter);

  const opts = {
    title: `EduLedger — choose where to save the ${def.title.toLowerCase()} export`,
    defaultPath: path.join(defaultDialogDir(), csvName(def.title)),
    filters: CSV_FILTERS,
    properties: ['createDirectory', 'showOverwriteConfirmation'],
  };
  const res = parentWindow && !parentWindow.isDestroyed()
    ? await dialog.showSaveDialog(parentWindow, opts)
    : await dialog.showSaveDialog(opts);
  if (res.canceled || !res.filePath) return { cancelled: true };

  let records = 0;
  try {
    fs.writeFileSync(res.filePath, csvDocument(header, lines), 'utf8');
    records = count;
  } catch (err) {
    throw new Error(`Could not write the CSV file: ${err.message}`);
  }
  return { cancelled: false, path: res.filePath, records };
}

module.exports = { exportViaDialog, csvCell, csvDocument, csvName };
