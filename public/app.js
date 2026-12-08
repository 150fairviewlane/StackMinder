// StackMinder dashboard. Plain JavaScript, no build step.
// Every piece of text from the server is inserted as text (never as HTML),
// because lessons can come from imported commits and chat logs.

const $app = document.getElementById('app');
const $nav = document.getElementById('nav');
const $toast = document.getElementById('toast');

let cfg = null;
let supabase = null;
let token = null;
let me = null;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** h('div.card', {onclick}, child, 'text', ...) builds DOM safely. */
/** Replace an element's content, skipping empty (null/false) parts. */
function show(el, ...nodes) {
  el.replaceChildren(...nodes.flat().filter((n) => n !== null && n !== undefined && n !== false));
}

function h(tag, attrs, ...children) {
  const [name, ...classes] = tag.split('.');
  const el = document.createElement(name || 'div');
  if (classes.length) el.className = classes.join(' ');
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
    children.unshift(attrs);
    attrs = null;
  }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className += ' ' + v;
    else if (k === 'style') el.style.cssText = v;
    else if (k in el && k !== 'list' && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

function toast(msg) {
  $toast.textContent = msg;
  $toast.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => ($toast.hidden = true), 3200);
}

/** Count a product event (no text, no person details). Never gets in the way. */
function track(name, props) {
  if (!token) return;
  fetch('/api/events', { method: 'POST', keepalive: true, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ name, props }) }).catch(() => {});
}

async function api(path, opts = {}) {
  const res = await fetch('/api' + path, {
    method: opts.method || 'GET',
    headers: { Authorization: 'Bearer ' + token, ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && token !== 'demo') {
    await signOut(false);
    throw new Error(data.error || 'Please sign in again.');
  }
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.upgrade = data.upgrade;
    throw err;
  }
  return data;
}

async function copy(text, what = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${what} to clipboard`);
  } catch {
    // iPad Safari without clipboard permission: select a hidden textarea.
    const t = h('textarea', { style: 'position:fixed;top:-1000px' }, text);
    document.body.append(t);
    t.select();
    document.execCommand('copy');
    t.remove();
    toast(`${what} to clipboard`);
  }
}

function fmtDate(d) {
  if (!d) return 'never';
  return new Date(d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function ago(d) {
  if (!d) return 'never';
  const s = (Date.now() - new Date(d).getTime()) / 1000;
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  const days = Math.round(s / 86400);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

function showError(err) {
  if (err.upgrade) {
    toast(err.message);
    setTimeout(() => (location.hash = '#/account'), 1200);
  } else toast(err.message);
}

function copyBox(label, text, btnLabel = 'Copy') {
  return h('div.copybox', label ? h('b', label) : null, h('div.code', text), h('div', h('button.btn.small', { onclick: () => copy(text) }, btnLabel)));
}

function dialog(title, body, actions) {
  const d = h('dialog');
  const close = () => {
    d.close();
    d.remove();
  };
  d.append(h('div.dlg', h('h2', title), body, h('div.row', ...actions(close), h('button.btn', { onclick: close, type: 'button' }, 'Close'))));
  document.body.append(d);
  d.showModal();
  return close;
}

/** The weekly email, shown in a sandboxed frame (works on iPad, where pop-ups are blocked). */
async function previewDigest() {
  try {
    const { subject, html } = await api('/digest/preview');
    const frame = h('iframe', { title: 'Weekly email preview', sandbox: '', style: 'width:100%;height:min(70vh,640px);border:1px solid var(--line);border-radius:12px;background:#F8FAFC' });
    frame.srcdoc = html;
    dialog(subject, frame, () => []);
  } catch (err) { showError(err); }
}

function loading() {
  show($app, h('p.muted', 'Loading...'));
}

// ---------------------------------------------------------------------------
// Sign in
// ---------------------------------------------------------------------------

async function boot() {
  // Invite links (?ref=CODE): remember the code until the person signs in.
  const ref = new URLSearchParams(location.search).get('ref');
  if (ref && /^[a-z0-9]{6,16}$/i.test(ref)) localStorage.setItem('sm_ref', ref.toLowerCase());
  // "Copy to my StackMinder" on a public playbook page (/?copy=<slug>).
  const copySlug = new URLSearchParams(location.search).get('copy');
  if (copySlug && /^(starter-)?[a-z0-9][a-z0-9-]{2,70}$/.test(copySlug)) localStorage.setItem('sm_copy', copySlug);
  cfg = await fetch('/api/config').then((r) => r.json());
  if (cfg.supabaseUrl && cfg.supabaseAnonKey && window.supabase) {
    supabase = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
      auth: { persistSession: true, detectSessionInUrl: true, flowType: 'pkce' },
    });
    const { data } = await supabase.auth.getSession();
    token = data.session?.access_token ?? null;
    supabase.auth.onAuthStateChange((_e, session) => {
      const was = token;
      token = session?.access_token ?? (token === 'demo' ? 'demo' : null);
      if (!was && token) route();
    });
  }
  if (!token && sessionStorage.getItem('dfx-demo') === '1' && cfg.demoMode) token = 'demo';
  // /demo (or #/demo) opens the demo straight away, so a landing page can link to it.
  if (cfg.demoMode && !token && (location.pathname === '/demo' || location.hash.startsWith('#/demo'))) {
    sessionStorage.setItem('dfx-demo', '1');
    token = 'demo';
    history.replaceState(null, '', '/#/');
    track('demo_opened');
  }
  window.addEventListener('hashchange', route);
  route();
}

// Phones: the main pages in a bar at the bottom, in reach of a thumb, and the
// rest under "More". Shown by CSS on small screens only.
const TAB_ICONS = {
  home: 'M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z',
  memories: 'M12 3a9 9 0 1 0 9 9M12 7v5l3 2',
  playbook: 'M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3zM5 17a3 3 0 0 1 3-3h11',
  setup: 'M10 14l-2 2a3 3 0 0 1-4-4l3-3a3 3 0 0 1 4 0M14 10l2-2a3 3 0 0 1 4 4l-3 3a3 3 0 0 1-4 0M9 15l6-6',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
};
const icon = (d) => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
};
function buildTabbar() {
  if (document.getElementById('tabbar')) return;
  const main = [['home', '#/', 'Overview'], ['memories', '#/memories', 'Memories'], ['playbook', '#/playbook', 'Playbook'], ['setup', '#/setup', 'Setup']];
  const more = h('button', { id: 'tabbar-more', type: 'button', onclick: () => {
    const links = [...$nav.querySelectorAll('a')].filter((a) => !['home', 'memories', 'playbook', 'setup'].includes(a.dataset.route));
    dialog('More', h('div.stack.more-sheet', links.map((a) => h('a.btn', { href: a.getAttribute('href'), onclick: () => document.querySelector('dialog[open]')?.close() }, a.textContent)),
      h('button.btn', { onclick: () => signOut() }, 'Sign out')));
  } }, icon(TAB_ICONS.more), h('span', 'More'));
  const bar = h('nav.tabbar', { id: 'tabbar', 'aria-label': 'Main' },
    main.map(([route, href, label]) => h('a', { href, 'data-route': route }, icon(TAB_ICONS[route]), h('span', label))), more);
  document.body.append(bar);
  document.body.classList.add('has-tabbar');
}

// A strip at the top while someone is looking around the demo account.
function demoBanner() {
  let bar = document.getElementById('demo-banner');
  if (token !== 'demo') { bar?.remove(); return; }
  if (bar) return;
  bar = h('div.demo-banner', { id: 'demo-banner', role: 'status' },
    h('span', h('b', 'You are looking at a demo account. '), cfg?.demoReadOnly ? 'Look around: nothing you do here is saved.' : 'Sample projects, fixes and rules.'),
    h('button.btn.primary.small', { onclick: () => { track('demo_signup_clicked'); signOut(); } }, 'Sign up free'));
  $app.before(bar);
}

async function signOut(reload = true) {
  sessionStorage.removeItem('dfx-demo');
  if (supabase) await supabase.auth.signOut().catch(() => {});
  token = null;
  me = null;
  if (reload) location.hash = '#/';
  route();
}

function renderSignIn() {
  $nav.hidden = true;
  document.getElementById('tabbar')?.remove();
  document.body.classList.remove('has-tabbar');
  const email = h('input', { type: 'email', placeholder: 'you@example.com', autocomplete: 'email', required: true });
  const code = h('input', { type: 'text', inputmode: 'numeric', placeholder: '6-digit code', autocomplete: 'one-time-code' });
  const codeRow = h('div.stack', { hidden: true }, h('p.small.muted', 'Check your email. Tap the link, or type the code here (handy on iPad if the link opens another browser).'), code,
    h('button.btn.primary', { onclick: verifyCode }, 'Sign in with code'));
  const sendBtn = h('button.btn.primary', { type: 'submit' }, 'Email me a sign-in link');

  async function send(e) {
    e.preventDefault();
    if (!supabase) return toast('Sign-in is not set up yet (SUPABASE_URL is missing).');
    sendBtn.disabled = true;
    const { error } = await supabase.auth.signInWithOtp({ email: email.value.trim(), options: { emailRedirectTo: location.origin } });
    sendBtn.disabled = false;
    if (error) return toast(error.message);
    codeRow.hidden = false;
    toast('Sign-in email sent');
  }
  async function verifyCode() {
    const { error } = await supabase.auth.verifyOtp({ email: email.value.trim(), token: code.value.trim(), type: 'email' });
    if (error) toast(error.message);
  }

  show($app, 
    h('div.signin.stack',
      h('h1', 'Sign in to StackMinder'),
      localStorage.getItem('sm_copy') ? h('div.card.soft', h('b', 'Almost there. '), 'Sign in (or sign up free) and the playbook you picked is copied into your StackMinder.') : null,
      h('p.lead', 'One shared memory for every AI tool you build with. Never fix the same bug twice.'),
      h('form.stack', { onsubmit: send }, h('label', 'Email', email), sendBtn),
      codeRow,
      cfg?.demoMode
        ? h('div.card.soft', h('b', 'Just looking?'), h('p.small', 'Open the demo account with sample projects and lessons.'),
            h('button.btn', { onclick: () => { sessionStorage.setItem('dfx-demo', '1'); token = 'demo'; route(); } }, 'Open the demo'))
        : null,
      !cfg?.supabaseUrl ? h('p.small.muted', 'Setup note: add SUPABASE_URL and SUPABASE_ANON_KEY in Replit Secrets to turn on sign-in.') : null,
      h('p.small', 'Not ready to sign up? ', h('a', { href: '/check' }, 'Run the free Stack Health Check'), ' on your app first.'),
      h('p.tiny.muted', 'By signing in you agree to the ', h('a', { href: '/terms' }, 'terms'), ' and ', h('a', { href: '/privacy' }, 'privacy policy'), '.'),
    ),
  );
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

const routes = {
  '': renderHome,
  memories: renderMemories,
  project: renderProject,
  playbook: renderPlaybook,
  rules: renderPlaybook,
  setup: renderSetup,
  extension: renderExtension,
  welcome: (...a) => renderWizard(...a),
  integrations: renderIntegrations,
  team: renderTeam,
  join: renderJoin,
  account: renderAccount,
  admin: renderAdmin,
};

async function route() {
  if (location.hash.startsWith('#/join?token=')) localStorage.setItem('dfx-join', location.hash.split('token=')[1]);
  if (!token) return renderSignIn();
  $nav.hidden = false;
  demoBanner();
  const [, rawName = '', arg] = (location.hash || '#/').split('/');
  const name = rawName.split('?')[0];
  // An invite link opened before signing in: continue it now.
  const pendingJoin = localStorage.getItem('dfx-join');
  if (pendingJoin && name !== 'join') { location.hash = `#/join?token=${pendingJoin}`; return; }
  for (const a of document.querySelectorAll('#nav a, #tabbar a')) a.classList.toggle('active', (a.dataset.route === 'home' ? '' : a.dataset.route) === name);
  document.getElementById('tabbar-more')?.classList.toggle('active', !['', 'memories', 'playbook', 'setup'].includes(name));
  loading();
  try {
    me = await api('/me');
    if (me.is_admin && !$nav.querySelector('[data-route="admin"]')) $nav.append(h('a', { href: '#/admin', 'data-route': 'admin' }, 'Insights'));
    buildTabbar();
    const pendingRef = localStorage.getItem('sm_ref');
    if (pendingRef && token !== 'demo') {
      localStorage.removeItem('sm_ref');
      api('/referrals/claim', { method: 'POST', body: { code: pendingRef } }).then((r) => toast(r?.welcome_until ? `Invite accepted. Your first month of Builder is free, until ${fmtDate(r.welcome_until)}.` : 'Invite accepted. Welcome!')).catch(() => {});
    }
    const pendingCopy = localStorage.getItem('sm_copy');
    if (pendingCopy) {
      localStorage.removeItem('sm_copy');
      if (token === 'demo') toast('Sign up free to copy playbooks into your own StackMinder.');
      else {
        try {
          const r = await api(`/public-playbooks/${pendingCopy}/copy`, { method: 'POST', body: {} });
          toast(`Playbook copied: ${r.added} new rule${r.added === 1 ? '' : 's'} added`);
          track('playbook_copied');
          if (name !== 'playbook') { location.hash = '#/playbook'; return; }
        } catch (err) { showError(err); }
      }
    }
    await (routes[name] || renderHome)(arg);
    if (!name && location.hash.includes('new-project=1')) { history.replaceState(null, '', '#/'); newProject(); }
  } catch (err) {
    if (!token) return renderSignIn();
    show($app, h('div.empty', 'Could not load this page: ', err.message));
  }
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

async function renderHome() {
  if (token !== 'demo' && !sessionStorage.getItem('sm-wizard-checked')) {
    sessionStorage.setItem('sm-wizard-checked', '1');
    const w = await api('/wizard').catch(() => null);
    if (w?.show) { location.hash = '#/welcome'; return; }
  }
  const [{ projects }, { tools }, alerts, onboarding, stats] = await Promise.all([
    api('/projects'),
    api('/check-rate'),
    api('/alerts').catch(() => ({ alerts: [] })),
    api('/onboarding').catch(() => null),
    api('/stats').catch(() => null),
  ]);
  const name = me.profile?.display_name || '';
  show($app, 
    h('div.spread', h('div.stack', h('h1', name ? `Hi ${name}` : 'Your memory'), h('p.lead', `${me.usage.memories} lessons across ${me.usage.projects} project${me.usage.projects === 1 ? '' : 's'}, shared by ${me.usage.tools} connected tool${me.usage.tools === 1 ? '' : 's'}.`)),
      h('div.row', h('a.btn.primary', { href: '#/memories?new=1' }, 'Add a lesson'), h('button.btn', { onclick: newProject }, 'New project'))),
    renderOnboarding(onboarding),
    renderStats(stats),
    stats ? h('div.card.soft.spread', h('div', h('b', 'Show off your month'), h('p.small', 'Make an image of what StackMinder stopped this month, sized for X, LinkedIn and Reddit, with your invite link on it.')),
      h('button.btn.primary', { onclick: savesCardDialog }, 'Make my Saves card')) : null,
    renderAlerts(alerts.alerts),
    h('section.stack', h('h2', 'Projects'),
      projects.length
        ? h('div.grid', projects.map((p) => h('a.card', { href: `#/project/${p.id}`, style: 'text-decoration:none;color:inherit' },
            h('h3', p.name), p.description ? h('p.small.muted', p.description) : null,
            h('p.small', `${p.lesson_count} lesson${p.lesson_count === 1 ? '' : 's'}`),
            h('div.tags', p.team_name ? h('span.pill', `Team: ${p.team_name}`) : null, p.github_repo ? h('span.pill.gray', 'GitHub') : null, p.lovable_project_id ? h('span.pill.gray', 'Lovable') : null, p.sentry_project ? h('span.pill.gray', 'Sentry') : null, p.supabase_project_ref ? h('span.pill.gray', 'Supabase') : null, p.vercel_project ? h('span.pill.gray', 'Vercel') : null, p.stripe_watch ? h('span.pill.gray', 'Stripe') : null, p.watch_settings?.clerk ? h('span.pill.gray', 'Clerk') : null, p.watch_settings?.resend ? h('span.pill.gray', 'Resend') : null, p.watch_settings?.ai_models ? h('span.pill.gray', 'AI models') : null, p.watch_settings?.firebase_project ? h('span.pill.gray', 'Firebase') : null, (p.watch_settings?.cloudflare_zone || p.watch_settings?.cloudflare_account) ? h('span.pill.gray', 'Cloudflare') : null, p.watch_settings?.netlify_site ? h('span.pill.gray', 'Netlify') : null, p.watch_settings?.render_service ? h('span.pill.gray', 'Render') : null, p.watch_settings?.railway_project ? h('span.pill.gray', 'Railway') : null, p.watch_settings?.posthog_project ? h('span.pill.gray', 'PostHog') : null, p.inbox_address ? h('span.pill.gray', 'Inbox') : null))))
        : h('div.empty', 'No projects yet. They appear when an AI tool saves its first lesson, or you can add one.')),
    renderCheckRate(tools),
  );
}

/** The "repeat bugs stopped" counter: what StackMinder has prevented, made visible. */
function renderStats(s) {
  if (!s) return null;
  const tile = (n, label, sub) => h('div.card.stat-tile', h('span.stat', String(n)), h('b.small', label), sub ? h('span.tiny.muted', sub) : null);
  return h('section.grid.stats',
    tile(s.repeat_bugs_stopped, 'repeat bugs stopped', s.repeat_bugs_stopped_30 ? `${s.repeat_bugs_stopped_30} in the last 30 days` : 'An agent found a fix you already had, or a live error matched one'),
    tile(s.live, 'live errors matched to a known fix', 'From your error trackers, hosting, CI, uptime monitors and user reports'),
    tile(s.held, 'remembered fixes that held', 'Agents confirmed a remembered fix worked again'),
    tile(s.rules_followed, 'times your playbook was followed', null));
}

/** The shareable monthly Saves card. */
function savesCardDialog() {
  const now = new Date();
  const months = [0, 1].map((back) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1)).toISOString().slice(0, 7));
  const month = h('select', months.map((m, i) => h('option', { value: m }, `${new Date(m + '-01T00:00:00Z').toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })}${i ? '' : ' (so far)'}`)));
  const name = h('input', { type: 'text', placeholder: 'First name (optional)', maxlength: 20, value: (me.profile?.display_name || '').split(' ')[0] });
  const out = h('div.stack');
  const make = async () => {
    try {
      const r = await api('/share-cards', { method: 'POST', body: { month: month.value, name: name.value.trim() || null } });
      track('saves_card_made');
      const text = `My AI coding agents didn't repeat ${r.stats.stopped} bug${r.stats.stopped === 1 ? '' : 's'} they'd already fixed this month, thanks to StackMinder.`;
      const download = async (url, file) => {
        const blob = await fetch(url).then((x) => x.blob());
        const f = new File([blob], file, { type: 'image/png' });
        if (navigator.canShare?.({ files: [f] })) { try { await navigator.share({ files: [f], text: `${text} ${r.url}` }); return; } catch { /* cancelled: fall back to download */ } }
        const a = h('a', { href: URL.createObjectURL(blob), download: file }); document.body.append(a); a.click(); a.remove();
      };
      const enc = encodeURIComponent;
      out.replaceChildren(
        h('img.saves-preview', { src: r.image_wide, alt: 'Your Saves card' }),
        h('div.row',
          h('button.btn.primary', { onclick: () => download(r.image_wide, 'stackminder-saves.png') }, 'Save image (X, LinkedIn)'),
          h('button.btn', { onclick: () => download(r.image_square, 'stackminder-saves-square.png') }, 'Square (Reddit, Instagram)'),
          h('button.btn', { onclick: () => copy(r.url, 'Link copied') }, 'Copy link')),
        h('div.row',
          h('a.btn.small', { href: `https://x.com/intent/post?text=${enc(text)}&url=${enc(r.url)}`, target: '_blank', rel: 'noopener' }, 'Post on X'),
          h('a.btn.small', { href: `https://www.linkedin.com/sharing/share-offsite/?url=${enc(r.url)}`, target: '_blank', rel: 'noopener' }, 'Share on LinkedIn'),
          h('a.btn.small', { href: `https://www.reddit.com/submit?url=${enc(r.url)}&title=${enc(text)}`, target: '_blank', rel: 'noopener' }, 'Post to Reddit')),
        h('p.tiny.muted', 'The card shows only totals and the first name you typed, never your code, errors or projects. Friends who join through it earn you a free month.'));
    } catch (err) { showError(err); }
  };
  dialog('Your Saves card', h('div.stack', h('div.row', h('label', { style: 'flex:1' }, 'Month', month), h('label', { style: 'flex:1' }, 'Name on the card', name)), out),
    () => [h('button.btn.primary', { onclick: make }, 'Make the card')]);
}

/** A ready-to-paste message for any AI tool: the error and the fix that worked. */
function fixPrompt(l) {
  if (!l.fix) {
    return [`This error showed up in ${l.project_name || 'my app'}: ${l.title}`, l.problem || '', l.error_signature ? `Error: ${l.error_signature}` : '',
      'Find the cause and fix it. When it works, save the fix to StackMinder with save_lesson so it is remembered.'].filter(Boolean).join('\n');
  }
  return [`This problem is back: ${l.title}`, l.problem ? `What happened before: ${l.problem}` : '',
    `Last time${l.project_name ? ` (in ${l.project_name}, ${fmtDate(l.occurred_at)})` : ''} this fixed it:`, l.fix, '',
    `Apply the same fix here, check that it works, and tell me what you changed. Then call mark_fix_outcome with lesson_id ${l.id} (from my StackMinder memory).`].filter((x) => x !== '').join('\n');
}

const TOOL_CHOICES = [['replit', 'Replit'], ['lovable', 'Lovable'], ['claude', 'Claude'], ['chatgpt', 'ChatGPT'], ['cursor', 'Cursor'], ['claude-code', 'Claude Code'], ['codex', 'Codex'], ['grok', 'Grok']];

function renderOnboarding(o) {
  if (!o || token === 'demo' || localStorage.getItem('dfx-onboarding-hidden') === '1') return null;
  const optionalLeft = o.steps.filter((s) => s.optional && !s.done);
  if (o.done) {
    // One "you're set up" card, then the list goes away for good.
    if (localStorage.getItem('sm-onboarding-celebrated') === '1') return null;
    if (!localStorage.getItem('sm-onboarding-finished')) { localStorage.setItem('sm-onboarding-finished', '1'); track('onboarding_finished'); }
    const done = h('section.card.brand.stack',
      h('div.spread', h('h3', 'You\'re set up'), h('button.btn.small', { onclick: () => { localStorage.setItem('sm-onboarding-celebrated', '1'); done.remove(); } }, 'Got it')),
      h('p.small', 'Your AI tools now check your memory before fixing an error, and save what worked. Every repeat bug they skip shows up here.'),
      optionalLeft.length ? h('div.stack', { style: 'gap:6px' }, h('p.small', h('b', 'When you have a minute:')),
        optionalLeft.map((s) => h('p.small', h('a', { href: s.href }, s.title), ` - ${s.why}`))) : null);
    return done;
  }
  const required = o.steps.filter((s) => !s.optional);
  const doneCount = required.filter((s) => s.done).length;
  const next = required.find((s) => !s.done);
  const tool = localStorage.getItem('sm-tool');
  const setupHref = tool ? `#/setup?tool=${encodeURIComponent(tool)}` : '#/setup';
  const hrefOf = (s) => (s.href === '#/setup' ? setupHref : s.href);
  const go = (s) => (e) => { if (s.key === 'project') { e.preventDefault(); newProject(); } };
  const picker = next?.key === 'connected' && !tool
    ? h('div.stack', { style: 'gap:6px' }, h('p.small', h('b', 'Which tool do you build with?')),
      h('div.row', TOOL_CHOICES.map(([id, name]) => h('button.btn.small', { onclick: () => { localStorage.setItem('sm-tool', id); track('tool_picked', { tool: id }); location.hash = `#/setup?tool=${id}`; } }, name))))
    : null;
  const card = h('section.card.brand.stack',
    h('div.spread', h('h3', `Get set up: ${doneCount} of ${required.length} done`),
      h('button.btn.small', { onclick: () => { localStorage.setItem('dfx-onboarding-hidden', '1'); track('onboarding_hidden'); card.remove(); } }, 'Hide')),
    h('div.progress', { role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(required.length), 'aria-valuenow': String(doneCount) },
      h('span', { style: `width:${Math.round((doneCount / required.length) * 100)}%` })),
    h('ol.checklist', o.steps.filter((s) => !s.optional).map((s) => h('li', { class: s.done ? 'done' : s === next ? 'next' : '' },
      h('span.tick', { 'aria-hidden': 'true' }, s.done ? '✓' : ''),
      s.done ? h('span', s.title) : h('div.stack', { style: 'gap:2px' },
        h('a', { href: hrefOf(s), onclick: go(s) }, s.title, s.key === 'connected' && s.started ? ' (key made, now add it in the tool)' : ''),
        s === next ? h('span.tiny.muted', s.why) : null)))),
    picker,
    next && !picker ? h('div', h('a.btn.primary', { href: hrefOf(next), onclick: go(next) }, doneCount ? 'Continue' : 'Start')) : null,
    h('p.tiny.muted', 'About five minutes. Want to look around first? ', h('a', { href: '/demo' }, 'Open the demo account'), '.'));
  return card;
}

function renderAlerts(alerts) {
  if (!alerts?.length) return null;
  const SHOW = 4; // the most important first; the rest behind "Show more"
  const card = (a) => h('div.alert', h('span.dot', { class: a.kind }),
    h('div.stack', { style: 'gap:4px;flex:1' }, h('b', a.title), a.body ? h('p.small', a.body) : null,
      a.project_name ? h('span.tiny.muted', a.project_name) : null,
      a.kind === 'production_match' ? h('div', h('button.btn.small.primary', { onclick: () => copy(`${a.title}\n${a.body}\n\nApply that fix in ${a.project_name || 'this project'}, check it works, and tell me what you changed.`, 'Fix prompt copied') }, 'Copy fix prompt')) : null),
    h('button.btn.small', { onclick: async (e) => { await api(`/alerts/${a.id}/dismiss`, { method: 'POST' }); e.target.closest('.alert').remove(); } }, 'Dismiss'));
  const section = h('section.stack', h('h2', 'Heads up'), alerts.slice(0, SHOW).map(card));
  if (alerts.length > SHOW) {
    const more = h('button.btn.small', { onclick: () => { more.replaceWith(...alerts.slice(SHOW).map(card)); } }, `Show ${alerts.length - SHOW} more`);
    section.append(h('div', more));
  }
  return section;
}

const HEALTH = {
  healthy: ['Healthy', 'ok'],
  needs_attention: ['Needs a nudge', 'warn'],
  poor: ['Rarely checks', 'bad'],
  off: ['Off', 'bad'],
  new: ['Waiting for first use', 'gray'],
};

function renderCheckRate(tools) {
  const section = h('section.card.stack',
    h('div.spread', h('h2', 'Memory check rate'), h('span.tiny.muted', 'Last 30 days')),
    h('p.small.muted', 'How often each tool checks memory when it starts work or hits an error.'));
  if (!tools.length) {
    section.append(h('div.empty', 'No tools connected yet. ', h('a', { href: '#/setup' }, 'Connect one')));
    return section;
  }
  for (const t of tools) {
    const [label, tone] = HEALTH[t.health];
    const needsFix = ['needs_attention', 'poor', 'off'].includes(t.health);
    const color = t.health === 'healthy' ? 'var(--brand)' : t.health === 'needs_attention' ? 'var(--warn)' : 'var(--bad)';
    section.append(h('div.rate-row',
      h('div.stack', { style: 'gap:2px' }, h('b', t.label), h('span.tiny.muted', `last used ${ago(t.lastSeen)}`)),
      h('div.bar', h('div', { style: `width:${t.rate ?? 0}%;background:${color}` })),
      h('b', { style: 'text-align:right' }, t.rate === null ? '-' : `${t.rate}%`),
      needsFix ? h('button.btn.small.primary', { onclick: () => fixIt(t) }, t.health === 'off' ? 'Reconnect' : 'Fix it') : h('span.pill', { class: tone }, label)));
  }
  return section;
}

async function fixIt(tool) {
  const { fix_ladder: ladder } = await api('/check-rate');
  const setup = await api('/setup');
  let step = tool.health === 'off' ? 0 : tool.fixStep;
  const body = h('div.stack');
  const draw = () => {
    const s = ladder[step];
    show(body, 
      h('p.small.muted', `Step ${step + 1} of ${ladder.length}`),
      h('h3', s.title), h('p', s.body),
      s.key === 'reinstall_instruction' ? copyBox(null, tool.instructionLevel === 'strong' ? setup.instructions.strong : setup.instructions.standard, 'Copy instruction') : null,
      s.key === 'upgrade_wording' ? copyBox(null, setup.instructions.strong, 'Copy stronger instruction') : null,
      s.key === 'reconnect' ? h('a.btn', { href: '#/setup' }, 'Go to Setup') : null,
      s.key === 'push_mode' || s.key === 'context_pack' ? h('p.small', 'Open a project to use this: ', h('a', { href: '#/' }, 'Projects')) : null,
    );
  };
  draw();
  dialog(`Fix it: ${tool.label}`, body, (close) => [
    h('button.btn.primary', { onclick: async () => {
      const r = await api(`/check-rate/${encodeURIComponent(tool.tool)}/next-step`, { method: 'POST' });
      step = r.fix_step; draw();
    } }, 'Done, still not checking? Next step'),
  ]);
}

async function newProject() {
  const name = h('input', { type: 'text', placeholder: 'e.g. Recipe app (use the same name as in Replit)' });
  const repo = h('input', { type: 'text', placeholder: 'owner/name (optional)' });
  dialog('New project', h('div.stack', h('label', 'Project name', name), h('label', 'GitHub repository', repo)), (close) => [
    h('button.btn.primary', { onclick: async () => {
      try {
        const { project } = await api('/projects', { method: 'POST', body: { name: name.value, github_repo: repo.value || undefined } });
        close();
        location.hash = `#/project/${project.id}`;
      } catch (err) { showError(err); }
    } }, 'Create'),
  ]);
}

// ---------------------------------------------------------------------------
// Memories (lessons)
// ---------------------------------------------------------------------------

function lessonCard(l, { onChange } = {}) {
  const track = l.fix_worked_count || l.fix_failed_count ? `held ${l.fix_worked_count}x, failed ${l.fix_failed_count}x` : null;
  return h('article.lesson',
    h('div.spread', h('h3', l.title, l.matched_by === 'meaning' ? h('span.pill.gray', { style: 'margin-left:8px;font-size:12px' }, 'similar meaning') : null),
      h('div.row', { style: 'gap:6px' },
        h('button.btn.small.primary', { onclick: () => copy(fixPrompt(l), 'Fix prompt copied'), title: 'Copies a message you can paste into any AI tool' }, l.fix ? 'Copy fix prompt' : 'Copy prompt to fix it'),
        h('button.btn.small', { onclick: () => editLesson(l, onChange) }, 'Edit'),
        h('button.btn.small.danger', { onclick: async () => {
          if (!confirm('Delete this lesson? This cannot be undone.')) return;
          await api(`/lessons/${l.id}`, { method: 'DELETE' }); toast('Deleted'); onChange?.();
        } }, 'Delete'))),
    h('p.tiny.muted', [l.project_name || 'All projects', fmtDate(l.occurred_at), l.tool && `via ${l.tool}`, l.source !== 'manual' && l.source !== 'mcp' ? `imported from ${l.source.replace('_', ' ')}` : null, track, l.status !== 'active' ? l.status : null].filter(Boolean).join(' · ')),
    l.problem ? h('p', l.problem) : null,
    l.error_signature ? h('p.tiny', { style: 'font-family:ui-monospace,monospace;color:#475569' }, l.error_signature) : null,
    h('div.fix', h('b', 'Fix: '), l.fix || '(no fix recorded yet)'),
    l.tags?.length ? h('div.tags', l.tags.map((t) => h('span.pill.gray', t))) : null);
}

async function editLesson(l, onChange, preset = {}) {
  const { projects } = await api('/projects');
  const f = {
    title: h('input', { type: 'text', value: l?.title || '' }),
    problem: h('textarea', l?.problem || ''),
    error: h('textarea', { placeholder: 'Exact error text (optional)' }, ''),
    fix: h('textarea', l?.fix || ''),
    tags: h('input', { type: 'text', value: (l?.tags || []).join(', '), placeholder: 'supabase, auth' }),
    project: h('select', h('option', { value: '' }, 'All projects'), projects.map((p) => h('option', { value: p.id, selected: p.id === (l?.project_id ?? preset.project_id) }, p.name))),
    status: h('select', ['active', 'outdated', 'archived'].map((s) => h('option', { value: s, selected: s === (l?.status || 'active') }, s))),
  };
  const body = h('div.stack', h('label', 'Title', f.title), h('label', 'Project', f.project), h('label', 'What went wrong', f.problem),
    l ? null : h('label', 'Error message', f.error), h('label', 'What fixed it', f.fix), h('label', 'Tags (comma separated)', f.tags),
    l ? h('label', 'Status', f.status) : null);
  dialog(l ? 'Edit lesson' : 'Add a lesson', body, (close) => [
    h('button.btn.primary', { onclick: async () => {
      const tags = f.tags.value.split(',').map((t) => t.trim()).filter(Boolean);
      try {
        if (l) await api(`/lessons/${l.id}`, { method: 'PATCH', body: { title: f.title.value, problem: f.problem.value, fix: f.fix.value, tags, status: f.status.value, project_id: f.project.value || null } });
        else await api('/lessons', { method: 'POST', body: { title: f.title.value, problem: f.problem.value, error_message: f.error.value || undefined, fix: f.fix.value, tags, project_id: f.project.value || null } });
        close(); toast('Saved'); onChange?.();
      } catch (err) { showError(err); }
    } }, 'Save'),
  ]);
}

async function renderMemories() {
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  const { projects } = await api('/projects');
  const q = h('input', { type: 'search', placeholder: 'Search lessons, or paste an error message', value: params.get('q') || '' });
  const proj = h('select', h('option', { value: '' }, 'All projects'), projects.map((p) => h('option', { value: p.id }, p.name)));
  const list = h('div.stack');
  const load = async () => {
    list.replaceChildren(h('p.muted', 'Loading...'));
    const text = q.value.trim();
    const qs = new URLSearchParams();
    if (proj.value) qs.set('project', proj.value);
    let lessons;
    let library = [];
    if (text.length > 40 || /error|exception|failed|cannot/i.test(text)) {
      qs.set('q', text);
      const r = await api('/search?' + qs);
      lessons = r.results;
      library = r.library || [];
    } else {
      if (text) qs.set('q', text);
      lessons = (await api('/lessons?' + qs)).lessons;
    }
    list.replaceChildren(...(lessons.length ? lessons.map((l) => lessonCard(l, { onChange: load })) : [h('div.empty', text ? (library.length ? 'Nothing in your own memory yet.' : 'Nothing matches that yet.') : 'No lessons yet.')]),
      ...(library.length ? [h('h2', { style: 'margin-top:12px' }, 'From the StackMinder library'), h('p.small.muted', 'Common fixes for errors many builders hit. General advice, not from your projects.'),
        ...library.map((f) => h('article.lesson', h('h3', f.title), h('div.fix', h('b', 'Fix: '), f.fix),
          h('div.row', { style: 'gap:6px' },
            h('button.btn.small.primary', { onclick: () => copy(`I am getting this error:\n${text}\n\nA common fix is: ${f.fix}\n\nCheck that it fits, apply it, and tell me what you changed.`, 'Fix prompt copied') }, 'Copy fix prompt'),
            h('button.btn.small', { onclick: async (e) => { try { await api(`/library/${f.id}/adopt`, { method: 'POST', body: { project_id: proj.value || null } }); e.target.textContent = 'Saved'; e.target.disabled = true; toast('Saved to your memory'); } catch (err) { showError(err); } } }, 'Save to my memory'))))] : []));
  };
  let t;
  q.addEventListener('input', () => { clearTimeout(t); t = setTimeout(load, 300); });
  proj.addEventListener('change', load);
  show($app, 
    h('div.spread', h('h1', 'Memories'), h('button.btn.primary', { onclick: () => editLesson(null, load) }, 'Add a lesson')),
    h('div.row', h('div', { style: 'flex:2 1 280px' }, q), h('div', { style: 'flex:1 1 180px' }, proj)),
    list,
  );
  await load();
  if (params.get('new')) editLesson(null, load);
}

// ---------------------------------------------------------------------------
// One project
// ---------------------------------------------------------------------------

const AUTOPILOT_PLANS = new Set(['pro', 'team']);

/** Pro "autopilot": nightly import and a weekly lessons pull request. */
function autopilotCard(p, reload) {
  const allowed = AUTOPILOT_PLANS.has(me.plan);
  const sync = h('input', { type: 'checkbox', checked: Boolean(p.auto_sync), disabled: !allowed });
  const file = h('select', { disabled: !allowed },
    h('option', { value: '' }, 'Off'),
    ['replit.md', 'AGENTS.md', 'CLAUDE.md'].map((f) => h('option', { value: f, selected: p.auto_push_file === f }, `Weekly pull request to ${f}`)));
  const save = async (body) => {
    try { await api(`/projects/${p.id}`, { method: 'PATCH', body }); toast('Saved'); reload(); } catch (err) { showError(err); }
  };
  sync.addEventListener('change', () => save({ auto_sync: sync.checked }));
  file.addEventListener('change', () => save({ auto_push_file: file.value || null }));
  return h('div.card.soft', h('div.spread', h('h3', 'Autopilot'), allowed ? null : h('a.pill', { href: '#/account' }, 'Pro')),
    h('p.small', allowed ? 'Keep this project\'s memory up to date without pressing buttons.' : 'With Pro, StackMinder imports new history every night and refreshes the lessons pull request every week.'),
    h('label.check', sync, 'Every night: import new history and check live errors against your fixes (GitHub, Lovable, Sentry, Supabase, Vercel, Stripe, GitHub Actions)'),
    p.last_auto_sync_at ? h('p.tiny.muted', `Last nightly import ${ago(p.last_auto_sync_at)}`) : null,
    h('label', 'Lessons pull request', file));
}

async function downloadExport(format) {
  try {
    const res = await fetch(`/api/export?format=${format}`, { headers: { Authorization: 'Bearer ' + token } });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Export failed');
    const blob = await res.blob();
    const a = h('a', { href: URL.createObjectURL(blob), download: `stackminder-export.${format === 'json' ? 'json' : 'md'}` });
    document.body.append(a); a.click(); a.remove();
  } catch (err) { showError(err); }
}

const HOOK_HELP = {
  betterstack: { name: 'Better Stack', steps: 'Better Stack Uptime: Integrations, then Webhook. Paste this address. StackMinder saves each new incident.' },
  uptimerobot: { name: 'UptimeRobot', steps: 'UptimeRobot: Integrations, then Webhook. Paste this address, choose POST with JSON, and paste the body below. StackMinder saves "down" alerts.' },
  crisp: { name: 'Crisp', steps: 'Crisp: Settings, then Website settings, then Advanced, then Web hooks. Add this address for "message:send". Only messages that sound like a bug report are kept, without the person\'s name or email.' },
  intercom: { name: 'Intercom', steps: 'Intercom Developer Hub: your app, then Webhooks. Paste this address and pick conversation.user.created and conversation.user.replied. Only bug reports are kept, without names or emails.' },
  tally: { name: 'Tally (bug report form)', steps: 'Tally: open your bug report form, then Integrations, then Webhooks. Paste this address. Name, email and phone answers are left out.' },
};

function hooksCard(p) {
  const out = h('div.stack');
  const showUrls = ({ urls, uptimerobot_template: tpl }) => show(out,
    Object.entries(HOOK_HELP).map(([k, v]) => h('details', h('summary', v.name), h('p.tiny.muted', v.steps), copyBox(null, urls[k], 'Copy address'),
      k === 'uptimerobot' ? copyBox(null, tpl, 'Copy JSON body') : null)),
    h('button.btn.small', { onclick: async () => {
      if (!confirm('Make new addresses? The old ones stop working, so you will need to paste the new ones into each service.')) return;
      try { showUrls(await api(`/projects/${p.id}/hooks?rotate=1`, { method: 'POST' })); toast('New addresses made'); } catch (err) { showError(err); }
    } }, 'Make new addresses'));
  show(out, h('button.btn', { onclick: async () => {
    try { showUrls(await api(`/projects/${p.id}/hooks`, { method: 'POST' })); track('hooks_shown'); } catch (err) { showError(err); }
  } }, 'Show this project\'s addresses'));
  return h('div.card.soft', h('h3', 'Uptime alerts and user bug reports'),
    h('p.small', 'Let Better Stack, UptimeRobot, Crisp, Intercom or a Tally form tell StackMinder when something breaks or a user reports a bug. Each gets its own address; nothing to install.'), out);
}

function inboxCard(p, enabled) {
  const out = h('div.stack');
  const showAddress = (address) => show(out, copyBox(null, address, 'Copy address'),
    h('p.tiny.muted', 'Tip: in Gmail, Settings > Forwarding, or a filter "from:(vercel.com OR render.com) subject:failed" that forwards here.'));
  if (p.inbox_address) showAddress(p.inbox_address);
  else if (enabled) show(out, h('div', h('button.btn', { onclick: async () => {
    try { const { address } = await api(`/projects/${p.id}/inbox`, { method: 'POST' }); showAddress(address); } catch (err) { showError(err); }
  } }, 'Get this project\'s address')));
  else show(out, h('p.small.muted', 'Not switched on yet on this server.'));
  return h('div.card.soft', h('h3', 'Alert inbox'), h('p.small', 'Forward failure emails from any service here. StackMinder reads the error and checks your memory.'), out);
}

async function renderProject(id) {
  const { projects, inbox_enabled: inboxEnabled } = await api('/projects');
  const p = projects.find((x) => x.id === id);
  if (!p) return show($app, h('div.empty', 'Project not found.'));
  const [{ lessons }, { rules }, { runs }] = await Promise.all([api(`/lessons?project=${id}`), api(`/rules?project=${id}`), api('/imports')]);
  const reload = () => renderProject(id);
  const connected = new Set(me.integrations);
  const w = p.watch_settings || {};

  // Only sources that are set up get a button; the rest are listed in one line, so a
  // phone doesn't show a wall of greyed-out buttons.
  const notReady = [];
  const btnRow = (...btns) => (btns.some(Boolean) ? h('div.row', btns) : h('p.tiny.muted', 'None set up for this project yet.'));
  const importBtn = (source, label, ready, why) => !ready ? (notReady.push(label), null) :
    h('button.btn', { onclick: async (e) => {
      e.target.disabled = true; e.target.textContent = 'Importing...';
      try { await api(`/projects/${id}/import/${source}`, { method: 'POST' }); toast('Import started. Lessons appear in a minute.'); setTimeout(reload, 4000); }
      catch (err) { showError(err); e.target.disabled = false; e.target.textContent = label; }
    } }, label);

  show($app, 
    h('div.spread',
      h('div.stack', { style: 'gap:6px' }, h('a.small.back-link', { href: '#/' }, 'All projects'), h('h1', p.name), p.description ? h('p.muted', p.description) : null, p.team_name ? h('span.pill', { style: 'align-self:flex-start' }, `Shared with ${p.team_name}`) : null),
      h('div.row', h('button.btn', { onclick: () => editProject(p, reload) }, 'Settings'), h('button.btn.primary', { onclick: () => contextPack(p) }, 'Copy context pack'))),
    h('div.grid',
      h('div.card.soft', h('h3', 'Import history'), h('p.small', 'Turn past fixes into lessons automatically.'),
        btnRow(
          importBtn('github', 'From GitHub', connected.has('github') && p.github_repo, 'Connect GitHub and add the repository in Settings'),
          importBtn('lovable', 'From Lovable', connected.has('lovable') && p.lovable_project_id, 'Connect Lovable and add the Lovable project id in Settings'),
          importBtn('sentry', 'From Sentry', connected.has('sentry') && p.sentry_project, 'Connect Sentry and add the Sentry project in Settings')),
        h('p.small', { style: 'margin-top:8px' }, 'Live errors (matched to fixes you already know):'),
        btnRow(
          importBtn('supabase', 'Supabase logs', connected.has('supabase') && p.supabase_project_ref, 'Connect Supabase and add the project ref in Settings'),
          importBtn('vercel', 'Vercel builds', connected.has('vercel') && p.vercel_project, 'Connect Vercel and add the Vercel project in Settings'),
          importBtn('stripe', 'Stripe', connected.has('stripe') && p.stripe_watch, 'Connect Stripe and turn on "Watch Stripe" in Settings'),
          importBtn('github_actions', 'GitHub Actions', connected.has('github') && p.github_repo, 'Connect GitHub and add the repository in Settings'),
          importBtn('clerk', 'Clerk sign-ins', connected.has('clerk') && w.clerk, 'Connect Clerk and turn on "Watch Clerk sign-ins" in Settings'),
          importBtn('resend', 'Resend emails', connected.has('resend') && w.resend, 'Connect Resend and turn on "Watch Resend emails" in Settings'),
          importBtn('ai_models', 'AI models and keys', (connected.has('openai') || connected.has('anthropic') || (connected.has('github') && p.github_repo)) && w.ai_models, 'Connect OpenAI or Anthropic (or GitHub) and turn on "Check AI models and keys" in Settings'),
          importBtn('firebase', 'Firebase logs', connected.has('firebase') && w.firebase_project, 'Connect Firebase and add the Firebase project ID in Settings'),
          importBtn('cloudflare', 'Cloudflare', connected.has('cloudflare') && (w.cloudflare_account || w.cloudflare_zone), 'Connect Cloudflare and add your account ID or domain in Settings'),
          importBtn('netlify', 'Netlify deploys', connected.has('netlify') && w.netlify_site, 'Connect Netlify and add the site name in Settings'),
          importBtn('render', 'Render deploys', connected.has('render') && w.render_service, 'Connect Render and add the service ID in Settings'),
          importBtn('railway', 'Railway deploys', connected.has('railway') && w.railway_project, 'Connect Railway and add the project ID in Settings'),
          importBtn('posthog', 'PostHog errors', connected.has('posthog') && w.posthog_project, 'Connect PostHog and add the project ID in Settings')),
        notReady.length ? h('details.not-ready', h('summary', `${notReady.length} more source${notReady.length === 1 ? '' : 's'} you can connect`),
          h('p.small', notReady.join(', ')),
          h('div.row', h('a.btn.small', { href: '#/integrations' }, 'Connect a service'), h('button.btn.small', { onclick: () => editProject(p, reload) }, 'Project settings'))) : null,
        runs.filter((r) => r.project_name === p.name).slice(0, 3).map((r) => h('p.tiny.muted', `${r.source}: ${r.status}, ${r.lessons_created} new lesson${r.lessons_created === 1 ? '' : 's'} (${ago(r.started_at)})${r.error ? ' - ' + r.error : ''}`))),
      h('div.card.soft', h('h3', 'Push lessons into the project'), h('p.small', 'Write these lessons into replit.md or AGENTS.md through a GitHub pull request you approve. Agents read those files on every task.'),
        h('div.row',
          h('button.btn', { disabled: !(connected.has('github') && p.github_repo), onclick: () => pushMode(p, 'replit.md') }, 'replit.md'),
          h('button.btn', { disabled: !(connected.has('github') && p.github_repo), onclick: () => pushMode(p, 'AGENTS.md') }, 'AGENTS.md'),
          h('button.btn', { disabled: !(connected.has('github') && p.github_repo), onclick: () => pushMode(p, 'CLAUDE.md') }, 'CLAUDE.md'),
          h('button.btn', { disabled: !(connected.has('lovable') && p.lovable_project_id), onclick: () => pushLovable(p) }, 'Lovable knowledge'))),
      autopilotCard(p, reload),
      inboxCard(p, inboxEnabled),
      hooksCard(p)),
    h('section.stack', h('div.spread', h('h2', 'Playbook'), h('a.btn.small', { href: '#/playbook' }, 'Edit playbook')),
      rules.length ? h('ul', { style: 'margin:0;padding-left:20px' }, rules.map((r) => h('li', r.rule, r.project_id ? '' : ' (all projects)'))) : h('p.muted.small', 'No playbook rules yet. Pick a starter or build one from your best project on the Playbook page.')),
    h('section.stack', h('div.spread', h('h2', `Lessons (${lessons.length})`), h('button.btn.small', { onclick: () => editLesson(null, reload, { project_id: id }) }, 'Add')),
      lessons.length ? lessons.map((l) => lessonCard(l, { onChange: reload })) : h('div.empty', 'No lessons in this project yet.')),
  );
}

function editProject(p, onChange) {
  const f = {
    name: h('input', { type: 'text', value: p.name }),
    description: h('input', { type: 'text', value: p.description || '' }),
    github_repo: h('input', { type: 'text', value: p.github_repo || '', placeholder: 'owner/name' }),
    lovable_project_id: h('input', { type: 'text', value: p.lovable_project_id || '', placeholder: 'from the Lovable project URL' }),
    sentry_org: h('input', { type: 'text', value: p.sentry_org || '', placeholder: 'organization slug' }),
    sentry_project: h('input', { type: 'text', value: p.sentry_project || '', placeholder: 'project slug' }),
    supabase_project_ref: h('input', { type: 'text', value: p.supabase_project_ref || '', placeholder: 'e.g. abcdefghijklmnopqrst' }),
    vercel_project: h('input', { type: 'text', value: p.vercel_project || '', placeholder: 'Vercel project name' }),
    vercel_team: h('input', { type: 'text', value: p.vercel_team || '', placeholder: 'team id or slug (optional)' }),
  };
  const stripeWatch = h('input', { type: 'checkbox', checked: Boolean(p.stripe_watch) });
  const actionsWatch = h('input', { type: 'checkbox', checked: Boolean(p.actions_watch) });
  const ws = p.watch_settings || {};
  const wChecks = {
    clerk: h('input', { type: 'checkbox', checked: Boolean(ws.clerk) }),
    resend: h('input', { type: 'checkbox', checked: Boolean(ws.resend) }),
    ai_models: h('input', { type: 'checkbox', checked: Boolean(ws.ai_models) }),
  };
  const wText = {
    firebase_project: h('input', { type: 'text', value: ws.firebase_project || '', placeholder: 'e.g. my-app-1a2b3' }),
    cloudflare_account: h('input', { type: 'text', value: ws.cloudflare_account || '', placeholder: '32-character account ID' }),
    cloudflare_zone: h('input', { type: 'text', value: ws.cloudflare_zone || '', placeholder: 'myapp.com' }),
    cloudflare_pages: h('input', { type: 'text', value: ws.cloudflare_pages || '', placeholder: 'Pages project (optional)' }),
    cloudflare_worker: h('input', { type: 'text', value: ws.cloudflare_worker || '', placeholder: 'Worker name (optional)' }),
    netlify_site: h('input', { type: 'text', value: ws.netlify_site || '', placeholder: 'myapp.netlify.app' }),
    render_service: h('input', { type: 'text', value: ws.render_service || '', placeholder: 'srv-...' }),
    railway_project: h('input', { type: 'text', value: ws.railway_project || '', placeholder: 'project ID from the address' }),
    railway_service: h('input', { type: 'text', value: ws.railway_service || '', placeholder: 'service ID (optional)' }),
    posthog_project: h('input', { type: 'text', value: ws.posthog_project || '', placeholder: 'e.g. 12345' }),
  };
  const railwayKind = h('select', h('option', { value: 'account', selected: ws.railway_token_kind !== 'project' }, 'Account or workspace token'), h('option', { value: 'project', selected: ws.railway_token_kind === 'project' }, 'Project token'));
  const posthogHost = h('select', h('option', { value: 'us' }, 'US cloud'), h('option', { value: 'eu', selected: ws.posthog_host === 'eu' }, 'EU cloud'),
    ws.posthog_host && !['us', 'eu'].includes(ws.posthog_host) ? h('option', { value: ws.posthog_host, selected: true }, ws.posthog_host) : null);
  const teams = (me.teams || []);
  const share = h('select', h('option', { value: '' }, 'Only me (private)'), teams.map((t) => h('option', { value: t.id, selected: p.team_id === t.id }, `Shared with ${t.name}`)));
  if (p.team_id && !teams.some((t) => t.id === p.team_id)) share.append(h('option', { value: p.team_id, selected: true }, `Shared with ${p.team_name || 'a team'}`));
  dialog('Project settings', h('div.stack', h('label', 'Name', f.name),
    teams.length || p.team_id ? h('label', 'Who can see this project', share, h('span.tiny.muted', 'Team members can read and add lessons and rules in shared projects.')) : null, h('label', 'Description', f.description), h('label', 'GitHub repository', f.github_repo),
    h('label', 'Lovable project id', f.lovable_project_id), h('div.row', h('label', { style: 'flex:1' }, 'Sentry organization', f.sentry_org), h('label', { style: 'flex:1' }, 'Sentry project', f.sentry_project)),
    h('label', 'Supabase project ref', f.supabase_project_ref),
    h('div.row', h('label', { style: 'flex:1' }, 'Vercel project', f.vercel_project), h('label', { style: 'flex:1' }, 'Vercel team', f.vercel_team)),
    h('label.check', stripeWatch, 'Watch Stripe for this project (the Stripe account connected on Integrations)'),
    h('label.check', actionsWatch, 'Check GitHub Actions failures every night (Pro autopilot)'),
    h('label.check', wChecks.clerk, 'Watch Clerk sign-ins (the Clerk app connected on Integrations)'),
    h('label.check', wChecks.resend, 'Watch Resend emails (the Resend account connected on Integrations)'),
    h('label.check', wChecks.ai_models, 'Check AI models and keys (OpenAI / Anthropic, and model names in this project\'s GitHub code)'),
    h('label', 'Firebase project ID', wText.firebase_project),
    h('div.row', h('label', { style: 'flex:1' }, 'Cloudflare account ID', wText.cloudflare_account), h('label', { style: 'flex:1' }, 'Domain on Cloudflare', wText.cloudflare_zone)),
    h('div.row', h('label', { style: 'flex:1' }, 'Cloudflare Pages project', wText.cloudflare_pages), h('label', { style: 'flex:1' }, 'Cloudflare Worker', wText.cloudflare_worker)),
    h('label', 'Netlify site', wText.netlify_site),
    h('label', 'Render service ID', wText.render_service),
    h('div.row', h('label', { style: 'flex:1' }, 'Railway project ID', wText.railway_project), h('label', { style: 'flex:1' }, 'Railway service ID', wText.railway_service)),
    h('label', 'Railway token type', railwayKind),
    h('div.row', h('label', { style: 'flex:1' }, 'PostHog project ID', wText.posthog_project), h('label', { style: 'flex:1' }, 'PostHog region', posthogHost))), (close) => [
    h('button.btn.primary', { onclick: async () => {
      const body = { stripe_watch: stripeWatch.checked, actions_watch: actionsWatch.checked, watch_settings: {} };
      for (const [k, el] of Object.entries(wChecks)) body.watch_settings[k] = el.checked;
      for (const [k, el] of Object.entries(wText)) body.watch_settings[k] = el.value.trim() || null;
      body.watch_settings.railway_token_kind = railwayKind.value;
      body.watch_settings.posthog_host = posthogHost.value;
      for (const [k, el] of Object.entries(f)) body[k] = el.value.trim() || (k === 'name' ? p.name : null);
      if (teams.length || p.team_id) body.team_id = share.value || null;
      try { await api(`/projects/${p.id}`, { method: 'PATCH', body }); close(); toast('Saved'); onChange(); } catch (err) { showError(err); }
    } }, 'Save'),
    h('button.btn.danger', { onclick: async () => {
      if (!confirm(`Delete ${p.name} and all its rules? Lessons are kept under "All projects".`)) return;
      await api(`/projects/${p.id}`, { method: 'DELETE' }); close(); location.hash = '#/';
    } }, 'Delete project'),
  ]);
}

async function contextPack(p) {
  try {
    const { markdown } = await api(`/projects/${p.id}/context-pack`);
    await copy(markdown, 'Context pack copied');
    dialog('Context pack', h('div.stack', h('p.small', 'Paste this at the start of a chat in any AI tool (Grok, Gemini, any chat) so it knows your playbook and past fixes.'), h('div.code', { style: 'max-height:50vh;overflow:auto' }, markdown)), () => [h('button.btn.primary', { onclick: () => copy(markdown) }, 'Copy again')]);
  } catch (err) { showError(err); }
}

async function pushMode(p, file) {
  if (!confirm(`Open a pull request on ${p.github_repo} that adds this project's lessons to ${file}? Nothing changes until you merge it on GitHub.`)) return;
  try {
    const r = await api(`/projects/${p.id}/push`, { method: 'POST', body: { target_file: file } });
    if (r.unchanged) return toast(r.message);
    dialog('Pull request opened', h('p', 'Review and merge it on GitHub: ', h('a', { href: r.pr_url, target: '_blank', rel: 'noopener' }, r.pr_url)), () => []);
  } catch (err) { showError(err); }
}

async function pushLovable(p) {
  if (!confirm('Add your playbook and this project\'s top lessons to Lovable project knowledge?')) return;
  try { await api(`/projects/${p.id}/push-lovable`, { method: 'POST' }); toast('Lovable knowledge updated'); } catch (err) { showError(err); }
}

// ---------------------------------------------------------------------------
// Playbook (how you like things built, plus guardrails)
// ---------------------------------------------------------------------------

const SOURCE_LABEL = { manual: 'added by you', agent: 'saved by an AI tool', starter: 'from a starter', import: 'from your project', shared: 'copied from a public playbook' };

function sectionSelect(categories, value, withAuto) {
  return h('select',
    withAuto ? h('option', { value: '' }, 'Pick for me') : null,
    categories.map((c) => h('option', { value: c.id, selected: c.id === value }, c.label)));
}
function projectSelect(projects, value, allLabel = 'All projects') {
  return h('select', h('option', { value: '' }, allLabel), projects.map((p) => h('option', { value: p.id, selected: p.id === value }, p.name)));
}

function editRule(r, categories, projects) {
  const text = h('textarea', { rows: 3 }, r.rule);
  const section = sectionSelect(categories, r.category);
  const proj = projectSelect(projects, r.project_id);
  const reason = h('input', { type: 'text', value: r.reason || '', placeholder: 'Why (optional)' });
  dialog('Edit rule', h('div.stack', h('label', 'Rule', text), h('div.row', h('label', { style: 'flex:1 1 180px' }, 'Section', section), h('label', { style: 'flex:1 1 180px' }, 'Applies to', proj)), h('label', 'Why', reason)), (close) => [
    h('button.btn.primary', { onclick: async () => {
      try {
        await api(`/rules/${r.id}`, { method: 'PATCH', body: { rule: text.value, category: section.value, project_id: proj.value || null, reason: reason.value || null } });
        close(); toast('Rule updated'); renderPlaybook();
      } catch (err) { showError(err); }
    } }, 'Save'),
  ]);
}

function draftReview(drafts, categories) {
  const label = Object.fromEntries(categories.map((c) => [c.id, c.label]));
  const boxes = drafts.map((d) => ({ d, box: h('input', { type: 'checkbox', checked: true }) }));
  const submit = async (keepAll) => {
    const keep = boxes.filter((b) => keepAll !== false && b.box.checked).map((b) => b.d.id);
    const discard = boxes.filter((b) => !keep.includes(b.d.id)).map((b) => b.d.id);
    try {
      const r = await api('/playbook/review', { method: 'POST', body: { keep, discard } });
      toast(r.kept ? `${r.kept} rule${r.kept === 1 ? '' : 's'} added to your playbook` : 'Suggestions cleared');
      renderPlaybook();
    } catch (err) { showError(err); }
  };
  return h('section.card.brand.stack',
    h('h2', `Review ${drafts.length} suggested rule${drafts.length === 1 ? '' : 's'}`),
    h('p.small', 'StackMinder read your project and found these habits. Untick anything you don\'t want. Your AI tools only see the ones you keep, and you can edit any rule later.'),
    h('div.stack', { style: 'gap:4px' }, boxes.map(({ d, box }) => h('label.check', { style: 'align-items:flex-start' }, box,
      h('span', h('span', d.rule), h('span.tiny.muted', { style: 'display:block' }, [label[d.category], d.project_id ? 'this project only' : 'all projects', d.reason].filter(Boolean).join(' · ')))))),
    h('div.row', h('button.btn.primary', { onclick: () => submit() }, 'Keep the ticked rules'), h('button.btn', { onclick: () => submit(false) }, 'Discard all')));
}

function draftFromProject(projects) {
  const source = h('select', h('option', { value: 'github' }, 'A GitHub repository'), h('option', { value: 'lovable' }, 'A Lovable project'));
  const withRepo = projects.filter((p) => p.github_repo);
  const repo = h('input', { type: 'text', placeholder: 'yourname/your-best-app', value: withRepo[0]?.github_repo || '' });
  const lovableProjects = projects.filter((p) => p.lovable_project_id);
  const lovableSel = h('select', lovableProjects.length ? lovableProjects.map((p) => h('option', { value: p.id }, p.name)) : h('option', { value: '' }, 'No project has a Lovable id yet'));
  const scope = projectSelect(projects, '', 'All my projects');
  const repoRow = h('label', 'Repository', repo);
  const lovRow = h('label', 'Lovable project', lovableSel);
  const sync = () => { repoRow.hidden = source.value !== 'github'; lovRow.hidden = source.value !== 'lovable'; };
  source.addEventListener('change', sync); sync();
  const go = h('button.btn.primary', { onclick: async () => {
    go.disabled = true; go.textContent = 'Reading your project...';
    try {
      const body = source.value === 'github'
        ? { source: 'github', repo: repo.value, project_id: scope.value || undefined, scope: scope.value ? 'project' : 'all' }
        : { source: 'lovable', project_id: lovableSel.value || scope.value || undefined, scope: scope.value ? 'project' : 'all' };
      const r = await api('/playbook/draft', { method: 'POST', body });
      toast(r.drafts.length ? `Found ${r.drafts.length} habits to review` : 'Nothing new found in that project');
      renderPlaybook();
    } catch (err) { showError(err); go.disabled = false; go.textContent = 'Draft my playbook'; }
  } }, 'Draft my playbook');
  return h('div.card.stack',
    h('h3', 'Build it from your best project'),
    h('p.small.muted', 'Point StackMinder at the project you like most. It reads the setup (not your data) and suggests rules for you to approve. About a minute.'),
    h('label', 'Read from', source), repoRow, lovRow,
    h('label', 'Use the rules for', scope),
    h('div', go),
    h('p.tiny.muted', 'GitHub needs to be connected on the Integrations page first.'));
}

function starterCard(s, projects, fits = false) {
  const applied = s.applied_to.length > 0;
  const scope = projectSelect(projects, '', 'All my projects');
  return h('div.card.stack',
    h('div.spread', h('h3', s.name), applied ? h('span.pill.ok', 'Added') : fits ? h('span.pill', 'Fits your stack') : null),
    h('p.small.muted', s.summary),
    h('div.tags', s.fits.map((f) => h('span.pill.gray', f))),
    h('details', h('summary', { style: 'cursor:pointer;min-height:var(--tap);display:flex;align-items:center;font-weight:600' }, `See the ${s.rules.length} rules`),
      h('ul.small', { style: 'margin:0;padding-left:20px' }, s.rules.map((r) => h('li', r.rule)))),
    applied
      ? h('div', h('button.btn.small.danger', { onclick: async () => {
          if (!confirm(`Remove the ${s.name} rules from your playbook? Rules you added yourself stay.`)) return;
          for (const pid of s.applied_to) await api(`/playbook/starters/${s.id}${pid ? `?project_id=${pid}` : ''}`, { method: 'DELETE' });
          renderPlaybook();
        } }, 'Remove'))
      : h('div.row', projects.length ? h('div', { style: 'flex:1 1 160px' }, scope) : null, h('button.btn.primary', { onclick: async () => {
          try {
            const r = await api(`/playbook/starters/${s.id}`, { method: 'POST', body: { project_id: scope.value || null } });
            toast(`${r.added} rule${r.added === 1 ? '' : 's'} added to your playbook`); renderPlaybook();
          } catch (err) { showError(err); }
        } }, 'Use this')));
}

async function renderPlaybook() {
  const [pb, { projects }, pub] = await Promise.all([api('/playbook'), api('/projects'), api('/public-playbooks').catch(() => null)]);
  const names = Object.fromEntries(projects.map((p) => [p.id, p.name]));
  const rule = h('input', { type: 'text', placeholder: 'e.g. Use Tailwind for all styling' });
  const reason = h('input', { type: 'text', placeholder: 'Why (optional)' });
  const section = sectionSelect(pb.categories, '', true);
  const proj = projectSelect(projects, '');
  const empty = !pb.rules.length;

  const ruleRow = (r) => h('div.lesson',
    h('div.spread', h('b', r.rule), h('div.row', { style: 'gap:6px' },
      h('button.btn.small', { onclick: () => editRule(r, pb.categories, projects) }, 'Edit'),
      h('button.btn.small.danger', { onclick: async () => { await api(`/rules/${r.id}`, { method: 'DELETE' }); renderPlaybook(); } }, 'Delete'))),
    h('p.tiny.muted', [
      r.project_id ? names[r.project_id] || 'One project' : 'All projects',
      r.reason && (r.source === 'import' ? r.reason : `why: ${r.reason}`),
      r.source === 'agent' && r.tool ? `saved by ${r.tool}` : SOURCE_LABEL[r.source],
      r.applied_count ? `followed ${r.applied_count} time${r.applied_count === 1 ? '' : 's'}, last ${ago(r.last_applied_at)}` : null,
    ].filter(Boolean).join(' · ')));

  show($app,
    h('div.stack', h('h1', 'Your playbook'),
      h('p.lead', 'How you like things built: your stack, folder layout, naming, look and feel, and how payments and sign-in are set up. Every connected AI tool checks it before building, so all your projects stay consistent.')),
    pb.drafts.length ? draftReview(pb.drafts, pb.categories) : null,
    empty && !pb.drafts.length ? h('div.card.soft', h('b', 'Start in one tap.'), h('p.small', 'Pick a starter below or build your playbook from your best project. Or skip it: when you correct an AI tool, it will offer to save the correction here, so the playbook grows on its own.')) : null,
    h('section.stack', h('h2', 'Quick start'),
      h('div.grid', draftFromProject(projects), ...[...pb.starters]
        .sort((a, b) => (pb.recommended?.includes(b.id) ? 1 : 0) - (pb.recommended?.includes(a.id) ? 1 : 0))
        .map((s) => starterCard(s, projects, pb.recommended?.includes(s.id) && s.id !== 'essentials')))),
    h('section.stack', h('h2', `Your rules${pb.rules.length ? ` (${pb.rules.length})` : ''}`),
      h('div.card.soft', h('label', 'New rule', rule),
        h('div.row', h('label', { style: 'flex:1 1 180px' }, 'Section', section), h('label', { style: 'flex:1 1 180px' }, 'Applies to', proj), h('label', { style: 'flex:2 1 220px' }, 'Why', reason)),
        h('div', h('button.btn.primary', { onclick: async () => {
          try { await api('/rules', { method: 'POST', body: { rule: rule.value, reason: reason.value || undefined, project_id: proj.value || null, category: section.value || undefined } }); toast('Rule added'); renderPlaybook(); } catch (err) { showError(err); }
        } }, 'Add rule'))),
      empty
        ? h('div.empty', 'No rules yet.')
        : pb.categories.map((c) => {
            const rs = pb.rules.filter((r) => r.category === c.id);
            return rs.length ? h('div.stack', { style: 'gap:10px' }, h('h3', c.label), rs.map(ruleRow)) : null;
          })),
    pub ? publishSection(pub, projects, pb.rules.length) : null,
  );
}

// Publish the playbook as a public page anyone can read and copy.
function publishSection(pub, projects, ruleCount) {
  const mine = pub.playbooks.map((p) => h('div.lesson',
    h('div.spread', h('a', { href: p.url, target: '_blank', rel: 'noopener' }, h('b', p.title)),
      h('div.row', { style: 'gap:6px' },
        h('button.btn.small', { onclick: () => copy(p.url, 'Link copied') }, 'Copy link'),
        h('button.btn.small', { onclick: async () => { try { await api(`/public-playbooks/${p.slug}`, { method: 'PATCH', body: { refresh: true } }); toast('Public page updated with your current rules'); renderPlaybook(); } catch (err) { showError(err); } } }, 'Update'),
        h('button.btn.small.danger', { onclick: async () => { try { await api(`/public-playbooks/${p.slug}`, { method: 'DELETE' }); toast('Unpublished'); renderPlaybook(); } catch (err) { showError(err); } } }, 'Unpublish'))),
    h('p.tiny.muted', `${p.rule_count} rules · ${p.views} views · copied ${p.copies} time${p.copies === 1 ? '' : 's'} · updated ${ago(p.updated_at)}`)));
  const open = () => {
    const title = h('input', { type: 'text', placeholder: 'e.g. My Lovable + Supabase + Stripe setup', maxlength: 80 });
    const summary = h('textarea', { rows: 2, maxlength: 300, placeholder: 'One or two lines: what kind of apps this is for' });
    const author = h('input', { type: 'text', placeholder: 'First name (optional)', maxlength: 40, value: (me.profile?.display_name || '').split(' ')[0] });
    const scope = projectSelect(projects, '', 'All-projects rules only');
    dialog('Publish your playbook',
      h('div.stack',
        h('p.small', 'Anyone with the link can read it, and StackMinder users can copy it with one tap. We publish a copy of your rules as they are now (update it any time). Secrets, links to your apps and your project names are removed.'),
        h('label', 'Title', title), h('label', 'Short description', summary), h('label', 'Shown as', author), h('label', 'Which rules', scope)),
      (close) => [h('button.btn.primary', { onclick: async () => {
        try {
          const r = await api('/public-playbooks', { method: 'POST', body: { title: title.value, summary: summary.value || null, author_name: author.value || null, project_id: scope.value || null } });
          track('playbook_published');
          close(); await copy(r.playbook.url, 'Published. Link copied'); renderPlaybook();
        } catch (err) { showError(err); }
      } }, 'Publish')]);
  };
  return h('section.stack', h('h2', 'Share your playbook'),
    h('div.card.soft.stack',
      h('p.small', 'Publish your playbook as a public page. Others can copy it into StackMinder in one tap, or paste it into AGENTS.md. ', h('a', { href: '/p', target: '_blank', rel: 'noopener' }, 'See published playbooks')),
      mine.length ? mine : null,
      pub.playbooks.length < pub.max ? h('div', h('button.btn.primary', { disabled: ruleCount < 3, onclick: open }, 'Publish my playbook'), ruleCount < 3 ? h('p.tiny.muted', 'Add at least 3 rules first.') : null) : h('p.tiny.muted', `You have published the most playbooks allowed (${pub.max}).`)));
}

// ---------------------------------------------------------------------------
// Setup (keys + copy-ready instructions)
// ---------------------------------------------------------------------------

/** Replit's install link: base64 JSON with the server address and header (docs.replit.com, MCP). */
function replitInstallUrl(mcpUrl, key) {
  const payload = { displayName: 'StackMinder', baseUrl: mcpUrl, headers: [{ key: 'Authorization', value: `Bearer ${key}` }] };
  return 'https://replit.com/integrations?mcp=' + encodeURIComponent(btoa(JSON.stringify(payload)));
}

/** Shows "waiting" until the tool's first call arrives, then "connected". */
function connectionStatus(keyId, toolName) {
  const el = h('p.small.status', `Waiting for the first call from ${toolName}...`);
  let tries = 0;
  const poll = async () => {
    if (!el.isConnected && tries > 0) return; // left the page
    tries++;
    try {
      const { keys } = await api('/keys');
      const k = keys.find((x) => x.id === keyId);
      if (k?.last_used_at) {
        el.replaceChildren(h('b', '✓ Connected. '), `${toolName} reached StackMinder. Now do step 3.`);
        el.classList.add('ok');
        return;
      }
    } catch { /* keep waiting */ }
    if (tries < 90) setTimeout(poll, 4000);
    else el.textContent = `No call from ${toolName} yet. Check step 2, then reload this page.`;
  };
  setTimeout(poll, 4000);
  return el;
}

// ---------------------------------------------------------------------------
// Chrome extension (Lovable, Bolt and Replit previews)
// ---------------------------------------------------------------------------

/** Talk to the extension's connect.js on this page. Resolves null if it is not installed. */
function askExtension(action, extra = {}) {
  return new Promise((resolve) => {
    if (!document.documentElement.dataset.stackminderExtension) return resolve(null);
    const id = Math.random().toString(36).slice(2);
    const onMsg = (e) => {
      if (e.source !== window || e.data?.type !== 'stackminder:extension-reply' || e.data.id !== id) return;
      window.removeEventListener('message', onMsg);
      resolve(e.data);
    };
    window.addEventListener('message', onMsg);
    window.postMessage({ type: 'stackminder:extension', action, id, ...extra }, location.origin);
    setTimeout(() => { window.removeEventListener('message', onMsg); resolve(null); }, 4000);
  });
}

async function renderExtension() {
  const st = await api('/extension');
  const installed = document.documentElement.dataset.stackminderExtension;
  const hello = installed ? await askExtension('hello') : null;
  const status = h('div');
  const connect = async (btn) => {
    btn.disabled = true;
    try {
      const { key } = await api('/extension/connect', { method: 'POST' });
      const r = await askExtension('connect', { key });
      if (!r?.ok) throw new Error(r?.error || 'The extension did not answer. Reload this page and try again.');
      toast('This browser is connected');
      renderExtension();
    } catch (err) {
      showError(err);
      btn.disabled = false;
    }
  };
  const isPhone = /iPad|iPhone|Android/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  show($app,
    h('h1', 'Chrome extension'),
    h('p.lead', 'Catches errors in your Lovable, Bolt and Replit previews. If you fixed the same error before, it shows the fix right in the editor. When the AI fixes something new, it saves the fix for you.'),
    h('section.card.brand.stack',
      h('h3', 'How it works'),
      h('ol.steps',
        h('li', 'You build in Lovable, Bolt or Replit as usual. The extension watches the preview for errors.'),
        h('li', 'Seen it before? A card shows the fix, with one tap to put it in the AI chat.'),
        h('li', 'New error? Ask the AI to fix it. When the error stays gone, StackMinder saves what fixed it. If it is not sure, it asks you first.')),
      h('p.tiny.muted', 'Only the error, your last request to the AI and its reply are sent, and secrets are removed before anything is saved. Your code is never read.')),
    isPhone ? h('div.card.soft', h('b', 'Needs Chrome on a computer'), h('p.small', 'Chrome extensions do not run on iPad or phones. Open this page in Chrome on a Mac or PC to set it up. Everything it saves shows up here on your iPad.')) : null,
    h('section.card.stack',
      h('h3', '1. Install the extension'),
      installed
        ? h('p.small', h('span.pill.ok', 'Installed'), ` Version ${installed}.`)
        : st.store_url
          ? h('div', h('a.btn.primary', { href: st.store_url, target: '_blank', rel: 'noopener' }, 'Add to Chrome'), h('p.tiny.muted', 'Then come back and reload this page.'))
          : h('div.stack', h('p.small', 'Coming soon to the Chrome Web Store. Until then, install it by hand:'),
            h('ol.steps', h('li', 'Download the extension folder (extension/ in the StackMinder code) and unzip it.'), h('li', 'Open chrome://extensions and turn on Developer mode.'), h('li', 'Tap "Load unpacked" and pick the folder. Then reload this page.')))),
    h('section.card.stack',
      h('h3', '2. Connect this browser'),
      st.connected && hello?.connected
        ? h('div.stack', h('p.small', h('span.pill.ok', 'Connected'), st.last_used_at ? ` Last used ${ago(st.last_used_at)}.` : ' Waiting for its first error check.'),
          h('div.row', h('button.btn.small', { onclick: async (e) => { if (!confirm('Disconnect the extension?')) return; await api('/extension', { method: 'DELETE' }); renderExtension(); } }, 'Disconnect')))
        : h('div.stack', h('p.small', installed ? 'One tap. The extension gets its own access, which does not use up one of your connected tools.' : 'Install the extension first, then reload this page.'),
          h('div', h('button.btn.primary', { disabled: !installed, onclick: (e) => connect(e.currentTarget) }, 'Connect this browser')))),
    h('section.card.stack',
      h('h3', 'What it saved'),
      h('p.small', st.fixes_saved ? `${st.fixes_saved} fix${st.fixes_saved === 1 ? '' : 'es'} saved from previews. ` : 'Nothing yet. ', h('a', { href: '#/memories' }, 'See your lessons'), '.')),
    status,
  );
}

async function renderSetup() {
  const [setup, { keys }] = await Promise.all([api('/setup'), api('/keys')]);
  const wanted = new URLSearchParams(location.hash.split('?')[1] || '').get('tool') || localStorage.getItem('sm-tool');
  let current = setup.tools.some((t) => t.id === wanted) ? wanted : 'replit';
  const panel = h('div.stack');
  const tabs = h('div.tabs');
  const newKeys = renderSetup.newKeys || (renderSetup.newKeys = {});

  const useKey = renderSetup.useKey || (renderSetup.useKey = {});

  const draw = () => {
    tabs.replaceChildren(...setup.tools.map((t) => h('button', { class: t.id === current ? 'on' : '', onclick: () => { current = t.id; localStorage.setItem('sm-tool', t.id); track('setup_tab', { tool: t.id }); draw(); } }, t.name)));
    const t = setup.tools.find((x) => x.id === current);
    const fresh = newKeys[t.id];
    const keyText = fresh ? (t.usesUrlKey ? fresh.mcp_url_with_key : fresh.key) : null;
    const instruction = h('div.card', h('h3', `${t.oauth && !useKey[t.id] ? '2' : '3'}. Paste the standing instruction`), h('p.small', t.instructionWhere), copyBox(null, setup.instructions.standard, 'Copy instruction'));
    const test = h('p.small.muted', 'Test it: ask the agent "Check StackMinder for this project". The check-rate panel on the Overview page shows when it works.');

    // One-tap sign-in: no key to create or copy. The tool opens a StackMinder
    // page and the person taps Allow.
    if (t.oauth && !useKey[t.id]) {
      show(panel,
        h('div.card.brand.stack', h('div.spread', h('h3', `1. Connect ${t.name}`), h('span.pill.ok', 'One tap, no key')),
          h('ol.steps', t.oauth.map((s) => h('li', s))),
          copyBox('StackMinder address', setup.mcp_url, 'Copy address'),
          h('p.tiny.muted', 'Signing in this way gives the tool its own access, which you can remove below at any time.')),
        instruction, test,
        h('p.small', h('a', { href: '#', onclick: (e) => { e.preventDefault(); useKey[t.id] = true; draw(); } }, `Sign-in not working in ${t.name}? Use a key instead`)));
      return;
    }
    show(panel, 
      h('div.card', h('h3', `1. Create a key for ${t.name}`),
        fresh
          ? h('div.stack', h('p.small', h('b', 'Copy this now. '), 'For your safety it will not be shown again.'), copyBox(t.usesUrlKey ? 'Connector address (contains your key)' : 'Your key', keyText),
              t.id === 'replit' ? h('div.stack', { style: 'gap:6px' }, h('a.btn.primary', { href: replitInstallUrl(setup.mcp_url, fresh.key), target: '_blank', rel: 'noopener' }, 'Add to Replit in one tap'),
                h('p.tiny.muted', 'Opens Replit with StackMinder and your key filled in. Or follow step 2 by hand.')) : null,
              connectionStatus(fresh.id, t.name))
          : h('div', h('button.btn.primary', { onclick: async () => {
              try { newKeys[t.id] = await api('/keys', { method: 'POST', body: { label: t.name.replace(/ \(.*\)/, '') } }); draw(); } catch (err) { showError(err); }
            } }, `Create ${t.name} key`))),
      h('div.card', h('h3', `2. Connect StackMinder in ${t.name}`), h('ol.steps', t.connect.map((s) => h('li', keyText ? s.replace(/YOUR_KEY|\S+\/YOUR_KEY/, (m) => (m.includes('/') ? fresh.mcp_url_with_key : fresh.key)) : s)))),
      instruction, test,
      t.oauth ? h('p.small', h('a', { href: '#', onclick: (e) => { e.preventDefault(); useKey[t.id] = false; draw(); } }, 'Back to one-tap sign-in')) : null,
    );
  };
  draw();

  show($app, 
    h('h1', 'Setup'),
    h('p.lead', 'Connect each AI tool once. Most tools need just the address below and one tap on Allow.'),
    h('div.card.soft', h('b', 'Your StackMinder address'), h('div.code', setup.mcp_url)),
    tabs, panel,
    h('a.card.soft.spread', { href: '#/extension', style: 'text-decoration:none;color:inherit' },
      h('div', h('b', 'Building in Lovable, Bolt or Replit?'), h('p.small', 'Add the Chrome extension too: it catches errors in the preview, shows fixes you made before and saves new ones on its own.')),
      h('span.btn.small', 'Get it')),
    h('section.stack', h('h2', 'Connected keys'),
      keys.length
        ? keys.map((k) => h('div.lesson', h('div.spread', h('div', h('b', k.label), h('p.tiny.muted', `${k.one_tap ? 'signed in with one tap' : `${k.key_prefix}...`} · connected ${fmtDate(k.created_at)} · last used ${ago(k.last_used_at)}`)),
            h('button.btn.small.danger', { onclick: async () => { if (!confirm(`Disconnect ${k.label}? The tool stops reaching StackMinder.`)) return; await api(`/keys/${k.id}`, { method: 'DELETE' }); renderSetup(); } }, 'Remove'))))
        : h('div.empty', 'No keys yet.')),
  );
}

// ---------------------------------------------------------------------------
// Integrations
// ---------------------------------------------------------------------------

const INTEGRATIONS = [
  { id: 'github', name: 'GitHub', what: 'Imports fix commits, replit.md and .agents/memory, and opens pull requests in push mode.',
    how: ['On GitHub, open Settings, Developer settings, Personal access tokens, Fine-grained tokens, Generate new token.', 'Repository access: choose your app repositories.', 'Permissions: Contents (Read and write), Pull requests (Read and write), Actions (Read, for failed test and build runs), Metadata (Read).', 'Generate, copy the token, and paste it below.'] },
  { id: 'lovable', name: 'Lovable', oauth: true, what: 'Imports chat history and edits, and can add lessons to project knowledge.',
    how: ['Click "Connect Lovable" and sign in to Lovable. Approve StackMinder.', 'You come back here automatically.', 'Then add the Lovable project id (from the project address in Lovable) in each project\'s Settings.'] },
  { id: 'sentry', name: 'Sentry', what: 'Imports production errors and links them to fixes you already know.',
    how: ['In Sentry, open Settings, Developer Settings (or User Auth Tokens), Create New Token.', 'Scopes: project:read, event:read, org:read.', 'Paste the token below, then add the organization and project slugs in each project\'s Settings.'] },
  { id: 'supabase', name: 'Supabase', what: 'Reads database, Edge Function and sign-in errors from your logs (last 24 hours each time) and security advisor warnings, and matches them to fixes you already know.',
    how: ['In Supabase, click your avatar, then Account preferences, then Access Tokens, and Generate new token.', 'Name it StackMinder. If you can choose permissions, read access to logs and advisors is enough.', 'Paste the token (starts with sbp_) below, then add the project ref (the letters after /project/ in your Supabase address) in each project\'s Settings.'] },
  { id: 'vercel', name: 'Vercel', what: 'Reads failed deployments and the error lines from their build logs.',
    how: ['In Vercel, open Account Settings, then Tokens, and create a token named StackMinder (scope: your team, if you use one).', 'Paste it below, then add the Vercel project name (and team id if it is a team project) in each project\'s Settings.'] },
  { id: 'stripe', name: 'Stripe (your own app\'s account)', what: 'Spots webhooks Stripe could not deliver, endpoints Stripe switched off, and payments that failed because of the code (not customers\' cards). Customer details are never stored.',
    how: ['In the Stripe dashboard, open Developers, then API keys, then "Create restricted key".', 'Name it StackMinder. Set Events: Read and Webhook Endpoints: Read. Leave everything else at None.', 'Paste the key (starts with rk_) below, then turn on "Watch Stripe" in the project that uses this Stripe account.'] },
  { id: 'clerk', name: 'Clerk (sign-in)', what: 'Spots sign-ins and sign-ups that fail because of your app\'s setup (wrong domain, social sign-in, bot protection blocking real people). Wrong passwords and typos are ignored.',
    how: ['In Clerk, open your application, then Configure, then API keys.', 'Copy the Secret key (starts with sk_live_ for your live app, or sk_test_).', 'Paste it below, then turn on "Watch Clerk sign-ins" in the project\'s Settings.'] },
  { id: 'resend', name: 'Resend (email)', what: 'Spots emails that bounce or fail (like password resets that never arrive) and send requests Resend rejected (unverified domain, limits).',
    how: ['In Resend, open API Keys, then Create API key.', 'Name it StackMinder and choose "Full access" (needed to read email status; StackMinder never sends email with it).', 'Paste it below (starts with re_), then turn on "Watch Resend emails" in the project\'s Settings.'] },
  { id: 'openai', name: 'OpenAI', what: 'Checks the key still works and has credit, and which models it can use. With the project\'s GitHub repo, also finds retired or soon-retired model names in your code. Uses no tokens.',
    how: ['At platform.openai.com, open API keys, then Create new secret key.', 'Name it StackMinder. "Read only" permissions are enough.', 'Paste it below (starts with sk-), then turn on "Check AI models and keys" in the project\'s Settings.'] },
  { id: 'anthropic', name: 'Anthropic (Claude API)', what: 'Same check for Claude: key works, account has credit, and no retired Claude models in your code. Uses no tokens.',
    how: ['At platform.claude.com, open Settings, then API keys, then Create key.', 'Name it StackMinder.', 'Paste it below (starts with sk-ant-), then turn on "Check AI models and keys" in the project\'s Settings.'] },
  { id: 'firebase', name: 'Firebase', multiline: true, what: 'Reads errors from Cloud Functions, Firestore, Auth and Hosting logs (last 24 hours each time) and matches them to fixes you already know.',
    how: ['In the Firebase console, open Project settings, then Service accounts, then "Generate new private key". A file downloads.', 'In Google Cloud IAM (console.cloud.google.com/iam-admin), give that service account the "Logs Viewer" role.', 'Open the file, copy everything, and paste it below. The project ID fills in by itself.'] },
  { id: 'cloudflare', name: 'Cloudflare', what: 'Spots Worker errors, failed Pages builds, and domain problems: nameservers not switched, SSL set to Flexible (the usual cause of "too many redirects"), certificates not active.',
    how: ['In Cloudflare, open My Profile, then API Tokens, then Create Token, then "Create Custom Token".', 'Permissions (all Read): Account > Workers Observability, Account > Cloudflare Pages, Zone > Zone, Zone > SSL and Certificates, Zone > Zone Settings.', 'Paste the token below, then add your account ID and domain in the project\'s Settings.'] },
  { id: 'netlify', name: 'Netlify', what: 'Spots failed Netlify deploys and builds, with the error message, and matches them to fixes you already know.',
    how: ['In Netlify, open User settings, then Applications, then "New access token".', 'Name it StackMinder and pick an expiry.', 'Paste the token below, then add the site name (myapp.netlify.app) in the project\'s Settings.'] },
  { id: 'render', name: 'Render', what: 'Spots failed Render builds and deploys (build failed, update failed, pre-deploy failed).',
    how: ['In Render, open Account settings, then API keys, then "Create API key".', 'Paste the key below (starts with rnd_).', 'Add the service ID (starts with srv-, it is in the service\'s address) in the project\'s Settings.'] },
  { id: 'railway', name: 'Railway', what: 'Spots Railway deployments that failed or crashed, with the last error lines from the log.',
    how: ['In Railway, open Account settings, then Tokens, and create a token. A project token (project Settings, then Tokens) also works.', 'Paste the token below.', 'Add the project ID (from the project\'s address) in the project\'s Settings, and say which kind of token it is.'] },
  { id: 'posthog', name: 'PostHog', what: 'Reads the exceptions your users hit in the browser (PostHog error tracking) in the last day, with how many people hit each, and matches them to known fixes.',
    how: ['In PostHog, open Settings, then Personal API keys, then "Create personal API key".', 'Give it the "Query Read" scope only, limited to this project.', 'Paste the key below (starts with phx_), then add the project ID and region in the project\'s Settings.'] },
];

function chatCard(provider, chat, projects) {
  const name = provider === 'slack' ? 'Slack' : 'Discord';
  const c = chat.connections.find((x) => x.provider === provider);
  const oneTap = chat.one_tap[provider];
  const hookInput = h('input', { type: 'url', placeholder: provider === 'slack' ? 'https://hooks.slack.com/services/...' : 'https://discord.com/api/webhooks/...', autocomplete: 'off' });
  const projectSel = h('select', h('option', { value: '' }, 'No project (all projects)'), projects.map((p) => h('option', { value: p.id, selected: c?.project_id === p.id }, p.name)));
  const saves = provider === 'slack'
    ? 'When someone replies "fixed it" (or "that worked", ✅) in a thread that started with an error, StackMinder saves the fix and says so in the thread. Invite @StackMinder to the channels it should listen to.'
    : 'Right-click (or long-press) a message that says what fixed it, then Apps > "Save fix to StackMinder". Use it on a reply to the error message.';
  const connectOneTap = async () => {
    try { const r = await api(`/chat/${provider}/connect`, { method: 'POST', body: { project_id: projectSel.value || null } }); location.href = r.url; } catch (err) { showError(err); }
  };
  return h('div.card.stack',
    h('div.spread', h('h3', name), c ? h('span.pill.ok', `Connected${c.channel_name ? ` · ${c.channel_name}` : ''}`) : h('span.pill.gray', 'Not connected')),
    h('p.small', `Posts live errors that have a known fix, fixes that keep failing and errors that keep coming back to a ${name} channel.`),
    h('p.small', h('b', 'Saving fixes: '), saves),
    c
      ? h('div.stack',
          c.workspace_name ? h('p.tiny.muted', `${name}: ${c.workspace_name} · connected ${fmtDate(c.connected_at)}`) : null,
          !c.can_save_fixes ? h('p.tiny.muted', `Alerts only (connected with a webhook address). ${oneTap ? `Use "Add to ${name}" to also save fixes from chat.` : ''}`) : null,
          h('label', 'Fixes saved from chat go to', projectSel),
          h('label.check', h('input', { type: 'checkbox', checked: c.send_alerts, onchange: async (e) => { await api(`/chat/${provider}`, { method: 'PATCH', body: { send_alerts: e.target.checked } }); toast('Saved'); } }), 'Post alerts'),
          c.can_save_fixes ? h('label.check', h('input', { type: 'checkbox', checked: c.save_fixes, onchange: async (e) => { await api(`/chat/${provider}`, { method: 'PATCH', body: { save_fixes: e.target.checked } }); toast('Saved'); } }), 'Save fixes from chat') : null,
          h('div.row',
            h('button.btn', { onclick: async () => { try { await api(`/chat/${provider}`, { method: 'PATCH', body: { project_id: projectSel.value || null } }); toast('Saved'); } catch (err) { showError(err); } } }, 'Save project'),
            h('button.btn', { onclick: async () => { try { await api(`/chat/${provider}/test`, { method: 'POST' }); toast(`Test message sent to ${name}`); } catch (err) { showError(err); } } }, 'Send a test'),
            h('button.btn.danger', { onclick: async () => { await api(`/chat/${provider}`, { method: 'DELETE' }); route(); } }, 'Disconnect')))
      : h('div.stack',
          h('label', 'Fixes saved from chat go to', projectSel),
          oneTap ? h('div.row', h('button.btn.primary', { onclick: connectOneTap }, `Add to ${name}`), h('span.tiny.muted', 'Pick a channel on the next screen. That is it.')) : null,
          h('details', { open: !oneTap }, h('summary', { style: 'cursor:pointer;min-height:var(--tap);display:flex;align-items:center' }, oneTap ? 'Or paste a webhook address (alerts only)' : 'Connect with a webhook address (alerts only)'),
            h('ol.steps', (provider === 'slack'
              ? ['In Slack, open the channel, click its name, then Integrations, then "Add an App", and add "Incoming Webhooks" (or use your own Slack app).', 'Choose the channel and copy the Webhook URL.', 'Paste it here.']
              : ['In Discord, open the channel settings (gear icon), then Integrations, then Webhooks, then New Webhook.', 'Click "Copy Webhook URL".', 'Paste it here.']).map((x) => h('li.small', x))),
            h('div.row', h('div', { style: 'flex:1 1 240px' }, hookInput), h('button.btn.primary', { onclick: async () => {
              try { await api(`/chat/${provider}`, { method: 'PUT', body: { webhook_url: hookInput.value, project_id: projectSel.value || null } }); toast(`${name} connected`); route(); } catch (err) { showError(err); }
            } }, 'Connect')))));
}

async function renderIntegrations() {
  const connected = new Set(me.integrations);
  for (const [k, label] of [['lovable', 'Lovable'], ['slack', 'Slack'], ['discord', 'Discord']]) {
    if (location.hash.includes(`${k}=connected`)) toast(`${label} connected`);
    if (location.hash.includes(`${k}=failed`)) toast(`${label} sign-in did not finish. Please try again.`);
  }
  const [chat, { projects }] = await Promise.all([api('/chat'), api('/projects')]);
  show($app, 
    h('h1', 'Integrations'),
    h('p.lead', 'Let StackMinder read your history and live errors, so memory fills itself and repeat bugs get caught.'),
    h('h2', 'Team chat'),
    h('div.grid', chatCard('slack', chat, projects), chatCard('discord', chat, projects)),
    h('h2', 'Services'),
    h('div.card.soft.stack', h('h3', 'Alert inbox (no setup)'),
      h('p.small', 'Every project has its own email address. Forward any failure email to it (from Netlify, Render, Railway, Firebase, an uptime monitor, anything), or set up an automatic forwarding rule in your email. StackMinder reads the error and tells you if you have fixed it before.'),
      h('p.small', 'Open a project to get its address.')),
    ...INTEGRATIONS.map((i) => {
      const input = i.multiline
        ? h('textarea', { rows: 4, placeholder: 'Paste the whole file here', autocomplete: 'off', spellcheck: false })
        : h('input', { type: 'password', placeholder: 'Paste token', autocomplete: 'off' });
      return h('div.card',
        h('div.spread', h('h3', i.name), connected.has(i.id) ? h('span.pill.ok', 'Connected') : h('span.pill.gray', 'Not connected')),
        h('p.small', i.what),
        h('details', h('summary', { style: 'cursor:pointer;min-height:var(--tap);display:flex;align-items:center' }, 'How to get a token'), h('ol.steps', i.how.map((s) => h('li.small', s)))),
        i.oauth ? h('div.row', h('button.btn.primary', { onclick: async () => {
            try { const r = await api('/integrations/lovable/oauth/start', { method: 'POST' }); if (r.url) location.href = r.url; else { toast('Lovable connected'); route(); } } catch (err) { showError(err); }
          } }, connected.has(i.id) ? 'Reconnect Lovable' : 'Connect Lovable'),
          connected.has(i.id) ? h('button.btn.danger', { onclick: async () => { await api(`/integrations/${i.id}`, { method: 'DELETE' }); route(); } }, 'Disconnect') : null) :
        h('div.row', h('div', { style: 'flex:1 1 240px' }, input),
          h('button.btn.primary', { onclick: async () => {
            try {
              const r = await api(`/integrations/${i.id}`, { method: 'PUT', body: { token: input.value } });
              toast(r.firebase_project ? `Firebase connected (project ${r.firebase_project}). Add it in a project's Settings.` : `${i.name} connected`);
              route();
            } catch (err) { showError(err); }
          } }, connected.has(i.id) ? 'Replace token' : 'Connect'),
          connected.has(i.id) ? h('button.btn.danger', { onclick: async () => { await api(`/integrations/${i.id}`, { method: 'DELETE' }); route(); } }, 'Disconnect') : null));
    }),
  );
}

// ---------------------------------------------------------------------------
// Account and billing
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Team
// ---------------------------------------------------------------------------

async function renderTeam() {
  const { teams, team_price_available } = await api('/teams');
  me.teams = teams;
  if (location.hash.includes('checkout=success')) toast('Team plan started. Seats update in a moment.');
  const nameInput = h('input', { type: 'text', placeholder: 'Team name, e.g. "Studio"' });
  const createCard = h('div.card.stack',
    h('h3', teams.length ? 'Start another team' : 'Work with other people'),
    teams.length ? null : h('p.small', 'A team shares the projects you choose. Everyone\'s AI tools learn from each other\'s fixes in those projects. Your other projects, keys and settings stay private.'),
    h('div.row', h('div', { style: 'flex:1 1 220px' }, nameInput), h('button.btn.primary', { onclick: async () => {
      try { await api('/teams', { method: 'POST', body: { name: nameInput.value } }); toast('Team created'); renderTeam(); } catch (err) { showError(err); }
    } }, 'Create team')),
    h('p.tiny.muted', 'Inviting people needs the Team plan: $15 per person per month.'));

  const teamCard = (t) => {
    const admin = t.role === 'owner' || t.role === 'admin';
    const email = h('input', { type: 'email', placeholder: 'their@email.com', autocomplete: 'off' });
    const role = h('select', h('option', { value: 'member' }, 'Member'), h('option', { value: 'admin' }, 'Admin (can invite)'));
    const inviteResult = h('div');
    const seatsUsed = t.members.length + t.invites.length;
    const seats = h('input', { type: 'number', min: 2, max: 200, value: Math.max(2, seatsUsed + 1), style: 'max-width:110px' });
    return h('section.card.stack',
      h('div.spread', h('div', h('h2', t.name), h('p.tiny.muted', `You are ${t.role === 'owner' ? 'the owner' : `a${t.role === 'admin' ? 'n admin' : ' member'}`}`)),
        t.plan === 'team' ? h('span.pill.ok', `Team plan · ${t.seats} seats`) : h('span.pill.gray', 'No Team plan yet')),
      h('h3', 'People'),
      h('div.stack', { style: 'gap:8px' }, t.members.map((m) => h('div.spread.member',
        h('div', h('b', m.display_name || m.email), h('p.tiny.muted', [m.email, m.role].filter(Boolean).join(' · '))),
        h('div.row', { style: 'gap:6px' },
          t.role === 'owner' && m.role !== 'owner'
            ? h('button.btn.small', { onclick: async () => { try { await api(`/teams/${t.id}/members/${m.user_id}`, { method: 'PATCH', body: { role: m.role === 'admin' ? 'member' : 'admin' } }); renderTeam(); } catch (err) { showError(err); } } }, m.role === 'admin' ? 'Make member' : 'Make admin')
            : null,
          m.user_id === me.user.id && m.role !== 'owner'
            ? h('button.btn.small.danger', { onclick: async () => { if (!confirm(`Leave ${t.name}? You will no longer see its shared projects.`)) return; await api(`/teams/${t.id}/members/${m.user_id}`, { method: 'DELETE' }); renderTeam(); } }, 'Leave')
            : admin && m.role !== 'owner'
              ? h('button.btn.small.danger', { onclick: async () => { if (!confirm(`Remove ${m.email} from ${t.name}?`)) return; await api(`/teams/${t.id}/members/${m.user_id}`, { method: 'DELETE' }); renderTeam(); } }, 'Remove')
              : null)))),
      admin ? h('div.stack',
        h('h3', 'Invite someone'),
        h('div.row', h('div', { style: 'flex:2 1 220px' }, email), h('div', { style: 'flex:1 1 160px' }, role),
          h('button.btn.primary', { onclick: async () => {
            try {
              const r = await api(`/teams/${t.id}/invites`, { method: 'POST', body: { email: email.value, role: role.value } });
              show(inviteResult, h('div.card.soft.stack', h('p.small', r.emailed ? `Invite emailed to ${r.invite.email}. You can also send this link:` : `Send this link to ${r.invite.email}. It works for 14 days, only for that email address.`), copyBox(null, r.url, 'Copy link')));
              email.value = '';
            } catch (err) { showError(err); }
          } }, 'Invite')),
        inviteResult,
        t.invites.length ? h('div.stack', { style: 'gap:6px' }, h('p.small.muted', 'Waiting to join:'), t.invites.map((i) => h('div.spread', h('span.small', `${i.email} · ${i.role}`),
          h('button.btn.small', { onclick: async () => { await api(`/teams/${t.id}/invites/${i.id}`, { method: 'DELETE' }); renderTeam(); } }, 'Cancel invite')))) : null) : null,
      h('h3', 'Shared projects'),
      t.projects.length
        ? h('div.tags', t.projects.map((p) => h('a.pill', { href: `#/project/${p.id}` }, p.name)))
        : h('p.small.muted', 'None yet. Open one of your projects, tap Settings, and choose "Shared with ' + t.name + '".'),
      t.role === 'owner' ? h('div.stack',
        h('h3', 'Billing'),
        t.plan === 'team'
          ? h('div.row', h('span.small', `${seatsUsed} of ${t.seats} seats used.`), h('button.btn', { onclick: async () => { try { const { url } = await api(`/teams/${t.id}/billing/portal`, { method: 'POST' }); location.href = url; } catch (err) { showError(err); } } }, 'Manage billing (seats, card)'))
          : team_price_available
            ? h('div.row', h('label', { style: 'flex:0 0 auto' }, 'Seats', seats), h('button.btn.primary', { onclick: async () => {
                try { const { url } = await api(`/teams/${t.id}/billing/checkout`, { method: 'POST', body: { seats: Number(seats.value) } }); location.href = url; } catch (err) { showError(err); }
              } }, 'Start Team plan ($15 per seat / month)'))
            : h('p.small.muted', 'Payments are not switched on yet.'),
        h('div', h('button.btn.small.danger', { onclick: async () => {
          if (!confirm(`Delete ${t.name}? Shared projects go back to the people who created them. Nothing is deleted.`)) return;
          try { await api(`/teams/${t.id}`, { method: 'DELETE' }); toast('Team deleted'); renderTeam(); } catch (err) { showError(err); }
        } }, 'Delete team'))) : null,
    );
  };

  show($app,
    h('h1', 'Team'),
    h('p.lead', 'Share chosen projects so everyone\'s AI tools learn from each other\'s fixes.'),
    ...teams.map(teamCard),
    createCard,
  );
}

async function renderJoin() {
  const t = new URLSearchParams(location.hash.split('?')[1] || '').get('token');
  localStorage.removeItem('dfx-join');
  if (!t) return show($app, h('div.empty', 'This invite link is incomplete.'));
  show($app,
    h('h1', 'Join a team'),
    h('div.card.stack', h('p', `You are signed in as ${me.user.email}. The invite must have been sent to this address.`),
      h('div', h('button.btn.primary', { onclick: async () => {
        try { const { team } = await api('/teams/join', { method: 'POST', body: { token: t } }); toast(`You joined ${team.name}`); location.hash = '#/team'; } catch (err) { showError(err); }
      } }, 'Join the team'))));
}

function badgeCard(b, demo) {
  const on = h('input', { type: 'checkbox', checked: b.enabled, disabled: demo });
  const img = h('img', { src: `${b.image}?t=${Date.now()}`, alt: 'Fixed by StackMinder', height: 20 });
  on.addEventListener('change', async () => {
    try { await api('/badge', { method: 'POST', body: { enabled: on.checked } }); img.src = `${b.image}?t=${Date.now()}`; toast(on.checked ? 'Badge shows your count' : 'Badge shows no number'); }
    catch (err) { on.checked = !on.checked; showError(err); }
  });
  return h('section.card.stack',
    h('h2', '"Fixed by StackMinder" badge'),
    h('p.small', 'Put it in your app\'s footer or your README. It links to your invite link, so anyone who joins from it counts as your invite.'),
    h('div', img),
    h('label.check', on, 'Show how many repeat bugs StackMinder stopped for me (public number)'),
    copyBox('For a README (Markdown)', b.markdown),
    copyBox('For a website footer (HTML)', b.html));
}

async function renderAccount() {
  const [billing, refs, community, badge] = await Promise.all([
    api('/billing').catch(() => null),
    api('/referrals').catch(() => null),
    api('/community').catch(() => null),
    api('/badge').catch(() => null),
  ]);
  const demo = me.user.id === '00000000-0000-4000-8000-00000000d3e0';
  const shareBox = h('input', { type: 'checkbox', checked: Boolean(community?.sharing), disabled: demo });
  shareBox.addEventListener('change', async () => {
    try { const r = await api('/community', { method: 'POST', body: { share: shareBox.checked } }); toast(r.sharing ? `Sharing ${r.shared} fix${r.shared === 1 ? '' : 'es'} anonymously. Thank you!` : 'Stopped sharing. Your shared fixes were removed.'); }
    catch (err) { shareBox.checked = !shareBox.checked; showError(err); }
  });
  const digest = h('input', { type: 'checkbox', checked: me.profile?.digest_opt_in });
  digest.addEventListener('change', () => api('/me', { method: 'PATCH', body: { digest_opt_in: digest.checked } }).then(() => toast('Saved')));
  const plan = me.plan || me.profile?.plan || 'free';
  const lim = (n) => (n > 1e9 ? 'Unlimited' : n.toLocaleString());

  const planCard = (key, title, price, sub, lines) => h('div.card', { class: plan === key || (key === 'builder' && plan === 'founding' && false) ? 'brand' : '' },
    h('b', title), h('span.stat', price), sub ? h('span.tiny.muted', sub) : null, h('p.small', lines),
    plan === key ? h('span.pill.ok', 'Your plan') : null);

  const checkout = (price) => async () => {
    try { const { url } = await api('/billing/checkout', { method: 'POST', body: { price } }); location.href = url; } catch (err) { showError(err); }
  };

  show($app, 
    h('h1', 'Account'),
    h('div.card', h('p', h('b', 'Signed in as '), me.user.email || ''),
      h('p.small', `Plan: ${plan}. Using ${me.usage.projects} of ${lim(me.limits.projects)} projects, ${me.usage.tools} of ${lim(me.limits.tools)} tools, ${me.usage.memories} of ${lim(me.limits.memories)} memories.`),
      h('label.check', digest, 'Email me the weekly digest'),
      h('p.tiny.muted', 'Every Monday morning: the repeat bugs StackMinder stopped, about how much time that saved, and anything worth a look.'),
      h('div.row', h('button.btn', { onclick: previewDigest }, 'Preview this week\'s email'),
        demo ? null : h('button.btn', { onclick: async (e) => {
          const b = e.currentTarget; b.disabled = true;
          try { const r = await api('/digest/test', { method: 'POST' }); toast(r.sent ? `Sent to ${r.to}` : r.reason); } catch (err) { showError(err); }
          b.disabled = false;
        } }, 'Send me a test'),
        h('button.btn', { onclick: () => signOut() }, 'Sign out')),
      h('div.row', h('span.small', 'Download all your memory:'),
        h('button.btn.small', { onclick: () => downloadExport('markdown') }, 'Markdown'),
        h('button.btn.small', { onclick: () => downloadExport('json') }, 'JSON'))),
    badge ? badgeCard(badge, demo) : null,
    refs ? h('section.card.stack',
      h('h2', 'Invite friends, get free months'),
      h('p.small', `Your friend gets their first month of Builder free. Every friend who joins and connects an AI tool gets you one month free too${refs.free_until ? '' : ' (up to 12 a year)'}. On a paid plan it comes off your next bill; on Free you get a month of Builder.`),
      h('div.row', h('div.code', { style: 'flex:1 1 240px' }, refs.link), h('button.btn.primary', { onclick: () => copy(refs.link, 'Invite link copied') }, 'Copy link')),
      h('p.small', `${refs.joined} joined · ${refs.rewarded} free month${refs.rewarded === 1 ? '' : 's'} earned${refs.pending ? ` · ${refs.pending} waiting for their first connected tool` : ''}${refs.free_until ? ` · Builder free until ${fmtDate(refs.free_until)}` : ''}`)) : null,
    community ? h('section.card.stack',
      h('h2', 'Community fix library'),
      h('p.small', `Help other builders and get their fixes in return: only people who share can see community fixes. When you opt in, your fixes are shared anonymously: secrets, emails, links to your app and your project names are removed, and an error is only shown to others once at least ${community.min_builders} different builders have hit it. Nobody can see who shared what.`),
      h('label.check', shareBox, 'Share my fixes anonymously with the StackMinder community'),
      community.sharing ? h('p.tiny.muted', `${community.shared} of your fixes are shared. Turning this off removes them.`) : null,
      h('p.tiny.muted', community.sharing ? 'Your AI tools now see community fixes, marked "from the StackMinder community".' : 'Community fixes are give-to-get: turn on sharing to let your AI tools see what worked for other builders.')) : null,
    h('h2', 'Plans'),
    billing?.founding_open ? h('div.card', { style: 'background:#FEF3C7;border-color:transparent' }, h('p', h('b', 'Founding members: '), 'Builder for $5/month, locked in for life.')) : null,
    h('div.grid',
      planCard('free', 'Free', '$0', null, '3 projects · 2 connected tools · 500 memories · weekly digest'),
      planCard('builder', 'Builder', '$10/mo', 'or $99 per year', 'Unlimited projects and tools · 10,000 memories · alerts · context packs'),
      planCard('founding', 'Founding member', '$5/mo', 'or $49 per year, locked in for life', 'Everything in Builder, at the founding price'),
      planCard('pro', 'Pro', '$29/mo', null, 'Everything in Builder · 50,000 memories · autopilot: nightly import and weekly lessons pull requests'),
      planCard('team', 'Team', '$15/seat', 'per person per month', 'Everything in Pro · shared projects with your team · roles and invites (start it on the Team page)')),
    billing?.enabled
      ? h('div.row',
          plan === 'free' || (plan === 'team' && me.profile?.plan === 'free') ? [
            h('button.btn.primary', { onclick: checkout('builder_monthly') }, 'Builder monthly ($10)'),
            h('button.btn', { onclick: checkout('builder_yearly') }, 'Builder yearly ($99)'),
            billing.founding_open ? h('button.btn.dark', { onclick: checkout('founding_monthly') }, 'Founding ($5/mo)') : null,
            billing.founding_open && billing.prices.includes('founding_yearly') ? h('button.btn.dark', { onclick: checkout('founding_yearly') }, 'Founding ($49/yr)') : null,
            billing.prices.includes('pro_monthly') ? h('button.btn', { onclick: checkout('pro_monthly') }, 'Pro ($29/mo)') : null,
          ] : h('button.btn', { onclick: async () => { try { const { url } = await api('/billing/portal', { method: 'POST' }); location.href = url; } catch (err) { showError(err); } } }, 'Manage billing'))
      : h('p.small.muted', 'Payments are not switched on yet.'),
    h('section.card.stack', { style: 'border-color:#FCA5A5' },
      h('h2', 'Delete my account'),
      h('p.small', 'This deletes your projects, lessons, playbook, keys, connected services and teams you own, and cancels any subscription. It cannot be undone. Download your memory above first if you want to keep it.'),
      h('div', me.user.id === '00000000-0000-4000-8000-00000000d3e0' ? h('p.small.muted', 'Not available in the demo.') : h('button.btn.danger', { onclick: deleteAccountDialog }, 'Delete my account'))),
    h('p.small.muted', h('a', { href: '/privacy' }, 'Privacy policy'), ' · ', h('a', { href: '/terms' }, 'Terms of service')),
  );
}

function deleteAccountDialog() {
  const input = h('input', { type: 'text', placeholder: 'DELETE', autocomplete: 'off', autocapitalize: 'characters' });
  dialog('Delete your account?', h('div.stack', h('p', 'Everything in StackMinder is removed right away. Your AI tools lose access.'), h('label', 'Type DELETE to confirm', input)), (close) => [
    h('button.btn.danger', { onclick: async (e) => {
      if (input.value.trim() !== 'DELETE') return toast('Type DELETE to confirm');
      e.target.disabled = true;
      try {
        await api('/me', { method: 'DELETE', body: { confirm: 'DELETE' } });
        close();
        toast('Your account was deleted');
        await signOut();
      } catch (err) { e.target.disabled = false; showError(err); }
    } }, 'Delete everything'),
  ]);
}

boot();


// ---------------------------------------------------------------------------
// Insights (only for ADMIN_EMAILS): totals, never people
// ---------------------------------------------------------------------------

async function renderAdmin() {
  if (!me?.is_admin) return show($app, h('div.empty', 'Not found.'));
  const days = Number(new URLSearchParams(location.hash.split('?')[1] || '').get('days')) || 30;
  const r = await api(`/admin/analytics?days=${days}`);
  const table = (head, rows) => h('div.table-wrap', h('table.data', h('thead', h('tr', head.map((x) => h('th', x)))), h('tbody', rows.length ? rows.map((row) => h('tr', row.map((c) => h('td', c ?? '')))) : h('tr', h('td', { colspan: head.length }, 'Nothing yet')))));
  const hrs = (x) => (x == null ? 'n/a' : x < 1 ? `${Math.round(x * 60)} min` : x < 48 ? `${x} h` : `${Math.round(x / 24)} days`);
  const SOURCE = { betterstack: 'Better Stack', uptimerobot: 'UptimeRobot', github_actions: 'GitHub Actions', ai_models: 'AI models', email: 'Alert inbox' };
  const label = (x) => SOURCE[x] || x.charAt(0).toUpperCase() + x.slice(1);
  const maxSaves = Math.max(1, ...r.weekly.map((w) => w.memory_saves + w.live_saves));
  show($app,
    h('div.spread', h('div.stack', { style: 'gap:6px' }, h('h1', 'Insights'), h('p.muted.small', 'Totals across everyone except the demo account. No one is listed by name or email.')),
      h('div.row', [7, 30, 90].map((d) => h('a.btn.small', { class: d === days ? 'primary' : '', href: `#/admin?days=${d}` }, `${d} days`)))),
    h('section.stack', h('h2', `Setup: ${r.signups} sign-up${r.signups === 1 ? '' : 's'} in the last ${r.days} days`),
      h('div.card.stack', r.funnel.map((f) => h('div.funnel-row',
        h('div.spread', h('span', f.label), h('b', `${f.people} (${f.percent}%)`)),
        h('div.progress', h('span', { style: `width:${f.percent}%` })),
        f.stuck_here ? h('span.tiny.muted', `${f.stuck_here} stopped here`) : null))),
      h('p.small.muted', `Typical time from sign-up: connected a tool ${hrs(r.median_hours_to.connect)}, first agent check ${hrs(r.median_hours_to.first_check)}, first repeat bug stopped ${hrs(r.median_hours_to.first_save)}. ${r.playbook_people} set up a playbook.`)),
    h('section.stack', h('h2', 'Saves per week'),
      h('div.card.stack', r.weekly.map((w) => h('div.funnel-row',
        h('div.spread', h('span.small', `Week of ${fmtDate(w.week)}`), h('span.small', `${w.memory_saves + w.live_saves} stopped, ${w.fixes_held} held, ${w.fixes_failed} failed, ${w.active_people} active`)),
        h('div.progress', h('span', { style: `width:${Math.round(((w.memory_saves + w.live_saves) / maxSaves) * 100)}%` })))))),
    h('div.grid',
      h('section.stack', h('h2', 'AI tools in use'), table(['Tool', 'People', 'Checks'], r.tools.map((t) => [t.tool, t.people, t.checks]))),
      h('section.stack', h('h2', 'Plans'), table(['Plan', 'People'], r.plans.map((p) => [p.plan, p.people])))),
    h('section.stack', h('h2', 'Sources'),
      h('p.small.muted', `${r.sources.webhook_projects} project${r.sources.webhook_projects === 1 ? '' : 's'} with uptime/bug-report addresses, ${r.sources.inbox_projects} with an alert inbox.`),
      h('div.grid',
        table(['Connected', 'People'], r.sources.connected.map((x) => [label(x.source), x.people])),
        table(['Imports run', 'People', 'Runs', 'Failed'], r.sources.imports.map((x) => [label(x.source), x.people, x.runs, x.failed])))),
    h('section.stack', h('h2', 'Dashboard events'), table(['Event', 'Detail', 'Times', 'People'], r.events.map((e) => [e.name.replace(/_/g, ' '), e.value || '', e.times, e.people]))),
  );
}

// ---------------------------------------------------------------------------
// Setup wizard: see a save in under two minutes, before connecting anything
// ---------------------------------------------------------------------------

const WIZ_TOOLS = { lovable: 'Lovable', bolt: 'Bolt', replit: 'Replit', cursor: 'Cursor', 'claude-code': 'Claude Code', codex: 'Codex', claude: 'Claude', chatgpt: 'ChatGPT', v0: 'v0', other: 'Something else' };
const WIZ_STACK = { supabase: 'Supabase', stripe: 'Stripe', nextjs: 'Next.js', firebase: 'Firebase', clerk: 'Clerk', ai: 'AI features (OpenAI, Claude)', expo: 'Mobile app (Expo)', python: 'Python', vercel: 'Vercel' };
const SETUP_TOOL_IDS = ['replit', 'claude', 'chatgpt', 'lovable', 'cursor', 'claude-code', 'codex', 'grok'];
const PREVIEW_TOOLS = ['lovable', 'bolt', 'replit'];

async function renderWizard() {
  const w = await api('/wizard');
  const st = renderWizard.st || (renderWizard.st = { step: 1, tools: new Set(w.tools), stack: new Set(w.stack), recommended: w.recommended, sample: null, added: new Set() });
  if (st.step === 1 && !renderWizard.started) { renderWizard.started = true; track('wizard_started'); }
  const STEPS = ['What you build with', 'See it work', 'Your playbook', 'Connect'];
  const dots = h('div.wiz-dots', { 'aria-label': `Step ${st.step} of ${STEPS.length}` }, STEPS.map((label, i) => h('span', { class: i + 1 < st.step ? 'done' : i + 1 === st.step ? 'on' : '' }, h('b', String(i + 1)), h('span.wiz-dot-label', label))));
  const skip = h('button.btn.small', { onclick: async () => { await api('/wizard/finish', { method: 'POST', body: { skipped: true } }); renderWizard.st = null; location.hash = '#/'; } }, 'Skip for now');
  const go = (n) => { st.step = n; renderWizard(); window.scrollTo(0, 0); };
  const chips = (all, set) => h('div.chips', Object.entries(all).map(([id, label]) => {
    const b = h('button.chip', { type: 'button', 'aria-pressed': String(set.has(id)), onclick: () => { set.has(id) ? set.delete(id) : set.add(id); b.setAttribute('aria-pressed', String(set.has(id))); } }, label);
    return b;
  }));

  let body;
  if (st.step === 1) {
    body = h('div.stack',
      h('h1', 'Welcome to StackMinder'),
      h('p.lead', 'Two quick questions, then you will see StackMinder stop a repeat bug. About two minutes, nothing to connect yet.'),
      h('section.card.stack', h('h3', 'Which AI tools do you build with?'), h('p.small.muted', 'Pick all that apply.'), chips(WIZ_TOOLS, st.tools)),
      h('section.card.stack', h('h3', 'What is in your app?'), h('p.small.muted', 'Optional. It picks the example and the starter rules.'), chips(WIZ_STACK, st.stack)),
      h('div.row', h('button.btn.primary', { onclick: async (e) => {
        e.currentTarget.disabled = true;
        try {
          const r = await api('/wizard/profile', { method: 'POST', body: { tools: [...st.tools], stack: [...st.stack] } });
          st.recommended = r.recommended;
          const first = [...st.tools].find((t) => SETUP_TOOL_IDS.includes(t));
          if (first) localStorage.setItem('sm-tool', first);
          go(2);
        } catch (err) { showError(err); e.currentTarget.disabled = false; }
      } }, 'Continue')));
  } else if (st.step === 2) {
    const stage = h('div.stack');
    const run = async (btn) => {
      btn.disabled = true;
      btn.textContent = 'Running...';
      try {
        st.sample = await api('/wizard/sample', { method: 'POST' });
        playSample(stage, st.sample, () => next.hidden = false);
        btn.remove();
      } catch (err) { showError(err); btn.disabled = false; btn.textContent = 'Run the demo'; }
    };
    const next = h('div.row', { hidden: true }, h('button.btn.primary', { onclick: () => go(3) }, 'Continue'));
    const start = h('button.btn.primary', { onclick: (e) => run(e.currentTarget) }, 'Run the demo');
    body = h('div.stack',
      h('h1', 'See it work'),
      h('p.lead', 'This is what happens every time an AI tool hits an error it has seen before, in any of your projects.'),
      stage,
      st.sample ? null : h('div.row', start),
      next);
    if (st.sample) { playSample(stage, st.sample, () => (next.hidden = false), true); }
  } else if (st.step === 3) {
    const cards = (st.recommended || []).map((r) => {
      const added = st.added.has(r.id);
      const btn = h('button.btn', { class: added ? '' : 'primary', disabled: added, onclick: async () => {
        btn.disabled = true;
        try {
          const out = await api(`/playbook/starters/${r.id}`, { method: 'POST', body: {} });
          st.added.add(r.id);
          btn.textContent = `Added ${out.added} rules`;
          btn.classList.remove('primary');
        } catch (err) { showError(err); btn.disabled = false; }
      } }, added ? 'Added' : `Add ${r.rule_count} rules`);
      return h('div.card.stack', h('h3', r.name), h('p.small.muted', r.summary),
        h('ul.small', { style: 'margin:0;padding-left:20px' }, r.example.map((x) => h('li', x)), h('li.muted', `and ${r.rule_count - r.example.length} more`)),
        h('div', btn));
    });
    body = h('div.stack',
      h('h1', 'Start your playbook'),
      h('p.lead', 'Your playbook is how you like things built. Every connected tool reads it before building, so your projects stay consistent. These fit what you picked.'),
      h('div.grid', cards),
      h('p.small.muted', 'You can edit or remove any rule later on the Playbook page.'),
      h('div.row', h('button.btn.primary', { onclick: () => go(4) }, 'Continue'), h('button.btn', { onclick: () => go(4) }, 'Not now')));
  } else {
    const tools = [...st.tools].filter((t) => t !== 'other');
    const keep = h('input', { type: 'checkbox' });
    const rows = tools.length ? tools.map((t) => {
      const name = WIZ_TOOLS[t];
      const links = [];
      if (SETUP_TOOL_IDS.includes(t)) links.push(h('a.btn.small.primary', { href: `#/setup?tool=${t}`, 'data-finish': '1' }, `Connect ${name}`));
      if (PREVIEW_TOOLS.includes(t)) links.push(h('a.btn.small', { href: '#/extension', 'data-finish': '1' }, 'Get the Chrome extension'));
      if (!links.length) links.push(h('a.btn.small', { href: '#/setup', 'data-finish': '1' }, 'See how to connect'));
      return h('div.lesson', h('div.spread', h('b', name), h('div.row', links)),
        PREVIEW_TOOLS.includes(t) ? h('p.tiny.muted', t === 'bolt' ? 'The Chrome extension watches your Bolt preview for errors and saves fixes on its own.' : 'Connect it for the AI agent, and add the Chrome extension to catch errors in the preview.') : null);
    }) : [h('div.lesson', h('div.spread', h('b', 'Your AI tool'), h('a.btn.small.primary', { href: '#/setup', 'data-finish': '1' }, 'Connect a tool')))];
    const finish = async (href) => {
      await api('/wizard/finish', { method: 'POST', body: { keep_sample: keep.checked } });
      renderWizard.st = null;
      localStorage.setItem('dfx-onboarding-hidden', '0');
      location.hash = href;
    };
    body = h('div.stack',
      h('h1', 'Connect your tool'),
      h('p.lead', 'One tap for most tools. From then on your AI checks StackMinder before fixing an error and saves what worked, on its own.'),
      h('section.stack', rows),
      h('label.check', keep, 'Keep the sample project to look around (you can delete it any time)'),
      h('div.row', h('button.btn', { onclick: () => finish('#/') }, 'Go to my overview')));
    body.addEventListener('click', (e) => {
      const a = e.target.closest('a[data-finish]');
      if (!a) return;
      e.preventDefault();
      finish(a.getAttribute('href'));
    });
  }
  show($app, h('div.wiz', h('div.spread', dots, skip), body));
}

/** The sample run, as a short story: then, today, found it. */
function playSample(stage, s, done, instant = false) {
  const when = (d) => { const days = Math.round((Date.now() - new Date(d)) / 86400000); return days >= 14 ? `${Math.round(days / 7)} weeks ago` : `${days} days ago`; };
  const past = h('div.card.wiz-step', h('span.pill.gray', `${when(s.past.when)} · ${s.past.tool} · ${s.project.name}`),
    h('b', s.past.title), h('div.code', s.past.error), h('p.small', h('b', 'What fixed it: '), s.past.fix),
    h('p.small', h('span.pill.ok', 'Saved to StackMinder')));
  const today = h('div.card.wiz-step', h('span.pill.gray', `Today · ${s.today.tool} · a new project`),
    h('b', s.today.where), h('div.code', s.today.error), h('p.small.muted', 'Your AI checks StackMinder before trying to fix it...'));
  const found = s.found
    ? h('div.card.brand.wiz-step', h('h3', 'Found it. Repeat bug stopped.'),
        h('p.small', `You fixed this before in ${s.found.project_name}, with a different tool. ${s.today.tool} gets the fix straight away instead of guessing:`),
        h('blockquote.wiz-quote', s.found.agent_says),
        h('p.small', h('b', `About ${s.minutes_saved} minutes saved.`), ' That is one save. StackMinder counts every one on your Overview and in a weekly email.'))
    : h('div.card.wiz-step', h('p.small', 'The search did not find it this time. Try again in a moment.'));
  const parts = [past, today, found];
  if (instant) { show(stage, parts); done(); return; }
  show(stage, past);
  setTimeout(() => stage.append(today), 1100);
  setTimeout(() => { stage.append(found); found.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); done(); }, 2600);
}
