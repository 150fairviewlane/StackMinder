// DejaFixed dashboard. Plain JavaScript, no build step.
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

function loading() {
  show($app, h('p.muted', 'Loading...'));
}

// ---------------------------------------------------------------------------
// Sign in
// ---------------------------------------------------------------------------

async function boot() {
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
  window.addEventListener('hashchange', route);
  route();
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
      h('h1', 'Sign in to DejaFixed'),
      h('p.lead', 'One shared memory for every AI tool you build with.'),
      h('form.stack', { onsubmit: send }, h('label', 'Email', email), sendBtn),
      codeRow,
      cfg?.demoMode
        ? h('div.card.soft', h('b', 'Just looking?'), h('p.small', 'Open the demo account with sample projects and lessons.'),
            h('button.btn', { onclick: () => { sessionStorage.setItem('dfx-demo', '1'); token = 'demo'; route(); } }, 'Open the demo'))
        : null,
      !cfg?.supabaseUrl ? h('p.small.muted', 'Setup note: add SUPABASE_URL and SUPABASE_ANON_KEY in Replit Secrets to turn on sign-in.') : null,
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
  rules: renderRules,
  setup: renderSetup,
  integrations: renderIntegrations,
  team: renderTeam,
  join: renderJoin,
  account: renderAccount,
};

async function route() {
  if (location.hash.startsWith('#/join?token=')) localStorage.setItem('dfx-join', location.hash.split('token=')[1]);
  if (!token) return renderSignIn();
  $nav.hidden = false;
  const [, rawName = '', arg] = (location.hash || '#/').split('/');
  const name = rawName.split('?')[0];
  // An invite link opened before signing in: continue it now.
  const pendingJoin = localStorage.getItem('dfx-join');
  if (pendingJoin && name !== 'join') { location.hash = `#/join?token=${pendingJoin}`; return; }
  for (const a of $nav.querySelectorAll('a')) a.classList.toggle('active', (a.dataset.route === 'home' ? '' : a.dataset.route) === name);
  loading();
  try {
    me = await api('/me');
    await (routes[name] || renderHome)(arg);
  } catch (err) {
    if (!token) return renderSignIn();
    show($app, h('div.empty', 'Could not load this page: ', err.message));
  }
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

async function renderHome() {
  const [{ projects }, { tools }, alerts, onboarding] = await Promise.all([
    api('/projects'),
    api('/check-rate'),
    api('/alerts').catch(() => ({ alerts: [] })),
    api('/onboarding').catch(() => null),
  ]);
  const name = me.profile?.display_name || '';
  show($app, 
    h('div.spread', h('div.stack', h('h1', name ? `Hi ${name}` : 'Your memory'), h('p.lead', `${me.usage.memories} lessons across ${me.usage.projects} project${me.usage.projects === 1 ? '' : 's'}, shared by ${me.usage.tools} connected tool${me.usage.tools === 1 ? '' : 's'}.`)),
      h('div.row', h('a.btn.primary', { href: '#/memories?new=1' }, 'Add a lesson'), h('button.btn', { onclick: newProject }, 'New project'))),
    renderOnboarding(onboarding),
    renderAlerts(alerts.alerts),
    h('section.stack', h('h2', 'Projects'),
      projects.length
        ? h('div.grid', projects.map((p) => h('a.card', { href: `#/project/${p.id}`, style: 'text-decoration:none;color:inherit' },
            h('h3', p.name), p.description ? h('p.small.muted', p.description) : null,
            h('p.small', `${p.lesson_count} lesson${p.lesson_count === 1 ? '' : 's'}`),
            h('div.tags', p.team_name ? h('span.pill', `Team: ${p.team_name}`) : null, p.github_repo ? h('span.pill.gray', 'GitHub') : null, p.lovable_project_id ? h('span.pill.gray', 'Lovable') : null, p.sentry_project ? h('span.pill.gray', 'Sentry') : null))))
        : h('div.empty', 'No projects yet. They appear when an AI tool saves its first lesson, or you can add one.')),
    renderCheckRate(tools),
  );
}

function renderOnboarding(o) {
  if (!o || o.done || localStorage.getItem('dfx-onboarding-hidden') === '1') return null;
  const required = o.steps.filter((s) => !s.optional);
  const doneCount = required.filter((s) => s.done).length;
  const next = o.steps.find((s) => !s.done);
  const card = h('section.card.brand.stack',
    h('div.spread', h('h3', `Get set up: ${doneCount} of ${required.length} done`),
      h('button.btn.small', { onclick: () => { localStorage.setItem('dfx-onboarding-hidden', '1'); card.remove(); } }, 'Hide')),
    h('p.small', 'About five minutes. When the first four are done, this list goes away.'),
    h('ol.checklist', o.steps.map((s) => h('li', { class: s.done ? 'done' : s === next ? 'next' : '' },
      h('span.tick', { 'aria-hidden': 'true' }, s.done ? '✓' : ''),
      s.done ? h('span', s.title) : h('a', { href: s.href }, s.title)))),
    next ? h('div', h('a.btn.primary', { href: next.href }, next.key === 'key' ? 'Start setup' : 'Continue')) : null);
  return card;
}

function renderAlerts(alerts) {
  if (!alerts?.length) return null;
  const SHOW = 4; // the most important first; the rest behind "Show more"
  const card = (a) => h('div.alert', h('span.dot', { class: a.kind }),
    h('div.stack', { style: 'gap:4px;flex:1' }, h('b', a.title), a.body ? h('p.small', a.body) : null,
      a.project_name ? h('span.tiny.muted', a.project_name) : null),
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
    if (text.length > 40 || /error|exception|failed|cannot/i.test(text)) {
      qs.set('q', text);
      lessons = (await api('/search?' + qs)).results;
    } else {
      if (text) qs.set('q', text);
      lessons = (await api('/lessons?' + qs)).lessons;
    }
    list.replaceChildren(...(lessons.length ? lessons.map((l) => lessonCard(l, { onChange: load })) : [h('div.empty', text ? 'Nothing matches that yet.' : 'No lessons yet.')]));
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
    h('p.small', allowed ? 'Keep this project\'s memory up to date without pressing buttons.' : 'With Pro, DejaFixed imports new history every night and refreshes the lessons pull request every week.'),
    h('label.check', sync, 'Import new history every night (GitHub, Lovable, Sentry)'),
    p.last_auto_sync_at ? h('p.tiny.muted', `Last nightly import ${ago(p.last_auto_sync_at)}`) : null,
    h('label', 'Lessons pull request', file));
}

async function downloadExport(format) {
  try {
    const res = await fetch(`/api/export?format=${format}`, { headers: { Authorization: 'Bearer ' + token } });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Export failed');
    const blob = await res.blob();
    const a = h('a', { href: URL.createObjectURL(blob), download: `dejafixed-export.${format === 'json' ? 'json' : 'md'}` });
    document.body.append(a); a.click(); a.remove();
  } catch (err) { showError(err); }
}

async function renderProject(id) {
  const { projects } = await api('/projects');
  const p = projects.find((x) => x.id === id);
  if (!p) return show($app, h('div.empty', 'Project not found.'));
  const [{ lessons }, { rules }, { runs }] = await Promise.all([api(`/lessons?project=${id}`), api(`/rules?project=${id}`), api('/imports')]);
  const reload = () => renderProject(id);
  const connected = new Set(me.integrations);

  const importBtn = (source, label, ready, why) =>
    h('button.btn', { disabled: !ready, title: ready ? '' : why, onclick: async (e) => {
      e.target.disabled = true; e.target.textContent = 'Importing...';
      try { await api(`/projects/${id}/import/${source}`, { method: 'POST' }); toast('Import started. Lessons appear in a minute.'); setTimeout(reload, 4000); }
      catch (err) { showError(err); e.target.disabled = false; e.target.textContent = label; }
    } }, label);

  show($app, 
    h('div.spread',
      h('div.stack', { style: 'gap:6px' }, h('a.small', { href: '#/' }, 'All projects'), h('h1', p.name), p.description ? h('p.muted', p.description) : null, p.team_name ? h('span.pill', { style: 'align-self:flex-start' }, `Shared with ${p.team_name}`) : null),
      h('div.row', h('button.btn', { onclick: () => editProject(p, reload) }, 'Settings'), h('button.btn.primary', { onclick: () => contextPack(p) }, 'Copy context pack'))),
    h('div.grid',
      h('div.card.soft', h('h3', 'Import history'), h('p.small', 'Turn past fixes into lessons automatically.'),
        h('div.row',
          importBtn('github', 'From GitHub', connected.has('github') && p.github_repo, 'Connect GitHub and add the repository in Settings'),
          importBtn('lovable', 'From Lovable', connected.has('lovable') && p.lovable_project_id, 'Connect Lovable and add the Lovable project id in Settings'),
          importBtn('sentry', 'From Sentry', connected.has('sentry') && p.sentry_project, 'Connect Sentry and add the Sentry project in Settings')),
        runs.filter((r) => r.project_name === p.name).slice(0, 3).map((r) => h('p.tiny.muted', `${r.source}: ${r.status}, ${r.lessons_created} new lesson${r.lessons_created === 1 ? '' : 's'} (${ago(r.started_at)})${r.error ? ' - ' + r.error : ''}`))),
      h('div.card.soft', h('h3', 'Push lessons into the project'), h('p.small', 'Write these lessons into replit.md or AGENTS.md through a GitHub pull request you approve. Agents read those files on every task.'),
        h('div.row',
          h('button.btn', { disabled: !(connected.has('github') && p.github_repo), onclick: () => pushMode(p, 'replit.md') }, 'replit.md'),
          h('button.btn', { disabled: !(connected.has('github') && p.github_repo), onclick: () => pushMode(p, 'AGENTS.md') }, 'AGENTS.md'),
          h('button.btn', { disabled: !(connected.has('github') && p.github_repo), onclick: () => pushMode(p, 'CLAUDE.md') }, 'CLAUDE.md'),
          h('button.btn', { disabled: !(connected.has('lovable') && p.lovable_project_id), onclick: () => pushLovable(p) }, 'Lovable knowledge'))),
      autopilotCard(p, reload)),
    h('section.stack', h('div.spread', h('h2', 'Rules'), h('a.btn.small', { href: '#/rules' }, 'Manage rules')),
      rules.length ? h('ul', { style: 'margin:0;padding-left:20px' }, rules.map((r) => h('li', r.rule, r.project_id ? '' : ' (all projects)'))) : h('p.muted.small', 'No rules yet.')),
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
  };
  const teams = (me.teams || []);
  const share = h('select', h('option', { value: '' }, 'Only me (private)'), teams.map((t) => h('option', { value: t.id, selected: p.team_id === t.id }, `Shared with ${t.name}`)));
  if (p.team_id && !teams.some((t) => t.id === p.team_id)) share.append(h('option', { value: p.team_id, selected: true }, `Shared with ${p.team_name || 'a team'}`));
  dialog('Project settings', h('div.stack', h('label', 'Name', f.name),
    teams.length || p.team_id ? h('label', 'Who can see this project', share, h('span.tiny.muted', 'Team members can read and add lessons and rules in shared projects.')) : null, h('label', 'Description', f.description), h('label', 'GitHub repository', f.github_repo),
    h('label', 'Lovable project id', f.lovable_project_id), h('div.row', h('label', { style: 'flex:1' }, 'Sentry organization', f.sentry_org), h('label', { style: 'flex:1' }, 'Sentry project', f.sentry_project))), (close) => [
    h('button.btn.primary', { onclick: async () => {
      const body = {};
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
    dialog('Context pack', h('div.stack', h('p.small', 'Paste this at the start of a chat in any AI tool (Grok, Gemini, any chat) so it knows this project\'s rules and past fixes.'), h('div.code', { style: 'max-height:50vh;overflow:auto' }, markdown)), () => [h('button.btn.primary', { onclick: () => copy(markdown) }, 'Copy again')]);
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
  if (!confirm('Add this project\'s rules and top lessons to Lovable project knowledge?')) return;
  try { await api(`/projects/${p.id}/push-lovable`, { method: 'POST' }); toast('Lovable knowledge updated'); } catch (err) { showError(err); }
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

async function renderRules() {
  const [{ rules }, { projects }] = await Promise.all([api('/rules'), api('/projects')]);
  const names = Object.fromEntries(projects.map((p) => [p.id, p.name]));
  const rule = h('input', { type: 'text', placeholder: 'e.g. Always ask before changing the database' });
  const reason = h('input', { type: 'text', placeholder: 'Why (optional)' });
  const proj = h('select', h('option', { value: '' }, 'All projects'), projects.map((p) => h('option', { value: p.id }, p.name)));
  show($app, 
    h('h1', 'Rules'),
    h('p.lead', 'Standing rules every connected AI tool sees at the start of a task.'),
    h('div.card.soft', h('label', 'New rule', rule), h('div.row', h('div', { style: 'flex:2 1 220px' }, reason), h('div', { style: 'flex:1 1 160px' }, proj)),
      h('div', h('button.btn.primary', { onclick: async () => {
        try { await api('/rules', { method: 'POST', body: { rule: rule.value, reason: reason.value || undefined, project_id: proj.value || null } }); renderRules(); } catch (err) { showError(err); }
      } }, 'Add rule'))),
    rules.length
      ? h('div.stack', rules.map((r) => h('div.lesson', h('div.spread', h('b', r.rule), h('button.btn.small.danger', { onclick: async () => { await api(`/rules/${r.id}`, { method: 'DELETE' }); renderRules(); } }, 'Delete')),
          h('p.tiny.muted', [r.project_id ? names[r.project_id] : 'All projects', r.reason && `why: ${r.reason}`, r.tool && `added via ${r.tool}`].filter(Boolean).join(' · ')))))
      : h('div.empty', 'No rules yet.'),
  );
}

// ---------------------------------------------------------------------------
// Setup (keys + copy-ready instructions)
// ---------------------------------------------------------------------------

/** Replit's install link: base64 JSON with the server address and header (docs.replit.com, MCP). */
function replitInstallUrl(mcpUrl, key) {
  const payload = { displayName: 'DejaFixed', baseUrl: mcpUrl, headers: [{ key: 'Authorization', value: `Bearer ${key}` }] };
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
        el.replaceChildren(h('b', '✓ Connected. '), `${toolName} reached DejaFixed. Now do step 3.`);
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

async function renderSetup() {
  const [setup, { keys }] = await Promise.all([api('/setup'), api('/keys')]);
  let current = 'replit';
  const panel = h('div.stack');
  const tabs = h('div.tabs');
  const newKeys = renderSetup.newKeys || (renderSetup.newKeys = {});

  const draw = () => {
    tabs.replaceChildren(...setup.tools.map((t) => h('button', { class: t.id === current ? 'on' : '', onclick: () => { current = t.id; draw(); } }, t.name)));
    const t = setup.tools.find((x) => x.id === current);
    const fresh = newKeys[t.id];
    const keyText = fresh ? (t.usesUrlKey ? fresh.mcp_url_with_key : fresh.key) : null;
    show(panel, 
      h('div.card', h('h3', `1. Create a key for ${t.name}`),
        fresh
          ? h('div.stack', h('p.small', h('b', 'Copy this now. '), 'For your safety it will not be shown again.'), copyBox(t.usesUrlKey ? 'Connector address (contains your key)' : 'Your key', keyText),
              t.id === 'replit' ? h('div.stack', { style: 'gap:6px' }, h('a.btn.primary', { href: replitInstallUrl(setup.mcp_url, fresh.key), target: '_blank', rel: 'noopener' }, 'Add to Replit in one tap'),
                h('p.tiny.muted', 'Opens Replit with DejaFixed and your key filled in. Or follow step 2 by hand.')) : null,
              connectionStatus(fresh.id, t.name))
          : h('div', h('button.btn.primary', { onclick: async () => {
              try { newKeys[t.id] = await api('/keys', { method: 'POST', body: { label: t.name.replace(/ \(.*\)/, '') } }); draw(); } catch (err) { showError(err); }
            } }, `Create ${t.name} key`))),
      h('div.card', h('h3', `2. Connect DejaFixed in ${t.name}`), h('ol.steps', t.connect.map((s) => h('li', keyText ? s.replace(/YOUR_KEY|\S+\/YOUR_KEY/, (m) => (m.includes('/') ? fresh.mcp_url_with_key : fresh.key)) : s)))),
      h('div.card', h('h3', '3. Paste the standing instruction'), h('p.small', t.instructionWhere), copyBox(null, setup.instructions.standard, 'Copy instruction')),
      h('p.small.muted', 'Test it: ask the agent "Check DejaFixed for this project". The check-rate panel on the Overview page shows when it works.'),
    );
  };
  draw();

  show($app, 
    h('h1', 'Setup'),
    h('p.lead', 'Connect each AI tool once. About five minutes in total.'),
    h('div.card.soft', h('b', 'Your DejaFixed address'), h('div.code', setup.mcp_url)),
    tabs, panel,
    h('section.stack', h('h2', 'Connected keys'),
      keys.length
        ? keys.map((k) => h('div.lesson', h('div.spread', h('div', h('b', k.label), h('p.tiny.muted', `${k.key_prefix}... · created ${fmtDate(k.created_at)} · last used ${ago(k.last_used_at)}`)),
            h('button.btn.small.danger', { onclick: async () => { if (!confirm(`Disconnect ${k.label}? The tool stops reaching DejaFixed.`)) return; await api(`/keys/${k.id}`, { method: 'DELETE' }); renderSetup(); } }, 'Remove'))))
        : h('div.empty', 'No keys yet.')),
  );
}

// ---------------------------------------------------------------------------
// Integrations
// ---------------------------------------------------------------------------

const INTEGRATIONS = [
  { id: 'github', name: 'GitHub', what: 'Imports fix commits, replit.md and .agents/memory, and opens pull requests in push mode.',
    how: ['On GitHub, open Settings, Developer settings, Personal access tokens, Fine-grained tokens, Generate new token.', 'Repository access: choose your app repositories.', 'Permissions: Contents (Read and write), Pull requests (Read and write), Metadata (Read).', 'Generate, copy the token, and paste it below.'] },
  { id: 'lovable', name: 'Lovable', oauth: true, what: 'Imports chat history and edits, and can add lessons to project knowledge.',
    how: ['Click "Connect Lovable" and sign in to Lovable. Approve DejaFixed.', 'You come back here automatically.', 'Then add the Lovable project id (from the project address in Lovable) in each project\'s Settings.'] },
  { id: 'sentry', name: 'Sentry', what: 'Imports production errors and links them to fixes you already know.',
    how: ['In Sentry, open Settings, Developer Settings (or User Auth Tokens), Create New Token.', 'Scopes: project:read, event:read, org:read.', 'Paste the token below, then add the organization and project slugs in each project\'s Settings.'] },
];

async function renderIntegrations() {
  const connected = new Set(me.integrations);
  if (location.hash.includes('lovable=connected')) toast('Lovable connected');
  if (location.hash.includes('lovable=failed')) toast('Lovable sign-in did not finish. Please try again.');
  show($app, 
    h('h1', 'Integrations'),
    h('p.lead', 'Let DejaFixed read your history so memory fills itself.'),
    ...INTEGRATIONS.map((i) => {
      const input = h('input', { type: 'password', placeholder: 'Paste token', autocomplete: 'off' });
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
            try { await api(`/integrations/${i.id}`, { method: 'PUT', body: { token: input.value } }); toast(`${i.name} connected`); route(); } catch (err) { showError(err); }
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

async function renderAccount() {
  const billing = await api('/billing').catch(() => null);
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
      h('div.row', h('button.btn', { onclick: async () => { const { html } = await api('/digest/preview'); const w = window.open(); w.document.write(html); w.document.close(); } }, 'Preview this week\'s digest'),
        h('button.btn', { onclick: () => signOut() }, 'Sign out')),
      h('div.row', h('span.small', 'Download all your memory:'),
        h('button.btn.small', { onclick: () => downloadExport('markdown') }, 'Markdown'),
        h('button.btn.small', { onclick: () => downloadExport('json') }, 'JSON'))),
    h('h2', 'Plans'),
    billing?.founding_open ? h('div.card', { style: 'background:#FEF3C7;border-color:transparent' }, h('p', h('b', 'Founding members: '), 'Builder for $5/month, locked in for life.')) : null,
    h('div.grid',
      planCard('free', 'Free', '$0', null, '1 project · 2 connected tools · 500 memories · weekly digest'),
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
  );
}

boot();
