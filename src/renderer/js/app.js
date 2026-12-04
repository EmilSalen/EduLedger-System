/* ==========================================================================
   EduLedger — App bootstrap
   Wires icons into static shell markup, loads pages, starts the router.
   ========================================================================== */

import { Icons } from './icons.js';
import { navigate, registerRoute, startRouter } from './router.js';
import { toast, openModal, closeModal, escapeHtml, initialsFor, roleLabel } from './components/ui.js';
import { data, actions, isLive } from './data/api.js';

/* The raw preload bridge — app.js needs it for lightweight count queries that
   would be wasteful to map through the data layer. Everything else goes
   through data/*.api.js. */
const bridge = (typeof window !== 'undefined' && window.eduledger) ? window.eduledger : null;

import * as dashboard from './pages/dashboard.js';
import * as donors from './pages/donors.js';
import * as donations from './pages/donations.js';
import * as inventory from './pages/inventory.js';
import * as beneficiaries from './pages/beneficiaries.js';
import * as distributions from './pages/distributions.js';
import * as blockchain from './pages/blockchain.js';
import * as activityLog from './pages/activity-log.js';
import * as reports from './pages/reports.js';
import * as settings from './pages/settings.js';

const PAGES = {
  dashboard, donors, donations, inventory, beneficiaries,
  distributions, blockchain, 'activity-log': activityLog, reports, settings,
};

/* ---- Inject icons into the static shell ---- */
for (const el of document.querySelectorAll('[data-icon]')) {
  el.innerHTML = Icons[el.dataset.icon] || '';
}

document.getElementById('brandMark').innerHTML = Icons.book;
document.getElementById('sidebarToggle').innerHTML = Icons.menu;
document.getElementById('notificationsBtn').innerHTML =
  `${Icons.bell}<span class="icon-btn__dot"></span>`;
document.getElementById('helpBtn').innerHTML = Icons.help;

/* ---- Sidebar collapse ---- */
document.getElementById('sidebarToggle').addEventListener('click', () => {
  document.getElementById('shell').classList.toggle('is-collapsed');
});

/* ---- Global search: Ctrl+K focuses the box; Enter runs the search ----
   The search covers donors, donations, and stock items only. Every result
   row shows the minimum needed to recognise the record — a donor's contact
   details are never displayed. Selecting a result navigates to its page. */
const searchInput = document.getElementById('globalSearch');

const SEARCH_RESULT_GROUPS = [
  {
    key: 'donors', label: 'Donors', page: 'donors', empty: 'No donors matched.',
    rows: (r) => [
      { key: 'Name', value: r.name },
      { key: 'Type', value: r.type },
      { key: 'Reference', value: r.code },
    ],
  },
  {
    key: 'donations', label: 'Donations', page: 'donations', empty: 'No donations matched.',
    rows: (r) => [
      { key: 'Donor', value: r.donor },
      { key: 'Type', value: r.type },
      { key: 'Reference', value: r.code },
    ],
  },
  {
    key: 'items', label: 'Items', page: 'inventory', empty: 'No items matched.',
    rows: (r) => [
      { key: 'Item', value: r.item },
      { key: 'Category', value: r.category },
      { key: 'In stock', value: r.qty + ' ' + (r.unit || '') },
    ],
  },
];

function searchResultRow(group, row) {
  const pairs = group.rows(row).filter((p) => p.value !== null && p.value !== undefined && p.value !== '');
  return `
    <button class="kv-list__row" data-goto="${group.page}" type="button" style="width:100%; text-align:left; align-items:baseline;">
      <span class="kv-list__key">${escapeHtml(pairs[0] ? pairs[0].value : '')}</span>
      <span class="kv-list__value">${escapeHtml(pairs.slice(1).map((p) => p.value).join(' · '))}</span>
    </button>`;
}

function renderSearchResults(res) {
  const term = res.term;
  if (!res.total) {
    const reason = res.errors.length
      ? 'Some record types could not be searched.'
      : `No matches for “${term}”.`;
    return `
      <div class="empty">
        <div class="empty__title">${escapeHtml(reason)}</div>
        <div class="empty__text">${escapeHtml(
          'Search covers donor names, donation references, and stock item names.'
        )}</div>
      </div>`;
  }

  const blocks = [];
  for (const group of SEARCH_RESULT_GROUPS) {
    const rows = res[group.key] || [];
    if (!rows.length) continue;
    blocks.push(`
      <div class="stack gap-1" style="margin-bottom: var(--sp-4);">
        <div class="stat__label" style="padding-bottom: var(--sp-1);">${escapeHtml(group.label)} (${rows.length}${res.truncated[group.key] ? '+' : ''})</div>
        <div class="kv-list">
          ${rows.map((r) => searchResultRow(group, r)).join('')}
        </div>
      </div>`);
  }

  const errorNote = res.errors.length
    ? `<div class="empty__text" style="text-align:left; margin-top: var(--sp-3);">${escapeHtml(
        'Could not search: ' + res.errors.map((e) => e.type).join(', ') + '.'
      )}</div>`
    : '';

  return `<div>${blocks.join('')}${errorNote}</div>`;
}

searchInput.addEventListener('keydown', async (e) => {
  if (e.key !== 'Enter') return;
  const term = searchInput.value.trim();
  if (!term) return;

  let res;
  try {
    res = await data.globalSearch(term);
  } catch (err) {
    toast('Search failed: ' + (err && err.message ? err.message : 'unexpected error'), 'error');
    return;
  }

  openModal({
    title: 'Search results',
    sub: `Matches for “${escapeHtml(term)}”`,
    wide: true,
    body: renderSearchResults(res),
    footer: `<button class="btn btn--secondary" data-close>Close</button>`,
    onOpen(overlay) {
      overlay.querySelector('[data-close]').addEventListener('click', closeModal);
      overlay.querySelectorAll('[data-goto]').forEach((btn) => {
        btn.addEventListener('click', () => {
          closeModal();
          navigate(btn.dataset.goto);
        });
      });
    },
  });
});

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    searchInput.focus();
    searchInput.select();
  }
});

/* ---- Notifications popover (live events in the app, sample in preview) ---- */
document.getElementById('notificationsBtn').addEventListener('click', async () => {
  let items;
  if (isLive) {
    try {
      const events = await data.activity(6);
      items = events.map((n) => `
        <div class="timeline__item">
          <div class="timeline__marker timeline__marker--${n.tone}">${Icons[n.icon] || Icons.bell}</div>
          <div class="timeline__body">
            <div class="timeline__title">${n.title}</div>
            <div class="timeline__meta"><span>${escapeHtml(n.when)}</span></div>
          </div>
        </div>`).join('');
    } catch {
      items = `<div class="timeline__item"><div class="timeline__body"><div class="timeline__title">Could not load events.</div></div></div>`;
    }
  } else {
    items = `<div class="timeline__item"><div class="timeline__body"><div class="timeline__title">Browser preview — run the desktop app for live notifications.</div></div></div>`;
  }

  openModal({
    title: 'Notifications',
    sub: isLive ? 'Latest system events.' : 'Run the desktop app to see live system events.',
    body: `<div class="timeline">${items}</div>`,
    footer: `<button class="btn btn--secondary" data-close>Close</button>`,
    onOpen(overlay) {
      overlay.querySelector('[data-close]').addEventListener('click', closeModal);
    },
  });
});

document.getElementById('helpBtn').addEventListener('click', () => {
  openModal({
    title: 'About EduLedger',
    sub: 'School Donation and Distribution Management System',
    body: `
      <p style="margin-bottom: 12px;">
        ${isLive
          ? 'Connected to the <strong>local SQLite database</strong> through the Electron main process. Blockchain verification runs on the Base Sepolia test network from the Blockchain Verification page.'
          : 'This is the <strong>UI preview</strong>. All data is sample data; run the desktop app to use the real database.'}
      </p>
      <hr class="divider" style="margin: 14px 0;" />
      <div class="kv-list">
        <div class="kv-list__row"><span class="kv-list__key">Version</span><span class="kv-list__value">0.1.0</span></div>
        <div class="kv-list__row"><span class="kv-list__key">Data</span><span class="kv-list__value">${isLive ? 'SQLite (live)' : 'Sample only'}</span></div>
        <div class="kv-list__row"><span class="kv-list__key">Blockchain</span><span class="kv-list__value">Base Sepolia test network</span></div>
      </div>`,
    footer: `<button class="btn btn--primary" data-close>Got it</button>`,
    onOpen(overlay) {
      overlay.querySelector('[data-close]').addEventListener('click', closeModal);
    },
  });
});

document.getElementById('profileBtn').addEventListener('click', () => {
  openAccountModal();
});

document.getElementById('userButton').addEventListener('click', () => {
  navigate('settings');
});

/* ---- Account identity (single actor, users row 1) ----
   The DB row owns the name shown in the sidebar and topbar; the static
   shell only carries a neutral default until this loader runs. Silent on
   failure — the shell works without it (same discipline as nav counts). */
function applyAccountIdentity(account) {
  if (!account || !account.full_name) return;
  const name = String(account.full_name);
  const initials = initialsFor(name);
  const role = roleLabel(account.role);
  const sidebarAvatar = document.getElementById('sidebarAvatar');
  const topbarAvatar = document.getElementById('topbarAvatar');
  const sidebarName = document.getElementById('sidebarUserName');
  const topbarName = document.getElementById('topbarUserName');
  const sidebarRole = document.getElementById('sidebarUserRole');
  const topbarRole = document.getElementById('topbarUserRole');
  if (sidebarAvatar) sidebarAvatar.textContent = initials;
  if (topbarAvatar) topbarAvatar.textContent = initials;
  if (sidebarName) sidebarName.textContent = name;
  if (topbarName) topbarName.textContent = name;
  if (sidebarRole) sidebarRole.textContent = role;
  if (topbarRole) topbarRole.textContent = role;
}

async function refreshAccountIdentity() {
  if (!isLive) return;
  try {
    const res = await bridge.settings['get-account']();
    if (res && res.ok) applyAccountIdentity(res.data);
  } catch {
    /* identity is decoration — never block the shell */
  }
}
refreshAccountIdentity();

/* Settings-page saves re-render that page; this hook lets them sync the
   sidebar/topbar in the same tick without re-importing app.js. */
window.__eduledgerApplyAccount = applyAccountIdentity;

/* Renaming goes through settings:save-account and updates both chrome
   spots plus the Settings page field the next time it renders. */
function openAccountModal() {
  const current = document.getElementById('sidebarUserName');
  const known = current && current.textContent !== 'EduLedger' ? current.textContent : '';
  openModal({
    title: 'Account',
    sub: isLive ? 'Change the display name for this account.' : 'Run the desktop app to change the account name.',
    body: `
      <div class="field">
        <label class="field__label" for="acctName">Display name</label>
        <input class="input" id="acctName" value="${escapeHtml(known)}" ${isLive ? '' : 'disabled'} />
        <span class="field__hint">Shown in the sidebar and topbar. The username and role are fixed.</span>
      </div>
      <p class="muted" style="font-size:var(--fs-sm);min-height:18px" id="acctError"></p>`,
    footer: isLive
      ? `<button class="btn btn--secondary" data-close>Cancel</button>
         <button class="btn btn--primary" id="acctSaveBtn">Save</button>`
      : `<button class="btn btn--secondary" data-close>Close</button>`,
    onOpen(overlay) {
      overlay.querySelector('[data-close]').addEventListener('click', closeModal);
      const saveBtn = overlay.querySelector('#acctSaveBtn');
      if (!saveBtn) return;
      saveBtn.addEventListener('click', async () => {
        const input = overlay.querySelector('#acctName');
        const errEl = overlay.querySelector('#acctError');
        saveBtn.disabled = true;
        try {
          const saved = await actions.settings.saveAccount(input.value.trim());
          closeModal();
          applyAccountIdentity(saved);
          toast(`Display name saved: ${escapeHtml(saved.full_name)}.`, 'success');
        } catch (err) {
          errEl.textContent = err.message;
          saveBtn.disabled = false;
        }
      });
    },
  });
}

/* ---- Live sidebar counts (donors · donations · pending review) ----
   The static shell ships with hard-coded numbers; replace them with real
   counts from the database when the bridge is up. Silent on failure — the
   shell works without them. */
async function refreshNavCounts() {
  if (!isLive) return;
  try {
    const [donors, donations] = await Promise.all([
      bridge.donors.list({ limit: 500 }),
      bridge.donations.list({ limit: 500 }),
    ]);
    /* IPC handlers return {ok, data} envelopes — read the data property. */
    const donorsRows = Array.isArray(donors && donors.data) ? donors.data : [];
    const donationRows = Array.isArray(donations && donations.data) ? donations.data : [];
    const set = (route, value) => {
      const el = document.querySelector(`.nav-item[data-route="${route}"] .nav-item__count`);
      if (el) el.textContent = value;
    };
    set('donors', String(donorsRows.length));
    set('donations', String(donationRows.length));
  } catch {
    /* counts are decoration — never block the shell */
  }
}
refreshNavCounts();

/* ---- Register pages + start ---- */
for (const [name, module] of Object.entries(PAGES)) {
  registerRoute(name, module);
}

startRouter();
