/* ==========================================================================
   EduLedger — Distributions page
   Plan runs (inventory items + beneficiaries), then Complete (atomic stock
   deduction, per-child handover records) or Cancel through the guarded
   services.
   ========================================================================== */

import { Icons } from '../icons.js';
import { card, table, badge, codePill, sampleBanner, toast, openModal, closeModal, emptyState, escapeHtml } from '../components/ui.js';
import { data, actions, isLive, num } from '../data/api.js';

const today = () => new Date().toISOString().slice(0, 10);

/* ---- Plan distribution modal ---- */
export async function openPlanModal(onSaved) {
  let inventory, beneficiaries;
  try {
    [inventory, beneficiaries] = await Promise.all([data.inventory(), data.beneficiaries()]);
  } catch (err) {
    toast(escapeHtml(err.message), 'danger');
    return;
  }
  const activeKids = beneficiaries.filter((b) => b.status === 'Active');
  const stockItems = inventory.filter((i) => i.qty > 0);
  if (!stockItems.length) {
    toast('No stock on hand — approve a physical donation or add opening stock first.', 'info');
    return;
  }

  openModal({
    title: 'Plan distribution',
    sub: 'Saved as Planned. Completing later deducts stock atomically and records a handover line for every selected child.',
    wide: true,
    body: `
      <div class="grid grid--2" style="gap:14px">
        <div class="field">
          <label class="field__label" for="dsTitle">Title *</label>
          <input class="input" id="dsTitle" maxlength="160" placeholder="e.g. November supply drop — Kinder" />
        </div>
        <div class="field">
          <label class="field__label" for="dsDate">Distribution date *</label>
          <input class="input" id="dsDate" type="date" value="${today()}" />
        </div>
      </div>
      <div class="field">
        <label class="field__label">Items *</label>
        <span class="field__hint">Stock is only deducted when the run is completed.</span>
        <div id="dsItemRows" style="margin-top:8px"></div>
        <button class="btn btn--secondary btn--sm" id="dsAddItem" type="button">${Icons.plus} Add item</button>
      </div>
      <div class="field">
        <label class="field__label">Beneficiaries *</label>
        <span class="field__hint">${activeKids.length} active children. Every selected child gets a handover line in the record.</span>
        <div class="ds-ben-picker" id="dsBenPicker">
          ${activeKids.map((b) => `
            <label class="checkbox">
              <input type="checkbox" value="${b.beneficiaryId}" data-ben /> ${escapeHtml(b.name)} <span class="faint">(${escapeHtml(b.section)})</span>
            </label>`).join('')}
        </div>
      </div>
      <div class="field">
        <label class="field__label" for="dsNotes">Notes</label>
        <textarea class="textarea" id="dsNotes" rows="2" maxlength="255"></textarea>
      </div>
      <p class="muted" style="font-size:var(--fs-sm);min-height:18px" id="dsFormError"></p>`,
    footer: `
      <button class="btn btn--secondary" data-close>Cancel</button>
      <button class="btn btn--primary" id="dsSaveBtn">${Icons.check} Save plan</button>`,
    onOpen(overlay) {
      const itemRows = overlay.querySelector('#dsItemRows');

      function addItemRow(inventoryId = '', quantity = 1) {
        const row = document.createElement('div');
        row.className = 'grid ds-item-row';
        row.style.cssText = 'grid-template-columns:2.4fr 1fr auto;gap:8px;margin-bottom:8px;align-items:end';
        row.innerHTML = `
          <div class="field">
            <select class="select" data-el="item">
              <option value="">Pick an item…</option>
              ${stockItems.map((i) => `<option value="${i.inventoryId}" data-qty="${i.qty}" data-unit="${escapeHtml(i.unit)}">${escapeHtml(i.item)} — ${i.qty} ${escapeHtml(i.unit)} on hand</option>`).join('')}
            </select>
          </div>
          <div class="field"><input class="input" type="number" min="1" step="1" value="${quantity}" data-el="qty" placeholder="Qty" /></div>
          <button class="btn btn--ghost btn--sm" type="button" title="Remove line" data-el="remove" style="margin-bottom:2px">${Icons.x}</button>`;
        row.querySelector('[data-el="remove"]').addEventListener('click', () => row.remove());
        if (inventoryId) row.querySelector('[data-el="item"]').value = String(inventoryId);
        itemRows.appendChild(row);
      }
      addItemRow();
      overlay.querySelector('#dsAddItem').addEventListener('click', () => addItemRow());

      overlay.querySelector('[data-close]').addEventListener('click', closeModal);
      overlay.querySelector('#dsSaveBtn').addEventListener('click', async () => {
        const errEl = overlay.querySelector('#dsFormError');
        const saveBtn = overlay.querySelector('#dsSaveBtn');
        errEl.textContent = '';
        saveBtn.disabled = true;
        try {
          const items = [...itemRows.querySelectorAll('.ds-item-row')]
            .map((row) => ({
              inventoryId: Number(row.querySelector('[data-el="item"]').value),
              quantity: Number(row.querySelector('[data-el="qty"]').value),
            }))
            .filter((it) => it.inventoryId);
          const beneficiaryIds = [...overlay.querySelectorAll('[data-ben]:checked')].map((c) => Number(c.value));
          if (!items.length) throw new Error('Add at least one inventory item line.');
          if (!beneficiaryIds.length) throw new Error('Select at least one beneficiary.');
          const saved = await actions.distributions.create({
            title: overlay.querySelector('#dsTitle').value,
            distributionDate: overlay.querySelector('#dsDate').value,
            items,
            beneficiaryIds,
            notes: overlay.querySelector('#dsNotes').value.trim() || null,
          });
          closeModal();
          toast(`Distribution ${escapeHtml(saved.distribution_code)} planned.`, 'success');
          if (onSaved) onSaved();
        } catch (err) {
          errEl.textContent = err.message;
          saveBtn.disabled = false;
        }
      });
      overlay.querySelector('#dsTitle').focus();
    },
  });
}

/* ---- Detail modal with Complete / Cancel ---- */
export async function openDetailModal(distributionId, onChanged) {
  let d;
  try {
    d = await data.distribution(distributionId);
  } catch (err) {
    toast(escapeHtml(err.message), 'danger');
    return;
  }
  if (!d) {
    toast('Distribution not found.', 'danger');
    return;
  }

  const kv = `
    <div class="kv-list">
      <div class="kv-list__row"><span class="kv-list__key">Reference</span><span class="kv-list__value">${codePill(d.distribution_code)}</span></div>
      <div class="kv-list__row"><span class="kv-list__key">Status</span><span class="kv-list__value">${badge(d.status)}</span></div>
      <div class="kv-list__row"><span class="kv-list__key">Date</span><span class="kv-list__value">${escapeHtml(String(d.distribution_date).slice(0, 10))}</span></div>
      <div class="kv-list__row"><span class="kv-list__key">Recorded by</span><span class="kv-list__value">${escapeHtml(d.recorded_by_name || '—')}</span></div>
      ${d.completed_at ? `<div class="kv-list__row"><span class="kv-list__key">Completed</span><span class="kv-list__value">${escapeHtml(String(d.completed_at).slice(0, 16).replace('T', ' '))}</span></div>` : ''}
      ${d.notes ? `<div class="kv-list__row"><span class="kv-list__key">Notes</span><span class="kv-list__value">${escapeHtml(d.notes)}</span></div>` : ''}
    </div>`;

  const itemsTable = table({
    columns: [
      { key: 'item', label: 'Item' },
      { key: 'sku', label: 'SKU' },
      { key: 'qty', label: 'Quantity', num: true },
    ],
    rows: (d.items || []).map((it) => ({
      item: escapeHtml(it.item_name),
      sku: codePill(it.sku),
      qty: `<span class="table__num">${it.quantity}</span> ${escapeHtml(it.unit)}`,
    })),
    empty: 'No item lines on this run.',
  });

  const benTable = table({
    columns: [
      { key: 'name', label: 'Child' },
      { key: 'section', label: 'Section' },
      { key: 'received', label: 'Handed over on' },
    ],
    rows: (d.beneficiaries || []).map((b) => ({
      name: escapeHtml(b.child_name),
      section: escapeHtml(b.section || '—'),
      received: b.received_on ? escapeHtml(String(b.received_on).slice(0, 10)) : '<span class="faint">on completion</span>',
    })),
    empty: 'No beneficiaries assigned.',
  });

  function confirmAction(kind) {
    closeModal();
    const isComplete = kind === 'complete';
    openModal({
      title: `${isComplete ? 'Complete' : 'Cancel'} ${d.distribution_code}`,
      sub: isComplete
        ? 'Stock is deducted, movements recorded, and handover timestamps written — all in one transaction.'
        : 'Cancelled runs keep their history but never deduct stock.',
      body: `
        <div class="kv-list" style="margin-bottom:14px">
          <div class="kv-list__row"><span class="kv-list__key">Items</span><span class="kv-list__value">${(d.items || []).length} lines / ${num((d.items || []).reduce((s, i) => s + Number(i.quantity), 0))} units</span></div>
          <div class="kv-list__row"><span class="kv-list__key">Beneficiaries</span><span class="kv-list__value">${(d.beneficiaries || []).length} children</span></div>
        </div>
        <p class="muted" style="font-size:var(--fs-sm);min-height:18px" id="dsActError"></p>`,
      footer: `
        <button class="btn btn--secondary" data-close>Back</button>
        <button class="btn btn--${isComplete ? 'primary' : 'danger'}" id="dsActBtn">${isComplete ? Icons.check : Icons.x} Confirm</button>`,
      onOpen(overlay) {
        overlay.querySelector('[data-close]').addEventListener('click', closeModal);
        overlay.querySelector('#dsActBtn').addEventListener('click', async () => {
          const btn = overlay.querySelector('#dsActBtn');
          const errEl = overlay.querySelector('#dsActError');
          btn.disabled = true;
          try {
            if (isComplete) {
              const res = await actions.distributions.complete(d.distribution_id);
              closeModal();
              toast(`${d.distribution_code} completed — ${res.itemsDeducted} item line(s), ${res.beneficiariesServed} children served.`, 'success');
            } else {
              await actions.distributions.cancel(d.distribution_id);
              closeModal();
              toast(`${d.distribution_code} cancelled.`, 'success');
            }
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
    title: d.title,
    sub: `Distribution ${d.distribution_code}`,
    wide: true,
    body: `
      <div class="grid grid--2" style="gap:18px;align-items:start">
        <div>
          ${kv}
          <h4 class="card__title" style="margin:14px 0 8px;font-size:var(--fs-h3)">Items</h4>
          ${itemsTable}
        </div>
        <div>
          <h4 class="card__title" style="margin:0 0 8px;font-size:var(--fs-h3)">Beneficiaries</h4>
          ${benTable}
        </div>
      </div>`,
    footer: d.status === 'Planned'
      ? `
        <button class="btn btn--secondary" data-close>Close</button>
        <button class="btn btn--danger" id="dsCancelBtn">${Icons.x} Cancel run</button>
        <button class="btn btn--primary" id="dsCompleteBtn">${Icons.check} Complete run…</button>`
      : `<button class="btn btn--secondary" data-close>Close</button>`,
    onOpen(overlay) {
      overlay.querySelector('[data-close]').addEventListener('click', closeModal);
      const completeBtn = overlay.querySelector('#dsCompleteBtn');
      const cancelBtn = overlay.querySelector('#dsCancelBtn');
      if (completeBtn) completeBtn.addEventListener('click', () => confirmAction('complete'));
      if (cancelBtn) cancelBtn.addEventListener('click', () => confirmAction('cancel'));
    },
  });
}

export async function render(el) {
  const distributions = await data.distributions();
  const completed = distributions.filter((d) => d.status === 'Completed');
  const planned = distributions.filter((d) => d.status === 'Planned');
  const totalBeneficiaries = completed.reduce((s, d) => s + d.beneficiaries, 0);

  el.innerHTML = `
    ${isLive ? '' : sampleBanner()}

    <header class="page-header">
      <div class="page-header__text">
        <h1 class="page-header__title">Distributions</h1>
        <p class="page-header__subtitle">Inventory handed over to children. Completing a run deducts stock, records movements, and writes handover timestamps atomically.</p>
      </div>
      <div class="page-header__actions">
        <button class="btn btn--secondary" data-action="export">${Icons.download} Export</button>
        <button class="btn btn--primary" data-action="add">${Icons.plus} Plan distribution</button>
      </div>
    </header>

    <section class="section">
      <div class="grid grid--stats">
        <div class="stat stat--indigo">
          <div class="stat__head"><span class="stat__label">Distributions</span><span class="stat__icon stat__icon--indigo">${Icons.truck}</span></div>
          <div class="stat__value">${distributions.length}</div>
          <div class="stat__delta stat__delta--flat">${Icons.clock}<span>${isLive ? 'live records' : 'sample period'}</span></div>
        </div>
        <div class="stat stat--green">
          <div class="stat__head"><span class="stat__label">Completed</span><span class="stat__icon stat__icon--green">${Icons.checkCircle}</span></div>
          <div class="stat__value">${completed.length}</div>
          <div class="stat__delta stat__delta--up">${Icons.trendUp}<span>recorded to ledger</span></div>
        </div>
        <div class="stat stat--teal">
          <div class="stat__head"><span class="stat__label">Children served</span><span class="stat__icon stat__icon--teal">${Icons.beneficiaries}</span></div>
          <div class="stat__value">${totalBeneficiaries}</div>
          <div class="stat__delta stat__delta--flat">${Icons.clock}<span>across completed runs</span></div>
        </div>
        <div class="stat stat--amber">
          <div class="stat__head"><span class="stat__label">Planned</span><span class="stat__icon stat__icon--amber">${Icons.calendar}</span></div>
          <div class="stat__value">${planned.length}</div>
          <div class="stat__delta stat__delta--flat">${Icons.clock}<span>awaiting completion</span></div>
        </div>
      </div>
    </section>

    <section class="section">
      ${card({
        title: 'Distribution runs',
        sub: isLive ? `Live register — ${distributions.length} runs` : 'Sample register — 5 runs shown',
        body: `<div id="distTableHost"></div>`,
      })}
    </section>
  `;

  const host = el.querySelector('#distTableHost');
  const rows = distributions.map((d) => ({
    code: `<button class="btn btn--ghost btn--sm code-link" data-dist-id="${d.distributionId}" title="View details">${codePill(d.code)}</button>`,
    title: `<div><div class="table__person-name">${escapeHtml(d.title)}</div><div class="table__person-sub">${escapeHtml(d.items)}</div></div>`,
    beneficiaries: `<span class="table__num">${d.beneficiaries}</span> children`,
    date: escapeHtml(d.date),
    recorded: escapeHtml(d.recordedBy),
    status: badge(d.status),
  }));

  host.innerHTML = rows.length
    ? table({
        columns: [
          { key: 'code', label: 'Reference' },
          { key: 'title', label: 'Distribution' },
          { key: 'beneficiaries', label: 'Reach' },
          { key: 'date', label: 'Date' },
          { key: 'recorded', label: 'Recorded by' },
          { key: 'status', label: 'Status' },
        ],
        rows,
      })
    : emptyState({ icon: 'truck', title: 'No distributions yet', text: 'Plan the first run to hand inventory to children.' });

  host.querySelectorAll('.code-link').forEach((btn) => {
    btn.addEventListener('click', () => openDetailModal(Number(btn.dataset.distId), () => render(el)));
  });

  el.querySelectorAll('[data-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (btn.dataset.action === 'add') {
        if (!isLive) {
          toast('Browser preview — run the desktop app to plan distributions.', 'info');
          return;
        }
        openPlanModal(() => render(el));
      } else if (btn.dataset.action === 'export') {
        if (!isLive) {
          toast('Browser preview — run the desktop app to export distributions.', 'info');
          return;
        }
        try {
          const res = await actions.export.distributions(null);
          if (res && res.cancelled) { toast('Export cancelled — nothing was written.', 'info'); return; }
          toast(`Exported ${res.records} distribution${res.records === 1 ? '' : 's'} to ${escapeHtml(res.path)}.`, 'success');
        } catch (err) {
          toast(escapeHtml(err.message), 'danger');
        }
      }
    });
  });

  if (new URLSearchParams(location.hash.split('?')[1] || '').get('new') === 'distribution') {
    history.replaceState(null, '', location.pathname + '#/distributions');
    if (isLive) openPlanModal(() => render(el));
  }
}
