/* ==========================================================================
   EduLedger — Inventory page
   Stock on hand + working forms: add opening stock (manual), adjust
   quantity (mandatory reason), and per-item movement history.
   ========================================================================== */

import { Icons } from '../icons.js';
import { card, table, badge, codePill, sampleBanner, toast, openModal, closeModal, emptyState, escapeHtml } from '../components/ui.js';
import { data, actions, isLive } from '../data/api.js';

const CONDITIONS = ['New', 'Good', 'Fair'];
const UNITS = ['pcs', 'sets', 'boxes', 'packs', 'reams', 'bottles'];

/* ---- Add opening stock modal ---- */
export function openAddItemModal(onSaved) {
  data.categories().then((categories) => {
    openModal({
      title: 'Add opening stock',
      sub: 'For items received outside the donation intake (e.g. bought or on-hand at setup). Source-donated items are created by donation approval automatically.',
      body: `
        <div class="field">
          <label class="field__label" for="invName">Item name *</label>
          <input class="input" id="invName" maxlength="120" placeholder="e.g. Bond paper A4" />
        </div>
        <div class="grid grid--2" style="gap:14px">
          <div class="field">
            <label class="field__label" for="invCategory">Category</label>
            <select class="select" id="invCategory">
              <option value="">Uncategorized</option>
              ${categories.map((c) => `<option value="${c.category_id ?? c.categoryId}">${escapeHtml(c.name)}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label class="field__label" for="invQty">Quantity *</label>
            <input class="input" id="invQty" type="number" min="1" step="1" placeholder="0" />
          </div>
        </div>
        <div class="grid grid--2" style="gap:14px">
          <div class="field">
            <label class="field__label" for="invUnit">Unit *</label>
            <select class="select" id="invUnit">
              ${UNITS.map((u) => `<option value="${u}">${u}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label class="field__label" for="invCondition">Condition</label>
            <select class="select" id="invCondition">
              ${CONDITIONS.map((c) => `<option value="${c}">${c}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="field">
          <label class="field__label" for="invThreshold">Low-stock threshold</label>
          <input class="input" id="invThreshold" type="number" min="0" step="1" value="20" />
          <span class="field__hint">Rows at or below this quantity are flagged as low stock.</span>
        </div>
        <p class="muted" style="font-size:var(--fs-sm);min-height:18px" id="invFormError"></p>`,
      footer: `
        <button class="btn btn--secondary" data-close>Cancel</button>
        <button class="btn btn--primary" id="invSaveBtn">${Icons.check} Add item</button>`,
      onOpen(overlay) {
        overlay.querySelector('[data-close]').addEventListener('click', closeModal);
        overlay.querySelector('#invName').focus();
        overlay.querySelector('#invSaveBtn').addEventListener('click', async () => {
          const errEl = overlay.querySelector('#invFormError');
          const saveBtn = overlay.querySelector('#invSaveBtn');
          errEl.textContent = '';
          saveBtn.disabled = true;
          try {
            const saved = await actions.inventory.createManual({
              itemName: overlay.querySelector('#invName').value,
              categoryId: overlay.querySelector('#invCategory').value ? Number(overlay.querySelector('#invCategory').value) : null,
              quantity: Number(overlay.querySelector('#invQty').value),
              unit: overlay.querySelector('#invUnit').value,
              itemCondition: overlay.querySelector('#invCondition').value,
              lowStockThreshold: Number(overlay.querySelector('#invThreshold').value || 20),
            });
            closeModal();
            toast(`Item added: ${escapeHtml(saved.item_name)} (${escapeHtml(saved.sku)}).`, 'success');
            if (onSaved) onSaved();
          } catch (err) {
            errEl.textContent = err.message;
            saveBtn.disabled = false;
          }
        });
      },
    });
  }).catch((err) => toast(escapeHtml(err.message), 'danger'));
}

/* ---- Adjust stock modal (reason is mandatory — audit trail) ---- */
export function openAdjustModal(item, onSaved) {
  openModal({
    title: `Adjust ${item.sku}`,
    sub: 'A reason is required — the adjustment is written to the movement ledger.',
    body: `
      <div class="kv-list" style="margin-bottom:14px">
        <div class="kv-list__row"><span class="kv-list__key">Item</span><span class="kv-list__value">${escapeHtml(item.item)}</span></div>
        <div class="kv-list__row"><span class="kv-list__key">Current quantity</span><span class="kv-list__value"><span class="table__num">${item.qty}</span> ${escapeHtml(item.unit)}</span></div>
      </div>
      <div class="field">
        <label class="field__label" for="adjQty">New quantity *</label>
        <input class="input" id="adjQty" type="number" min="0" step="1" value="${item.qty}" />
        <span class="field__hint">Whole units, zero allowed. No change is rejected.</span>
      </div>
      <div class="field">
        <label class="field__label" for="adjReason">Reason *</label>
        <textarea class="textarea" id="adjReason" rows="2" maxlength="255" placeholder="e.g. 2 packs damaged in storage, removed from stock"></textarea>
      </div>
      <p class="muted" style="font-size:var(--fs-sm);min-height:18px" id="adjFormError"></p>`,
    footer: `
      <button class="btn btn--secondary" data-close>Cancel</button>
      <button class="btn btn--primary" id="adjSaveBtn">${Icons.check} Apply adjustment</button>`,
    onOpen(overlay) {
      overlay.querySelector('[data-close]').addEventListener('click', closeModal);
      overlay.querySelector('#adjQty').focus();
      overlay.querySelector('#adjQty').select();
      overlay.querySelector('#adjSaveBtn').addEventListener('click', async () => {
        const errEl = overlay.querySelector('#adjFormError');
        const saveBtn = overlay.querySelector('#adjSaveBtn');
        errEl.textContent = '';
        saveBtn.disabled = true;
        try {
          await actions.inventory.adjust(
            item.inventoryId,
            Number(overlay.querySelector('#adjQty').value),
            overlay.querySelector('#adjReason').value,
          );
          closeModal();
          toast(`Stock adjusted for ${escapeHtml(item.sku)}.`, 'success');
          if (onSaved) onSaved();
        } catch (err) {
          errEl.textContent = err.message;
          saveBtn.disabled = false;
        }
      });
    },
  });
}

/* ---- Movement history modal ---- */
async function openMovementsModal(item) {
  let movements;
  try {
    movements = await data.inventoryMovements(item.inventoryId);
  } catch (err) {
    toast(escapeHtml(err.message), 'danger');
    return;
  }
  openModal({
    title: `Movement history — ${item.item}`,
    sub: `${codePill(item.sku)} · every intake, deduction, and adjustment`,
    wide: true,
    body: table({
      columns: [
        { key: 'type', label: 'Movement' },
        { key: 'delta', label: 'Change', num: true },
        { key: 'ref', label: 'Reference' },
        { key: 'reason', label: 'Reason' },
        { key: 'when', label: 'When' },
      ],
      rows: movements.map((m) => ({
        type: m.movementType === 'Intake'
          ? `<span class="badge badge--green"><span class="badge__dot"></span>Intake</span>`
          : m.movementType === 'Distribution'
            ? `<span class="badge badge--teal"><span class="badge__dot"></span>Distribution</span>`
            : `<span class="badge badge--amber"><span class="badge__dot"></span>Adjustment</span>`,
        delta: `<span class="table__num" style="color:${Number(m.quantityDelta) >= 0 ? 'var(--c-green-600)' : 'var(--c-rose-600)'}">${Number(m.quantityDelta) >= 0 ? '+' : ''}${m.quantityDelta}</span>`,
        ref: m.donationCode ? codePill(m.donationCode) : m.distributionCode ? codePill(m.distributionCode) : '<span class="faint">manual</span>',
        reason: `<span style="font-size:var(--fs-sm)">${escapeHtml(m.reason || '—')}</span>`,
        when: escapeHtml(String(m.createdAt || '').slice(0, 16).replace('T', ' ')),
      })),
      empty: 'No movements recorded yet.',
    }),
    footer: `<button class="btn btn--secondary" data-close>Close</button>`,
    onOpen(overlay) {
      overlay.querySelector('[data-close]').addEventListener('click', closeModal);
    },
  });
}

export async function render(el) {
  const inventory = await data.inventory();
  const totalUnits = inventory.reduce((s, i) => s + Number(i.qty), 0);
  const lowStock = inventory.filter((i) => i.qty > 0 && i.qty <= 20).length;
  const outOfStock = inventory.filter((i) => i.qty === 0).length;

  el.innerHTML = `
    ${isLive ? '' : sampleBanner()}

    <header class="page-header">
      <div class="page-header__text">
        <h1 class="page-header__title">Inventory</h1>
        <p class="page-header__subtitle">Physical donations become stock here once approved. Adjustments always carry a reason and a movement record.</p>
      </div>
      <div class="page-header__actions">
        <button class="btn btn--secondary" data-action="adjust">${Icons.edit} Adjust stock</button>
        <button class="btn btn--primary" data-action="add">${Icons.plus} Add stock</button>
      </div>
    </header>

    <section class="section">
      <div class="grid grid--stats">
        <div class="stat stat--teal">
          <div class="stat__head"><span class="stat__label">Distinct items</span><span class="stat__icon stat__icon--teal">${Icons.box}</span></div>
          <div class="stat__value">${inventory.length}</div>
          <div class="stat__delta stat__delta--flat">${Icons.clock}<span>${isLive ? 'live snapshot' : 'sample snapshot'}</span></div>
        </div>
        <div class="stat stat--indigo">
          <div class="stat__head"><span class="stat__label">Total units</span><span class="stat__icon stat__icon--indigo">${Icons.pie}</span></div>
          <div class="stat__value">${totalUnits.toLocaleString('en-US')}</div>
          <div class="stat__delta stat__delta--up">${Icons.trendUp}<span>across all items</span></div>
        </div>
        <div class="stat stat--amber">
          <div class="stat__head"><span class="stat__label">Low stock</span><span class="stat__icon stat__icon--amber">${Icons.alert}</span></div>
          <div class="stat__value">${lowStock}</div>
          <div class="stat__delta stat__delta--flat">${Icons.clock}<span>20 units or fewer</span></div>
        </div>
        <div class="stat stat--rose">
          <div class="stat__head"><span class="stat__label">Out of stock</span><span class="stat__icon stat__icon--rose">${Icons.xCircle}</span></div>
          <div class="stat__value">${outOfStock}</div>
          <div class="stat__delta stat__delta--flat">${Icons.clock}<span>needs restock</span></div>
        </div>
      </div>
    </section>

    <section class="section">
      ${card({
        title: 'Stock on hand',
        sub: isLive ? 'Live inventory — each row traces back to its source donation' : 'Sample inventory — each row traces back to its source donation',
        body: `<div id="invTableHost"></div>`,
      })}
    </section>
  `;

  const host = el.querySelector('#invTableHost');
  const rows = inventory.map((i) => ({
    item: `<div class="table__person">
             <span class="stat__icon stat__icon--teal" style="width:30px;height:30px;border-radius:8px">${Icons.box}</span>
             <div><div class="table__person-name">${escapeHtml(i.item)}</div><div class="table__person-sub">${escapeHtml(i.category)}</div></div>
           </div>`,
    sku: codePill(i.sku),
    qty: `<span class="table__num">${i.qty}</span> <span class="faint">${escapeHtml(i.unit)}</span>`,
    condition: badge(i.condition),
    stock: i.qty === 0
      ? `<span class="badge badge--rose"><span class="badge__dot"></span>Out of stock</span>`
      : i.qty <= 20
        ? `<span class="badge badge--amber"><span class="badge__dot"></span>Low stock</span>`
        : `<span class="badge badge--green"><span class="badge__dot"></span>In stock</span>`,
    source: codePill(i.source),
    updated: escapeHtml(i.updated),
    actions: `
      <div class="row gap-2">
        <button class="btn btn--ghost btn--sm" data-movements="${i.inventoryId}" title="Movement history">${Icons.history}</button>
        <button class="btn btn--ghost btn--sm" data-adjust="${i.inventoryId}" title="Adjust quantity">${Icons.edit}</button>
      </div>`,
  }));

  host.innerHTML = rows.length
    ? table({
        columns: [
          { key: 'item', label: 'Item' },
          { key: 'sku', label: 'SKU' },
          { key: 'qty', label: 'Quantity', num: true },
          { key: 'condition', label: 'Condition' },
          { key: 'stock', label: 'Stock state' },
          { key: 'source', label: 'Source donation' },
          { key: 'updated', label: 'Updated' },
          { key: 'actions', label: '' },
        ],
        rows,
      })
    : emptyState({ icon: 'box', title: 'No stock on hand', text: 'Approve a physical donation or add opening stock.' });

  host.querySelectorAll('[data-adjust]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = inventory.find((x) => String(x.inventoryId) === btn.dataset.adjust);
      if (item) openAdjustModal(item, () => render(el));
    });
  });

  host.querySelectorAll('[data-movements]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = inventory.find((x) => String(x.inventoryId) === btn.dataset.movements);
      if (item) openMovementsModal(item);
    });
  });

  el.querySelectorAll('[data-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.action === 'add') {
        if (!isLive) {
          toast('Browser preview — run the desktop app to manage inventory.', 'info');
          return;
        }
        openAddItemModal(() => render(el));
      } else if (btn.dataset.action === 'adjust') {
        if (!isLive) {
          toast('Browser preview — run the desktop app to adjust stock.', 'info');
          return;
        }
        pickItemForAdjust(inventory, () => render(el));
      }
    });
  });
}

/* Header-level "Adjust stock" opens a picker when the page has stock rows. */
function pickItemForAdjust(inventory, onDone) {
  if (!inventory.length) {
    toast('Nothing to adjust — add stock first.', 'info');
    return;
  }
  openModal({
    title: 'Adjust stock',
    sub: 'Pick the item whose quantity has changed.',
    body: `
      <div class="field">
        <label class="field__label" for="pickItem">Item *</label>
        <select class="select" id="pickItem">
          ${inventory.map((i) => `<option value="${i.inventoryId}">${escapeHtml(i.item)} — ${i.qty} ${escapeHtml(i.unit)} (${escapeHtml(i.sku)})</option>`).join('')}
        </select>
      </div>`,
    footer: `
      <button class="btn btn--secondary" data-close>Cancel</button>
      <button class="btn btn--primary" id="pickGoBtn">${Icons.edit} Continue</button>`,
    onOpen(overlay) {
      overlay.querySelector('[data-close]').addEventListener('click', closeModal);
      overlay.querySelector('#pickGoBtn').addEventListener('click', () => {
        const item = inventory.find((x) => String(x.inventoryId) === overlay.querySelector('#pickItem').value);
        closeModal();
        if (item) openAdjustModal(item, onDone);
      });
    },
  });
}
