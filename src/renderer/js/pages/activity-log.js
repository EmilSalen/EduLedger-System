/* ==========================================================================
   EduLedger — Activity Log page (Stage B)
   READ-ONLY view of the events table through the existing events:list IPC.
   No writers, no new channels, no schema interaction. Blockchain status and
   batch info come from the real events.status / batch_id / anchor_tx_hash
   columns — nothing is derived or invented here.
   ========================================================================== */

import { Icons } from '../icons.js';
import { card, table, badge, sampleBanner, toast, escapeHtml } from '../components/ui.js';
import { data, isLive, shortDateTime } from '../data/api.js';

/* Friendly labels for the 8 event types the catalogue actually defines.
   Anything unknown falls back to the raw event_type — statuses/labels are
   never invented for types that don't exist. */
const TYPE_LABELS = {
  'donation.created': 'Donation recorded',
  'donation.approved': 'Donation approved',
  'donation.rejected': 'Donation rejected',
  'distribution.planned': 'Distribution planned',
  'distribution.completed': 'Distribution completed',
  'distribution.cancelled': 'Distribution cancelled',
  'inventory.adjusted': 'Inventory adjusted',
  'donor.registered': 'Donor registered',
};

/* Local | Anchored | Verified — the only status values the schema CHECK
   constraint allows. Anything else would be a schema violation, so an
   unknown value degrades to the raw text, never a fabricated tone. */
const STATUS_TONES = {
  Local: 'amber',
  Anchored: 'indigo',
  Verified: 'green',
};

const TYPE_ICONS = {
  'donation.*': 'donations',
  'distribution.*': 'distributions',
  'inventory.adjusted': 'inventory',
  'donor.registered': 'donors',
};

export async function render(el) {
  /* Loading state renders first, synchronously, before any await. */
  el.innerHTML = `
    <header class="page-header">
      <div class="page-header__text">
        <h1 class="page-header__title">Activity Log</h1>
        <p class="page-header__subtitle">View recorded activities and blockchain verification status across EduLedger.</p>
      </div>
      <div class="page-header__actions">
        <button class="btn btn--secondary" data-action="refresh" disabled>${Icons.refresh} Refresh</button>
      </div>
    </header>

    <section class="section">
      <div class="sample-banner" style="margin-bottom:18px">
        ${Icons.info}
        <span>Activity Log displays activities currently recorded by EduLedger. It does not represent a complete audit trail. Some actions, including beneficiary changes, donor profile edits, manual inventory intake, and settings changes, may not appear.</span>
      </div>
      ${card({
      title: 'Recorded activities',
      sub: 'Loading…',
      body: `<div class="empty"><div class="empty__icon">${Icons.clock}</div><div class="empty__title">Loading activities…</div></div>`,
    })}
    </section>`;

  const refreshBtn = el.querySelector('[data-action="refresh"]');
  const cardEl = el.querySelector('.section .card');
  const subEl = el.querySelector('.section .card__sub');
  const bodyEl = el.querySelector('.section .card__body');

  let batchesById = new Map();

  async function loadBatches() {
    /* Read-only batch info for the Batch ID column. Failure is non-fatal —
       the ledger renders without batch labels rather than erroring out. */
    if (!isLive) return;
    try {
      const rows = await data.anchorBatches();
      batchesById = new Map((rows || []).map((b) => [b.batch_id, b]));
    } catch { batchesById = new Map(); }
  }

  function batchFor(ev) {
    if (ev.batch_id == null) return null;
    return batchesById.get(ev.batch_id) || null;
  }

  function typeLabel(t) {
    return TYPE_LABELS[t] || t;
  }

  function typeIcon(t) {
    if (TYPE_ICONS[t]) return TYPE_ICONS[t];
    const prefix = t.split('.')[0];
    return TYPE_ICONS[`${prefix}.*`] || 'doc';
  }

  function entityCell(ev) {
    return `<span class="badge badge--outline">${escapeHtml(ev.entity_type)}</span>`
      + (ev.entity_id != null ? ` <span class="muted">#${escapeHtml(String(ev.entity_id))}</span>` : '');
  }

  async function load() {
    refreshBtn.disabled = true;
    subEl.textContent = 'Loading…';
    bodyEl.innerHTML = `<div class="empty"><div class="empty__icon">${Icons.clock}</div><div class="empty__title">Loading activities…</div></div>`;

    try {
      await loadBatches();
      const rows = isLive ? await data.activityLog(200) : [];

      if (!isLive) {
        subEl.textContent = 'Browser preview — run the desktop app for recorded activities';
        bodyEl.innerHTML = sampleBanner('Settings and pages show fabricated placeholders in browser preview. Run the desktop app to see recorded activities.');
        refreshBtn.disabled = false;
        return;
      }

      if (!rows.length) {
        subEl.textContent = '0 activities recorded';
        bodyEl.innerHTML = table({
          columns: [
            { label: 'Event ID', key: 'eventId' },
            { label: 'Activity', key: 'activity' },
            { label: 'Entity', key: 'entity' },
            { label: 'Date & time', key: 'when' },
            { label: 'Blockchain status', key: 'chain' },
            { label: 'Batch ID', key: 'batch' },
          ],
          rows: [],
          empty: 'No activities have been recorded yet. Activities appear here as donations, distributions, inventory adjustments, and donor registrations are processed.',
        });
        refreshBtn.disabled = false;
        return;
      }

      subEl.textContent = `${rows.length} most recent activities`;
      bodyEl.innerHTML = table({
        columns: [
          { label: 'Event ID', key: 'eventId' },
          { label: 'Activity', render: (r) => `<div class="table__person-name"><span class="stat__icon stat__icon--${r.tone}" style="width:24px;height:24px;margin-right:8px;vertical-align:middle">${Icons[r.icon] || Icons.doc}</span>${escapeHtml(r.activity)}</div>` },
          { label: 'Entity', render: (r) => r.entity },
          { label: 'Date & time', key: 'when' },
          { label: 'Blockchain status', render: (r) => r.chain },
          { label: 'Batch ID', render: (r) => r.batch },
        ],
        rows: rows.map((ev) => {
          const b = batchFor(ev);
          return {
            eventId: `#${ev.event_id}`,
            tone: STATUS_TONES[ev.status] || 'neutral',
            icon: typeIcon(ev.event_type),
            activity: typeLabel(ev.event_type),
            entity: entityCell(ev),
            when: escapeHtml(shortDateTime(ev.created_at).replace('T', ' ')),
            chain: badge(ev.status),
            batch: b
              ? `<span class="badge badge--outline">Batch ${ev.batch_id}</span> <span class="muted" style="font-size:var(--fs-sm)">${escapeHtml(b.status)}</span>`
              : (ev.batch_id != null ? `<span class="badge badge--outline">Batch ${escapeHtml(String(ev.batch_id))}</span>` : '<span class="muted">—</span>'),
          };
        }),
        empty: 'No activities recorded.',
      });
      refreshBtn.disabled = false;
    } catch (err) {
      subEl.textContent = 'Could not load activities';
      bodyEl.innerHTML = `
        <div class="empty" role="alert">
          <div class="empty__icon">${Icons.alert}</div>
          <div class="empty__title">Could not load activities</div>
          <div class="empty__text">${escapeHtml(err.message)}</div>
          <button class="btn btn--primary" data-action="retry">${Icons.refresh} Try again</button>
        </div>`;
      bodyEl.querySelector('[data-action="retry"]').addEventListener('click', () => load());
      refreshBtn.disabled = false;
    }
  }

  refreshBtn.addEventListener('click', () => {
    toast('Activity log refreshed.', 'info');
    load();
  });

  await load();
}
