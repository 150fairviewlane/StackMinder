// Runs on the StackMinder dashboard only. Lets the dashboard hand this
// browser its extension key with one tap ("Connect this browser"), and
// tells the dashboard the extension is installed.
(function () {
  'use strict';
  const IN = 'stackminder:extension';
  const OUT = 'stackminder:extension-reply';
  document.documentElement.dataset.stackminderExtension = chrome.runtime.getManifest().version;
  window.addEventListener('message', (e) => {
    if (e.source !== window || e.origin !== location.origin || !e.data || e.data.type !== IN) return;
    const { action, key, id } = e.data;
    const msg = action === 'connect' ? { from: 'connect', type: 'set-key', key } : { from: 'connect', type: 'hello' };
    chrome.runtime.sendMessage(msg).then(
      (r) => window.postMessage({ type: OUT, id, ...(r || { ok: false }) }, location.origin),
      () => window.postMessage({ type: OUT, id, ok: false, error: 'The extension did not answer. Reload this page.' }, location.origin),
    );
  });
})();
