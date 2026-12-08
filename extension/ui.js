// The small StackMinder card shown in the corner of the editor (or of a
// preview opened on its own). Built in a shadow root so the page's styles
// cannot change it and it cannot change the page. All text is set with
// textContent, never as HTML.
(function () {
  'use strict';
  if (globalThis.StackMinderUI) return;

  let host = null;
  let list = null;

  const CSS = `
  :host { all: initial; }
  .wrap { position: fixed; right: 16px; bottom: 16px; z-index: 2147483646; display: flex; flex-direction: column; gap: 10px; width: min(380px, calc(100vw - 32px)); font: 14px/1.45 Inter, system-ui, -apple-system, Segoe UI, Arial, sans-serif; }
  .card { background: #fff; color: #0F172A; border: 1px solid #C7D2FE; border-radius: 14px; box-shadow: 0 12px 32px rgba(15,23,42,.18); padding: 14px 14px 12px; }
  .top { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
  .logo { width: 22px; height: 22px; border-radius: 6px; background: #4338CA; color: #fff; font-weight: 700; font-size: 12px; display: grid; place-items: center; flex: none; }
  .head { font-weight: 700; flex: 1; }
  .x { border: 0; background: none; font-size: 20px; line-height: 1; color: #64748B; cursor: pointer; padding: 4px 6px; min-width: 32px; min-height: 32px; }
  .title { font-weight: 600; margin: 2px 0 4px; }
  .fix { color: #334155; white-space: pre-wrap; max-height: 140px; overflow: auto; background: #F8FAFC; border-radius: 10px; padding: 8px 10px; font-size: 13px; }
  .muted { color: #64748B; font-size: 12px; margin-top: 6px; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
  button.b { font: inherit; font-weight: 600; border-radius: 10px; padding: 9px 14px; min-height: 40px; cursor: pointer; border: 1px solid #CBD5E1; background: #fff; color: #0F172A; }
  button.p { background: #4338CA; border-color: #4338CA; color: #fff; }
  textarea { width: 100%; box-sizing: border-box; font: inherit; font-size: 13px; border: 1px solid #CBD5E1; border-radius: 10px; padding: 8px; min-height: 90px; resize: vertical; }
  .ok { border-color: #86EFAC; }
  `;

  function ensure() {
    if (host && host.isConnected) return;
    host = document.createElement('stackminder-notes');
    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = CSS;
    list = document.createElement('div');
    list.className = 'wrap';
    root.append(style, list);
    (document.body || document.documentElement).append(host);
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = String(text);
    return e;
  }

  function send(msg) {
    try {
      chrome.runtime.sendMessage({ from: 'ui', ...msg }).catch(() => {});
    } catch {
      /* extension reloaded */
    }
  }

  function card(head, opts) {
    ensure();
    const c = el('div', `card${opts && opts.ok ? ' ok' : ''}`);
    c.setAttribute('role', 'status');
    const top = el('div', 'top');
    const close = el('button', 'x', '×');
    close.setAttribute('aria-label', 'Close');
    close.onclick = () => c.remove();
    top.append(el('div', 'logo', 'SM'), el('div', 'head', head), close);
    c.append(top);
    list.append(c);
    // Keep at most three cards.
    while (list.children.length > 3) list.firstElementChild.remove();
    if (opts && opts.autoHideMs) setTimeout(() => c.remove(), opts.autoHideMs);
    return c;
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const t = document.createElement('textarea');
      t.value = text;
      t.style.cssText = 'position:fixed;top:-1000px';
      document.body.append(t);
      t.select();
      const ok = document.execCommand('copy');
      t.remove();
      return ok;
    }
  }

  function showMatch(msg) {
    const m = msg.match;
    const c = card(`StackMinder: ${msg.headline}`);
    c.append(el('div', 'title', m.title), el('div', 'fix', m.fix));
    const row = el('div', 'row');
    const editor = globalThis.StackMinderEditor;
    if (editor && editor.canInsert()) {
      const put = el('button', 'b p', 'Put fix in chat');
      put.onclick = () => {
        editor.insert(msg.fix_prompt);
        send({ type: 'used-fix', fix_id: m.id, sig: msg.sig });
        put.textContent = 'Added: press send';
      };
      row.append(put);
    }
    const cp = el('button', editor && editor.canInsert() ? 'b' : 'b p', 'Copy fix prompt');
    cp.onclick = async () => {
      if (await copyText(msg.fix_prompt)) cp.textContent = 'Copied';
      send({ type: 'used-fix', fix_id: m.id, sig: msg.sig });
    };
    row.append(cp);
    c.append(row);
    c.append(el('div', 'muted', m.from === 'memory' ? `From your memory${m.project_name ? `, ${m.project_name}` : ''}.` : 'From the StackMinder library of common fixes.'));
  }

  function showSaved(msg) {
    const c = card(msg.created ? 'Fix saved to StackMinder' : 'Fix updated in StackMinder', { ok: true, autoHideMs: 9000 });
    c.append(el('div', 'title', msg.title));
    c.append(el('div', 'muted', msg.automatic ? 'The error went away after the AI\'s change, so StackMinder saved what fixed it. Every tool will know it next time.' : 'Every tool will know it next time.'));
  }

  function showAsk(msg) {
    const c = card('Looks fixed. Save what fixed it?');
    c.append(el('div', 'title', msg.error_title));
    const ta = el('textarea');
    ta.value = msg.fix || '';
    ta.placeholder = 'What fixed it, in a sentence (for example: turned on the insert policy for the todos table)';
    c.append(ta);
    const row = el('div', 'row');
    const save = el('button', 'b p', 'Save fix');
    save.onclick = () => {
      if (ta.value.trim().length < 3) return ta.focus();
      send({ type: 'save-asked', sig: msg.sig, fix: ta.value.trim() });
      c.remove();
    };
    const no = el('button', 'b', 'Not fixed');
    no.onclick = () => {
      send({ type: 'not-fixed', sig: msg.sig });
      c.remove();
    };
    row.append(save, no);
    c.append(row);
  }

  function showProblem(msg) {
    const c = card('StackMinder', { autoHideMs: 8000 });
    c.append(el('div', 'muted', msg.text));
  }

  globalThis.StackMinderUI = {
    handle(msg) {
      if (msg.kind === 'match') showMatch(msg);
      else if (msg.kind === 'saved') showSaved(msg);
      else if (msg.kind === 'ask') showAsk(msg);
      else if (msg.kind === 'problem') showProblem(msg);
    },
  };
})();
