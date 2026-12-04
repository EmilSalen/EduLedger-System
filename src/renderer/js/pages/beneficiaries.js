/* ==========================================================================
   EduLedger — Beneficiaries page
   Development data is ANONYMIZED ("Sample Child 01", guardian "—"); the
   DB schema + triggers enforce consent bookkeeping before real names are
   stored. Never send child personal fields to the blockchain stage.
   ========================================================================== */

import { Icons } from '../icons.js';
import { card, table, badge, codePill, avatar, sampleBanner, toast, openModal, closeModal, emptyState, escapeHtml } from '../components/ui.js';
import { data, actions, isLive } from '../data/api.js';

const nowDate = () => new Date().toISOString().slice(0, 10);

/* ---- Enroll modal: anonymized placeholder or full consent record ---- */
export function openEnrollModal(onSaved) {
  openModal({
    title: 'Enroll beneficiary',
    sub: 'Register as an anonymized placeholder now, or record guardian consent to store the real name.',
    wide: true,
    body: `
      <div class="field">
        <label class="field__label">Consent status *</label>
        <div class="row gap-2" style="margin-top:4px">
          <label class="checkbox"><input type="radio" name="benMode" value="anon" checked /> Anonymized placeholder (no personal data)</label>
          <label class="checkbox"><input type="radio" name="benMode" value="real" /> Real child — guardian consent obtained</label>
        </div>
        <span class="field__hint">Anonymized children get a placeholder name (e.g. "Sample Child 01"). Their identity stays out of the system until consent is recorded.</span>
      </div>
      <div id="benAnonBlock">
        <div class="grid grid--2" style="gap:14px">
          <div class="field">
            <label class="field__label" for="benAnonSection">Section</label>
            <input class="input" id="benAnonSection" placeholder="e.g. Kinder - Rose" maxlength="40" />
          </div>
          <div class="field">
            <label class="field__label" for="benAnonBirth">Birthdate</label>
            <input class="input" id="benAnonBirth" type="date" />
          </div>
        </div>
      </div>
      <div id="benRealBlock" style="display:none">
        <div class="field">
          <label class="field__label" for="benRealName">Child's real name *</label>
          <input class="input" id="benRealName" maxlength="120" placeholder="Full name as written on the consent form" />
        </div>
        <div class="grid grid--2" style="gap:14px">
          <div class="field">
            <label class="field__label" for="benRealGuardian">Guardian name *</label>
            <input class="input" id="benRealGuardian" maxlength="120" />
          </div>
          <div class="field">
            <label class="field__label" for="benRealBirth">Birthdate</label>
            <input class="input" id="benRealBirth" type="date" />
          </div>
        </div>
        <div class="grid grid--2" style="gap:14px">
          <div class="field">
            <label class="field__label" for="benRealSection">Section</label>
            <input class="input" id="benRealSection" maxlength="40" />
          </div>
          <div class="field">
            <label class="field__label" for="benConsentDate">Consent date *</label>
            <input class="input" id="benConsentDate" type="date" value="${nowDate()}" />
          </div>
        </div>
        <div class="field">
          <label class="field__label" for="benRecordedBy">Consent recorded by *</label>
          <input class="input" id="benRecordedBy" maxlength="120" placeholder="Name of staff member who witnessed consent" />
        </div>
      </div>
      <p class="muted" style="font-size:var(--fs-sm);min-height:18px" id="benFormError"></p>`,
    footer: `
      <button class="btn btn--secondary" data-close>Cancel</button>
      <button class="btn btn--primary" id="benSaveBtn">${Icons.check} Enroll</button>`,
    onOpen(overlay) {
      const anonBlock = overlay.querySelector('#benAnonBlock');
      const realBlock = overlay.querySelector('#benRealBlock');
      function syncMode() {
        const real = overlay.querySelector('input[name="benMode"]:checked').value === 'real';
        anonBlock.style.display = real ? 'none' : '';
        realBlock.style.display = real ? '' : 'none';
      }
      overlay.querySelectorAll('input[name="benMode"]').forEach((r) => r.addEventListener('change', syncMode));
      syncMode();

      overlay.querySelector('[data-close]').addEventListener('click', closeModal);
      overlay.querySelector('#benSaveBtn').addEventListener('click', async () => {
        const errEl = overlay.querySelector('#benFormError');
        const saveBtn = overlay.querySelector('#benSaveBtn');
        errEl.textContent = '';
        saveBtn.disabled = true;
        try {
          const real = overlay.querySelector('input[name="benMode"]:checked').value === 'real';
          if (real) {
            const saved = await actions.beneficiaries.enroll({
              childName: overlay.querySelector('#benRealName').value,
              guardianName: overlay.querySelector('#benRealGuardian').value.trim() || null,
              birthdate: overlay.querySelector('#benRealBirth').value || null,
              section: overlay.querySelector('#benRealSection').value.trim() || null,
              isAnonymized: false,
              consentGiven: 1,
              consentDate: overlay.querySelector('#benConsentDate').value,
              consentRecordedBy: overlay.querySelector('#benRecordedBy').value.trim(),
            });
            closeModal();
            toast(`Beneficiary enrolled: ${escapeHtml(saved.child_name)} (${escapeHtml(saved.beneficiary_code)}).`, 'success');
          } else {
            const saved = await actions.beneficiaries.enroll({
              childName: realPlaceholderName(),
              birthdate: overlay.querySelector('#benAnonBirth').value || null,
              section: overlay.querySelector('#benAnonSection').value.trim() || null,
              isAnonymized: true,
            });
            closeModal();
            toast(`Anonymized beneficiary enrolled: ${escapeHtml(saved.beneficiary_code)}.`, 'success');
          }
          if (onSaved) onSaved();
        } catch (err) {
          errEl.textContent = err.message;
          saveBtn.disabled = false;
        }
      });
      overlay.querySelector('#benRealName').focus();
    },
  });
}

/* Placeholder name with the next free number, e.g. "Sample Child 09". */
function realPlaceholderName() {
  const existing = [...document.querySelectorAll('.table__person-name')]
    .map((el) => el.textContent)
    .filter((t) => /^Sample Child \d+$/.test(t))
    .map((t) => Number(t.split(' ').pop()));
  const next = (existing.length ? Math.max(...existing) : 0) + 1;
  return `Sample Child ${String(next).padStart(2, '0')}`;
}

/* ---- Set active/inactive state ---- */
function confirmSetState(b, nextStatus, onDone) {
  openModal({
    title: `${nextStatus === 'Active' ? 'Reactivate' : 'Deactivate'} ${b.id}`,
    sub: `${nextStatus === 'Active'
      ? 'The child becomes eligible for distributions again.'
      : 'The child stays enrolled, but cannot be added to new distributions.'}`,
    body: `
      <div class="kv-list" style="margin-bottom:14px">
        <div class="kv-list__row"><span class="kv-list__key">Child</span><span class="kv-list__value">${escapeHtml(b.name)}</span></div>
        <div class="kv-list__row"><span class="kv-list__key">ID</span><span class="kv-list__value">${codePill(b.id)}</span></div>
        <div class="kv-list__row"><span class="kv-list__key">Current status</span><span class="kv-list__value">${badge(b.status)}</span></div>
        <div class="kv-list__row"><span class="kv-list__key">New status</span><span class="kv-list__value">${badge(nextStatus)}</span></div>
      </div>
      <p class="muted" style="font-size:var(--fs-sm);min-height:18px" id="benStateError"></p>`,
    footer: `
      <button class="btn btn--secondary" data-close>Cancel</button>
      <button class="btn btn--${nextStatus === 'Active' ? 'primary' : 'danger'}" id="benStateBtn">${Icons.check} Confirm</button>`,
    onOpen(overlay) {
      overlay.querySelector('[data-close]').addEventListener('click', closeModal);
      overlay.querySelector('#benStateBtn').addEventListener('click', async () => {
        const btn = overlay.querySelector('#benStateBtn');
        const errEl = overlay.querySelector('#benStateError');
        btn.disabled = true;
        try {
          await actions.beneficiaries.setState(b.beneficiaryId, nextStatus);
          closeModal();
          toast(`${escapeHtml(b.name)} is now ${nextStatus}.`, 'success');
          if (onDone) onDone();
        } catch (err) {
          errEl.textContent = err.message;
          btn.disabled = false;
        }
      });
    },
  });
}

export async function render(el) {
  const beneficiaries = await data.beneficiaries();
  const active = beneficiaries.filter((b) => b.status === 'Active').length;
  const sections = [...new Set(beneficiaries.map((b) => b.section))].filter((s) => s && s !== '—');
  const withBenefits = beneficiaries.reduce((s, b) => s + Number(b.benefitsReceived), 0);

  let currentSection = 'all';

  el.innerHTML = `
    ${isLive
      ? ''
      : sampleBanner('Beneficiary records are fabricated. No real child data exists in this build — privacy-first handling (consent, minimal fields, access control) is planned for the data stage.')}

    <header class="page-header">
      <div class="page-header__text">
        <h1 class="page-header__title">Beneficiaries</h1>
        <p class="page-header__subtitle">The children the program serves. Enroll anonymized placeholders or record real names behind guardian consent.</p>
      </div>
      <div class="page-header__actions">
        <button class="btn btn--secondary" data-action="export">${Icons.download} Export</button>
        <button class="btn btn--primary" data-action="add">${Icons.plus} Enroll beneficiary</button>
      </div>
    </header>

    <section class="section">
      <div class="grid grid--stats">
        <div class="stat stat--indigo">
          <div class="stat__head"><span class="stat__label">Enrolled</span><span class="stat__icon stat__icon--indigo">${Icons.beneficiaries}</span></div>
          <div class="stat__value">${beneficiaries.length}</div>
          <div class="stat__delta stat__delta--flat">${Icons.clock}<span>${isLive ? 'live roster' : 'of 62 in roster'}</span></div>
        </div>
        <div class="stat stat--green">
          <div class="stat__head"><span class="stat__label">Active</span><span class="stat__icon stat__icon--green">${Icons.checkCircle}</span></div>
          <div class="stat__value">${active}</div>
          <div class="stat__delta stat__delta--up">${Icons.trendUp}<span>eligible for distributions</span></div>
        </div>
        <div class="stat stat--teal">
          <div class="stat__head"><span class="stat__label">Sections</span><span class="stat__icon stat__icon--teal">${Icons.school}</span></div>
          <div class="stat__value">${sections.length}</div>
          <div class="stat__delta stat__delta--flat">${Icons.clock}<span>${escapeHtml(sections.join(' · ') || 'no sections yet')}</span></div>
        </div>
        <div class="stat stat--amber">
          <div class="stat__head"><span class="stat__label">Benefits given</span><span class="stat__icon stat__icon--amber">${Icons.pie}</span></div>
          <div class="stat__value">${withBenefits}</div>
          <div class="stat__delta stat__delta--flat">${Icons.clock}<span>${isLive ? 'completed distributions, all time' : 'per child — sample'}</span></div>
        </div>
      </div>
    </section>

    <section class="section">
      ${card({
        title: 'Beneficiary roster',
        sub: isLive ? `Live roster — ${beneficiaries.length} children` : 'Sample roster — 8 of 62 shown',
        actions: `
          <div class="tabs" style="border:none;margin:0">
            <button class="tab is-active" data-section="all">All</button>
            ${sections.map((s) => `<button class="tab" data-section="${escapeHtml(s)}">${escapeHtml(s)}</button>`).join('')}
          </div>`,
        body: `<div id="beneficiaryTableHost"></div>`,
      })}
    </section>
  `;

  const tableHost = el.querySelector('#beneficiaryTableHost');

  function draw() {
    const rows = beneficiaries
      .filter((b) => currentSection === 'all' || b.section === currentSection)
      .map((b) => ({
        name: `<div class="table__person">${avatar(b.name)}<div><div class="table__person-name">${escapeHtml(b.name)}</div><div class="table__person-sub">Guardian: ${escapeHtml(b.guardian)}</div></div></div>`,
        id: codePill(b.id),
        section: `<span class="badge badge--outline">${escapeHtml(b.section)}</span>`,
        age: escapeHtml(String(b.age)),
        received: `<span class="table__num">${b.benefitsReceived}</span>`,
        last: escapeHtml(b.lastBenefit),
        status: badge(b.status),
        actions: `
          <div class="row gap-2">
            ${b.status === 'Active'
              ? `<button class="btn btn--ghost btn--sm" data-deactivate="${b.beneficiaryId}">Deactivate</button>`
              : `<button class="btn btn--ghost btn--sm" data-activate="${b.beneficiaryId}">Activate</button>`}
          </div>`,
      }));

    tableHost.innerHTML = rows.length
      ? table({
          columns: [
            { key: 'name', label: 'Child' },
            { key: 'id', label: 'ID' },
            { key: 'section', label: 'Section' },
            { key: 'age', label: 'Age', num: true },
            { key: 'received', label: 'Benefits', num: true },
            { key: 'last', label: 'Last benefit' },
            { key: 'status', label: 'Status' },
            { key: 'actions', label: '' },
          ],
          rows,
        })
      : emptyState({ icon: 'search', title: 'No children in this view', text: 'Try a different section.' });

    tableHost.querySelectorAll('[data-deactivate]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const b = beneficiaries.find((x) => String(x.beneficiaryId) === btn.dataset.deactivate);
        confirmSetState(b, 'Inactive', () => render(el));
      });
    });
    tableHost.querySelectorAll('[data-activate]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const b = beneficiaries.find((x) => String(x.beneficiaryId) === btn.dataset.activate);
        confirmSetState(b, 'Active', () => render(el));
      });
    });
  }

  el.querySelectorAll('.tab').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => {
      el.querySelectorAll('.tab').forEach((t) => t.classList.remove('is-active'));
      tabBtn.classList.add('is-active');
      currentSection = tabBtn.dataset.section;
      draw();
    });
  });

  draw();

  el.querySelectorAll('[data-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.action === 'add') {
        if (!isLive) {
          toast('Browser preview — run the desktop app to enroll beneficiaries.', 'info');
          return;
        }
        openEnrollModal(() => render(el));
      } else {
        toast('Export is a preview action — CSV/PDF export arrives with the Reports stage.', 'success');
      }
    });
  });

  if (new URLSearchParams(location.hash.split('?')[1] || '').get('new') === 'beneficiary') {
    history.replaceState(null, '', location.pathname + '#/beneficiaries');
    if (isLive) openEnrollModal(() => render(el));
  }
}
