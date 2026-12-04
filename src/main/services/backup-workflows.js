/* ==========================================================================
   EduLedger — database backup & restore workflows (MAIN process only).
   Settings-page seam over the database layer's existing backupDb /
   validateBackupFile / restoreDb functions — no second backup
   implementation. The native file dialogs run here in the main process;
   the renderer never receives filesystem access — it only invokes these
   named operations through the preload allowlist:

     backup:info         current db path + real files in the default backup
                         folder (nothing is invented)
     backup:create       native Save dialog → backupDb(dest), which
                         self-validates the copy before reporting success
     backup:pick-backup  native Open dialog → validateBackupFile() only;
                         no writes — the renderer shows the validation
                         facts in an app-modal confirmation first
     backup:restore      restoreDb(path): validate → checkpoint+close →
                         preserve current db → sidecar cleanup → swap →
                         reopen → integrity + FK checks → auto-rollback

   No schema, migration, trigger, wallet, RPC, or chain involvement.
   ========================================================================== */

const { app, dialog } = require('electron');
const fs = require('fs');
const path = require('path');
const database = require('../database');

const DB_FILTERS = [{ name: 'EduLedger backup (SQLite database)', extensions: ['db'] }];

function defaultDialogDir() {
  try { return app.getPath('documents'); } catch { return app.getPath('home'); }
}

function backupDefaultName() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `EduLedger-Backup-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.db`;
}

/* Native Save dialog → backupDb. The OS save dialog asks "replace file?"
   natively when the chosen name already exists, so an overwrite is always
   an explicit user action, never silent. */
async function createBackupViaDialog(parentWindow = null) {
  const opts = {
    title: 'EduLedger — choose where to save the backup',
    defaultPath: path.join(defaultDialogDir(), backupDefaultName()),
    filters: DB_FILTERS,
    properties: ['createDirectory', 'showOverwriteConfirmation'],
  };
  const res = parentWindow && !parentWindow.isDestroyed()
    ? await dialog.showSaveDialog(parentWindow, opts)
    : await dialog.showSaveDialog(opts);
  if (res.canceled || !res.filePath) return { cancelled: true };
  return database.backupDb(res.filePath);
}

/* Native Open dialog → validate only. Does not touch the live database;
   the renderer shows the validation facts before backup:restore is sent. */
async function pickBackupViaDialog(parentWindow = null) {
  const opts = {
    title: 'EduLedger — choose a backup file to restore',
    defaultPath: defaultDialogDir(),
    filters: DB_FILTERS,
    properties: ['openFile'],
  };
  const res = parentWindow && !parentWindow.isDestroyed()
    ? await dialog.showOpenDialog(parentWindow, opts)
    : await dialog.showOpenDialog(opts);
  if (res.canceled || !res.filePaths || !res.filePaths.length) return { cancelled: true };
  const filePath = res.filePaths[0];
  const validation = database.validateBackupFile(filePath); /* throws on invalid */
  const stat = fs.statSync(filePath);
  return {
    cancelled: false,
    path: filePath,
    sizeBytes: stat.size,
    modified: stat.mtime.toISOString(),
    ...validation,
  };
}

/* Restore from a path the renderer received through pick-backup. restoreDb
   re-validates the file in isolation before anything moves, keeps the
   user's backup file, preserves the current database, and rolls itself
   back on any failure. */
async function restoreBackupViaPath(candidatePath) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) {
    throw new Error('No backup file was chosen.');
  }
  const result = database.restoreDb(candidatePath.trim());
  await database.ping(); /* the reopened database answers real queries */
  return result;
}

/* Checked facts only: the live database path (existence is reported — file
   size can lag under WAL) and the newest .db files in the default backup
   folder. No backup history is invented. */
function backupInfo() {
  const dbPath = database.databasePath();
  const dir = path.join(database.dataDir(), 'backups');
  const backups = [];
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      if (!/\.db$/i.test(name)) continue;
      const full = path.join(dir, name);
      try {
        const stat = fs.statSync(full);
        if (stat.isFile()) {
          backups.push({ name, path: full, sizeBytes: stat.size, modified: stat.mtime.toISOString() });
        }
      } catch { /* a vanished or unreadable entry is skipped, not fatal */ }
    }
  }
  backups.sort((a, b) => b.modified.localeCompare(a.modified));
  return { databasePath: dbPath, backupFolder: dir, backups: backups.slice(0, 10) };
}

module.exports = {
  DB_FILTERS,
  defaultDialogDir,
  createBackupViaDialog,
  pickBackupViaDialog,
  restoreBackupViaPath,
  backupInfo,
};
