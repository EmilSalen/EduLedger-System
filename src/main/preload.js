/* ==========================================================================
   EduLedger — Preload bridge
   Exposes ONLY the whitelisted operations whose handlers are registered in
   src/main/ipc/register.js. No generic SQL channel, no Node access. The
   renderer gets an object of typed functions; database credentials never
   cross this boundary.
   ========================================================================== */

const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel) => (args = {}) => ipcRenderer.invoke(channel, args);
// Channels the renderer is allowed to call. register.js must define a
// handler for every name here — the headless test asserts the sets match.
const CHANNELS = [
  // system
  'system:ping',
  // dashboard
  'dashboard:stats', 'dashboard:donation-mix', 'dashboard:monthly-donations',
  'dashboard:donation-counts', 'dashboard:inventory-health',
  'dashboard:beneficiary-stats', 'dashboard:distribution-stats',
  'dashboard:activity',
  // settings (account = single actor, users row 1 — display name only)
  'settings:get-organization', 'settings:get-preferences',
  'settings:save-organization', 'settings:save-preferences',
  'settings:get-account', 'settings:save-account',
  // donors
  'donors:list', 'donors:get', 'donors:create', 'donors:update',
  // categories
  'categories:list',
  // donations
  'donations:list', 'donations:get', 'donations:create',
  'donations:approve', 'donations:reject',
  // inventory
  'inventory:list', 'inventory:get', 'inventory:movements',
  'inventory:adjust', 'inventory:create-manual',
  // beneficiaries
  'beneficiaries:list', 'beneficiaries:get', 'beneficiaries:sections',
  'beneficiaries:enroll', 'beneficiaries:set-state', 'beneficiaries:record-consent',
  // distributions
  'distributions:list', 'distributions:get', 'distributions:create',
  'distributions:complete', 'distributions:cancel',
  // events
  'events:list',
  // reports
  'reports:list',
  // blockchain (READ-ONLY surface: status/wallet metadata/contract reads; never secrets)
  'blockchain:wallet-status', 'blockchain:status', 'blockchain:read-root',
  'blockchain:contract-status',
  // anchor batches (reads + the deliberate plan/submit/connect writes;
  // signing stays behind the main-process authorize dialog)
  'anchor:list-batches', 'anchor:batch-members', 'anchor:verify-batch',
  'anchor:plan', 'anchor:submit', 'blockchain:connect',
  // backup & restore (dialogs + validation + swap all happen in the main
  // process; the renderer only names the operation — no fs access)
  'backup:info', 'backup:create', 'backup:pick-backup', 'backup:restore',
  // CSV export (Save dialog + write in main; renderer names kind + filter)
  'export:donations', 'export:distributions',
];

const api = { platform: process.platform, apiVersion: '0.4.0-ipc' };
for (const channel of CHANNELS) {
  const [domain, op] = channel.split(':');
  api[domain] = api[domain] || {};
  api[domain][op] = invoke(channel);
}

contextBridge.exposeInMainWorld('eduledger', api);
