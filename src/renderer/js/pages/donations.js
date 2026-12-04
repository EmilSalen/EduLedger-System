/* ==========================================================================
   EduLedger — Donations page
   ========================================================================== */

import { Icons } from '../icons.js';
import { card, table, badge, codePill, sampleBanner, emptyState, toast, openModal, closeModal, escapeHtml } from '../components/ui.js';
import { data, actions, isLive, peso } from '../data/api.js';

const PAYMENT_METHODS = ['Cash', 'Bank transfer', 'GCash', 'Other'];
const today = () => new Date().toISOString().slice(0, 10);

/* ---- Record donation modal: monetary toggle + physical item rows ---- */
export async function openRecordDonationModal(onSaved) {
  let donors, categories;
  try {
    [donors, categories] = await Promise.all([data.donorOptions(), data.categories()]);
  } catch (err) {
    toast(escapeHtml(err.message), 'danger');
    return;
  }
  if (!donors.length) {
    toast('Register a donor first — donations must belong to a donor.', 'info');
    return;
  }

  openModal({
    title: 'Record donation',
    sub: 'Saved as Pending until it is approved or rejected.',
    wide: true,
    body: `
      <div class="field">
        <label class="field__label" for="dnDonor">Donor *</label>
        <select class="select" id="dnDonor">
          ${donors.map((d) => `<option value="${d.donorId}">${escapeHtml(d.label)}</option>`).join('')}
        </select>
      </div>
      <div class="grid grid--2" style="gap:14px">
        <div class="field">
          <label class="field__label">Donation type *</label>
          <div class="row gap-2" style="margin-top:4px">
            <label class="checkbox"><input type="radio" name="dnType" value="Monetary" checked /> Monetary</label>
            <label class="checkbox"><input type="radio" name="dnType" value="Physical" /> Physical (in-kind)</label>
          </div>
        </div>
        <div class="field">
          <label class="field__label" for="dnDate">Donation date *</label>
          <input class="input" id="dnDate" type="date" value="${today()}" />
        </div>
      </div>
      <div id="dnMonetaryBlock">
        <div class="grid grid--2" style="gap:14px">
          <div class="field">
            <label class="field__label" for="dnAmount">Amount (PHP) *</label>
            <input class="input" id="dnAmount" type="number" min="0.01" step="0.01" placeholder="0.00" />
          </div>
          <div class="field">
            <label class="field__label" for="dnMethod">Payment method *</label>
            <select class="select" id="dnMethod">
              ${PAYMENT_METHODS.map((m) => `<option value="${m}">${m}</option>`).join('')}
            </select>
          </div>
        </div>
      </div>
      <div id="dnPhysicalBlock" style="display:none">
        <div class="field">
          <label class="field__label">Item lines *</label>
          <span class="field__hint">Each physical item becomes a separate inventory row once approved.</span>
        </div>
        <div id="dnItemRows"></div>
        <button class="btn btn--secondary btn--sm" id="dnAddItem" type="button">${Icons.plus} Add item line</button>
      </div>
      <p class="muted" style="font-size:var(--fs-sm);min-height:18px" id="dnFormError"></p>`,
    footer: `
      <button class="btn btn--secondary" data-close>Cancel</button>
      <button class="btn btn--primary" id="dnSaveBtn">${Icons.check} Save donation</button>`,
    onOpen(overlay) {
      const itemRows = overlay.querySelector('#dnItemRows');
      const monetary = overlay.querySelector('#dnMonetaryBlock');
      const physical = overlay.querySelector('#dnPhysicalBlock');
      const CAT_OPTIONS = categories.map((c) => `<option value="${c.category_id ?? c.categoryId}">${escapeHtml(c.name)}</option>`).join('');

      function addItemRow(description = '', quantity = 1, unit = 'pcs', categoryId = '') {
        const row = document.createElement('div');
        row.className = 'grid dn-item-row';
        row.style.cssText = 'grid-template-columns:2fr 1fr 1fr 1.4fr auto;gap:8px;margin-bottom:8px;align-items:end';
        row.innerHTML = `
          <div class="field"><input class="input" placeholder="Item description" maxlength="160" value="${escapeHtml(description)}" data-el="desc" /></div>
          <div class="field"><input class="input" type="number" min="1" step="1" placeholder="Qty" value="${quantity}" data-el="qty" /></div>
          <div class="field"><input class="input" placeholder="Unit" maxlength="20" value="${escapeHtml(unit)}" data-el="unit" /></div>
          <div class="field"><select class="select" data-el="cat"><option value="">No category</option>${CAT_OPTIONS}</select></div>
          <button class="btn btn--ghost btn--sm" type="button" title="Remove line" data-el="remove" style="margin-bottom:2px">${Icons.x}</button>`;
        row.querySelector('[data-el="remove"]').addEventListener('click', () => row.remove());
        if (categoryId) row.querySelector('[data-el="cat"]').value = String(categoryId);
        itemRows.appendChild(row);
      }

      function syncTypeBlocks() {
        const isPhysical = overlay.querySelector('input[name="dnType"]:checked').value === 'Physical';
        monetary.style.display = isPhysical ? 'none' : '';
        physical.style.display = isPhysical ? '' : 'none';
        if (isPhysical && !itemRows.children.length) addItemRow();
      }
      overlay.querySelectorAll('input[name="dnType"]').forEach((r) => r.addEventListener('change', syncTypeBlocks));
      overlay.querySelector('#dnAddItem').addEventListener('click', () => addItemRow());
      syncTypeBlocks();

      overlay.querySelector('[data-close]').addEventListener('click', closeModal);
      overlay.querySelector('#dnSaveBtn').addEventListener('click', async () => {
        const errEl = overlay.querySelector('#dnFormError');
        const saveBtn = overlay.querySelector('#dnSaveBtn');
        errEl.textContent = '';
        saveBtn.disabled = true;
        try {
          const isPhysical = overlay.querySelector('input[name="dnType"]:checked').value === 'Physical';
          const payload = {
            donorId: Number(overlay.querySelector('#dnDonor').value),
            type: isPhysical ? 'Physical' : 'Monetary',
            donationDate: overlay.querySelector('#dnDate').value,
          };
          if (isPhysical) {
            payload.items = [...itemRows.querySelectorAll('.dn-item-row')].map((row) => ({
              description: row.querySelector('[data-el="desc"]').value,
              quantity: Number(row.querySelector('[data-el="qty"]').value),
              unit: row.querySelector('[data-el="unit"]').value,
              categoryId: row.querySelector('[data-el="cat"]').value ? Number(row.querySelector('[data-el="cat"]').value) : null,
            }));
          } else {
            payload.amount = Number(overlay.querySelector('#dnAmount').value);
            payload.paymentMethod = overlay.querySelector('#dnMethod').value;
          }
          const saved = await actions.donations.create(payload);
          closeModal();
          toast(`Donation ${escapeHtml(saved.donation_code)} saved — status Pending.`, 'success');
          if (onSaved) onSaved();
        } catch (err) {
          errEl.textContent = err.message;
          saveBtn.disabled = false;
        }
      });
      overlay.querySelector('#dnDonor').focus();
    },
  });
}

/* ---- Donation detail modal with approve / reject ---- */
export async function openDonationDetailModal(donationId, onChanged) {
  let d;
  try {
    d = await data.donation(donationId);
  } catch (err) {
    toast(escapeHtml(err.message), 'danger');
    return;
  }
  if (!d) {
    toast('Donation not found.', 'danger');
    return;
  }

  const kv = `
    <div class="kv-list">
      <div class="kv-list__row"><span class="kv-list__key">Reference</span><span class="kv-list__value">${codePill(d.code)}</span></div>
      <div class="kv-list__row"><span class="kv-list__key">Donor</span><span class="kv-list__value">${escapeHtml(d.donorName)}</span></div>
      <div class="kv-list__row"><span class="kv-list__key">Type</span><span class="kv-list__value">${escapeHtml(d.type)}</span></div>
      <div class="kv-list__row"><span class="kv-list__key">Date received</span><span class="kv-list__value">${escapeHtml(String(d.donationDate).slice(0, 10))}</span></div>
      ${d.type === 'Monetary'
        ? `<div class="kv-list__row"><span class="kv-list__key">Amount</span><span class="kv-list__value">${escapeHtml(peso(d.amount))}</span></div>
           <div class="kv-list__row"><span class="kv-list__key">Payment method</span><span class="kv-list__value">${escapeHtml(d.paymentMethod || '—')}</span></div>`
        : ''}
      <div class="kv-list__row"><span class="kv-list__key">Status</span><span class="kv-list__value">${badge(d.status)}</span></div>
      ${d.rejectionReason ? `<div class="kv-list__row"><span class="kv-list__key">Rejection reason</span><span class="kv-list__value">${escapeHtml(d.rejectionReason)}</span></div>` : ''}
      ${d.reviewedAt ? `<div class="kv-list__row"><span class="kv-list__key">Reviewed at</span><span class="kv-list__value">${escapeHtml(String(d.reviewedAt).slice(0, 16).replace('T', ' '))}</span></div>` : ''}
    </div>`;

  const itemsTable = d.type === 'Physical' && d.items.length
    ? table({
        columns: [
          { key: 'description', label: 'Item' },
          { key: 'category', label: 'Category' },
          { key: 'qty', label: 'Quantity', num: true },
        ],
        rows: d.items.map((it) => ({
          description: escapeHtml(it.description),
          category: escapeHtml(it.categoryName || 'Uncategorized'),
          qty: `<span class="table__num">${it.quantity}</span> ${escapeHtml(it.unit)}`,
        })),
      })
    : '';

  function showReviewPicker() {
    closeModal();
    openModal({
      title: `Review ${d.code}`,
      sub: `${d.type} donation from ${d.donorName}`,
      body: `
        <p class="muted" style="margin-bottom:14px">${d.type === 'Physical'
          ? 'Approving creates inventory stock rows for every item line, atomically.'
          : 'Approving posts the monetary gift to the totals.'}</p>
        <div class="stack gap-3">
          <button class="btn btn--primary btn--block" id="revApproveBtn" style="justify-content:flex-start">${Icons.check} Approve donation</button>
          <button class="btn btn--danger btn--block" id="revRejectBtn" style="justify-content:flex-start">${Icons.x} Reject donation…</button>
        </div>
        <p class="muted" style="font-size:var(--fs-sm);min-height:18px;margin-top:10px" id="revError"></p>`,
      footer: `<button class="btn btn--secondary" data-close>Back</button>`,
      onOpen(overlay) {
        overlay.querySelector('[data-close]').addEventListener('click', closeModal);
        overlay.querySelector('#revApproveBtn').addEventListener('click', async () => {
          const btn = overlay.querySelector('#revApproveBtn');
          const errEl = overlay.querySelector('#revError');
          btn.disabled = true;
          try {
            await actions.donations.approve(d.donationId);
            closeModal();
            toast(`Donation ${escapeHtml(d.code)} approved${d.type === 'Physical' ? ' — stock recorded.' : '.'}`, 'success');
            if (onChanged) onChanged();
          } catch (err) {
            errEl.textContent = err.message;
            btn.disabled = false;
          }
        });
        overlay.querySelector('#revRejectBtn').addEventListener('click', () => showRejectForm());
      },
    });
  }

  function showRejectForm() {
    closeModal();
    openModal({
      title: `Reject ${d.code}`,
      sub: 'A reason is required and stays on the record.',
      body: `
        <div class="field">
          <label class="field__label" for="rejReason">Reason *</label>
          <textarea class="textarea" id="rejReason" rows="3" maxlength="255" placeholder="Why is this donation rejected?"></textarea>
        </div>
        <p class="muted" style="font-size:var(--fs-sm);min-height:18px" id="rejError"></p>`,
      footer: `
        <button class="btn btn--secondary" data-close>Back</button>
        <button class="btn btn--danger" id="rejConfirmBtn">${Icons.x} Reject donation</button>`,
      onOpen(overlay) {
        overlay.querySelector('[data-close]').addEventListener('click', closeModal);
        overlay.querySelector('#rejReason').focus();
        overlay.querySelector('#rejConfirmBtn').addEventListener('click', async () => {
          const btn = overlay.querySelector('#rejConfirmBtn');
          const errEl = overlay.querySelector('#rejError');
          btn.disabled = true;
          try {
            await actions.donations.reject(d.donationId, overlay.querySelector('#rejReason').value);
            closeModal();
            toast(`Donation ${escapeHtml(d.code)} rejected.`, 'success');
            if (onChanged) onChanged();
          } catch (err) {
            errEl.textContent = err.message;
            btn.disabled = false;
          }
        });
      },
    });
  }

  openModal({
    title: `Donation ${d.code}`,
    sub: `${d.type} — saved by the intake workflow`,
    wide: true,
    body: `
      <div class="grid grid--2" style="gap:18px;align-items:start">
        <div>${kv}</div>
        <div>${itemsTable || '<div class="muted" style="font-size:var(--fs-sm)">Monetary donations carry no item lines.</div>'}</div>
      </div>`,
    footer: d.status === 'Pending'
      ? `
        <button class="btn btn--secondary" data-close>Close</button>
        <button class="btn btn--primary" id="dnReviewBtn">${Icons.shieldCheck} Approve or reject…</button>`
      : `<button class="btn btn--secondary" data-close>Close</button>`,
    onOpen(overlay) {
      overlay.querySelector('[data-close]').addEventListener('click', closeModal);
      const reviewBtn = overlay.querySelector('#dnReviewBtn');
      if (reviewBtn) reviewBtn.addEventListener('click', showReviewPicker);
    },
  });
}

export async function render(el) {
  const donations = await data.donations();
  const approved = donations.filter((d) => d.status === 'Approved').length;
  const pending = donations.filter((d) => d.status === 'Pending').length;
  const rejected = donations.filter((d) => d.status === 'Rejected').length;

  el.innerHTML = `
    ${isLive ? '' : sampleBanner()}

    <header class="page-header">
      <div class="page-header__text">
        <h1 class="page-header__title">Donations</h1>
        <p class="page-header__subtitle">Every gift — monetary or in-kind — flows through review here.</p>
      </div>
      <div class="page-header__actions">
        <button class="btn btn--secondary" data-action="export">${Icons.download} Export</button>
        <button class="btn btn--primary" data-action="add">${Icons.plus} Record donation</button>
      </div>
    </header>

    <section class="section">
      <div class="grid grid--stats">
        <div class="stat stat--indigo">
          <div class="stat__head"><span class="stat__label">All donations</span><span class="stat__icon stat__icon--indigo">${Icons.donations}</span></div>
          <div class="stat__value">${donations.length}</div>
          <div class="stat__delta stat__delta--flat">${Icons.clock}<span>${isLive ? 'live records' : 'sample period'}</span></div>
        </div>
        <div class="stat stat--green">
          <div class="stat__head"><span class="stat__label">Approved</span><span class="stat__icon stat__icon--green">${Icons.checkCircle}</span></div>
          <div class="stat__value">${approved}</div>
          <div class="stat__delta stat__delta--up">${Icons.trendUp}<span>posted to ledger</span></div>
        </div>
        <div class="stat stat--amber">
          <div class="stat__head"><span class="stat__label">Pending</span><span class="stat__icon stat__icon--amber">${Icons.clockAlert}</span></div>
          <div class="stat__value">${pending}</div>
          <div class="stat__delta stat__delta--flat">${Icons.clock}<span>awaiting review</span></div>
        </div>
        <div class="stat stat--rose">
          <div class="stat__head"><span class="stat__label">Rejected</span><span class="stat__icon stat__icon--rose">${Icons.xCircle}</span></div>
          <div class="stat__value">${rejected}</div>
          <div class="stat__delta stat__delta--flat">${Icons.clock}<span>with reasons noted</span></div>
        </div>
      </div>
    </section>

    <section class="section">
      ${card({
        title: 'Donation records',
        sub: isLive ? `Live register — ${donations.length} donations` : 'Sample register — 8 of 42 shown',
        actions: `
          <div class="tabs" style="border:none;margin:0">
            <button class="tab is-active" data-filter="all">All</button>
            <button class="tab" data-filter="Monetary">Monetary</button>
            <button class="tab" data-filter="Physical">Physical</button>
          </div>`,
        body: `<div id="donationTableHost"></div>`,
      })}
    </section>
  `;

  const host = el.querySelector('#donationTableHost');
  let currentFilter = 'all';

  function draw() {
    const rows = donations
      .filter((d) => currentFilter === 'all' || d.type === currentFilter)
      .map((d) => ({
        code: `<button class="btn btn--ghost btn--sm code-link" data-donation-id="${d.donationId}" title="View details">${codePill(d.code)}</button>`,
        donor: escapeHtml(d.donor),
        type: `<span class="badge badge--${d.type === 'Monetary' ? 'teal' : 'neutral'}">${d.type}</span>`,
        detail: d.type === 'Monetary'
          ? `<span class="table__num">${escapeHtml(d.amount)}</span><div class="table__person-sub">${escapeHtml(d.method)}</div>`
          : `<span>${escapeHtml(d.items)}</span>`,
        date: escapeHtml(d.date),
        status: badge(d.status),
      }));

    host.innerHTML = rows.length
      ? table({
          columns: [
            { key: 'code', label: 'Reference' },
            { key: 'donor', label: 'Donor' },
            { key: 'type', label: 'Type' },
            { key: 'detail', label: currentFilter === 'Physical' ? 'Items' : 'Amount / items' },
            { key: 'date', label: 'Received' },
            { key: 'status', label: 'Status' },
          ],
          rows,
        })
      : emptyState({ icon: 'search', title: 'No donations in this view', text: 'Try a different type filter.' });
  }

  el.querySelectorAll('.tab').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => {
      el.querySelectorAll('.tab').forEach((t) => t.classList.remove('is-active'));
      tabBtn.classList.add('is-active');
      currentFilter = tabBtn.dataset.filter;
      draw();
    });
  });

  draw();

  function maybeDeepLink() {
    if (new URLSearchParams(location.hash.split('?')[1] || '').get('new') === 'donation') {
      history.replaceState(null, '', location.pathname + '#/donations');
      if (isLive) openRecordDonationModal(() => render(el));
    }
  }

  el.querySelectorAll('[data-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (btn.dataset.action === 'add') {
        if (!isLive) {
          toast('Browser preview — run the desktop app to record donations.', 'info');
          return;
        }
        openRecordDonationModal(() => render(el));
      } else if (btn.dataset.action === 'export') {
        if (!isLive) {
          toast('Browser preview — run the desktop app to export donations.', 'info');
          return;
        }
        try {
          const filter = currentFilter === 'all' ? null : currentFilter;
          const res = await actions.export.donations(filter);
          if (res && res.cancelled) { toast('Export cancelled — nothing was written.', 'info'); return; }
          toast(`Exported ${res.records} donation${res.records === 1 ? '' : 's'} to ${escapeHtml(res.path)}.`, 'success');
        } catch (err) {
          toast(escapeHtml(err.message), 'danger');
        }
      }
    });
  });

  el.querySelectorAll('.code-link').forEach((btn) => {
    btn.addEventListener('click', () => openDonationDetailModal(Number(btn.dataset.donationId), () => render(el)));
  });

  maybeDeepLink();
}
