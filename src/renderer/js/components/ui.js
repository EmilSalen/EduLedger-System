/* ==========================================================================
   EduLedger — Shared UI components
   Small helpers that return HTML strings. Pages compose them.
   ========================================================================== */

import { Icons } from '../icons.js';

/* --------------------------------------------------------------------------
   Badges
   -------------------------------------------------------------------------- */

const STATUS_TONES = {
  Active: 'green',
  Inactive: 'neutral',
  Pending: 'amber',
  Approved: 'green',
  Rejected: 'rose',
  Completed: 'green',
  Planned: 'indigo',
  Verified: 'green',
  New: 'indigo',
  Good: 'green',
  Fair: 'amber',
  'Low stock': 'rose',
  // batch lifecycle (Blockchain page) — additive, existing tones unchanged
  Submitted: 'amber',
  Confirmed: 'green',
  Failed: 'rose',
  Anchored: 'green',
};

export function badge(status) {
  const tone = STATUS_TONES[status] || 'neutral';
  return `<span class="badge badge--${tone}"><span class="badge__dot"></span>${escapeHtml(status)}</span>`;
}

/* --------------------------------------------------------------------------
   Code pill (ledger reference numbers)
   -------------------------------------------------------------------------- */

export function codePill(value) {
  return `<span class="code-pill">${escapeHtml(value)}</span>`;
}

/* --------------------------------------------------------------------------
   Avatar with initials
   -------------------------------------------------------------------------- */

const AVATAR_TONES = ['indigo', 'teal', 'green', 'amber', 'rose'];

export function avatar(name, size = '') {
  const initials = (name || '?')
    .split(/\s+/)
    .filter((w) => /[A-Za-zÀ-ž]/.test(w))
    .map((w) => w[0])
    .slice(0, 2)
    .join('')
    .toUpperCase();

  let hash = 0;
  for (let i = 0; i < (name || '').length; i++) hash = (hash * 31 + name.charCodeAt(i)) % 997;

  return `<span class="avatar ${size ? `avatar--${size}` : ''}" title="${escapeHtml(name)}">${escapeHtml(initials)}</span>`;
}

/* --------------------------------------------------------------------------
   Stat card
   -------------------------------------------------------------------------- */

export function statCard({ label, value, icon, tone = 'indigo', delta, dir = 'flat', note }) {
  const dirClass =
    dir === 'up' ? 'stat__delta--up' : dir === 'down' ? 'stat__delta--down' : 'stat__delta--flat';
  const deltaIcon = dir === 'up' ? 'trendUp' : dir === 'down' ? 'xCircle' : 'clock';

  return `
    <div class="stat stat--${tone}">
      <div class="stat__head">
        <span class="stat__label">${escapeHtml(label)}</span>
        <span class="stat__icon stat__icon--${tone}">${Icons[icon] || ''}</span>
      </div>
      <div class="stat__value">${escapeHtml(value)}</div>
      ${
        delta
          ? `<div class="stat__delta ${dirClass}">
               ${Icons[deltaIcon]}
               <span>${escapeHtml(delta)}</span>
               ${note ? `<span class="stat__delta-note">· ${escapeHtml(note)}</span>` : ''}
             </div>`
          : ''
      }
    </div>`;
}

/* --------------------------------------------------------------------------
   Card wrapper
   -------------------------------------------------------------------------- */

export function card({ title, sub, actions = '', body, footer }) {
  return `
    <section class="card">
      ${
        title
          ? `<header class="card__header">
               <div>
                 <h3 class="card__title">${title}</h3>
                 ${sub ? `<p class="card__sub">${sub}</p>` : ''}
               </div>
               ${actions ? `<div class="card__actions">${actions}</div>` : ''}
             </header>`
          : ''
      }
      <div class="card__body ${bodyHasTable(body) ? 'card__body--flush' : ''}">${body}</div>
      ${footer ? `<footer class="card__footer">${footer}</footer>` : ''}
    </section>`;
}

function bodyHasTable(body) {
  return /<div class="table-wrap">/.test(body || '');
}

/* --------------------------------------------------------------------------
   Table
   -------------------------------------------------------------------------- */

export function table({ columns, rows, empty }) {
  if (!rows || rows.length === 0) {
    return emptyState({ icon: 'doc', title: 'No records', text: empty || 'Nothing to show yet.' });
  }

  const head = columns
    .map((c) => `<th class="${c.num ? 'text-right' : ''}" ${c.width ? `style="width:${c.width}"` : ''}>${c.label}</th>`)
    .join('');

  const body = rows
    .map((row) => {
      const cells = columns
        .map((c) => {
          const raw = c.render ? c.render(row) : row[c.key];
          return `<td class="${c.num ? 'text-right table__num' : ''}">${raw ?? ''}</td>`;
        })
        .join('');
      return `<tr>${cells}</tr>`;
    })
    .join('');

  return `
    <div class="table-wrap">
      <table class="table">
        <thead><tr>${head}</tr></thead>
        <tbody>${body}</tbody>
      </table>
    </div>`;
}

/* --------------------------------------------------------------------------
   Empty state
   -------------------------------------------------------------------------- */

export function emptyState({ icon = 'doc', title, text, action }) {
  return `
    <div class="empty">
      <div class="empty__icon">${Icons[icon] || Icons.doc}</div>
      <div class="empty__title">${escapeHtml(title)}</div>
      ${text ? `<div class="empty__text">${escapeHtml(text)}</div>` : ''}
      ${action || ''}
    </div>`;
}

/* --------------------------------------------------------------------------
   Sample-data banner (used on every page that shows fabricated data)
   -------------------------------------------------------------------------- */

export function sampleBanner(text) {
  return `
    <div class="sample-banner">
      ${Icons.alert}
      <span><strong>Sample data.</strong> ${escapeHtml(text || 'All records on this page are fabricated placeholders for UI development — no real donors, donations, or transactions exist yet.')}</span>
    </div>`;
}

export function sampleTag() {
  return `<span class="sample-tag">Sample</span>`;
}

/* --------------------------------------------------------------------------
   Timeline (activity feed)
   -------------------------------------------------------------------------- */

export function timeline(items) {
  return `
    <div class="timeline">
      ${items
        .map(
          (it) => `
        <div class="timeline__item">
          <div class="timeline__marker timeline__marker--${it.tone || 'indigo'}">${Icons[it.icon] || Icons.clock}</div>
          <div class="timeline__body">
            <div class="timeline__title">${it.title}</div>
            <div class="timeline__meta">
              <span>${escapeHtml(it.when)}</span>
              ${it.who ? `<span>·</span><span>${escapeHtml(it.who)}</span>` : ''}
            </div>
          </div>
        </div>`
        )
        .join('')}
    </div>`;
}

/* --------------------------------------------------------------------------
   Progress bar row
   -------------------------------------------------------------------------- */

export function progressRow({ label, value, caption, fill = '' }) {
  return `
    <div class="progress">
      <div class="progress__head">
        <span class="progress__label">${escapeHtml(label)}</span>
        <span class="progress__value">${escapeHtml(caption || value + '%')}</span>
      </div>
      <div class="progress__track">
        <div class="progress__fill ${fill}" style="width:${escapeHtml(String(value))}%"></div>
      </div>
    </div>`;
}

/* --------------------------------------------------------------------------
   Modal
   -------------------------------------------------------------------------- */

export function openModal({ title, sub, body, footer, wide = false, onOpen }) {
  closeModal();

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="modal ${wide ? 'modal--wide' : ''}" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}">
      <header class="modal__header">
        <div>
          <h3 class="modal__title">${escapeHtml(title)}</h3>
          ${sub ? `<p class="modal__sub">${sub}</p>` : ''}
        </div>
        <button class="icon-btn modal__close" aria-label="Close dialog">${Icons.x}</button>
      </header>
      <div class="modal__body">${body}</div>
      ${footer ? `<footer class="modal__footer">${footer}</footer>` : ''}
    </div>`;

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeModal();
  });

  overlay.querySelector('.modal__close').addEventListener('click', closeModal);

  document.body.appendChild(overlay);

  const escHandler = (e) => {
    if (e.key === 'Escape') closeModal();
  };
  document.addEventListener('keydown', escHandler);
  overlay._escHandler = escHandler;

  if (onOpen) onOpen(overlay);
  return overlay;
}

export function closeModal() {
  const existing = document.querySelector('.modal-overlay');
  if (!existing) return;

  document.removeEventListener('keydown', existing._escHandler);
  existing.remove();
}

/* --------------------------------------------------------------------------
   Toasts
   -------------------------------------------------------------------------- */

function toastRegion() {
  let region = document.querySelector('.toast-region');
  if (!region) {
    region = document.createElement('div');
    region.className = 'toast-region';
    document.body.appendChild(region);
  }
  return region;
}

export function toast(message, type = 'info') {
  const iconName = type === 'success' ? 'checkCircle' : type === 'danger' ? 'xCircle' : 'info';
  const el = document.createElement('div');
  el.className = `toast toast--${type}`;
  el.innerHTML = `${Icons[iconName]}<span>${message}</span>`;

  toastRegion().appendChild(el);

  setTimeout(() => {
    el.classList.add('is-leaving');
    setTimeout(() => el.remove(), 220);
  }, 3200);
}

/* --------------------------------------------------------------------------
   HTML escaping helper — always escape user-ish strings
   -------------------------------------------------------------------------- */

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* --------------------------------------------------------------------------
   Account identity — derived labels for the single actor (users row 1).
   Kept next to avatar() so the initials logic stays identical everywhere.
   -------------------------------------------------------------------------- */

export function initialsFor(fullName) {
  return String(fullName || '')
    .split(/\s+/)
    .filter((w) => /[A-Za-zÀ-ž]/.test(w))
    .map((w) => w[0])
    .slice(0, 2)
    .join('')
    .toUpperCase() || 'EV';
}

export function roleLabel(role) {
  return role === 'admin' ? 'Administrator'
    : role === 'staff' ? 'Staff'
    : role === 'viewer' ? 'Viewer'
    : 'Account';
}
