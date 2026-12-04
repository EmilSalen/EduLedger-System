/* ==========================================================================
   EduLedger — Donors page
   ========================================================================== */

import { Icons } from '../icons.js';
import { card, table, badge, codePill, avatar, sampleBanner, emptyState, toast, openModal, closeModal, escapeHtml } from '../components/ui.js';
import { data, actions, isLive } from '../data/api.js';

const DONOR_TYPES = ['Individual', 'Business', 'Corporate', 'Organization'];

export function openRegisterDonorModal(onSaved) {
  openModal({
    title: 'Register donor',
    sub: 'A donor code (DNR-####) is assigned automatically.',
    body: `
      <div class="field">
        <label class="field__label" for="donName">Name *</label>
        <input class="input" id="donName" maxlength="160" placeholder="Person, business, or organization" />
      </div>
      <div class="field">
        <label class="field__label" for="donType">Donor type *</label>
        <select class="select" id="donType">
          ${DONOR_TYPES.map((t) => `<option value="${t}">${t}</option>`).join('')}
        </select>
      </div>
      <div class="grid grid--2" style="gap:14px">
        <div class="field">
          <label class="field__label" for="donContact">Contact person</label>
          <input class="input" id="donContact" maxlength="120" />
        </div>
        <div class="field">
          <label class="field__label" for="donPhone">Phone</label>
          <input class="input" id="donPhone" maxlength="40" />
        </div>
      </div>
      <div class="field">
        <label class="field__label" for="donEmail">Email</label>
        <input class="input" id="donEmail" type="email" maxlength="160" />
      </div>
      <div class="field">
        <label class="field__label" for="donAddress">Address</label>
        <input class="input" id="donAddress" maxlength="255" />
      </div>
      <div class="field">
        <label class="field__label" for="donNotes">Notes</label>
        <textarea class="textarea" id="donNotes" maxlength="500" rows="2"></textarea>
      </div>
      <p class="muted" style="font-size:var(--fs-sm)" id="donFormError"></p>`,
    footer: `
      <button class="btn btn--secondary" data-close>Cancel</button>
      <button class="btn btn--primary" id="donSaveBtn">${Icons.check} Save donor</button>`,
    onOpen(overlay) {
      overlay.querySelector('[data-close]').addEventListener('click', closeModal);
      overlay.querySelector('#donName').focus();
      overlay.querySelector('#donSaveBtn').addEventListener('click', async () => {
        const errEl = overlay.querySelector('#donFormError');
        const saveBtn = overlay.querySelector('#donSaveBtn');
        errEl.textContent = '';
        saveBtn.disabled = true;
        try {
          const saved = await actions.donors.create({
            name: overlay.querySelector('#donName').value,
            donorType: overlay.querySelector('#donType').value,
            contactPerson: overlay.querySelector('#donContact').value.trim() || null,
            email: overlay.querySelector('#donEmail').value.trim() || null,
            phone: overlay.querySelector('#donPhone').value.trim() || null,
            address: overlay.querySelector('#donAddress').value.trim() || null,
            notes: overlay.querySelector('#donNotes').value.trim() || null,
          });
          closeModal();
          toast(`Donor registered: ${escapeHtml(saved.name)} (${escapeHtml(saved.donor_code)}).`, 'success');
          if (onSaved) onSaved();
        } catch (err) {
          errEl.textContent = err.message;
          saveBtn.disabled = false;
        }
      });
    },
  });
}

/* ---- Edit donor modal (flexes the existing validate-on-service path) ----
   openRegisterDonorModal handles creation; this handles updating an existing
   donor, prefilling every field including status. */
export function openEditDonorModal(donorId, onSaved) {
  data.donor(donorId).then((d) => {
    if (!d) {
      toast('Donor not found.', 'danger');
      return;
    }
    openModal({
      title: `Edit ${d.donor_code}`,
      sub: 'Changes apply immediately on save.',
      body: `
      <div class="field">
        <label class="field__label" for="donName">Name *</label>
        <input class="input" id="donName" maxlength="160" value="${escapeHtml(d.name || '')}" />
      </div>
      <div class="grid grid--2" style="gap:14px">
        <div class="field">
          <label class="field__label" for="donType">Donor type *</label>
          <select class="select" id="donType">
            ${DONOR_TYPES.map((t) => `<option value="${t}" ${d.donor_type === t ? 'selected' : ''}>${t}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label class="field__label" for="donStatus">Status</label>
          <select class="select" id="donStatus">
            <option value="Active" ${d.status === 'Active' ? 'selected' : ''}>Active</option>
            <option value="Inactive" ${d.status === 'Inactive' ? 'selected' : ''}>Inactive</option>
          </select>
        </div>
      </div>
      <div class="grid grid--2" style="gap:14px">
        <div class="field">
          <label class="field__label" for="donContact">Contact person</label>
          <input class="input" id="donContact" maxlength="120" value="${escapeHtml(d.contact_person || '')}" />
        </div>
        <div class="field">
          <label class="field__label" for="donPhone">Phone</label>
          <input class="input" id="donPhone" maxlength="40" value="${escapeHtml(d.phone || '')}" />
        </div>
      </div>
      <div class="field">
        <label class="field__label" for="donEmail">Email</label>
        <input class="input" id="donEmail" type="email" maxlength="160" value="${escapeHtml(d.email || '')}" />
      </div>
      <div class="field">
        <label class="field__label" for="donAddress">Address</label>
        <input class="input" id="donAddress" maxlength="255" value="${escapeHtml(d.address || '')}" />
      </div>
      <div class="field">
        <label class="field__label" for="donNotes">Notes</label>
        <textarea class="textarea" id="donNotes" maxlength="500" rows="2">${escapeHtml(d.notes || '')}</textarea>
      </div>
      <p class="muted" style="font-size:var(--fs-sm)" id="donFormError"></p>`,
      footer: `
      <button class="btn btn--secondary" data-close>Cancel</button>
      <button class="btn btn--primary" id="donSaveBtn">${Icons.check} Save changes</button>`,
      onOpen(overlay) {
        overlay.querySelector('[data-close]').addEventListener('click', closeModal);
        overlay.querySelector('#donSaveBtn').addEventListener('click', async () => {
          const errEl = overlay.querySelector('#donFormError');
          const saveBtn = overlay.querySelector('#donSaveBtn');
          errEl.textContent = '';
          saveBtn.disabled = true;
          try {
            const saved = await actions.donors.update(donorId, {
              name: overlay.querySelector('#donName').value,
              donorType: overlay.querySelector('#donType').value,
              contactPerson: overlay.querySelector('#donContact').value.trim() || null,
              email: overlay.querySelector('#donEmail').value.trim() || null,
              phone: overlay.querySelector('#donPhone').value.trim() || null,
              address: overlay.querySelector('#donAddress').value.trim() || null,
              notes: overlay.querySelector('#donNotes').value.trim() || null,
              status: overlay.querySelector('#donStatus').value,
            });
            closeModal();
            toast(`Donor saved: ${escapeHtml(saved.name)} (${escapeHtml(saved.donor_code)}).`, 'success');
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

/* ---- Detail: donor record + donation history ---- */
export async function openDonorDetailModal(donorId, onChanged) {
  let d;
  try {
    d = await data.donor(donorId);
  } catch (err) {
    toast(escapeHtml(err.message), 'danger');
    return;
  }
  if (!d) {
    toast('Donor not found.', 'danger');
    return;
  }
  let donations;
  try {
    donations = (await data.donations()).filter((x) => Number(x.donorId) === Number(donorId));
  } catch {
    donations = [];
  }

  openModal({
    title: d.name,
    sub: `${d.donor_type} donor · registered ${String(d.created_at || '').slice(0, 10)}`,
    wide: true,
    body: `
      <div class="kv-list" style="margin-bottom:16px">
        <div class="kv-list__row"><span class="kv-list__key">Reference</span><span class="kv-list__value">${codePill(d.donor_code)}</span></div>
        <div class="kv-list__row"><span class="kv-list__key">Status</span><span class="kv-list__value">${badge(d.status)}</span></div>
        <div class="kv-list__row"><span class="kv-list__key">Contact person</span><span class="kv-list__value">${escapeHtml(d.contact_person || '—')}</span></div>
        <div class="kv-list__row"><span class="kv-list__key">Email</span><span class="kv-list__value">${escapeHtml(d.email || '—')}</span></div>
        <div class="kv-list__row"><span class="kv-list__key">Phone</span><span class="kv-list__value">${escapeHtml(d.phone || '—')}</span></div>
        <div class="kv-list__row"><span class="kv-list__key">Address</span><span class="kv-list__value">${escapeHtml(d.address || '—')}</span></div>
        ${d.notes ? `<div class="kv-list__row"><span class="kv-list__key">Notes</span><span class="kv-list__value">${escapeHtml(d.notes)}</span></div>` : ''}
      </div>
      <h4 class="card__title" style="margin:0 0 8px;font-size:var(--fs-h3)">Donation history (${donations.length})</h4>
      ${donations.length ? table({
        columns: [
          { key: 'code', label: 'Reference' },
          { key: 'type', label: 'Type' },
          { key: 'detail', label: 'Amount / items' },
          { key: 'date', label: 'Received' },
          { key: 'status', label: 'Status' },
        ],
        rows: donations.map((x) => ({
          code: codePill(x.code),
          type: `<span class="badge badge--${x.type === 'Monetary' ? 'teal' : 'neutral'}">${x.type}</span>`,
          detail: x.type === 'Monetary' ? `<span class="table__num">${escapeHtml(x.amount)}</span>` : `<span>${escapeHtml(x.items)}</span>`,
          date: escapeHtml(x.date),
          status: badge(x.status),
        })),
      }) : '<div class="muted" style="font-size:var(--fs-sm)">No donations recorded yet from this donor.</div>'}`,
    footer: `
      <button class="btn btn--secondary" data-close>Close</button>
      <button class="btn btn--primary" id="donEditBtn">${Icons.edit} Edit donor</button>`,
    onOpen(overlay) {
      overlay.querySelector('[data-close]').addEventListener('click', closeModal);
      overlay.querySelector('#donEditBtn').addEventListener('click', () => {
        closeModal();
        openEditDonorModal(donorId, onChanged);
      });
    },
  });
}

export async function render(el) {
  const donors = await data.donors();

  el.innerHTML = `
    ${isLive ? '' : sampleBanner()}

    <header class="page-header">
      <div class="page-header__text">
        <h1 class="page-header__title">Donors</h1>
        <p class="page-header__subtitle">Individuals, businesses, and organizations who support the program.</p>
      </div>
      <div class="page-header__actions">
        <button class="btn btn--secondary" data-action="export">${Icons.download} Export list</button>
        <button class="btn btn--primary" data-action="add">${Icons.plus} Register donor</button>
      </div>
    </header>

    <section class="section">
      <div class="grid grid--stats">
        ${[
          { label: 'Total donors', value: String(donors.length), icon: 'donors', tone: 'indigo' },
          { label: 'Corporate / business', value: String(donors.filter((d) => d.type === 'Corporate' || d.type === 'Business').length), icon: 'building', tone: 'teal' },
          { label: 'Organizations', value: String(donors.filter((d) => d.type === 'Organization').length), icon: 'users', tone: 'green' },
          { label: 'Individuals', value: String(donors.filter((d) => d.type === 'Individual').length), icon: 'beneficiaries', tone: 'amber' },
        ].map((s) => `
          <div class="stat stat--${s.tone}" style="--sp-5:var(--sp-4)">
            <div class="stat__head">
              <span class="stat__label">${s.label}</span>
              <span class="stat__icon stat__icon--${s.tone}">${Icons[s.icon]}</span>
            </div>
            <div class="stat__value">${s.value}</div>
          </div>`).join('')}
      </div>
    </section>

    <section class="section">
      ${card({
        title: 'All donors',
        sub: isLive ? `Live directory — ${donors.length} donors` : 'Sample directory — 8 of 48 shown',
        actions: `
          <div class="topbar__search" style="flex:0 1 240px">
            <input id="donorSearch" type="search" placeholder="Filter donors…" aria-label="Filter donors" style="height:32px" />
          </div>`,
        body: `<div id="donorTableHost"></div>`,
      })}
    </section>
  `;

  const host = el.querySelector('#donorTableHost');
  const search = el.querySelector('#donorSearch');

  function draw(filter = '') {
    const q = filter.trim().toLowerCase();
    const rows = donors
      .filter((d) =>
        !q ||
        d.name.toLowerCase().includes(q) ||
        d.type.toLowerCase().includes(q) ||
        d.contact.toLowerCase().includes(q))
      .map((d) => ({
        name: `<button class="btn btn--ghost btn--sm code-link" data-donor-id="${d.donorId}" title="View details" style="text-align:left;padding:0;border:none;background:none;cursor:pointer"><div class="table__person">${avatar(d.name)}<div><div class="table__person-name">${escapeHtml(d.name)}</div><div class="table__person-sub">${escapeHtml(d.contact)}</div></div></div></button>`,
        id: codePill(d.id),
        type: `<span class="badge badge--outline">${escapeHtml(d.type)}</span>`,
        donations: escapeHtml(String(d.donations)),
        total: `<span class="table__num">${escapeHtml(d.total)}</span>`,
        status: badge(d.status),
        actions: `<button class="btn btn--ghost btn--sm" data-edit="${d.donorId}" title="Edit donor">${Icons.edit}</button>`,
      }));

    host.innerHTML = rows.length
      ? table({
          columns: [
            { key: 'name', label: 'Donor' },
            { key: 'id', label: 'ID' },
            { key: 'type', label: 'Type' },
            { key: 'donations', label: 'Donations', num: true },
            { key: 'total', label: 'Total given', num: true },
            { key: 'status', label: 'Status' },
            { key: 'actions', label: '' },
          ],
          rows,
        })
      : emptyState({ icon: 'search', title: 'No donors match', text: `Nothing found for “${filter}”. Try a different name or type.` });
  }

  search.addEventListener('input', () => draw(search.value));
  draw();

  host.querySelectorAll('.code-link').forEach((btn) => {
    btn.addEventListener('click', () => openDonorDetailModal(Number(btn.dataset.donorId), () => render(el)));
  });
  host.querySelectorAll('[data-edit]').forEach((btn) => {
    btn.addEventListener('click', () => openEditDonorModal(Number(btn.dataset.edit), () => render(el)));
  });

  el.querySelectorAll('[data-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.action === 'add') {
        if (!isLive) {
          toast('Browser preview — run the desktop app to register donors.', 'info');
          return;
        }
        openRegisterDonorModal(() => render(el));
      } else {
        toast('Export is a preview action — CSV/PDF export arrives with the Reports stage.', 'success');
      }
    });
  });

  if (new URLSearchParams(location.hash.split('?')[1] || '').get('new') === 'donor') {
    history.replaceState(null, '', location.pathname + '#/donors');
    if (isLive) openRegisterDonorModal(() => render(el));
  }
}

