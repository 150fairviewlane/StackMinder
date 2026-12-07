// One-tap sign-in approval page. An AI tool (Claude, ChatGPT, Replit,
// Lovable, Codex...) sends the person here; they sign in if needed and tap
// Allow. Everything from the server is inserted as text, never as HTML.

const $app = document.getElementById('app');
const $toast = document.getElementById('toast');
const params = Object.fromEntries(new URLSearchParams(location.search));
let supabase = null;
let token = null;

function h(tag, attrs, ...children) {
  const [name, ...classes] = tag.split('.');
  const el = document.createElement(name || 'div');
  if (classes.length) el.className = classes.join(' ');
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) { children.unshift(attrs); attrs = null; }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
const show = (...n) => $app.replaceChildren(...n.filter(Boolean));
function toast(msg) { $toast.textContent = msg; $toast.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => ($toast.hidden = true), 3500); }

async function call(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || 'GET',
    headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.error || `Request failed (${res.status})`); e.status = res.status; e.upgrade = data.upgrade; throw e; }
  return data;
}

function go(url) {
  show(h('div.signin.stack', h('h1', 'Done'), h('p', 'Returning you to your AI tool. You can close this page if nothing happens.')));
  location.href = url;
}

async function cancel() {
  try { go((await call('/oauth/deny', { method: 'POST', body: params })).redirect_to); } catch (err) { toast(err.message); }
}

function renderSignIn(note) {
  const email = h('input', { type: 'email', placeholder: 'you@example.com', autocomplete: 'email', required: true });
  const code = h('input', { type: 'text', inputmode: 'numeric', placeholder: '6-digit code', autocomplete: 'one-time-code' });
  const codeRow = h('div.stack', { hidden: true }, h('p.small.muted', 'Check your email and type the code here (or tap the link in the email).'), code,
    h('button.btn.primary', { onclick: async () => {
      const { error } = await supabase.auth.verifyOtp({ email: email.value.trim(), token: code.value.trim(), type: 'email' });
      if (error) toast(error.message);
    } }, 'Sign in'));
  const send = h('button.btn.primary', { type: 'submit' }, 'Email me a sign-in code');
  show(h('div.signin.stack',
    h('h1', 'Sign in to connect'),
    h('p.lead', note || 'Sign in to StackMinder so your AI tool can use your playbook and memory.'),
    h('form.stack', { onsubmit: async (e) => {
      e.preventDefault();
      if (!supabase) return toast('Sign-in is not set up on this server yet.');
      send.disabled = true;
      const { error } = await supabase.auth.signInWithOtp({ email: email.value.trim(), options: { emailRedirectTo: location.href } });
      send.disabled = false;
      if (error) return toast(error.message);
      codeRow.hidden = false;
      toast('Sign-in email sent');
    } }, h('label', 'Email', email), send),
    codeRow,
    h('button.btn', { onclick: cancel }, 'Cancel')));
}

async function renderConsent() {
  let info;
  try { info = await call('/api/oauth/request?' + new URLSearchParams(params)); }
  catch (err) {
    if (err.status === 401) { token = null; return renderSignIn(); }
    return show(h('div.signin.stack', h('h1', 'Could not connect'), h('p', err.message)));
  }
  if (info.redirect_to) return go(info.redirect_to);
  const allow = h('button.btn.primary', { onclick: async () => {
    allow.disabled = true;
    try { go((await call('/api/oauth/approve', { method: 'POST', body: params })).redirect_to); }
    catch (err) {
      allow.disabled = false;
      if (err.upgrade) show(h('div.signin.stack', h('h1', 'No free tool slots'), h('p', err.message), h('a.btn.primary', { href: '/#/setup' }, 'Open Setup'), h('button.btn', { onclick: cancel }, 'Cancel')));
      else toast(err.message);
    }
  } }, 'Allow');
  show(h('div.signin.stack',
    h('h1', `Connect ${info.client_name}?`),
    h('p.lead', `${info.client_name} wants to use your StackMinder playbook and memory.`),
    h('div.card.soft.stack',
      h('b', 'It will be able to:'),
      h('ul', { style: 'margin:0;padding-left:20px' },
        h('li', 'read your playbook rules and past fixes'),
        h('li', 'save new lessons and rules you agree to'),
        h('li', 'record which fixes worked')),
      h('p.small.muted', 'It cannot see your other connected services, your keys or your billing. You can disconnect it any time on the Setup page.')),
    h('p.small', `Signed in as ${info.email || 'you'}. `, h('a', { href: '#', onclick: async (e) => { e.preventDefault(); await supabase?.auth.signOut(); token = null; renderSignIn(); } }, 'Not you?')),
    h('p.tiny.muted', `After you allow it, you go back to ${info.returns_to}.`),
    h('div.row', allow, h('button.btn', { onclick: cancel }, 'Cancel'))));
}

async function boot() {
  const cfg = await fetch('/api/config').then((r) => r.json());
  if (cfg.supabaseUrl && cfg.supabaseAnonKey && window.supabase) {
    supabase = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, { auth: { persistSession: true, detectSessionInUrl: true, flowType: 'pkce' } });
    const { data } = await supabase.auth.getSession();
    token = data.session?.access_token ?? null;
    supabase.auth.onAuthStateChange((_e, session) => {
      const was = token;
      token = session?.access_token ?? null;
      if (!was && token) renderConsent();
    });
  }
  if (token) renderConsent(); else renderSignIn();
}

boot();
