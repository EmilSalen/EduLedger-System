/* ==========================================================================
   EduLedger — Settings page
   Reads/writes the organization row and ui.* preferences through the IPC
   bridge. In browser preview the widgets render but saving is disabled.
   ========================================================================== */

import { Icons } from '../icons.js';
import { card, sampleBanner, toast, escapeHtml, openModal, closeModal, roleLabel } from '../components/ui.js';
import { data, actions, meta, isLive, shortDateTime } from '../data/api.js';

function fmtBytes(n) {
  if (!Number.isFinite(n)) return '—';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
  return n + ' B';
}

export async function render(el) {
  const [org, prefs, m, account] = await Promise.all([
    data.organization(), data.preferences(), meta(), data.account(),
  ]);
  const backupInfo = isLive ? await data.backupInfo() : { databasePath: '%APPDATA%\\EduLedger\\eduledger.db', backupFolder: '%APPDATA%\\EduLedger\\backups', backups: [] };

  el.innerHTML = `
    ${isLive ? '' : sampleBanner('Settings are visual placeholders in browser preview. Run the desktop app to persist changes.')}

    <header class="page-header">
      <div class="page-header__text">
        <h1 class="page-header__title">Settings</h1>
        <p class="page-header__subtitle">School information, display preferences, and the status of database and blockchain configuration.</p>
      </div>
    </header>

    <section class="section grid grid--2">
      ${card({
        title: 'Account',
        sub: 'The account whose name appears in the sidebar and topbar',
        body: `
          <div class="kv-list" style="margin-bottom: 12px">
            <div class="kv-list__row"><span class="kv-list__key">Username</span><span class="kv-list__value">${escapeHtml(account.username)}</span></div>
            <div class="kv-list__row"><span class="kv-list__key">Role</span><span class="kv-list__value">${escapeHtml(roleLabel(account.role))}</span></div>
          </div>
          <div class="field">
            <label class="field__label" for="acctFullName">Display name</label>
            <input class="input" id="acctFullName" value="${escapeHtml(account.full_name)}" ${isLive ? '' : 'disabled'} />
            <span class="field__hint">Shown in the sidebar and topbar. The username and role are fixed.</span>
          </div>
          <div style="margin-top:18px">
            <button class="btn btn--primary" data-action="save-account" ${isLive ? '' : 'disabled'}>${Icons.check} Save display name</button>
          </div>`,
      })}

      ${card({
        title: 'School Information',
        sub: 'Saved to the local database',
        body: `
          <div class="field">
            <label class="field__label" for="orgName">School name</label>
            <input class="input" id="orgName" value="${escapeHtml(org.name)}" />
            <span class="field__hint">${isLive ? 'The school name appears on the dashboard greeting.' : 'Sample value — will sync to the database once the desktop app saves it.'}</span>
          </div>
          <div class="field">
            <label class="field__label" for="orgAddress">Address</label>
            <input class="input" id="orgAddress" value="${escapeHtml(org.address || '')}" />
          </div>
          <div class="field">
            <label class="field__label" for="orgContact">Contact number</label>
            <input class="input" id="orgContact" value="${escapeHtml(org.contact_number || '')}" />
          </div>
          <div style="margin-top:18px">
            <button class="btn btn--primary" data-action="save-profile">${Icons.check} Save school information</button>
          </div>`,
      })}

      ${card({
        title: 'Appearance',
        sub: 'Interface preferences',
        body: `
          <div class="kv-list" style="margin-bottom: 8px">
            <div class="kv-list__row">
              <span class="kv-list__key">Theme</span>
              <span class="kv-list__value">
                <span class="badge badge--indigo"><span class="badge__dot"></span>Light (fixed)</span>
              </span>
            </div>
            <div class="kv-list__row">
              <span class="kv-list__key">Accent</span>
              <span class="kv-list__value">Indigo (fixed)</span>
            </div>
          </div>
          <hr class="divider" style="margin:14px 0" />
          <label class="checkbox" style="margin-bottom:10px">
            <input type="checkbox" id="prefCompact" ${prefs['ui.compactTables'] !== '0' ? 'checked' : ''} /> Compact tables (smaller row height)
          </label>
          <label class="checkbox" style="margin-bottom:18px">
            <input type="checkbox" id="prefBanners" ${prefs['ui.showSampleBanners'] !== '0' ? 'checked' : ''} /> Show sample-data banners
          </label>
          <button class="btn btn--secondary" data-action="save-appearance">${Icons.check} Save preferences</button>`,
      })}
    </section>

    <section class="section grid grid--2">
      ${card({
        title: 'Data & database',
        sub: 'Connected — local SQLite database',
        body: `
          <div class="stack gap-3">
            <div class="row gap-3">
              <span class="stat__icon stat__icon--teal" style="width:36px;height:36px">${Icons.database}</span>
              <div class="grow">
                <div style="font-weight:600;color:var(--text-strong)">Local database</div>
                <div class="muted" style="font-size:var(--fs-sm)">SQLite file at %APPDATA%\\EduLedger\\eduledger.db, accessed only through the Electron main process. There is no database server and no credentials to manage.</div>
              </div>
              <span class="badge badge--green"><span class="badge__dot"></span>${isLive ? 'Connected' : 'Preview'}</span>
            </div>
            <div class="row gap-3">
              <span class="stat__icon stat__icon--indigo" style="width:36px;height:36px">${Icons.download}</span>
              <div class="grow">
                <div style="font-weight:600;color:var(--text-strong)">Backup & restore</div>
                <div class="muted" style="font-size:var(--fs-sm)">Save a copy of the database, or restore the database from a previous backup. Backups are validated before they are written and before any restore runs.</div>
              </div>
              <span class="badge badge--green"><span class="badge__dot"></span>Available</span>
            </div>
            <div class="kv-list" data-section="backup-info">
              <div class="kv-list__row"><span class="kv-list__key">Database location</span><span class="kv-list__value" id="bkDbPath">${escapeHtml(backupInfo.databasePath)}</span></div>
              <div class="kv-list__row"><span class="kv-list__key">Backup folder</span><span class="kv-list__value" id="bkFolder">${escapeHtml(backupInfo.backupFolder)}</span></div>
              <div class="kv-list__row"><span class="kv-list__key">Last backup</span><span class="kv-list__value" id="bkLast">${backupInfo.backups.length ? escapeHtml(backupInfo.backups[0].name + ' — ' + shortDateTime(backupInfo.backups[0].modified)) : 'None in the backup folder yet'}</span></div>
            </div>
            <div class="row gap-3">
              <button class="btn btn--secondary" data-action="backup-create">${Icons.download} Create backup</button>
              <button class="btn btn--secondary" data-action="backup-restore">${Icons.upload} Restore backup</button>
            </div>
          </div>`,
      })}

      ${card({
        title: 'Blockchain',
        sub: 'Active — Base Sepolia verification',
        body: `
          <div class="stack gap-3">
            <div class="row gap-3">
              <span class="stat__icon stat__icon--indigo" style="width:36px;height:36px">${Icons.blockchain}</span>
              <div class="grow">
                <div style="font-weight:600;color:var(--text-strong)">Network connection</div>
                <div class="muted" style="font-size:var(--fs-sm)">Verification runs on the Base Sepolia test network through the deployed contract. Open the Blockchain Verification page to plan, anchor, and verify batches.</div>
              </div>
              <span class="badge badge--green"><span class="badge__dot"></span>Active</span>
            </div>
          </div>`,
      })}
    </section>

    <section class="section">
      ${card({
        title: 'About',
        sub: 'Build information',
        body: `
          <div class="kv-list">
            <div class="kv-list__row"><span class="kv-list__key">Application</span><span class="kv-list__value">EduLedger Desktop</span></div>
            <div class="kv-list__row"><span class="kv-list__key">Version</span><span class="kv-list__value">0.1.0</span></div>
            <div class="kv-list__row"><span class="kv-list__key">Data source</span><span class="kv-list__value">${isLive ? 'SQLite — local database file' : 'Sample data — no database connected'}</span></div>
            <div class="kv-list__row"><span class="kv-list__key">Blockchain</span><span class="kv-list__value">Base Sepolia test network</span></div>
          </div>`,
      })}
    </section>
  `;

  el.querySelectorAll('[data-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!isLive) {
        toast('Browser preview — run the desktop app to save settings.', 'info');
        return;
      }
      try {
        if (btn.dataset.action === 'save-account') {
          const saved = await actions.settings.saveAccount(el.querySelector('#acctFullName').value.trim());
          toast(`Display name saved: ${escapeHtml(saved.full_name)}.`, 'success');
          if (window.__eduledgerApplyAccount) window.__eduledgerApplyAccount(saved);
        } else if (btn.dataset.action === 'save-profile') {
          const saved = await actions.settings.saveOrganization({
            name: el.querySelector('#orgName').value.trim(),
            address: el.querySelector('#orgAddress').value.trim() || null,
            contactNumber: el.querySelector('#orgContact').value.trim() || null,
          });
          toast(`School information saved${saved && saved.name ? ': ' + escapeHtml(saved.name) : ''}.`, 'success');
        } else if (btn.dataset.action === 'save-appearance') {
          await actions.settings.savePreferences({
            'ui.compactTables': el.querySelector('#prefCompact').checked ? '1' : '0',
            'ui.showSampleBanners': el.querySelector('#prefBanners').checked ? '1' : '0',
          });
          toast('Preferences saved.', 'success');
        } else if (btn.dataset.action === 'backup-create') {
          const res = await actions.backup.create();
          if (res && res.cancelled) { toast('Backup cancelled — nothing was written.', 'info'); return; }
          toast(`Backup created and verified: ${escapeHtml(res.path)} (integrity ${escapeHtml(res.integrity)}, ${res.tables} tables).`, 'success');
          refreshBackupInfo();
        } else if (btn.dataset.action === 'backup-restore') {
          const picked = await actions.backup.pickBackup();
          if (picked && picked.cancelled) { toast('Restore cancelled — nothing was selected.', 'info'); return; }
          confirmRestore(picked);
        }
      } catch (err) {
        toast(escapeHtml(err.message), 'danger');
      }
    });
  });

  function refreshBackupInfo() {
    data.backupInfo().then((info) => {
      el.querySelector('#bkDbPath').textContent = info.databasePath;
      el.querySelector('#bkFolder').textContent = info.backupFolder;
      el.querySelector('#bkLast').textContent = info.backups.length
        ? `${info.backups[0].name} — ${shortDateTime(info.backups[0].modified)}`
        : 'None in the backup folder yet';
    }).catch(() => { /* info refresh is best-effort */ });
  }

  function confirmRestore(picked) {
    openModal({
      title: 'Restore database from backup',
      sub: 'Restoring replaces the current database contents. This cannot be undone from the app.',
      body: `
        <div class="kv-list" style="margin-bottom:14px">
          <div class="kv-list__row"><span class="kv-list__key">Backup file</span><span class="kv-list__value">${escapeHtml(picked.path)}</span></div>
          <div class="kv-list__row"><span class="kv-list__key">Modified</span><span class="kv-list__value">${escapeHtml(shortDateTime(picked.modified))}</span></div>
          <div class="kv-list__row"><span class="kv-list__key">Size</span><span class="kv-list__value">${fmtBytes(picked.sizeBytes)}</span></div>
          <div class="kv-list__row"><span class="kv-list__key">Integrity check</span><span class="kv-list__value">${escapeHtml(picked.integrity)}</span></div>
          <div class="kv-list__row"><span class="kv-list__key">Schema version</span><span class="kv-list__value">${escapeHtml(String(picked.userVersion))} (matches this app)</span></div>
          <div class="kv-list__row"><span class="kv-list__key">Tables</span><span class="kv-list__value">${escapeHtml(String(picked.tables))}</span></div>
        </div>
        <p class="muted" style="font-size:var(--fs-sm)">Before anything is replaced, the app automatically saves a safety copy of the current database. If the restore fails, that copy is put back automatically.</p>
        <p class="muted" style="font-size:var(--fs-sm);min-height:18px" id="bkRestoreError"></p>`,
      footer: `
        <button class="btn btn--secondary" data-close>Cancel</button>
        <button class="btn btn--danger" id="bkRestoreBtn">${Icons.refresh} Restore now</button>`,
      onOpen(overlay) {
        overlay.querySelector('[data-close]').addEventListener('click', closeModal);
        overlay.querySelector('#bkRestoreBtn').addEventListener('click', async () => {
          const btn = overlay.querySelector('#bkRestoreBtn');
          const errEl = overlay.querySelector('#bkRestoreError');
          btn.disabled = true;
          btn.textContent = 'Restoring…';
          try {
            const res = await actions.backup.restore(picked.path);
            closeModal();
            toast(`Database restored from ${escapeHtml(res.from)}. The previous database was kept at ${escapeHtml(res.preserved)}.`, 'success');
            refreshBackupInfo();
          } catch (err) {
            errEl.textContent = err.message;
            btn.disabled = false;
            btn.innerHTML = `${Icons.refresh} Restore now`;
          }
        });
      },
    });
  }
}
