// Free Stack Health Check page (no sign-up).
const $ = (id) => document.getElementById(id);
const CATS = { keys: 'Exposed keys', ai: 'AI models', database: 'Database safety', email: 'Email setup' };
const ICON = { critical: '✖', warning: '!', ok: '✓', info: 'i' };

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) k === 'class' ? (e.className = v) : e.setAttribute(k, v);
  for (const k of kids.flat()) if (k != null) e.append(k.nodeType ? k : document.createTextNode(String(k)));
  return e;
}

function render(r) {
  const out = $('out');
  out.replaceChildren();
  const crit = r.items.filter((i) => i.severity === 'critical').length;
  const warn = r.items.filter((i) => i.severity === 'warning').length;
  out.append(
    el('div', { class: 'card grade-card' },
      el('div', { class: `grade grade-${r.grade}` }, r.grade),
      el('div', {},
        el('h2', {}, crit ? `${crit} serious problem${crit === 1 ? '' : 's'}` : warn ? 'No serious problems' : 'Looking healthy'),
        el('p', { class: 'small' }, `${warn} thing${warn === 1 ? '' : 's'} to improve · ${r.checked.files} files checked${r.checked.repo ? ` in ${r.checked.repo}` : ''}${r.checked.domain ? ` · ${r.checked.domain}` : ''}`))),
    el('div', { class: 'grid' }, Object.entries(CATS).map(([k, label]) => {
      const s = r.summary[k];
      const state = s.critical ? 'critical' : s.warning ? 'warning' : 'ok';
      return el('div', { class: `card soft cat cat-${state}` }, el('b', {}, label), el('p', { class: 'small' }, s.critical ? `${s.critical} serious` : s.warning ? `${s.warning} to improve` : 'OK'));
    })),
    ...r.items.map((i) =>
      el('div', { class: `lesson item item-${i.severity}` },
        el('div', { class: 'spread' }, el('b', {}, `${ICON[i.severity]} ${i.title}`), el('span', { class: 'pill gray' }, CATS[i.category])),
        el('p', { class: 'small' }, i.detail),
        i.fix ? el('p', { class: 'small' }, el('b', {}, 'Fix: '), i.fix) : null,
        i.where?.length ? el('p', { class: 'tiny muted' }, `Where: ${i.where.join(', ')}`) : null)),
    el('div', { class: 'card stack cta' },
      el('h2', {}, 'Keep it this way, automatically'),
      el('p', {}, 'StackMinder watches your live app (Supabase, Vercel, Stripe, Clerk, Firebase...) and gives your AI coding agents a memory of every fix, so the same bug never costs you twice.'),
      el('p', {}, el('a', { class: 'btn primary', href: `/${localStorage.getItem('sm_ref') ? `?ref=${encodeURIComponent(localStorage.getItem('sm_ref'))}` : ''}` }, 'Try StackMinder free'))),
  );
  out.scrollIntoView({ behavior: 'smooth' });
}

const ref = new URLSearchParams(location.search).get('ref');
if (ref) localStorage.setItem('sm_ref', ref);

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('go');
  btn.disabled = true;
  btn.textContent = 'Checking... (up to a minute)';
  $('out').replaceChildren();
  try {
    const res = await fetch('/public/health-check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo: $('repo').value, domain: $('domain').value, supabase_url: $('sburl').value, supabase_key: $('sbkey').value }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || (res.status === 429 ? 'Too many checks from here. Try again in an hour.' : 'The check failed.'));
    render(body);
  } catch (err) {
    $('out').replaceChildren(el('div', { class: 'card item-critical' }, el('p', {}, err.message)));
  } finally {
    btn.disabled = false;
    btn.textContent = 'Check my stack';
  }
});
