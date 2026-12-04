/* ==========================================================================
   EduLedger — Blockchain Verification page
   This page is the app's window onto the EXISTING approved blockchain
   architecture (Stage 3A/3B, main-process only):
     - blockchain:wallet-status  → safeStorage + dev wallet metadata
     - blockchain:status         → provider state (fail-closed, never dials
                                   out on its own; no rpc.json means blocked)
     - blockchain:read-root      → on-chain root lookup via approved ABI
   This page NEVER creates wallets, deploys, broadcasts, or configures RPC.
   Everything here is read-only; configuration remains main-process work.
   ========================================================================== */

import { Icons } from '../icons.js';
import { card, table, badge, codePill, sampleBanner, toast, openModal, closeModal, escapeHtml, emptyState } from '../components/ui.js';
import { data, isLive } from '../data/api.js';

/* Renderer cannot touch window.eduledger directly per architecture — the
   data layer holds the only bridge access. blockchainStatus() added there. */

const pipeline = [
  {
    icon: 'doc',
    tone: 'indigo',
    title: '1 · Record',
    text: 'When a donation is approved or a distribution completed, the backend writes an event with a SHA-256 hash of its canonical record (privacy-filtered).',
  },
  {
    icon: 'link',
    tone: 'teal',
    title: '2 · Anchor',
    text: 'Event hashes are batched into a Merkle root (odd nodes promoted unchanged) and anchored on-chain through the approved contract — one write per batch, by explicit authorization only.',
  },
  {
    icon: 'shieldCheck',
    tone: 'green',
    title: '3 · Verify',
    text: 'Anyone can re-derive the root from local records and compare against the anchored root — tampering with history breaks the match.',
  },
];

/* Batch list falls back to [] outside Electron — the manager section then
   shows its honest empty state instead of fabricating batches. */
async function safeBatches() {
  try {
    return await data.anchorBatches();
  } catch {
    return [];
  }
}

const BASESCAN_BASE = 'https://sepolia.basescan.org';
const basescanTx = (hash) => `${BASESCAN_BASE}/tx/${escapeHtml(hash)}`;
const shortHash = (h) => `${String(h).slice(0, 10)}…${String(h).slice(-8)}`;

/* Mirrors the main-process write-time hash rule in anchoring.js
   (TX_HASH_RE) — the renderer never links to a malformed hash. */
const TX_HASH_RE = /^0x[0-9a-f]{64}$/;

/* "View on BaseScan" link — only for a Confirmed batch whose own stored
   hash is present and well-formed. target="_blank" is caught by the main
   process window-open handler, which hands the URL to the OS default
   browser. */
function basescanButton(status, hash) {
  if (status !== 'Confirmed' || !hash || !TX_HASH_RE.test(hash)) return '';
  return `<a class="btn btn--secondary" style="padding:2px 8px;font-size:11px;margin-left:6px;text-decoration:none" href="${basescanTx(hash)}" target="_blank" rel="noopener">${Icons.external} View on BaseScan</a>`;
}

function batchRowCells(b) {
  const txCell = b.anchor_tx_hash
    ? `<div class="mono" style="word-break:break-all"><a href="${basescanTx(b.anchor_tx_hash)}" target="_blank" rel="noopener" style="text-decoration:none">${escapeHtml(shortHash(b.anchor_tx_hash))}</a> <button class="btn btn--secondary" style="padding:2px 8px;font-size:11px;margin-left:6px" data-copy="${escapeHtml(b.anchor_tx_hash)}" data-action="copy">Copy</button>${basescanButton(b.status, b.anchor_tx_hash)}</div>`
    : '<span class="faint">—</span>';
  const blockCell = b.block_number ? `<span class="mono">${escapeHtml(String(b.block_number))}</span>` : '<span class="faint">—</span>';
  const timeCell = b.block_time ? escapeHtml(String(b.block_time).slice(0, 19)) : '<span class="faint">—</span>';
  const rootCell = `<div class="mono" style="word-break:break-all" title="${escapeHtml(b.root_hash)}"><span class="code-pill">${escapeHtml(shortHash(b.root_hash))}</span> <button class="btn btn--secondary" style="padding:2px 8px;font-size:11px;margin-left:6px" data-copy="${escapeHtml(b.root_hash)}" data-action="copy">Copy</button></div>`;
  const actions = [];
  actions.push(`<button class="btn btn--secondary" style="padding:4px 10px;font-size:12px" data-batch-action="verify" data-batch-id="${b.batch_id}">Verify</button>`);
  if (b.status === 'Pending') {
    actions.push(`<button class="btn btn--primary" style="padding:4px 10px;font-size:12px" data-batch-action="anchor" data-batch-id="${b.batch_id}">Anchor…</button>`);
  }
  return {
    id: `<span class="mono">#${b.batch_id}</span>`,
    root: rootCell,
    events: `<span class="mono">${b.leaf_count}</span> <span class="faint" style="font-size:11px">(${b.first_event_id}–${b.last_event_id})</span>`,
    status: badge(b.status),
    tx: txCell,
    block: blockCell,
    time: timeCell,
    actions: actions.join(' '),
  };
}

function batchesCard(batches) {
  return card({
    title: 'Merkle batches',
    sub: isLive
      ? 'Batches anchored through the approved contract. Anchoring an existing Pending batch signs exactly one transaction behind a native confirmation.'
      : 'Sample preview — run the desktop app for real batches',
    body: batches.length === 0
      ? emptyState('No Merkle batches yet — create one from eligible events, or anchor an existing Pending batch listed here.')
      : table({
          columns: [
            { key: 'id', label: 'Batch' },
            { key: 'status', label: 'Status' },
            { key: 'root', label: 'Merkle root' },
            { key: 'events', label: 'Events' },
            { key: 'tx', label: 'Transaction' },
            { key: 'block', label: 'Block' },
            { key: 'time', label: 'Block time' },
            { key: 'actions', label: 'Actions' },
          ],
          rows: batches.map(batchRowCells),
          empty: 'No batches.',
        }),
  });
}

export async function render(el) {
  /* Live statuses come from the real services in Electron; in browser
     preview the data layer returns honest "not connected" placeholders. */
  const [wallet, chain, contractStatus, ledger, batches] = await Promise.all([
    data.blockchainWalletStatus(), data.blockchainStatus(), data.blockchainContractStatus(), data.ledger(),
    safeBatches(),
  ]);

  /* Real contract deployment record: the main process reads the approved
     contract.json through loadContractConfig() — the same source every
     chain read uses. No address is ever invented here. */
  const contractCell = contractStatus.deployed
    ? `<span class="badge badge--green"><span class="badge__dot"></span>Deployed</span>` +
      `<div class="table__person-sub mono" style="word-break:break-all">${escapeHtml(contractStatus.address)}${contractStatus.deployedAt ? ' · ' + escapeHtml(String(contractStatus.deployedAt).slice(0, 10)) : ''}</div>`
    : `<span class="badge badge--neutral"><span class="badge__dot"></span>Not deployed</span>` +
      (contractStatus.error ? `<div class="table__person-sub" style="word-break:break-all">${escapeHtml(contractStatus.error)}</div>` : '');

  /* Honest anchor state, derived from the event stream's real statuses —
     events flip from Local to Anchored/Verified only after a confirmed
     on-chain write. "Never" appears only when nothing has been anchored. */
  const anchoredCount = ledger.filter((r) => r.status === 'Anchored' || r.status === 'Verified').length;
  const lastAnchorCell = anchoredCount > 0
    ? `<span class="badge badge--green"><span class="badge__dot"></span>${anchoredCount} of ${ledger.length} shown events anchored</span>`
    : 'Never (no confirmed anchor batch yet)';

  const rows = ledger.map((row) => ({
    seq: `<span class="mono faint">#${String(row.seq).padStart(4, '0')}</span>`,
    ref: codePill(row.ref),
    action: escapeHtml(row.action),
    when: escapeHtml(row.when),
    status: badge(row.status),
    note: `<span class="faint" style="font-size:12px">${escapeHtml(row.note)}</span>`,
  }));

  const hasPending = batches.some((b) => b.status === 'Pending');

  const chainBadge = chain.connected
    ? `<span class="badge badge--green"><span class="badge__dot"></span>Connected</span>`
    : `<span class="badge badge--neutral"><span class="badge__dot"></span>Not connected</span>`;

  const walletBadge = wallet.exists
    ? `<span class="badge badge--green"><span class="badge__dot"></span>Wallet present</span>`
    : `<span class="badge badge--neutral"><span class="badge__dot"></span>No wallet</span>`;

  el.innerHTML = `
    ${isLive ? '' : sampleBanner()}

    <header class="page-header">
      <div class="page-header__text">
        <h1 class="page-header__title">Blockchain Verification</h1>
        <p class="page-header__subtitle">Approved history becomes tamper-evident: local records hash-chain beneath a Merkle root anchored to Base Sepolia through the approved contract.</p>
      </div>
      <div class="page-header__actions">
        <button class="btn btn--secondary" data-action="refresh">${Icons.refresh} Refresh status</button>
        <button class="btn btn--secondary" data-action="create-batch" ${hasPending ? 'title="A Pending batch already exists — anchor it before creating another"' : ''}>${Icons.link} Create batch</button>
        <button class="btn btn--primary" data-action="verify-root">${Icons.shield} Verify a root</button>
      </div>
    </header>

    <section class="section">
      <div class="grid grid--3">
        ${pipeline.map((p) => `
          <div class="card">
            <div class="card__body">
              <span class="stat__icon stat__icon--${p.tone}" style="width:42px;height:42px;margin-bottom:14px">${Icons[p.icon]}</span>
              <h3 class="card__title" style="font-size:var(--fs-h3)">${p.title}</h3>
              <p class="muted" style="font-size:var(--fs-sm);margin-top:6px">${p.text}</p>
            </div>
          </div>`).join('')}
      </div>
    </section>

    <section class="section">
      ${batchesCard(batches)}
    </section>

    <section class="section grid grid--2-1">
      ${card({
        title: 'Local event stream',
        sub: isLive ? 'Live events written by the backend — each will anchor into a Merkle batch' : 'Sample feed — run the desktop app for live events',
        body: table({
          columns: [
            { key: 'seq', label: 'Seq' },
            { key: 'ref', label: 'Record' },
            { key: 'action', label: 'Event' },
            { key: 'when', label: 'When' },
            { key: 'status', label: 'Anchor state' },
            { key: 'note', label: 'Note' },
          ],
          rows,
          empty: 'No ledger entries yet — approve a donation or complete a distribution to start the stream.',
        }),
      })}

      ${card({
        title: 'Chain status',
        sub: 'Read-only view of the approved main-process stack',
        body: `
          <div class="kv-list">
            <div class="kv-list__row"><span class="kv-list__key">Network</span><span class="kv-list__value">Base Sepolia</span></div>
            <div class="kv-list__row"><span class="kv-list__key">Chain ID</span><span class="kv-list__value">${escapeHtml(chain.chainId || String(chain.expectedChainId || '84532'))}${chain.chainId ? '' : ' (expected)'}</span></div>
            <div class="kv-list__row"><span class="kv-list__key">Provider</span><span class="kv-list__value">${chainBadge}</span></div>
            <div class="kv-list__row"><span class="kv-list__key">Dev wallet</span><span class="kv-list__value">${walletBadge}</span></div>
            <div class="kv-list__row"><span class="kv-list__key">Contract</span><span class="kv-list__value">${contractCell}</span></div>
            <div class="kv-list__row"><span class="kv-list__key">Last anchor</span><span class="kv-list__value">${lastAnchorCell}</span></div>
          </div>
          ${chain.blockedReason ? `
            <hr class="divider" style="margin:14px 0" />
            <p class="muted" style="font-size:var(--fs-xs);word-break:break-all">
              <strong>Provider note:</strong> ${escapeHtml(chain.blockedReason)}
            </p>
            <button class="btn btn--secondary" style="margin-top:10px" data-action="connect">Connect provider</button>` : ''}
          <hr class="divider" style="margin:14px 0" />
          <p class="muted" style="font-size:var(--fs-sm)">
            No RPC configuration, wallet creation, or broadcasting happens from this window — those stay in
            main-process tooling and require explicit authorization. False chain data here would undermine
            exactly the trust this page exists to prove.
          </p>`,
      })}
    </section>
  `;

  el.querySelectorAll('[data-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.action === 'refresh') {
        render(el);
        toast('Chain status refreshed from the main process.', 'success');
      } else if (btn.dataset.action === 'verify-root') {
        openVerifyRootModal();
      } else if (btn.dataset.action === 'create-batch') {
        createBatchFlow(el);
      } else if (btn.dataset.action === 'connect') {
        connectFlow(el);
      } else if (btn.dataset.action === 'copy') {
        navigator.clipboard?.writeText(btn.dataset.copy || '').then(
          () => toast('Copied to clipboard.', 'success'),
          () => toast('Could not copy.', 'error'),
        );
      }
    });
  });

  el.querySelectorAll('[data-batch-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const batchId = Number(btn.dataset.batchId);
      const row = batches.find((x) => Number(x.batch_id) === batchId) || null;
      if (btn.dataset.batchAction === 'verify') {
        verifyBatchFlow(el, batchId);
      } else if (btn.dataset.batchAction === 'anchor') {
        anchorBatchFlow(el, batchId, row);
      }
    });
  });
}

/* ------------------------------------------------------------------ */
/* Batch flows                                                         */
/* ------------------------------------------------------------------ */

async function connectFlow(el) {
  try {
    toast('Connecting to Base Sepolia (raw eth_chainId verify)…', 'info');
    const res = await data.blockchainConnect();
    if (res && res.ok) {
      toast(`Provider connected — ${res.networkName} (chain ID ${res.chainId}).`, 'success');
    } else {
      toast(`Provider ${res && res.blockedReason ? res.blockedReason : 'connection failed'}.`, 'error');
    }
  } catch (err) {
    toast(`Provider connect failed: ${err.message}`, 'error');
  }
  render(el);
}

async function createBatchFlow(el) {
  try {
    toast('Planning a Merkle batch from eligible events…', 'info');
    const res = await data.anchorPlanBatch();
    if (!res || !res.planned) {
      const why = res && res.reason === 'NO_ELIGIBLE_EVENTS'
        ? 'No eligible events — every snapshot-backed event is already in a batch.'
        : (res && res.reason) || 'Planning stopped.';
      toast(`Batch not created: ${why}`, 'error');
      return;
    }
    toast(`Batch #${res.batchId} created (Pending) — root ${String(res.plan.rootHash).slice(0, 10)}… over ${res.plan.leafCount} events. Review it, then anchor.`, 'success');
    render(el);
  } catch (err) {
    toast(`Batch not created: ${err.message}`, 'error');
  }
}

async function verifyBatchFlow(el, batchId) {
  openModal({
    title: `Verify batch #${batchId} locally`,
    sub: 'Recomputes the Merkle root from current snapshot bytes and compares with the stored root. Offline — no chain contact, nothing is submitted.',
    body: `<div id="bvBody" class="muted" style="font-size:var(--fs-sm)">Recomputing…</div>`,
    footer: `<button class="btn btn--secondary" data-close>Close</button>`,
    onOpen(overlay) {
      overlay.querySelector('[data-close]').addEventListener('click', closeModal);
      data.anchorVerifyBatch(batchId).then((res) => {
        const bodyEl = overlay.querySelector('#bvBody');
        if (!bodyEl) return;
        if (!res || res.verified === undefined) {
          bodyEl.innerHTML = `<p>Verification did not return a result.</p>`;
          return;
        }
        const problemRows = (res.problems || []).map((p) =>
          `<li><span class="mono">${escapeHtml(p.kind)}</span>${p.event_id !== undefined ? ` (event #${p.event_id})` : ''}${p.detail ? ` — ${escapeHtml(p.detail)}` : ''}</li>`).join('');
        bodyEl.innerHTML = `
          <div class="kv-list">
            <div class="kv-list__row"><span class="kv-list__key">Result</span><span class="kv-list__value">${res.verified ? badge('Verified') : badge('Failed')}</span></div>
            <div class="kv-list__row"><span class="kv-list__key">Batch root</span><span class="kv-list__value mono" style="word-break:break-all">${escapeHtml(res.rootHash || '')}</span></div>
          </div>
          ${res.verified
            ? `<p class="muted" style="font-size:var(--fs-sm);margin-top:10px">Every snapshot re-hashes to its stored hash and the recomputed Merkle root matches — the local history for this batch is intact.</p>`
            : `<p class="muted" style="font-size:var(--fs-sm);margin-top:10px">Problems found:</p><ul style="font-size:var(--fs-sm);margin-top:4px">${problemRows}</ul>`}`;
      }).catch((err) => {
        const bodyEl = overlay.querySelector('#bvBody');
        if (bodyEl) bodyEl.textContent = `Verification failed: ${err.message}`;
      });
    },
  });
}

async function anchorBatchFlow(el, batchId, batchRow) {
  /* batchRow is passed from the click site (render scope) — this function
     sits at module level and must not reference render-scoped variables. */
  const b = batchRow;
  openModal({
    title: `Anchor batch #${batchId}`,
    sub: 'Signs and broadcasts exactly ONE anchorRoot transaction on Base Sepolia behind a native confirmation dialog. Signing happens in the main process — the key never leaves it.',
    body: `
      <div class="kv-list">
        <div class="kv-list__row"><span class="kv-list__key">Batch</span><span class="kv-list__value">#${escapeHtml(String(batchId))}${b ? ` · ${b.leaf_count} events (${b.first_event_id}–${b.last_event_id})` : ''}</span></div>
        ${b ? `<div class="kv-list__row"><span class="kv-list__key">Merkle root</span><span class="kv-list__value mono" style="word-break:break-all">${escapeHtml(b.root_hash)}</span></div>` : ''}
        <div class="kv-list__row"><span class="kv-list__key">Network</span><span class="kv-list__value">Base Sepolia (chain ID 84532)</span></div>
      </div>
      <p class="muted" style="font-size:var(--fs-sm);margin-top:10px">
        After you authorize, the button stays busy until the transaction is confirmed (usually seconds on Base Sepolia; the app waits up to 3 minutes).
        The app never rebroadcasts: if the outcome is uncertain, check the transaction hash on BaseScan — a retry would have to be a <em>new</em> batch.
      </p>
      <div id="abResult" style="margin-top:12px"></div>
      <p class="muted" id="abError" style="font-size:var(--fs-sm);min-height:18px;margin-top:8px;color:var(--rose, #b91c1c)"></p>`,
    footer: `
      <button class="btn btn--secondary" data-close>Close</button>
      <button class="btn btn--primary" id="abGoBtn">${Icons.link} Continue to authorization…</button>`,
    onOpen(overlay) {
      overlay.querySelector('[data-close]').addEventListener('click', closeModal);
      const goBtn = overlay.querySelector('#abGoBtn');
      goBtn.addEventListener('click', async () => {
        const errEl = overlay.querySelector('#abError');
        const resEl = overlay.querySelector('#abResult');
        errEl.textContent = '';
        goBtn.disabled = true;
        goBtn.textContent = 'Waiting for confirmation…';
        closeModal();
        toast('Confirm (or cancel) in the EduLedger authorization dialog…', 'info');
        try {
          const res = await data.anchorSubmitBatch(batchId);
          if (res && res.cancelled) {
            toast('Cancelled at the dialog — nothing was broadcast; the batch stays Pending.', 'info');
          } else if (res && res.outcome === 'CONFIRMED') {
            toast(`Batch #${batchId} anchored — block ${res.blockNumber}.`, 'success');
          } else {
            toast(`Submission stopped: ${res && res.label ? res.label : 'unknown'}. ${res && res.txHash ? 'Check the hash on BaseScan — do not rebroadcast.' : ''}`, 'error');
          }
        } catch (err) {
          toast(`Submission failed: ${err.message}`, 'error');
        }
        render(el);
      });
    },
  });
}

/* Root verification runs through blockchain:read-root — a pure on-chain READ.
   It fails closed when the contract is not deployed or the input is not a
   32-byte hash; that refusal is the honest outcome, shown as-is. */
function openVerifyRootModal() {
  openModal({
    title: 'Verify a Merkle root',
    sub: 'Looks up a root hash on the anchored contract (read-only).',
    body: `
      <div class="field">
        <label class="field__label" for="vrRoot">Root hash *</label>
        <input class="input mono" id="vrRoot" placeholder="64 hex characters, with or without 0x" maxlength="66" spellcheck="false" />
        <span class="field__hint">Accepted forms: 0x-prefixed or bare 64-hex. Zero root is allowed (means "never anchored").</span>
      </div>
      <div id="vrResult" style="margin-top:14px"></div>
      <p class="muted" style="font-size:var(--fs-sm);min-height:18px;margin-top:10px" id="vrError"></p>`,
    footer: `
      <button class="btn btn--secondary" data-close>Close</button>
      <button class="btn btn--primary" id="vrGoBtn">${Icons.shieldCheck} Look up on chain</button>`,
    onOpen(overlay) {
      overlay.querySelector('[data-close]').addEventListener('click', closeModal);
      overlay.querySelector('#vrRoot').focus();
      overlay.querySelector('#vrGoBtn').addEventListener('click', async () => {
        const errEl = overlay.querySelector('#vrError');
        const resultEl = overlay.querySelector('#vrResult');
        const goBtn = overlay.querySelector('#vrGoBtn');
        errEl.textContent = '';
        resultEl.innerHTML = '';
        goBtn.disabled = true;
        try {
          const res = await data.blockchainReadRoot(overlay.querySelector('#vrRoot').value.trim());
          const anchored = !!(res && (res.isAnchored || res.anchored));
          const anchoredAt = res && (res.anchoredTimestamp ?? res.anchoredAt);
          resultEl.innerHTML = `
            <div class="kv-list">
              <div class="kv-list__row"><span class="kv-list__key">Anchored</span><span class="kv-list__value">${anchored ? badge('Verified') : badge('Not anchored')}</span></div>
              <div class="kv-list__row"><span class="kv-list__key">Anchored at</span><span class="kv-list__value">${escapeHtml(anchored ? String(anchoredAt ?? '') : '— this root has never been written on chain')}</span></div>
            </div>
            <p class="muted" style="font-size:var(--fs-sm);margin-top:10px">
              This is a real contract read through the approved architecture. Nothing was submitted.
            </p>`;
        } catch (err) {
          errEl.textContent = err.message;
        } finally {
          goBtn.disabled = false;
        }
      });
    },
  });
}
