// Runs inside the app preview (the page's own world), so it can see the
// app's errors: uncaught errors, rejected promises, console.error, failed
// API calls and the Vite / Next.js error overlay. It only passes them to the
// extension's preview.js with window.postMessage. It sends nothing anywhere.
(function () {
  'use strict';
  if (window.__stackminderHooked) return;
  // Published Lovable sites share the lovable.app domain with previews: leave them alone.
  if (/\.lovable\.app$/.test(location.hostname) && !/^(id-)?preview--/.test(location.hostname)) return;
  window.__stackminderHooked = true;
  const TAG = '__stackminder_preview__';
  const post = (type, data) => {
    try {
      window.postMessage({ [TAG]: true, type, ...data }, '*');
    } catch {
      /* never break the app */
    }
  };

  const describe = (v) => {
    if (v instanceof Error) return `${v.name}: ${v.message}${v.stack ? `\n${String(v.stack).split('\n').slice(1, 6).join('\n')}` : ''}`;
    if (typeof v === 'string') return v;
    try {
      return JSON.stringify(v).slice(0, 1000);
    } catch {
      return String(v);
    }
  };

  window.addEventListener(
    'error',
    (e) => {
      if (!(e instanceof ErrorEvent)) return; // a missing image, not code
      post('error', { kind: 'runtime', text: e.error ? describe(e.error) : `${e.message}${e.filename ? `\n    at ${e.filename}:${e.lineno}` : ''}` });
    },
    true,
  );
  window.addEventListener('unhandledrejection', (e) => post('error', { kind: 'promise', text: `Unhandled promise rejection: ${describe(e.reason)}` }));

  const origError = console.error;
  console.error = function (...args) {
    try {
      post('error', { kind: 'console', text: args.map(describe).join(' ').slice(0, 4000) });
    } catch {
      /* ignore */
    }
    return origError.apply(this, args);
  };

  // Vite says when it hot-updates or reloads the page: that is "the AI changed the code".
  for (const m of ['debug', 'log', 'info']) {
    const orig = console[m];
    console[m] = function (...args) {
      try {
        const first = typeof args[0] === 'string' ? args[0] : '';
        if (/\[vite\] (hot updated|page reload|css hot updated)/.test(first)) post('update', {});
      } catch {
        /* ignore */
      }
      return orig.apply(this, args);
    };
  }

  // Failed API calls (Supabase, Stripe, your own server). The address is
  // kept without its query string, and only the start of the reply is read.
  const origFetch = window.fetch;
  if (origFetch) {
    window.fetch = async function (...args) {
      const res = await origFetch.apply(this, args);
      try {
        if (res.status >= 400 && res.status !== 404) {
          const req = args[0];
          const raw = typeof req === 'string' ? req : req && req.url ? req.url : String(req);
          const u = new URL(raw, location.href);
          if (!/\/(@vite|@react-refresh|__vite|node_modules)\//.test(u.pathname) && !/posthog|sentry|analytics|vitals/.test(u.hostname)) {
            res
              .clone()
              .text()
              .then((body) => {
                let msg = body.slice(0, 600);
                try {
                  const j = JSON.parse(body);
                  msg = j.message || j.error_description || j.msg || (j.error && (j.error.message || j.error)) || msg;
                } catch {
                  /* not JSON */
                }
                post('error', { kind: 'network', text: `HTTP ${res.status} from ${u.host}${u.pathname}: ${describe(msg).slice(0, 600)}` });
              })
              .catch(() => {});
          }
        }
      } catch {
        /* ignore */
      }
      return res;
    };
  }

  // Build errors show in an overlay element, not as a thrown error.
  const OVERLAYS = ['vite-error-overlay', 'nextjs-portal'];
  let overlayOpen = false;
  const readOverlay = (el) => {
    const root = el.shadowRoot || el;
    const msg = root.querySelector('.message-body, .message, [data-nextjs-dialog-header], h1, pre');
    const file = root.querySelector('.file');
    return `${(msg ? msg.textContent : root.textContent || '').trim().slice(0, 3000)}${file ? `\n    at ${file.textContent.trim()}` : ''}`;
  };
  const scan = () => {
    const el = OVERLAYS.map((t) => document.querySelector(t)).find(Boolean);
    if (el && !overlayOpen) {
      overlayOpen = true;
      // The overlay fills its shadow DOM a moment after it is added.
      setTimeout(() => {
        const text = readOverlay(el);
        if (text) post('error', { kind: 'overlay', text });
      }, 300);
    } else if (!el && overlayOpen) {
      overlayOpen = false;
      post('overlay-cleared', {});
    }
  };
  const start = () => {
    new MutationObserver(scan).observe(document.documentElement, { childList: true, subtree: true });
    scan();
  };
  if (document.documentElement) start();
  else document.addEventListener('DOMContentLoaded', start);
})();
