// Runs on the editor page of Lovable, Bolt or Replit (the top frame).
// It notes what you ask the AI and what the AI answers, so that when an
// error in the preview goes away, StackMinder can save what fixed it.
// Nothing is sent until there is an error to remember; then only the
// error, your last request and the AI's last reply are sent (secrets are
// removed again on the server).
(function () {
  'use strict';
  if (window.top !== window || globalThis.StackMinderEditor) return;
  const core = globalThis.StackMinderCore;
  const platform = core.editorPlatform(location.href);
  if (!platform) return;

  const send = (msg) => {
    try {
      chrome.runtime.sendMessage({ from: 'editor', platform, ...msg }).catch(() => {});
    } catch {
      /* extension reloaded */
    }
  };

  // --- Project name ---------------------------------------------------------
  let lastName = null;
  const reportProject = () => {
    const name = core.projectNameFromTitle(document.title, platform);
    if (name !== lastName) {
      lastName = name;
      send({ type: 'editor', project_name: name });
    }
  };
  reportProject();
  new MutationObserver(reportProject).observe(document.querySelector('title') || document.head || document.documentElement, { subtree: true, childList: true, characterData: true });

  // --- The chat box -----------------------------------------------------------
  const isInput = (el) => el && (el.tagName === 'TEXTAREA' || (el.isContentEditable && el.getAttribute('role') !== 'presentation'));
  const valueOf = (el) => (el.tagName === 'TEXTAREA' ? el.value : el.innerText || '').trim();
  // Code editors (Monaco, CodeMirror) are inputs too, but they are not the chat.
  const isCodeEditor = (el) => !!el.closest('.monaco-editor, .cm-editor, .CodeMirror, [data-code-editor]');

  let chatInput = null;
  const findChatInput = () => {
    if (chatInput && chatInput.isConnected) return chatInput;
    const all = [...document.querySelectorAll('textarea, [contenteditable="true"]')].filter((e) => !isCodeEditor(e) && e.offsetParent !== null);
    // The chat box is usually the one with a prompt-like placeholder, else the last one.
    chatInput = all.find((e) => /ask|message|prompt|chat|build|describe|lovable|bolt|agent/i.test(e.getAttribute('placeholder') || e.getAttribute('aria-label') || e.dataset.placeholder || '')) || all[all.length - 1] || null;
    return chatInput;
  };

  /** The part of the page that holds the conversation. */
  const chatLog = (input) => {
    let el = input;
    for (let i = 0; el && i < 12; i++) {
      el = el.parentElement;
      if (!el) break;
      const len = (el.innerText || '').length;
      if (len >= 300 && len < 300000) return el;
    }
    return document.body;
  };

  // --- Watching a reply arrive ---------------------------------------------------
  let watch = null;
  const startWatch = (input, prompt) => {
    if (watch) clearInterval(watch.timer);
    const log = chatLog(input);
    const before = log.innerText || '';
    const w = { log, before, prompt, last: before, stableSince: Date.now(), sent: '', started: Date.now() };
    w.timer = setInterval(() => {
      const now = Date.now();
      const text = w.log.isConnected ? w.log.innerText || '' : (w.log = chatLog(findChatInput() || document.body)).innerText || '';
      if (text !== w.last) {
        w.last = text;
        w.stableSince = now;
      } else if (now - w.stableSince >= 4000) {
        const reply = core.replyFrom(core.addedText(w.before, text), w.prompt);
        if (reply && reply !== w.sent && reply.length >= 20) {
          w.sent = reply;
          send({ type: 'reply', text: reply });
        }
      }
      if (now - w.started > 5 * 60_000) clearInterval(w.timer);
    }, 1500);
    watch = w;
  };

  const onSubmit = (input) => {
    const text = valueOf(input);
    if (!text) return;
    send({ type: 'prompt', text: text.slice(0, 2000) });
    startWatch(input, text);
  };

  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
      const t = e.target;
      if (!isInput(t) || isCodeEditor(t)) return;
      chatInput = t;
      onSubmit(t);
    },
    true,
  );
  document.addEventListener(
    'click',
    (e) => {
      const b = e.target && e.target.closest ? e.target.closest('button, [role="button"]') : null;
      if (!b) return;
      const label = `${b.getAttribute('aria-label') || ''} ${b.getAttribute('title') || ''} ${b.textContent || ''} ${b.type || ''}`;
      if (!/send|submit|ask|build|generate/i.test(label)) return;
      const input = findChatInput();
      if (input) onSubmit(input);
    },
    true,
  );

  // --- For the StackMinder card: put a fix prompt in the chat ---------------
  globalThis.StackMinderEditor = {
    canInsert: () => !!findChatInput(),
    insert(text) {
      const el = findChatInput();
      if (!el) return false;
      el.focus();
      if (el.tagName === 'TEXTAREA') {
        // React keeps its own copy of the value: use the native setter so it notices.
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(el, text);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      } else {
        document.execCommand('selectAll', false);
        document.execCommand('insertText', false, text);
      }
      return true;
    },
  };

  // Heartbeat: keeps the extension awake while the editor is open, so a fix
  // can be saved once the preview has been quiet for a moment.
  let port = null;
  setInterval(() => {
    try {
      if (!port) {
        port = chrome.runtime.connect({ name: 'stackminder-heartbeat' });
        port.onDisconnect.addListener(() => (port = null));
      }
      port.postMessage(1);
    } catch {
      port = null;
    }
  }, 5000);

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.to === 'ui' && globalThis.StackMinderUI) globalThis.StackMinderUI.handle(msg);
  });
})();
