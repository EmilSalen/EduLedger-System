/* ==========================================================================
   EduLedger — Dashboard page
   ========================================================================== */

import { Icons } from '../icons.js';
import { statCard, card, table, badge, codePill, timeline, progressRow, sampleBanner, toast, escapeHtml } from '../components/ui.js';
import { data, meta, isLive } from '../data/api.js';

function greeting() {
  const h = new Date().getHours();
  if (h < 12) return 'Good morning';
  if (h < 18) return 'Good afternoon';
  return 'Good evening';
}

export async function render(el) {
  const [stats, donations, activity, mix, monthly, org] = await Promise.all([
    data.stats(), data.donations(), data.activity(6), data.donationMix(), data.monthlyDonations(), meta(),
  ]);

  const recentDonationRows = donations.slice(0, 6).map((d) => ({
    code: codePill(d.code),
    donor: escapeHtml(d.donor),
    type: `<span class="badge badge--${d.type === 'Monetary' ? 'teal' : 'neutral'}">${d.type}</span>`,
    amount: d.amount === '—' ? `<span class="faint">in-kind</span>` : escapeHtml(d.amount),
    items: d.items === '—' ? '<span class="faint">—</span>' : escapeHtml(d.items),
    status: badge(d.status),
  }));

  const mixTotal = mix.reduce((s, m) => s + Number(m.value), 0) || 1;
  const mixRows = mix.slice(0, 5).map((m, i) =>
    progressRow({
      label: m.label,
      value: Math.round((Number(m.value) / mixTotal) * 100),
      caption: m.unit === 'peso' ? Number(m.value).toLocaleString('en-US') : `${Math.round((Number(m.value) / mixTotal) * 100)}%`,
      fill: ['fill--teal', '', 'fill--amber', 'fill--green'][i % 4],
    })
  ).join('');

  const maxMonthly = Math.max(...monthly.map((m) => m.amount), 1);
  const monthlyBars = monthly.map((m) => {
    const pct = Math.round((m.amount / maxMonthly) * 100);
    return `
      <div class="bar-col" title="${escapeHtml(m.month)} — ₱${m.amount}k">
        <div class="bar-col__track">
          <div class="bar-col__fill" style="height:${Math.max(pct, 6)}%"></div>
        </div>
        <div class="bar-col__label">${escapeHtml(m.month)}</div>
      </div>`;
  }).join('');

  const banner = isLive
    ? ''
    : sampleBanner('You are viewing the UI preview with fabricated numbers. Real figures appear once the database stage is connected.');

  el.innerHTML = `
    ${banner}

    <header class="page-header">
      <div class="page-header__text">
        <h1 class="page-header__title">${greeting()}, ${escapeHtml(org.orgName)}</h1>
        <p class="page-header__subtitle">Donations received, stock on hand, and what still needs your review — all figures live from the database.</p>
      </div>
      <div class="page-header__actions">
        <button class="btn btn--secondary" data-action="export">${Icons.download} Export</button>
        <button class="btn btn--primary" data-action="new-donation">${Icons.plus} Record donation</button>
      </div>
    </header>

    <section class="section">
      <div class="grid grid--stats">
        ${statCard({ label: 'Total donations', value: stats.totalDonations.value, icon: 'peso', tone: 'indigo', delta: isLive ? undefined : stats.totalDonations.delta, dir: 'up', note: stats.totalDonations.note })}
        ${statCard({ label: 'Active donors', value: stats.activeDonors.value, icon: 'donors', tone: 'green', delta: isLive ? undefined : stats.activeDonors.delta, dir: 'up', note: stats.activeDonors.note })}
        ${statCard({ label: 'Inventory items', value: stats.inventoryItems.value, icon: 'box', tone: 'teal', delta: isLive ? undefined : stats.inventoryItems.delta, dir: 'up', note: stats.inventoryItems.note })}
        ${statCard({ label: 'Pending verifications', value: stats.pendingVerifications.value, icon: 'clockAlert', tone: 'amber', delta: isLive ? undefined : stats.pendingVerifications.delta, dir: 'down', note: stats.pendingVerifications.note })}
      </div>
    </section>

    <section class="section">
      <div class="grid grid--2-1">
        ${card({
          title: 'Recent donations',
          sub: isLive ? 'Live records — newest first' : 'Sample records — newest first',
          actions: `<a class="btn btn--ghost btn--sm" href="#/donations">View all ${Icons.arrowRight}</a>`,
          body: table({
            columns: [
              { key: 'code', label: 'Reference' },
              { key: 'donor', label: 'Donor' },
              { key: 'type', label: 'Type' },
              { key: 'amount', label: 'Amount', num: true },
              { key: 'items', label: 'Items' },
              { key: 'status', label: 'Status' },
            ],
            rows: recentDonationRows,
          }),
        })}

        <div class="stack gap-5">
          ${card({
            title: 'Donation mix',
            sub: isLive ? 'Units donated by category' : 'Share by type — sample period',
            body: `<div class="stack gap-4">${mixRows}</div>`,
          })}
          ${card({
            title: 'Monthly donated value',
            sub: isLive ? '₱ thousands — last 6 months' : '₱ thousands — sample data',
            body: `<div class="bars">${monthlyBars}</div>`,
          })}
        </div>
      </div>
    </section>

    <section class="section">
      <div class="grid grid--2-1">
        ${card({
          title: 'Recent activity',
          sub: isLive ? 'Live system events' : 'System events — sample feed',
          actions: `<button class="btn btn--ghost btn--sm" data-action="refresh">${Icons.refresh} Refresh</button>`,
          body: timeline(activity),
        })}

        ${card({
          title: 'Quick actions',
          sub: 'Common tasks',
          body: `
            <div class="stack gap-3">
              <button class="btn btn--secondary btn--block" data-action="new-donor" style="justify-content:flex-start">${Icons.donors} Register a donor</button>
              <button class="btn btn--secondary btn--block" data-action="new-distribution" style="justify-content:flex-start">${Icons.truck} Plan a distribution</button>
              <button class="btn btn--secondary btn--block" data-action="beneficiaries" style="justify-content:flex-start">${Icons.beneficiaries} Enroll a beneficiary</button>
              <button class="btn btn--secondary btn--block" data-action="verify" style="justify-content:flex-start">${Icons.shieldCheck} Check chain status</button>
              <button class="btn btn--secondary btn--block" data-action="reports" style="justify-content:flex-start">${Icons.reports} Open reports</button>
            </div>`,
        })}
      </div>
    </section>
  `;

  /* ---- interactions ---- */
  el.querySelectorAll('[data-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const map = {
        'export': ['success', 'Export is a preview action — report generation arrives with the Reports stage.'],
        'verify': ['info', ''],
        'reports': ['info', ''],
        'refresh': ['success', isLive ? 'Activity feed refreshed from the database.' : 'Activity feed refreshed (sample feed — no backend yet).'],
      };
      const action = btn.dataset.action;
      const [type, msg] = map[action] || ['info', 'Preview action.'];
      if (msg) toast(msg, type);
      if (action === 'reports') location.hash = '#/reports';
      if (action === 'verify') location.hash = '#/blockchain';
      if (isLive) {
        if (action === 'new-donation') location.hash = '#/donations?new=donation';
        if (action === 'new-donor') location.hash = '#/donors?new=donor';
        if (action === 'new-distribution') location.hash = '#/distributions?new=distribution';
        if (action === 'beneficiaries') location.hash = '#/beneficiaries?new=beneficiary';
      } else if (action === 'new-donation' || action === 'new-donor' || action === 'new-distribution' || action === 'beneficiaries') {
        toast('Browser preview — run the desktop app to record data.', 'info');
      }
    });
  });
}
