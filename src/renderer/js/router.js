/* ==========================================================================
   EduLedger — Hash router
   Maps '#/pagename' → page module's render(). Pages export render(el).
   ========================================================================== */

const appEl = () => document.getElementById('app');

const routes = new Map();
let currentCleanup = null;

export function registerRoute(name, module) {
  routes.set(name, module);
}

export function currentRoute() {
  const raw = location.hash.replace(/^#\/?/, '').split('?')[0];
  return raw || 'dashboard';
}

export function navigate(name) {
  location.hash = `#/${name}`;
}

export async function renderCurrent() {
  const name = currentRoute();
  const module = routes.get(name) || routes.get('dashboard');

  if (currentCleanup) {
    try { currentCleanup(); } catch { /* pages may omit cleanup */ }
    currentCleanup = null;
  }

  // Sidebar active state
  document.querySelectorAll('.nav-item').forEach((a) => {
    a.classList.toggle('is-active', a.dataset.route === name);
    a.toggleAttribute('aria-current', a.dataset.route === name);
  });

  const el = appEl();
  el.innerHTML = '';

  window.scrollTo(0, 0);
  document.getElementById('content').scrollTop = 0;

  try {
    await module.render(el);
  } catch (err) {
    renderErrorPage(el, err);
  }
}

/* Visible failure state: never leave the content area blank when a page's
   render (or its data loading) rejects. Static markup only — no page code
   runs, so a broken page module cannot break the error screen itself. */
function renderErrorPage(el, err) {
  const message = err && err.message ? String(err.message) : String(err || 'Unknown error');
  /* Diagnostics only — never log IPC payloads or data contents. */
  console.error(`[router] render failed for '${currentRoute()}':`, message);

  const safe = (s) => s
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  el.innerHTML = `
    <div class="error-state" role="alert" style="max-width:560px;margin:64px auto;padding:32px;border:1px solid #d33;border-radius:12px;background:#fff5f5;text-align:center;">
      <h2 style="margin:0 0 12px;font-size:20px;color:#a00;">Something went wrong</h2>
      <p style="margin:0 0 16px;color:#444;">This page could not load. You can retry, or pick a different page from the menu.</p>
      <details style="margin:0 0 20px;text-align:left;">
        <summary style="cursor:pointer;color:#666;font-size:13px;">Technical details</summary>
        <pre style="white-space:pre-wrap;word-break:break-word;background:#fff;border:1px solid #ddd;border-radius:8px;padding:12px;font-size:12px;color:#333;">${safe(message)}</pre>
      </details>
      <button type="button" class="btn btn-primary" id="error-retry">Retry</button>
    </div>`;

  const retryBtn = el.querySelector('#error-retry');
  if (retryBtn) {
    retryBtn.addEventListener('click', () => renderCurrent());
  }
}

export function startRouter() {
  window.addEventListener('hashchange', renderCurrent);
  renderCurrent();
}
