// Runs in the app preview (isolated from the page). Passes what
// preview-hook.js saw to the extension's service worker.
(function () {
  'use strict';
  // A published site on the same domain as previews (e.g. a live *.lovable.app
  // site) is not your preview: stay out of it.
  if (globalThis.StackMinderCore && !globalThis.StackMinderCore.previewPlatform(location.href)) return;
  const TAG = '__stackminder_preview__';
  const send = (msg) => {
    try {
      chrome.runtime.sendMessage({ from: 'preview', top: window.top === window, url: location.origin, ...msg }).catch(() => {});
    } catch {
      /* the extension was reloaded: stay quiet */
    }
  };
  const recent = new Map();
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data[TAG] !== true) return;
    const { type, kind, text } = e.data;
    if (type === 'error') {
      const t = String(text || '').slice(0, 8000);
      // The same error many times a second (render loops): pass it on once every 5 seconds.
      const key = t.slice(0, 200);
      const now = Date.now();
      if (recent.has(key) && now - recent.get(key) < 5000) return;
      recent.set(key, now);
      if (recent.size > 200) recent.clear();
      send({ type: 'error', kind: String(kind || 'runtime'), text: t });
    } else if (type === 'update' || type === 'overlay-cleared') {
      send({ type });
    }
  });
  send({ type: 'load' });

  // Opened on its own (not inside the editor): show StackMinder's notes here.
  if (window.top === window && globalThis.StackMinderUI) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.to === 'ui') globalThis.StackMinderUI.handle(msg);
    });
  }
})();
