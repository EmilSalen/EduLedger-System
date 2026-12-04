/* ==========================================================================
   EduLedger — IPC registration (MAIN process).
   Every channel is an explicit, named operation. There is NO generic SQL
   passthrough: the renderer can never send arbitrary SQL, only select one
   of the operations below. Responses are always { ok, data | error }.
   ========================================================================== */

const { ipcMain } = require('electron');
const database = require('../database');
const events = require('../services/events');
const donors = require('../services/donors');
const categories = require('../services/categories');
const donations = require('../services/donations');
const inventory = require('../services/inventory');
const beneficiaries = require('../services/beneficiaries');
const distributions = require('../services/distributions');
const dashboard = require('../services/dashboard');
const reports = require('../services/reports');
const walletStore = require('../blockchain/wallet-store');
const providerModule = require('../blockchain/provider');
const anchor = require('../blockchain/anchor');
const anchorData = require('../services/anchor-data');
const anchorWorkflows = require('../services/anchor-workflows');
const anchoring = require('../services/anchoring');
const backupWorkflows = require('../services/backup-workflows');
const csvExport = require('../services/csv-export');
const safeStorage = require('electron').safeStorage;

/* actorUserId: single-user dev — resolved from logged-in session later.
   Hardcoded to user 1 (Maria, admin) until the auth stage lands. */
const DEV_ACTOR = 1;

const READS = {
  // system
  'system:ping': () => database.ping(),

  // dashboard
  'dashboard:stats': () => dashboard.stats(),
  'dashboard:donation-mix': () => dashboard.donationMix(),
  'dashboard:monthly-donations': (a) => dashboard.monthlyDonations(a.months),
  'dashboard:donation-counts': () => dashboard.donationCounts(),
  'dashboard:inventory-health': () => dashboard.inventoryHealth(),
  'dashboard:beneficiary-stats': () => dashboard.beneficiaryStats(),
  'dashboard:distribution-stats': () => dashboard.distributionStats(),
  'dashboard:activity': (a) => events.list(a.limit),

  // settings (account = single actor, users row 1 — display name only)
  'settings:get-organization': () => dashboard.getOrganization(),
  'settings:get-preferences': (a) => dashboard.getPreferences(a.keys),
  'settings:get-account': () => dashboard.getAccount(),

  // donors
  'donors:list': (a) => donors.list({ search: a.search, limit: a.limit }),
  'donors:get': (a) => donors.get(a.donorId),

  // categories
  'categories:list': () => categories.list(),

  // donations
  'donations:list': (a) => donations.list({ search: a.search, type: a.type, status: a.status, limit: a.limit }),
  'donations:get': (a) => donations.get(a.donationId),

  // inventory
  'inventory:list': (a) => inventory.list({ search: a.search, limit: a.limit }),
  'inventory:get': (a) => inventory.get(a.inventoryId),
  'inventory:movements': (a) => inventory.movements(a.inventoryId, a.limit),

  // beneficiaries
  'beneficiaries:list': (a) => beneficiaries.list({ search: a.search, section: a.section, limit: a.limit }),
  'beneficiaries:get': (a) => beneficiaries.get(a.beneficiaryId),
  'beneficiaries:sections': () => beneficiaries.sections(),

  // distributions
  'distributions:list': (a) => distributions.list({ status: a.status, limit: a.limit }),
  'distributions:get': (a) => distributions.get(a.distributionId),

  // events (blockchain page reads chain-ordered ledger rows in a later stage)
  'events:list': (a) => events.list(a.limit),

  // reports
  'reports:list': (a) => reports.list(a.limit),

  // blockchain — READ-ONLY metadata (Stage 3B). Never returns key material,
  // never signs, never submits. Writes belong to the later anchoring stage.
  'blockchain:wallet-status': () => walletStore.status({ safeStorage }),
  'blockchain:status': () => providerModule.currentStatus(),
  'blockchain:read-root': (a) => anchor.lookupRoot(a.root),
  'blockchain:contract-status': () => anchor.loadContractConfig(),

  // anchor batches — read side. Batch metadata, member events, local
  // verification (offline root recomputation — no chain, no key).
  'anchor:list-batches': (a) => anchorData.listBatches(a.limit),
  'anchor:batch-members': (a) => anchorData.batchMembers(a.batchId),
  'anchor:verify-batch': (a) => anchoring.verifyBatchLocal({ batchId: a.batchId, dataSource: anchorData.mySqlDataSource() }),

  // backup — checked facts only: live db path + real files in the default
  // backup folder. Nothing is invented, nothing is written here.
  'backup:info': () => backupWorkflows.backupInfo(),
};

const WRITES = {
  'donors:create': (a) => donors.create(a),
  'donors:update': (a) => {
    const { donorId, ...fields } = a;
    return donors.update(donorId, fields);
  },

  'donations:create': (a) => donations.create({ ...a, actorUserId: a.actorUserId ?? DEV_ACTOR }),
  'donations:approve': (a) => donations.approve(a.donationId, a.actorUserId ?? DEV_ACTOR),
  'donations:reject': (a) => donations.reject(a.donationId, a.reason, a.actorUserId ?? DEV_ACTOR),

  'inventory:adjust': (a) => inventory.adjust(a.inventoryId, a.newQuantity, a.reason, a.actorUserId ?? DEV_ACTOR),
  'inventory:create-manual': (a) => inventory.createManual({ ...a, actorUserId: a.actorUserId ?? DEV_ACTOR }),

  'beneficiaries:enroll': (a) => beneficiaries.enroll(a),
  'beneficiaries:set-state': (a) => beneficiaries.setState(a.beneficiaryId, a.status, a.actorUserId ?? DEV_ACTOR),
  'beneficiaries:record-consent': (a) => beneficiaries.recordConsent(a.beneficiaryId, a.consentDate, a.recordedBy, a.realName, a.guardianName, a.birthdate),

  'distributions:create': (a) => distributions.create({ ...a, actorUserId: a.actorUserId ?? DEV_ACTOR }),
  'distributions:complete': (a) => distributions.complete(a.distributionId, a.actorUserId ?? DEV_ACTOR),
  'distributions:cancel': (a) => distributions.cancel(a.distributionId, a.actorUserId ?? DEV_ACTOR),

  'settings:save-organization': (a) => dashboard.saveOrganization(a),
  'settings:save-preferences': (a) => dashboard.savePreferences(a.pairs),
  'settings:save-account': (a) => dashboard.saveAccount(a),

  // anchoring workflows — the deliberate chain-touching writes.
  // anchor:plan creates ONE Pending batch from eligible Local events
  // (offline Merkle plan — no network, no key). anchor:submit takes an
  // EXISTING Pending batch to chain behind the native authorize dialog;
  // cancellation is a clean no-op. Failed submissions never mark events
  // Anchored (anchoring.js discipline). blockchain:connect is the explicit
  // provider.initialize() the fail-closed provider requires.
  'anchor:plan': (a) => anchoring.planBatch({
    dataSource: anchorData.mySqlDataSource(),
    network: a.network || 'base-sepolia',
    contractAddress: (anchor.loadContractConfig(null) || {}).address || null,
  }),
  'anchor:submit': async (a, event) => {
    const { BrowserWindow } = require('electron');
    const parent = event && event.sender ? BrowserWindow.fromWebContents(event.sender) : null;
    const result = await anchorWorkflows.submitExistingBatch({
      batchId: Number(a.batchId),
      dataSource: anchorData.mySqlDataSource(),
      parentWindow: parent,
    });
    require('../database').ping().catch(() => {}); /* keep pool warm for the immediate re-read */
    return result;
  },
  'blockchain:connect': () => anchorWorkflows.connectProvider(),

  // backup & restore — the file dialogs run HERE in the main process; the
  // renderer never touches the filesystem. backup:create goes through the
  // native Save dialog (an overwrite is an explicit OS-confirmed choice).
  // backup:pick-backup only picks + validates a file with zero writes so
  // the renderer can show the facts in an app-modal confirm. backup:restore
  // delegates to database.restoreDb (validate → preserve → swap →
  // reopen → integrity/FK → auto-rollback).
  'backup:create': (a, event) => {
    const { BrowserWindow } = require('electron');
    const parent = event && event.sender ? BrowserWindow.fromWebContents(event.sender) : null;
    return backupWorkflows.createBackupViaDialog(parent);
  },
  'backup:pick-backup': (a, event) => {
    const { BrowserWindow } = require('electron');
    const parent = event && event.sender ? BrowserWindow.fromWebContents(event.sender) : null;
    return backupWorkflows.pickBackupViaDialog(parent);
  },
  'backup:restore': (a) => backupWorkflows.restoreBackupViaPath(a.path),

  // CSV export — the Save dialog and file write run HERE in the main
  // process. The renderer only names the export kind ('donations' |
  // 'distributions') and the active page filter; it sends no path and
  // receives no filesystem handle. Cancellation is a clean no-op.
  'export:donations': (a, event) => {
    const { BrowserWindow } = require('electron');
    const parent = event && event.sender ? BrowserWindow.fromWebContents(event.sender) : null;
    return csvExport.exportViaDialog(parent, 'donations', a.filter, null);
  },
  'export:distributions': (a, event) => {
    const { BrowserWindow } = require('electron');
    const parent = event && event.sender ? BrowserWindow.fromWebContents(event.sender) : null;
    return csvExport.exportViaDialog(parent, 'distributions', null, a.filter);
  },
};

function register() {
  for (const [channel, fn] of Object.entries(READS)) {
    ipcMain.handle(channel, async (event, args = {}) => {
      try {
        return { ok: true, data: await fn(args) };
      } catch (err) {
        console.error(`[ipc:${channel}]`, err.message);
        return { ok: false, error: err.message };
      }
    });
  }
  for (const [channel, fn] of Object.entries(WRITES)) {
    ipcMain.handle(channel, async (event, args = {}) => {
      try {
        return { ok: true, data: await fn(args) };
      } catch (err) {
        console.error(`[ipc:${channel}]`, err.message);
        return { ok: false, error: err.message };
      }
    });
  }
}

module.exports = { register, READS, WRITES };
