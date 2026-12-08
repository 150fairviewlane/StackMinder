// The toolbar popup: connection, settings and what was caught lately.
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = String(text);
  return e;
};
const ask = (msg) => chrome.runtime.sendMessage({ from: 'popup', ...msg });
const LABELS = { lovable: 'Lovable', bolt: 'Bolt', replit: 'Replit' };
const KIND = { match: 'Known fix shown', saved: 'Fix saved', held: 'Remembered fix worked' };

function ago(t) {
  const s = (Date.now() - t) / 1000;
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

async function render() {
  const s = await ask({ type: 'state' });
  const status = $('status');
  status.replaceChildren();
  if (s.connected) {
    status.append(el('div', 'ok', `Connected${s.email ? ` as ${s.email}` : ''}`));
    status.append(el('p', 'muted', 'Open a project in Lovable, Bolt or Replit. Errors in its preview are checked against your memory.'));
    const row = el('div', 'row');
    const open = el('a', 'btn', 'Open StackMinder');
    open.href = s.appUrl;
    open.target = '_blank';
    const off = el('button', '', 'Disconnect');
    off.onclick = async () => { await ask({ type: 'disconnect' }); render(); };
    row.append(open, off);
    status.append(row);
  } else {
    status.append(el('b', '', 'Connect to StackMinder'));
    status.append(el('p', 'muted', s.lastProblem || 'One tap: sign in to StackMinder, then tap "Connect this browser".'));
    const go = el('a', 'btn primary', 'Connect');
    go.href = `${s.appUrl}/#/extension`;
    go.target = '_blank';
    const row = el('div', 'row');
    row.append(go);
    status.append(row);
  }

  $('autoSave').checked = !!s.autoSave;
  $('autoSave').onchange = () => ask({ type: 'set', autoSave: $('autoSave').checked });

  const plats = $('platforms');
  plats.replaceChildren();
  for (const [id, label] of Object.entries(LABELS)) {
    const box = el('input');
    box.type = 'checkbox';
    box.checked = s.platforms[id] !== false;
    box.onchange = () => ask({ type: 'set', platforms: { [id]: box.checked } });
    const l = el('label', 'pill');
    l.append(box, label);
    plats.append(l);
  }

  const list = $('recent');
  list.replaceChildren();
  if (!s.recent.length) list.append(el('li', 'muted', 'Nothing yet. Errors and saved fixes show up here.'));
  for (const r of s.recent) {
    const li = el('li');
    li.append(el('b', '', `${KIND[r.kind] || r.kind}${r.automatic ? ' (automatic)' : ''}: `), document.createTextNode(r.title));
    li.append(el('div', 'muted', `${LABELS[r.platform] || 'Preview'}${r.project ? ` · ${r.project}` : ''} · ${ago(r.at)}`));
    list.append(li);
  }
  $('appUrl').value = s.appUrl;
}

$('saveUrl').onclick = async () => {
  const v = $('appUrl').value.trim();
  try {
    const origin = new URL(v).origin;
    // A self-hosted server needs permission to talk to it (asked once).
    if (origin !== 'https://stackminder.app') {
      const ok = await chrome.permissions.request({ origins: [`${origin}/*`] });
      if (!ok) return;
    }
    await ask({ type: 'set', appUrl: origin });
    render();
  } catch {
    $('appUrl').focus();
  }
};

render();
