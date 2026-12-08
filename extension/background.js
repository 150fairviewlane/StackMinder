// StackMinder extension service worker.
//
// 1. The preview throws an error -> ask StackMinder if it was fixed before.
//    If so, show the fix in the editor with one tap to put it in the chat.
// 2. You ask the AI to fix it, the preview updates and the error stays
//    away -> save what fixed it (automatically when it is clear, otherwise
//    with one tap), so every tool knows it next time.
importScripts('lib/core.js');
const core = globalThis.StackMinderCore;

const DEFAULTS = { appUrl: 'https://stackminder.app', key: null, autoSave: true, platforms: { lovable: true, bolt: true, replit: true } };
const LOOKUP_TTL_MS = 10 * 60_000;

async function settings() {
  const s = await chrome.storage.local.get(['appUrl', 'key', 'autoSave', 'platforms']);
  return { ...DEFAULTS, ...s, platforms: { ...DEFAULTS.platforms, ...(s.platforms || {}) } };
}

// --- Recent activity, for the popup ---------------------------------------------
async function remember(item) {
  const { recent = [] } = await chrome.storage.local.get('recent');
  recent.unshift({ ...item, at: Date.now() });
  await chrome.storage.local.set({ recent: recent.slice(0, 12) });
}

// --- Talking to StackMinder ------------------------------------------------------
async function callApi(path, body) {
  const s = await settings();
  if (!s.key) return { error: 'not_connected' };
  try {
    const res = await fetch(`${s.appUrl.replace(/\/$/, '')}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${s.key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      await chrome.storage.local.set({ key: null, lastProblem: 'Disconnected. Open the extension and connect again.' });
      chrome.action.setBadgeText({ text: '!' });
      return { error: 'not_connected' };
    }
    if (!res.ok) return { error: data.error || `HTTP ${res.status}` };
    return data;
  } catch (err) {
    return { error: String((err && err.message) || err) };
  }
}

// --- Per-tab state -------------------------------------------------------------------
const tabs = new Map();
const lookups = new Map(); // signature -> { at, result }

function tab(tabId) {
  let t = tabs.get(tabId);
  if (!t) {
    t = { platform: null, projectName: null, tracker: core.createTracker(), used: new Map(), shown: 0, hasEditor: false };
    tabs.set(tabId, t);
  }
  return t;
}
chrome.tabs.onRemoved.addListener((id) => tabs.delete(id));

function toUi(tabId, msg) {
  chrome.tabs.sendMessage(tabId, { to: 'ui', ...msg }, { frameId: 0 }).catch(() => {});
}

function errorTitle(text) {
  const first = String(text).split('\n').find((l) => l.trim()) || String(text);
  return first.trim().slice(0, 140);
}

async function onPreviewError(tabId, t, msg) {
  if (!core.isWorthReporting(msg.text)) return;
  if (msg.kind === 'console' && !core.looksLikeError(msg.text)) return;
  const s = await settings();
  if (!s.key || (t.platform && s.platforms[t.platform] === false)) return;
  const { isNew, entry } = t.tracker.error(msg.text, Date.now(), msg.kind);
  if (!isNew) return;

  const cached = lookups.get(entry.sig);
  const result = cached && Date.now() - cached.at < LOOKUP_TTL_MS
    ? cached.result
    : await callApi('/ext/lookup', { platform: t.platform || 'other', project_name: t.projectName || undefined, error: entry.text });
  if (!result.error) lookups.set(entry.sig, { at: Date.now(), result });
  entry.lookup = result;
  if (result.matches && result.matches.length) {
    const m = result.matches[0];
    t.shown++;
    chrome.action.setBadgeText({ tabId, text: String(t.shown) });
    chrome.action.setBadgeBackgroundColor({ tabId, color: '#4338CA' });
    toUi(tabId, { kind: 'match', headline: result.headline, match: m, fix_prompt: result.fix_prompt, sig: entry.sig });
    await remember({ kind: 'match', title: m.title, platform: t.platform, project: t.projectName });
  }
}

async function saveFix(tabId, t, entry, fix, automatic) {
  const used = t.used.get(entry.sig);
  // A remembered fix that worked: count it, rather than saving the same fix twice.
  if (used) {
    const r = await callApi('/ext/outcome', { fix_id: used.id, worked: true, platform: t.platform || 'other', project_name: t.projectName || undefined });
    if (!r.error) {
      toUi(tabId, { kind: 'saved', title: `Remembered fix worked: ${errorTitle(entry.text)}`, created: false, automatic });
      await remember({ kind: 'held', title: errorTitle(entry.text), platform: t.platform, project: t.projectName });
    }
    return;
  }
  const r = await callApi('/ext/fixes', {
    platform: t.platform || 'other',
    project_name: t.projectName || undefined,
    error: entry.text,
    fix,
    prompt: t.tracker.lastPrompt ? t.tracker.lastPrompt.text : undefined,
    automatic,
  });
  if (r.error) {
    toUi(tabId, { kind: 'problem', text: `Could not save the fix: ${r.error}` });
    return;
  }
  lookups.delete(entry.sig);
  toUi(tabId, { kind: 'saved', title: r.lesson.title, created: r.created, automatic });
  await remember({ kind: 'saved', title: r.lesson.title, platform: t.platform, project: t.projectName, automatic });
}

async function settle(tabId, t) {
  const s = await settings();
  if (!s.key) return;
  for (const { entry, decision } of t.tracker.settle(Date.now())) {
    const used = t.used.get(entry.sig);
    const fix = used ? `Applied the remembered fix: ${used.title}` : t.tracker.fixText();
    if (decision === 'auto' && s.autoSave && fix) await saveFix(tabId, t, entry, fix, true);
    else if (t.hasEditor) toUi(tabId, { kind: 'ask', sig: entry.sig, error_title: errorTitle(entry.text), fix });
  }
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  const tabId = sender.tab && sender.tab.id;
  (async () => {
    if (msg.from === 'connect') return reply(await onConnect(msg, sender));
    if (msg.from === 'popup') return reply(await onPopup(msg));
    if (tabId == null) return;
    const t = tab(tabId);
    if (msg.from === 'preview') {
      if (!core.previewPlatform(msg.url)) return reply({ ok: false });
      t.platform = t.platform || core.previewPlatform(msg.url) || 'other';
      if (msg.type === 'error') await onPreviewError(tabId, t, msg);
      else if (msg.type === 'load' || msg.type === 'update') t.tracker.update(Date.now());
      else if (msg.type === 'overlay-cleared') t.tracker.overlayCleared(Date.now());
    } else if (msg.from === 'editor') {
      t.platform = msg.platform;
      t.hasEditor = true;
      if (msg.type === 'editor') t.projectName = msg.project_name || null;
      else if (msg.type === 'prompt') t.tracker.prompt(msg.text, Date.now());
      else if (msg.type === 'reply') t.tracker.reply(msg.text, Date.now());
      await settle(tabId, t);
    } else if (msg.from === 'ui') {
      if (msg.type === 'used-fix') {
        const e = t.tracker.errors.get(msg.sig);
        const m = e && e.lookup && e.lookup.matches ? e.lookup.matches.find((x) => x.id === msg.fix_id) : null;
        t.used.set(msg.sig, { id: msg.fix_id, title: m ? m.title : 'remembered fix' });
      }
      else if (msg.type === 'save-asked') {
        const entry = t.tracker.errors.get(msg.sig);
        if (entry) await saveFix(tabId, t, entry, msg.fix, false);
      } else if (msg.type === 'not-fixed') {
        const entry = t.tracker.errors.get(msg.sig);
        if (entry) entry.state = 'seen';
      }
    }
    reply({ ok: true });
  })().catch((err) => {
    console.warn('[StackMinder]', err);
    reply({ ok: false });
  });
  return true;
});

// Editors send a heartbeat while open, which also lets fixes settle on time.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'stackminder-heartbeat') return;
  port.onMessage.addListener(() => {
    const tabId = port.sender && port.sender.tab && port.sender.tab.id;
    if (tabId != null && tabs.has(tabId)) settle(tabId, tabs.get(tabId)).catch(() => {});
  });
});

// --- Connecting (from the StackMinder dashboard) -----------------------------------
async function onConnect(msg, sender) {
  const s = await settings();
  const origin = sender.origin || (sender.url && new URL(sender.url).origin);
  const expected = new URL(s.appUrl).origin;
  if (origin !== expected) return { ok: false, error: `This extension is set to ${expected}. Change the server in the extension first.` };
  if (msg.type === 'hello') return { ok: true, connected: !!s.key, version: chrome.runtime.getManifest().version };
  if (msg.type !== 'set-key' || typeof msg.key !== 'string' || !/^smk_[A-Za-z0-9_-]{20,80}$/.test(msg.key)) return { ok: false, error: 'Bad key' };
  await chrome.storage.local.set({ key: msg.key, lastProblem: null });
  chrome.action.setBadgeText({ text: '' });
  const me = await callApi('/ext/me');
  return { ok: !me.error, email: me.email || null, error: me.error };
}

// A self-hosted StackMinder: the dashboard there needs connect.js too.
async function registerConnectScript(appUrl) {
  try {
    await chrome.scripting.unregisterContentScripts({ ids: ['connect-custom'] }).catch(() => {});
    const origin = new URL(appUrl).origin;
    if (origin === new URL(DEFAULTS.appUrl).origin) return;
    if (!(await chrome.permissions.contains({ origins: [`${origin}/*`] }))) return;
    await chrome.scripting.registerContentScripts([{ id: 'connect-custom', matches: [`${origin}/*`], js: ['connect.js'], runAt: 'document_start' }]);
  } catch (err) {
    console.warn('[StackMinder] could not watch the custom server', err);
  }
}

// --- Popup -------------------------------------------------------------------------
async function onPopup(msg) {
  const s = await settings();
  if (msg.type === 'state') {
    const { recent = [], lastProblem = null } = await chrome.storage.local.get(['recent', 'lastProblem']);
    const me = s.key ? await callApi('/ext/me') : null;
    return { appUrl: s.appUrl, connected: !!s.key && !(me && me.error), email: me && me.email, autoSave: s.autoSave, platforms: s.platforms, recent, lastProblem };
  }
  if (msg.type === 'set') {
    const patch = {};
    if (typeof msg.autoSave === 'boolean') patch.autoSave = msg.autoSave;
    if (msg.platforms) patch.platforms = { ...s.platforms, ...msg.platforms };
    if (typeof msg.appUrl === 'string' && /^https?:\/\/[^/]+/.test(msg.appUrl)) {
      const next = new URL(msg.appUrl).origin;
      if (next !== new URL(s.appUrl).origin) {
        patch.appUrl = next;
        patch.key = null; // a key belongs to one server
      }
    }
    await chrome.storage.local.set(patch);
    if (patch.appUrl) await registerConnectScript(patch.appUrl);
    return { ok: true };
  }
  if (msg.type === 'disconnect') {
    await chrome.storage.local.set({ key: null });
    return { ok: true };
  }
  return { ok: false };
}
