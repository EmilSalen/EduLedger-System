/* ==========================================================================
   EduLedger — Renderer data layer
   In Electron, window.eduledger (preload bridge) is present and every call
   hits MySQL through the whitelisted IPC handlers. In a plain-browser
   preview (npm run preview), the bridge is absent and modules fall back to
   SAMPLE_* so the UI stays viewable. Pages never import sample-data or
   window.eduledger directly — they go through this module.
   ========================================================================== */

import { SAMPLE_STATS, SAMPLE_DONORS, SAMPLE_DONATIONS, SAMPLE_ACTIVITY, SAMPLE_DONATION_MIX,
         SAMPLE_MONTHLY_DONATIONS, SAMPLE_INVENTORY, SAMPLE_BENEFICIARIES, SAMPLE_DISTRIBUTIONS,
         SAMPLE_LEDGER, SAMPLE_REPORTS, SAMPLE_NOTIFICATIONS, SAMPLE_META } from './sample-data.js';

const bridge = typeof window !== 'undefined' ? window.eduledger : null;
export const isLive = !!bridge;

export const hasClass = (obj, name) => bridge && bridge[name] && typeof bridge[name] === 'object';

/* ---- envelope unwrap: {ok, data|error} → data | throws Error ---- */
async function call(fn) {
  if (!bridge) throw new Error('IPC bridge unavailable (browser preview mode)');
  const res = await fn();
  if (!res || res.ok !== true) throw new Error(res && res.error ? res.error : 'IPC call failed');
  return res.data;
}

/* ---- formatting helpers shared by pages ---- */
export const peso = (n) => '₱' + Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });
export const num = (n) => Number(n || 0).toLocaleString('en-US');
export const shortDate = (v) => (v ? String(v).slice(0, 10) : '—');
export const shortDateTime = (v) => (v ? String(v).slice(0, 16).replace('T', ' ') : '—');

function relTime(dateStr) {
  if (!dateStr) return '—';
  const then = new Date(String(dateStr).replace(' ', 'T') + (String(dateStr).includes('Z') ? '' : 'Z'));
  const mins = Math.max(1, Math.round((Date.now() - then.getTime()) / 60000));
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs} hr${hrs === 1 ? '' : 's'} ago`;
  const days = Math.round(hrs / 24);
  if (days < 7) return `${days} day${days === 1 ? '' : 's'} ago`;
  return shortDate(dateStr);
}

const EVENT_ICONS = {
  'donation.approved':   { icon: 'checkCircle', tone: 'green' },
  'donation.pending':    { icon: 'clockAlert',  tone: 'amber' },
  'donation.rejected':   { icon: 'xCircle',     tone: 'rose' },
  'donation.created':    { icon: 'donations',   tone: 'indigo' },
  'stock.intake':        { icon: 'box',         tone: 'indigo' },
  'stock.adjusted':      { icon: 'edit',        tone: 'teal' },
  'distribution.completed': { icon: 'truck',    tone: 'teal' },
  'distribution.cancelled': { icon: 'xCircle',  tone: 'rose' },
  'distribution.planned':   { icon: 'calendar', tone: 'indigo' },
  'donor.registered':    { icon: 'users',       tone: 'indigo' },
};

/* ==========================================================================
   GETTERS — each returns real data in Electron, sample data in preview
   ========================================================================== */

export const data = {
  /* ---- dashboard ---- */
  async stats() {
    if (!bridge) return SAMPLE_STATS;
    const s = await call(() => bridge.dashboard.stats());
    return {
      totalDonations: { value: peso(s.totalDonations), dir: 'up', note: 'approved monetary gifts' },
      activeDonors: { value: num(s.activeDonors), dir: 'up', note: 'in directory' },
      inventoryItems: { value: num(s.inventoryUnits), dir: 'up', note: `units across ${s.inventoryItems} items` },
      pendingVerifications: { value: num(s.pendingDonations), dir: 'down', note: 'awaiting approval' },
    };
  },

  async activity(limit = 6) {
    if (!bridge) return SAMPLE_ACTIVITY.slice(0, limit);
    const rows = await call(() => bridge.dashboard.activity({ limit: 12 }));
    return rows.slice(0, limit).map((e) => {
      const meta = EVENT_ICONS[e.event_type] || { icon: 'bell', tone: 'neutral' };
      return { icon: meta.icon, tone: meta.tone, title: escapeText(e.summary), when: relTime(e.created_at), who: e.actor || 'System' };
    });
  },

  async donationMix() {
    if (!bridge) return SAMPLE_DONATION_MIX;
    return call(() => bridge.dashboard['donation-mix']());
  },

  async monthlyDonations() {
    if (!bridge) return SAMPLE_MONTHLY_DONATIONS;
    const rows = await call(() => bridge.dashboard['monthly-donations']({ months: 6 }));
    return rows.map((r) => ({
      month: new Date(r.ym + '-01T00:00:00').toLocaleString('en-US', { month: 'short' }),
      amount: Math.round(Number(r.amount) / 1000),
    }));
  },

  /* ---- donors ---- */
  async donors() {
    if (!bridge) return SAMPLE_DONORS;
    const rows = await call(() => bridge.donors.list({}));
    return rows.map((d) => ({
      donorId: d.donor_id,
      id: d.donor_code, name: d.name, type: d.donor_type, contact: d.contact_person || '—',
      email: d.email || '—', phone: d.phone || '—', address: d.address || '—',
      since: shortDate(d.created_at), donations: d.donations_count,
      total: peso(d.total_given), status: d.status,
    }));
  },

  /* ---- donor detail incl. raw fields for the edit form ---- */
  async donor(donorId) {
    if (!bridge) return null;
    const d = await call(() => bridge.donors.get({ donorId }));
    return d || null;
  },

  /* Lightweight donor list for form dropdowns (id + label only). */
  async donorOptions() {
    if (!bridge) return SAMPLE_DONORS.map((d) => ({ donorId: 1000 + SAMPLE_DONORS.indexOf(d), label: d.name }));
    const rows = await call(() => bridge.donors.list({ limit: 500 }));
    return rows
      .filter((d) => d.status === 'Active')
      .map((d) => ({ donorId: d.donor_id, label: d.name, type: d.donor_type }));
  },

  /* ---- categories ---- */
  async categories() {
    if (!bridge) {
      return ['School Supplies', 'Learning Materials', 'Art Supplies', 'Books & Toys', 'Kitchenware', 'Classroom Furniture']
        .map((name, i) => ({ categoryId: 1000 + i, name }));
    }
    return call(() => bridge.categories.list());
  },

  /* ---- donation detail (null when not found / preview mode) ---- */
  async donation(donationId) {
    if (!bridge) {
      const s = SAMPLE_DONATIONS.find((d) => d.code === String(donationId).padStart(14, 'DON-2026-'));
      return s ? { ...s, items: [] } : null;
    }
    const d = await call(() => bridge.donations.get({ donationId }));
    if (!d) return null;
    return {
      donationId: d.donation_id,
      code: d.donation_code,
      donorName: d.donor_name,
      type: d.donation_type,
      amount: d.amount,
      paymentMethod: d.payment_method,
      donationDate: d.donation_date,
      status: d.status,
      rejectionReason: d.rejection_reason,
      reviewedAt: d.reviewed_at,
      createdAt: d.created_at,
      items: (d.items || []).map((it) => ({
        description: it.description,
        categoryName: it.category_name || null,
        quantity: Number(it.quantity),
        unit: it.unit,
      })),
    };
  },

  /* ---- donations ---- */
  async donations() {
    if (!bridge) return SAMPLE_DONATIONS;
    const rows = await call(() => bridge.donations.list({}));
    return rows.map((d) => ({
      donationId: d.donation_id,
      donorId: d.donor_id,
      code: d.donation_code, donor: d.donor_name, type: d.donation_type,
      method: d.payment_method || '—',
      amount: d.donation_type === 'Monetary' ? peso(d.amount) : '—',
      items: d.item_count > 0 ? d.item_units + ' units / ' + d.item_count + ' lines' : '—',
      date: shortDate(d.donation_date), status: d.status,
    }));
  },

  /* ---- inventory ---- */
  async inventory() {
    if (!bridge) return SAMPLE_INVENTORY;
    const rows = await call(() => bridge.inventory.list({}));
    return rows.map((i) => ({
      inventoryId: i.inventory_id,
      sku: i.sku, item: i.item_name, category: i.category_name || 'Uncategorized',
      qty: Number(i.quantity_on_hand), unit: i.unit, condition: i.item_condition,
      updated: shortDate(i.updated_at), source: i.source_donation_code || '—',
    }));
  },

  /* ---- inventory movement history ---- */
  async inventoryMovements(inventoryId) {
    if (!bridge) return [];
    const rows = await call(() => bridge.inventory.movements({ inventoryId, limit: 50 }));
    return rows.map((m) => ({
      movementId: m.movement_id,
      movementType: m.movement_type,
      quantityDelta: Number(m.quantity_delta),
      reason: m.reason,
      donationCode: m.donation_code || null,
      distributionCode: m.distribution_code || null,
      actor: m.actor,
      createdAt: m.created_at,
    }));
  },

  /* ---- beneficiaries ---- */
  async beneficiaries() {
    if (!bridge) return SAMPLE_BENEFICIARIES.map((b) => ({ ...b, name: b.name, guardian: b.guardian || '—' }));
    const rows = await call(() => bridge.beneficiaries.list({}));
    return rows.map((b) => ({
      beneficiaryId: b.beneficiary_id,
      id: b.beneficiary_code, name: b.child_name, section: b.section || '—',
      age: b.birthdate ? Math.floor((Date.now() - new Date(b.birthdate)) / 31557600000) : '—',
      guardian: b.guardian_name || '—', benefitsReceived: Number(b.benefits_received),
      lastBenefit: b.last_benefit_date ? shortDate(b.last_benefit_date) : '—',
      status: b.status,
    }));
  },

  /* ---- distributions ---- */
  async distributions() {
    if (!bridge) return SAMPLE_DISTRIBUTIONS;
    const rows = await call(() => bridge.distributions.list({}));
    return rows.map((d) => ({
      distributionId: d.distribution_id,
      code: d.distribution_code, title: d.title,
      beneficiaries: Number(d.beneficiaries_count),
      items: d.items_summary || 'No items yet', date: shortDate(d.distribution_date),
      status: d.status, recordedBy: d.recorded_by_name,
    }));
  },

  /* ---- distribution detail (null when not found / preview mode) ---- */
  async distribution(distributionId) {
    if (!bridge) return null;
    const d = await call(() => bridge.distributions.get({ distributionId }));
    if (!d) return null;
    return d;
  },

  /* ---- blockchain page (read-only surface, Stage 3B) ---- */
  async ledger() {
    if (!bridge) return SAMPLE_LEDGER;
    const rows = await call(() => bridge.events.list({ limit: 8 }));
    return rows.map((e, idx) => ({
      seq: 100 - idx, ref: e.entity_type === 'donation' ? 'DON' : (e.entity_type === 'distribution' ? 'DIST' : 'EVT'),
      action: e.summary, when: shortDateTime(e.created_at), status: e.status === 'Local' ? 'Pending' : e.status,
      note: 'Event #' + e.event_id + ' — ledger entry queued for Merkle anchoring into the next submitted batch',
    }));
  },

  /* True wallet metadata from the approved store (never secrets, never paths). */
  async blockchainWalletStatus() {
    if (!bridge) {
      return { exists: false, corrupted: false, encryptionAvailable: false, address: null, createdAt: null };
    }
    return call(() => bridge.blockchain['wallet-status']());
  },

  /* True provider state — fails closed without rpc.json; no dial-out here. */
  async blockchainStatus() {
    if (!bridge) {
      return { connected: false, chainId: null, networkName: null, blockedReason: 'Browser preview — the main process owns chain access.', expectedChainId: '84532' };
    }
    return call(() => bridge.blockchain.status());
  },

  /* True contract deployment record from contract.json (read-only file read
     by the main process; deliberately NOT the provider/chain). */
  async blockchainContractStatus() {
    if (!bridge) {
      return { deployed: false, error: 'Browser preview — deployment records live with the desktop app.' };
    }
    return call(() => bridge.blockchain['contract-status']());
  },

  /* On-chain root READ through the approved anchor module. Fails closed with
     a labeled error when not deployed/configured — surfaced verbatim. */
  async blockchainReadRoot(root) {
    if (!bridge) throw new Error('Browser preview — chain reads require the desktop app.');
    return call(() => bridge.blockchain['read-root']({ root }));
  },

  /* Explicit provider connect — provider.initialize() on user action. */
  async blockchainConnect() {
    if (!bridge) throw new Error('Browser preview — chain access requires the desktop app.');
    return call(() => bridge.blockchain.connect());
  },

  /* ---- anchor batches (batch management for the Blockchain page) ---- */
  async anchorBatches() {
    if (!bridge) return [];
    return call(() => bridge.anchor['list-batches']({}));
  },

  async anchorBatchMembers(batchId) {
    if (!bridge) return [];
    return call(() => bridge.anchor['batch-members']({ batchId }));
  },

  async anchorVerifyBatch(batchId) {
    if (!bridge) throw new Error('Browser preview — verification requires the desktop app.');
    return call(() => bridge.anchor['verify-batch']({ batchId }));
  },

  async anchorPlanBatch() {
    if (!bridge) throw new Error('Browser preview — batch creation requires the desktop app.');
    return call(() => bridge.anchor.plan({}));
  },

  async anchorSubmitBatch(batchId) {
    if (!bridge) throw new Error('Browser preview — submission requires the desktop app.');
    return call(() => bridge.anchor.submit({ batchId }));
  },

  /* ---- reports ---- */
  async reports() {
    if (!bridge) return SAMPLE_REPORTS;
    const rows = await call(() => bridge.reports.list({}));
    return rows.map((r) => ({
      id: r.report_code, name: r.report_name, period: r.period_label || '—',
      generated: shortDate(r.generated_at), format: r.format,
    }));
  },

  /* ---- global search ----
     Aggregates the three already-whitelisted read channels. No new IPC
     channel is added: donors:list / donations:list / inventory:list all
     take a `search` argument.

     Privacy: only the fields needed to RECOGNISE a result are returned —
     never a donor's contact details (email, phone, address, contact
     person, notes). Beneficiaries and distributions are deliberately not
     searched at all: child records carry consent/anonymisation rules and
     must not surface in a global picker.

     One failing domain never sinks the others: each channel is settled
     independently, and a rejected channel becomes an empty group plus an
     entry in `errors`. */
  async globalSearch(term) {
    const q = String(term || '').trim();
    const result = { term: q, total: 0, donors: [], donations: [], items: [], truncated: { donors: false, donations: false, items: false }, errors: [] };
    if (!q) return result;
    if (!bridge) {
      result.errors.push({ type: 'search', message: 'Search needs the desktop app.' });
      return result;
    }

    const CAP = 5;
    const settled = await Promise.allSettled([
      call(() => bridge.donors.list({ search: q, limit: CAP + 1 })),
      call(() => bridge.donations.list({ search: q, limit: CAP + 1 })),
      call(() => bridge.inventory.list({ search: q, limit: CAP + 1 })),
    ]);

    const take = (value, map) => {
      const rows = value.slice(0, CAP).map(map);
      return { rows, truncated: value.length > CAP };
    };

    const [donorsR, donationsR, itemsR] = settled;

    if (donorsR.status === 'fulfilled') {
      const { rows, truncated } = take(donorsR.value, (d) => ({
        donorId: Number(d.donor_id), code: d.donor_code, name: d.name, type: d.donor_type,
      }));
      result.donors = rows;
      result.truncated.donors = truncated;
    } else {
      result.errors.push({ type: 'donors', message: errorText(donorsR.reason) });
    }

    if (donationsR.status === 'fulfilled') {
      const { rows, truncated } = take(donationsR.value, (d) => ({
        donationId: Number(d.donation_id), code: d.donation_code, donor: d.donor_name,
        type: d.donation_type, date: shortDate(d.donation_date), status: d.status,
      }));
      result.donations = rows;
      result.truncated.donations = truncated;
    } else {
      result.errors.push({ type: 'donations', message: errorText(donationsR.reason) });
    }

    if (itemsR.status === 'fulfilled') {
      const { rows, truncated } = take(itemsR.value, (i) => ({
        inventoryId: Number(i.inventory_id), sku: i.sku, item: i.item_name,
        category: i.category_name || 'Uncategorized',
        qty: Number(i.quantity_on_hand), unit: i.unit,
      }));
      result.items = rows;
      result.truncated.items = truncated;
    } else {
      result.errors.push({ type: 'items', message: errorText(itemsR.reason) });
    }

    result.total = result.donors.length + result.donations.length + result.items.length;
    return result;
  },

  /* ---- settings ---- */
  async organization() {
    if (!bridge) return { name: SAMPLE_META.orgName, address: 'Sample Address, Metro Manila', contact_number: '+63 900 000 0000' };
    return call(() => bridge.settings['get-organization']()) || { name: '', address: '', contact_number: '' };
  },

  async preferences() {
    if (!bridge) return { 'ui.compactTables': '1', 'ui.showSampleBanners': '1' };
    const rows = await call(() => bridge.settings['get-preferences']({ keys: [] }));
    const out = {};
    for (const r of rows) out[r.pref_key] = r.pref_value;
    return out;
  },

  /* ---- account: the single actor (users row 1) whose name appears in the
     sidebar/topbar. Preview mode shows the same neutral default the shell
     ships with. Password/username/role are never editable here. ---- */
  async account() {
    if (!bridge) return { user_id: 1, username: 'single-actor', full_name: 'Single Actor (system)', role: 'admin' };
    return call(() => bridge.settings['get-account']());
  },

  /* ---- backup & restore (checked facts only; dialogs live in main) ---- */
  async backupInfo() {
    if (!bridge) {
      return { databasePath: '%APPDATA%\\EduLedger\\eduledger.db', backupFolder: '%APPDATA%\\EduLedger\\backups', backups: [] };
    }
    return call(() => bridge.backup.info());
  },

  /* ---- activity log: RAW event rows (Stage B, read-only) ----
     Unlike activity(), which maps to dashboard-feed shapes, this passes the
     real events:list fields through untouched so the log shows exactly what
     the events API returns. */
  async activityLog(limit = 200) {
    if (!bridge) return [];
    return call(() => bridge.events.list({ limit }));
  },
};

/* ==========================================================================
   ACTIONS — writes. In preview mode they reject with a clear message.
   ========================================================================== */

function needBridge() {
  if (!bridge) throw new Error('Browser preview mode — connect the desktop app to make changes.');
}

export const actions = {
  donors: {
    create: (payload) => { needBridge(); return call(() => bridge.donors.create(payload)); },
    update: (donorId, fields) => { needBridge(); return call(() => bridge.donors.update({ donorId, ...fields })); },
  },
  donations: {
    create: (payload) => { needBridge(); return call(() => bridge.donations.create(payload)); },
    approve: (donationId) => { needBridge(); return call(() => bridge.donations.approve({ donationId })); },
    reject: (donationId, reason) => { needBridge(); return call(() => bridge.donations.reject({ donationId, reason })); },
  },
  inventory: {
    adjust: (inventoryId, newQuantity, reason) => { needBridge(); return call(() => bridge.inventory.adjust({ inventoryId, newQuantity, reason })); },
    createManual: (payload) => { needBridge(); return call(() => bridge.inventory['create-manual'](payload)); },
  },
  beneficiaries: {
    enroll: (payload) => { needBridge(); return call(() => bridge.beneficiaries.enroll(payload)); },
    setState: (beneficiaryId, status) => { needBridge(); return call(() => bridge.beneficiaries['set-state']({ beneficiaryId, status })); },
  },
  distributions: {
    create: (payload) => { needBridge(); return call(() => bridge.distributions.create(payload)); },
    complete: (distributionId) => { needBridge(); return call(() => bridge.distributions.complete({ distributionId })); },
    cancel: (distributionId) => { needBridge(); return call(() => bridge.distributions.cancel({ distributionId })); },
  },
  settings: {
    saveOrganization: (payload) => { needBridge(); return call(() => bridge.settings['save-organization'](payload)); },
    savePreferences: (pairs) => { needBridge(); return call(() => bridge.settings['save-preferences']({ pairs })); },
    saveAccount: (fullName) => { needBridge(); return call(() => bridge.settings['save-account']({ fullName })); },
  },
  backup: {
    create: () => { needBridge(); return call(() => bridge.backup.create()); },
    pickBackup: () => { needBridge(); return call(() => bridge.backup['pick-backup']()); },
    restore: (path) => { needBridge(); return call(() => bridge.backup.restore({ path })); },
  },
  export: {
    donations: (filter) => { needBridge(); return call(() => bridge.export.donations({ filter: filter || null })); },
    distributions: (filter) => { needBridge(); return call(() => bridge.export.distributions({ filter: filter || null })); },
  },
};

/* ---- meta for page shells ---- */
export const meta = async () => {
  if (!bridge) return SAMPLE_META;
  const org = await call(() => bridge.settings['get-organization']());
  return { orgName: org ? org.name : 'EduLedger', preset: 'Live database', generated: shortDate(new Date().toISOString()) };
};

function errorText(err) {
  return String((err && err.message) ? err.message : err || 'Search failed.');
}

function escapeText(v) {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
