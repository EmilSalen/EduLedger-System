/* ==========================================================================
   EduLedger — Reports page

   The two charts below are the live reporting surface. There is no report
   FILE generation in this build, so this page makes no promise of one: the
   archive card states plainly that no report files exist and points to the
   CSV exports that do exist (Donations, Distributions).
   ========================================================================== */

import { Icons } from '../icons.js';
import { card, sampleBanner, progressRow, emptyState, escapeHtml } from '../components/ui.js';
import { data, isLive } from '../data/api.js';

export async function render(el) {
  const [mix, monthly] = await Promise.all([data.donationMix(), data.monthlyDonations()]);

  const maxMonthly = Math.max(...monthly.map((m) => m.amount), 1);

  el.innerHTML = `
    ${isLive ? '' : sampleBanner()}

    <header class="page-header">
      <div class="page-header__text">
        <h1 class="page-header__title">Reports</h1>
        <p class="page-header__subtitle">Summaries for donors, auditors, and the school board. Both charts below run on live donation data.</p>
      </div>
    </header>

    <section class="section">
      <div class="grid grid--2">
        ${card({
          title: 'Donation mix',
          sub: isLive ? 'Units donated by category — live' : 'Share by type — sample period',
          body: `<div class="stack gap-4">
            ${(() => {
              const total = mix.reduce((s, m) => s + Number(m.value), 0) || 1;
              return mix.slice(0, 5).map((m, i) => progressRow({
                label: m.label,
                value: Math.round((Number(m.value) / total) * 100),
                caption: `${Math.round((Number(m.value) / total) * 100)}%`,
                fill: ['fill--teal', '', 'fill--amber', 'fill--green'][i % 4],
              })).join('');
            })()}
          </div>`,
        })}

        ${card({
          title: 'Donated value by month',
          sub: isLive ? '₱ thousands — last 6 months' : '₱ thousands — sample data',
          body: `<div class="bars">
            ${monthly.map((m) => {
              const pct = Math.round((m.amount / maxMonthly) * 100);
              return `
                <div class="bar-col" title="${escapeHtml(m.month)} — ₱${m.amount}k">
                  <div class="bar-col__track"><div class="bar-col__fill" style="height:${Math.max(pct, 6)}%"></div></div>
                  <div class="bar-col__label">${escapeHtml(m.month)}</div>
                </div>`;
            }).join('')}
          </div>`,
        })}
      </div>
    </section>

    <section class="section">
      ${card({
        title: 'Report files',
        sub: isLive ? 'This build does not generate report files' : 'Sample data — this build does not generate report files',
        body: emptyState({
          icon: 'doc',
          title: 'No report files yet',
          text: 'EduLedger does not create report files. To take records off the app, use the CSV export on a record page.',
          action: `<div class="row gap-2">
            <a class="btn btn--ghost btn--sm" href="#/donations">${Icons.download} Donations CSV</a>
            <a class="btn btn--ghost btn--sm" href="#/distributions">${Icons.download} Distributions CSV</a>
          </div>`,
        }),
      })}
    </section>
  `;
}
