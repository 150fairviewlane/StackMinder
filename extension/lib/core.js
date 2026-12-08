// StackMinder extension: shared logic with no browser APIs, so it can be
// tested in Node. Loaded by the service worker (importScripts) and by the
// editor content script. Sets globalThis.StackMinderCore.
(function (root) {
  'use strict';

  const PLATFORMS = {
    lovable: {
      label: 'Lovable',
      editor: [/^https:\/\/(www\.)?lovable\.dev\/projects\//],
      // Published Lovable sites are *.lovable.app too: only the preview ones count.
      preview: [/\.lovableproject\.com$/, /^(id-)?preview--[^.]+\.lovable\.app$/],
    },
    bolt: {
      label: 'Bolt',
      editor: [/^https:\/\/(www\.)?bolt\.new\//],
      preview: [/\.webcontainer-api\.io$/, /\.webcontainer\.io$/],
    },
    replit: {
      label: 'Replit',
      editor: [/^https:\/\/(www\.)?replit\.com\/@/],
      // *.replit.dev is the workspace preview; *.replit.app (live apps) is left alone.
      preview: [/\.replit\.dev$/],
    },
  };

  /** Which platform an editor page belongs to, or null. */
  function editorPlatform(url) {
    for (const [id, p] of Object.entries(PLATFORMS)) if (p.editor.some((re) => re.test(String(url)))) return id;
    return null;
  }

  /** Which platform a preview frame belongs to, or null. */
  function previewPlatform(url) {
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch {
      return null;
    }
    for (const [id, p] of Object.entries(PLATFORMS)) if (p.preview.some((re) => re.test(host))) return id;
    return null;
  }

  /**
   * The project's name from the editor's page title, e.g.
   * "recipe-box - Lovable" -> "recipe-box". Null when the title says nothing.
   */
  function projectNameFromTitle(title, platform) {
    let t = String(title || '').trim();
    t = t.replace(/\s*[-|·–—]\s*(Lovable|Bolt(\.new)?|Replit)\s*$/i, '').trim();
    t = t.replace(/^(Lovable|Bolt(\.new)?|Replit)\s*[-|·–—:]\s*/i, '').trim();
    if (!t || /^(lovable|bolt(\.new)?|replit|home|dashboard|untitled)$/i.test(t)) return null;
    return t.slice(0, 120);
  }

  /** Same idea as the server's normalizeError: one key per kind of error. */
  function signature(text) {
    const lines = String(text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/^at\s/.test(l));
    return lines
      .slice(0, 2)
      .join(' ')
      .replace(/https?:\/\/\S+/g, '<url>')
      .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, '<id>')
      .replace(/(["'`])(?:(?!\1).){1,80}\1/g, '<name>')
      .replace(/\b\d+\b/g, '<n>')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase()
      .slice(0, 300);
  }

  // Errors that say nothing about the user's app.
  const NOISE = [
    /ResizeObserver loop/i,
    /^Script error\.?$/i,
    /chrome-extension:\/\//i,
    /moz-extension:\/\//i,
    /\[vite\] (connecting|connected|server connection lost|failed to connect to websocket)/i,
    /\[HMR\]/i,
    /Download the React DevTools/i,
    /^Warning: (ReactDOM\.render|componentWill|Each child in a list)/i,
    /Failed to load resource: net::ERR_BLOCKED_BY_CLIENT/i,
    /websocket connection to .* failed/i,
    /posthog|sentry\.io|google-analytics|googletagmanager|gtag/i,
    /The play\(\) request was interrupted/i,
    /AbortError: The user aborted a request/i,
  ];

  /** Is this worth looking up? */
  function isWorthReporting(text) {
    const t = String(text || '').trim();
    if (t.length < 8 || t.length > 20000) return false;
    if (NOISE.some((re) => re.test(t))) return false;
    return true;
  }

  /** console.error is noisy: only keep messages that read like an error. */
  function looksLikeError(text) {
    return /error|exception|failed|failure|cannot|can't|could not|unable|undefined|not defined|not a function|denied|violates|invalid|unauthori[sz]ed|forbidden|refused|timed? ?out|crash|unexpected/i.test(String(text || ''));
  }

  /** The text added to the chat since the user sent their message. */
  function addedText(before, after) {
    const a = String(before || '');
    const b = String(after || '');
    if (!b || b === a) return '';
    if (b.startsWith(a)) return b.slice(a.length).trim();
    // Chats re-render: find the longest tail of "before" that is still in "after".
    const probe = a.slice(-200);
    if (probe) {
      const i = b.lastIndexOf(probe);
      if (i >= 0) return b.slice(i + probe.length).trim();
    }
    // Fall back to the lines that are new.
    const seen = new Set(a.split('\n').map((l) => l.trim()));
    return b
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !seen.has(l))
      .join('\n');
  }

  /** The AI's reply: the added text without the user's own prompt at the top. */
  function replyFrom(added, prompt) {
    let t = String(added || '').trim();
    const p = String(prompt || '').trim();
    if (p) {
      const i = t.indexOf(p.slice(0, 120));
      if (i >= 0 && i < 400) t = t.slice(i + Math.min(p.length, 4000)).trim();
    }
    return t.slice(0, 4000);
  }

  /**
   * Error lifecycle for one tab. Pure state; the service worker feeds it
   * events and acts on what it returns.
   *
   *   seen     the preview threw it
   *   fixing   the user asked the AI for a change after it was seen
   *   fixed    the preview updated after that and the error stayed away
   *
   * Decisions:
   *   'auto'   save the fix without asking (the error overlay cleared, or an
   *            error that kept coming back stopped after the AI's change)
   *   'ask'    probably fixed, but a one-off error might just not have been
   *            triggered again: ask the user with one tap
   */
  function createTracker(opts) {
    const QUIET_MS = (opts && opts.quietMs) || 20000;
    const errors = new Map();
    let lastPrompt = null;
    let lastReply = null;
    let lastUpdateAt = 0;

    return {
      errors,
      get lastPrompt() {
        return lastPrompt;
      },
      get lastReply() {
        return lastReply;
      },
      /** Returns { isNew, entry }. */
      error(text, at, kind) {
        const sig = signature(text);
        let e = errors.get(sig);
        const isNew = !e;
        if (!e) {
          e = { sig, text: String(text).slice(0, 8000), kind: kind || 'runtime', firstAt: at, lastAt: at, count: 0, state: 'seen', overlay: kind === 'overlay', lookup: null };
          errors.set(sig, e);
        }
        e.count++;
        e.lastAt = at;
        // It came back after a change: not fixed yet.
        if (e.state === 'fixing' && lastUpdateAt && at > lastUpdateAt) e.recurredAfterUpdate = true;
        if (e.state === 'done') {
          e.state = 'seen';
          e.recurredAfterUpdate = false;
        }
        return { isNew, entry: e };
      },
      prompt(text, at) {
        lastPrompt = { text: String(text || '').slice(0, 2000), at };
        lastReply = null;
        for (const e of errors.values()) {
          if (e.state === 'seen' || e.state === 'fixing') {
            e.state = 'fixing';
            e.promptAt = at;
            e.recurredAfterUpdate = false;
          }
        }
      },
      reply(text, at) {
        if (text && text.trim()) lastReply = { text: String(text).slice(0, 4000), at };
      },
      /** The preview reloaded or hot-updated. */
      update(at) {
        lastUpdateAt = at;
        for (const e of errors.values()) if (e.state === 'fixing' && at > (e.promptAt || 0)) {
          e.updatedAt = at;
          e.recurredAfterUpdate = false;
        }
      },
      /** The error overlay went away (build errors). */
      overlayCleared(at) {
        for (const e of errors.values()) if (e.overlay && e.state !== 'done') e.overlayClearedAt = at;
      },
      /** What is fixed now. Each entry is returned once. */
      settle(now) {
        const out = [];
        for (const e of errors.values()) {
          if (e.state === 'done') continue;
          const asked = e.state === 'fixing';
          if (e.overlay && e.overlayClearedAt && e.overlayClearedAt > e.lastAt && now - e.overlayClearedAt >= 3000) {
            e.state = 'done';
            out.push({ entry: e, decision: asked ? 'auto' : 'ask' });
            continue;
          }
          if (!asked || !e.updatedAt || e.recurredAfterUpdate) continue;
          if (now - e.updatedAt < QUIET_MS || e.lastAt > e.updatedAt) continue;
          e.state = 'done';
          // An error seen several times that then stopped is very likely fixed.
          out.push({ entry: e, decision: e.count >= 2 ? 'auto' : 'ask' });
        }
        return out;
      },
      /** The words to save as the fix. */
      fixText() {
        if (lastReply && lastReply.text.trim().length >= 20) return lastReply.text;
        if (lastPrompt && lastPrompt.text.trim()) return `Asked the AI: "${lastPrompt.text.trim()}", and that fixed it.`;
        return '';
      },
      forget(sig) {
        errors.delete(sig);
      },
    };
  }

  const api = { PLATFORMS, editorPlatform, previewPlatform, projectNameFromTitle, signature, isWorthReporting, looksLikeError, addedText, replyFrom, createTracker };
  root.StackMinderCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
