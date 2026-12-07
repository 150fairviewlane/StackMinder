// Public playbooks: someone publishes their coding playbook as a public page
// anyone can read, and any StackMinder user can copy it with one tap.
//
// - Publishing takes a frozen copy of the person's active rules (all-projects
//   rules, or one project's rules plus the all-projects ones). The copy is
//   scrubbed again (secrets, links to their app, their project names), and
//   the public page never reads their live rules.
// - "Update" re-takes the copy; "Unpublish" deletes the page.
// - Pages are plain server-rendered HTML with a description, canonical link,
//   preview tags and structured data, so search engines can index them.
// - Copying adds the rules to the reader's playbook (source "shared"),
//   skipping ones they already have. One person counts once.

import crypto from 'node:crypto';
import type { Db, Tx } from '../db.js';
import { anonymize } from '../community/community.js';
import { CATEGORY_LABELS, RULE_CATEGORIES, saveRule, type RuleCategory } from '../core/memory.js';
import { STARTER_PLAYBOOKS } from '../playbook/starters.js';

export const MAX_PUBLIC_PLAYBOOKS = 5;
export const MAX_RULES = 60;

export interface PublicRule {
  category: RuleCategory;
  rule: string;
  reason?: string | null;
}

export interface PublicPlaybook {
  slug: string;
  title: string;
  summary: string | null;
  author_name: string | null;
  rules: PublicRule[];
  rule_count: number;
  copies: number;
  views: number;
  published_at: string;
  updated_at: string;
  official?: boolean;
}

export class PlaybookError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

export function slugify(title: string): string {
  const base = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .replace(/[_\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 50);
  return `${base.length >= 3 ? base : 'playbook'}-${crypto.randomBytes(3).toString('hex')}`;
}

/** The person's active rules for the chosen scope, scrubbed for the public. */
async function snapshot(tx: Tx, projectId: string | null): Promise<PublicRule[]> {
  const names = (await tx.query(`select name from projects`)).rows.map((r: { name: string }) => r.name);
  const rows = (
    await tx.query(
      `select category, rule, reason from rules
        where status = 'active' and (project_id is null ${projectId ? 'or project_id = $1' : ''})
        order by array_position($${projectId ? 2 : 1}::text[], category), created_at
        limit ${MAX_RULES}`,
      projectId ? [projectId, RULE_CATEGORIES] : [RULE_CATEGORIES],
    )
  ).rows as PublicRule[];
  const seen = new Set<string>();
  const out: PublicRule[] = [];
  for (const r of rows) {
    const rule = anonymize(r.rule, names).slice(0, 500);
    const key = rule.toLowerCase();
    if (rule.length < 3 || seen.has(key)) continue;
    seen.add(key);
    out.push({ category: r.category, rule, reason: r.reason ? anonymize(r.reason, names).slice(0, 300) : null });
  }
  return out;
}

const clean = (s: unknown, max: number) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, max) : '');

export async function publishPlaybook(
  tx: Tx,
  userId: string,
  input: { title: string; summary?: string | null; author_name?: string | null; project_id?: string | null },
): Promise<PublicPlaybook> {
  const title = clean(anonymize(input.title ?? ''), 80);
  if (title.length < 3) throw new PlaybookError('Give your playbook a title (at least 3 characters).');
  const mine = (await tx.query(`select count(*)::int as n from public_playbooks`)).rows[0].n;
  if (mine >= MAX_PUBLIC_PLAYBOOKS) throw new PlaybookError(`You can publish up to ${MAX_PUBLIC_PLAYBOOKS} playbooks. Unpublish one first.`);
  if (input.project_id && !(await tx.query(`select 1 from projects where id = $1`, [input.project_id])).rowCount) {
    throw new PlaybookError('Project not found.', 404);
  }
  const rules = await snapshot(tx, input.project_id ?? null);
  if (rules.length < 3) throw new PlaybookError('Add at least 3 playbook rules before publishing.');
  const r = await tx.query(
    `insert into public_playbooks (slug, user_id, title, summary, author_name, scope_project_id, rules, rule_count)
     values ($1, $2, $3, $4, $5, $6, $7, $8) returning *`,
    [
      slugify(title),
      userId,
      title,
      clean(anonymize(input.summary ?? ''), 300) || null,
      clean(input.author_name ?? '', 40).split(/[\s@]/)[0] || null,
      input.project_id ?? null,
      JSON.stringify(rules),
      rules.length,
    ],
  );
  return r.rows[0];
}

export async function updatePlaybook(
  tx: Tx,
  slug: string,
  input: { title?: string; summary?: string | null; author_name?: string | null; refresh?: boolean },
): Promise<PublicPlaybook> {
  const cur = (await tx.query(`select * from public_playbooks where slug = $1`, [slug])).rows[0];
  if (!cur) throw new PlaybookError('Playbook not found.', 404);
  const rules = input.refresh ? await snapshot(tx, cur.scope_project_id) : cur.rules;
  const title = input.title !== undefined ? clean(anonymize(input.title), 80) : cur.title;
  if (title.length < 3) throw new PlaybookError('Give your playbook a title (at least 3 characters).');
  const r = await tx.query(
    `update public_playbooks set title = $2, summary = $3, author_name = $4, rules = $5, rule_count = $6, updated_at = now()
      where slug = $1 returning *`,
    [
      slug,
      title,
      input.summary !== undefined ? clean(anonymize(input.summary ?? ''), 300) || null : cur.summary,
      input.author_name !== undefined ? clean(input.author_name ?? '', 40).split(/[\s@]/)[0] || null : cur.author_name,
      JSON.stringify(rules),
      rules.length,
    ],
  );
  return r.rows[0];
}

/** Official starter playbooks appear in the gallery too, as "starter-<id>". */
function starterAsPublic(id: string): PublicPlaybook | null {
  const s = STARTER_PLAYBOOKS.find((x) => x.id === id);
  if (!s) return null;
  return {
    slug: `starter-${s.id}`,
    title: s.name,
    summary: `${s.summary} Fits: ${s.fits.join(', ')}.`,
    author_name: 'StackMinder',
    rules: s.rules.map((r) => ({ category: r.category, rule: r.rule, reason: r.reason ?? null })),
    rule_count: s.rules.length,
    copies: 0,
    views: 0,
    published_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    official: true,
  };
}

/** Read a public playbook for the public page (service connection, never hidden ones). */
export async function getPublicPlaybook(db: Db, slug: string): Promise<PublicPlaybook | null> {
  if (slug.startsWith('starter-')) return starterAsPublic(slug.slice(8));
  const r = await db.query(
    `select slug, title, summary, author_name, rules, rule_count, copies, views, published_at, updated_at
       from public_playbooks where slug = $1 and not hidden`,
    [slug],
  );
  return r.rows[0] ?? null;
}

export async function listPublicPlaybooks(db: Db, limit = 60): Promise<PublicPlaybook[]> {
  const community = (
    await db.query(
      `select slug, title, summary, author_name, rule_count, copies, views, published_at, updated_at, '[]'::jsonb as rules
         from public_playbooks where not hidden order by copies desc, updated_at desc limit $1`,
      [limit],
    )
  ).rows as PublicPlaybook[];
  const starters = STARTER_PLAYBOOKS.map((s) => starterAsPublic(s.id)!).map((p) => ({ ...p, rules: [] }));
  return [...starters, ...community];
}

/** Copy a public playbook's rules into the signed-in person's playbook. */
export async function copyPlaybook(db: Db, tx: Tx, userId: string, slug: string, projectId: string | null): Promise<{ added: number; total: number }> {
  const pb = await getPublicPlaybook(db, slug);
  if (!pb) throw new PlaybookError('Playbook not found.', 404);
  if (projectId && !(await tx.query(`select 1 from projects where id = $1`, [projectId])).rowCount) throw new PlaybookError('Project not found.', 404);
  let added = 0;
  for (const r of pb.rules.slice(0, MAX_RULES)) {
    const category = (RULE_CATEGORIES as readonly string[]).includes(r.category) ? r.category : 'general';
    const saved = await saveRule(tx, userId, {
      rule: r.rule,
      reason: r.reason ?? null,
      category,
      projectId,
      source: pb.official ? 'starter' : 'shared',
      starterId: pb.official ? slug.slice(8) : null,
      tool: 'dashboard',
    });
    if (saved.created) added++;
  }
  if (!pb.official) {
    const first = await tx.query(`insert into playbook_copies (slug, user_id) values ($1, $2) on conflict do nothing`, [slug, userId]);
    if (first.rowCount) await db.query(`update public_playbooks set copies = copies + 1 where slug = $1`, [slug]);
  }
  return { added, total: pb.rules.length };
}

// --- Public HTML ---------------------------------------------------------------

export function esc(s: string): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** The playbook as plain text, ready to paste into AGENTS.md, replit.md or CLAUDE.md. */
export function playbookText(pb: PublicPlaybook): string {
  const lines = [`# ${pb.title}`, ''];
  for (const cat of RULE_CATEGORIES) {
    const rs = pb.rules.filter((r) => r.category === cat);
    if (!rs.length) continue;
    lines.push(`## ${CATEGORY_LABELS[cat]}`, '');
    for (const r of rs) lines.push(`- ${r.rule}${r.reason ? ` (${r.reason})` : ''}`);
    lines.push('');
  }
  return lines.join('\n').trim() + '\n';
}

function pageShell(opts: { title: string; description: string; canonical: string; body: string; jsonLd?: object; ogImage?: string }): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(opts.title)}</title>
<meta name="description" content="${esc(opts.description)}">
<link rel="canonical" href="${esc(opts.canonical)}">
<meta property="og:type" content="article">
<meta property="og:title" content="${esc(opts.title)}">
<meta property="og:description" content="${esc(opts.description)}">
<meta property="og:url" content="${esc(opts.canonical)}">
<meta property="og:site_name" content="StackMinder">
<meta name="twitter:card" content="summary">
<link rel="stylesheet" href="/app.css">
${opts.jsonLd ? `<script type="application/ld+json">${JSON.stringify(opts.jsonLd).replace(/</g, '\\u003c')}</script>` : ''}
</head>
<body class="public-page">
<header class="public-head"><a class="brand" href="/">StackMinder</a><nav><a href="/p">Playbooks</a> <a href="/check">Free health check</a> <a class="btn primary small" href="/">Start free</a></nav></header>
<main class="main public-main">
${opts.body}
</main>
<footer class="public-foot tiny muted">StackMinder: one memory and one playbook for every AI tool you build with. Never fix the same bug twice. · <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a></footer>
</body>
</html>`;
}

export function playbookPage(pb: PublicPlaybook, appUrl: string): string {
  const url = `${appUrl}/p/${pb.slug}`;
  const sections = RULE_CATEGORIES.map((cat) => {
    const rs = pb.rules.filter((r) => r.category === cat);
    if (!rs.length) return '';
    return `<section class="card stack"><h2>${esc(CATEGORY_LABELS[cat])}</h2><ul class="rules">${rs
      .map((r) => `<li>${esc(r.rule)}${r.reason ? `<br><span class="small muted">Why: ${esc(r.reason)}</span>` : ''}</li>`)
      .join('')}</ul></section>`;
  }).join('\n');
  const by = pb.official ? 'A starter playbook from StackMinder' : `Shared by ${esc(pb.author_name || 'a StackMinder builder')}`;
  const description = (pb.summary || `${pb.rule_count} rules for building with AI coding tools: stack, folder layout, naming, look and feel, integrations and guardrails.`).slice(0, 160);
  const body = `
<article class="stack">
<p class="tiny muted"><a href="/p">Playbooks</a> /</p>
<h1>${esc(pb.title)}</h1>
<p class="lead">${esc(pb.summary || '')}</p>
<p class="small muted">${by} · ${pb.rule_count} rules${pb.official ? '' : ` · copied ${pb.copies} time${pb.copies === 1 ? '' : 's'}`} · updated ${esc(String(pb.updated_at).slice(0, 10))}</p>
<div class="row wrap">
<a class="btn primary" href="/?copy=${encodeURIComponent(pb.slug)}">Copy to my StackMinder</a>
<button class="btn" type="button" id="copy-text">Copy as text for AGENTS.md</button>
</div>
<p class="small muted">StackMinder gives this playbook to every AI tool you use (Replit, Lovable, Claude, ChatGPT, Cursor, Codex), so all your projects are built the same way.</p>
${sections}
<textarea id="pb-text" hidden readonly>${esc(playbookText(pb))}</textarea>
</article>
<script src="/playbook-page.js" defer></script>`;
  return pageShell({
    title: `${pb.title} · AI coding playbook · StackMinder`,
    description,
    canonical: url,
    body,
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'HowTo',
      name: pb.title,
      description,
      url,
      dateModified: pb.updated_at,
      author: { '@type': pb.official ? 'Organization' : 'Person', name: pb.official ? 'StackMinder' : pb.author_name || 'StackMinder builder' },
      step: pb.rules.slice(0, 30).map((r, i) => ({ '@type': 'HowToStep', position: i + 1, text: r.rule })),
    },
  });
}

/** A friendly "not found" in the same look as the public pages. */
export function notFoundPage(appUrl: string): string {
  return pageShell({
    title: 'Playbook not found | StackMinder',
    description: 'This playbook is not published any more.',
    canonical: `${appUrl}/p`,
    body: `<section class="stack"><h1>This playbook isn't published</h1><p class="lead">Its author may have hidden it or taken it down.</p><p><a class="btn primary" href="/p">See all playbooks</a></p></section>`,
  });
}

export function galleryPage(list: PublicPlaybook[], appUrl: string): string {
  const item = (p: PublicPlaybook) =>
    `<a class="card stack" href="/p/${esc(p.slug)}"><b>${esc(p.title)}</b><span class="small muted">${esc((p.summary || '').slice(0, 140))}</span><span class="tiny muted">${p.official ? 'Starter from StackMinder' : `By ${esc(p.author_name || 'a builder')} · copied ${p.copies}×`} · ${p.rule_count} rules</span></a>`;
  const official = list.filter((p) => p.official);
  const community = list.filter((p) => !p.official);
  const body = `
<h1>AI coding playbooks</h1>
<p class="lead">Ready-made rules for how your AI tools should build: stack, folder layout, naming, look and feel, payments, sign-in and guardrails. Copy one into StackMinder and every AI tool you use follows it.</p>
<h2>Starter playbooks</h2>
<div class="grid">${official.map(item).join('')}</div>
<h2>Shared by builders</h2>
${community.length ? `<div class="grid">${community.map(item).join('')}</div>` : '<p class="muted">None yet. Publish yours from the Playbook page in StackMinder.</p>'}`;
  return pageShell({
    title: 'AI coding playbooks for Replit, Lovable, Claude and Cursor · StackMinder',
    description: 'Copy a ready-made playbook so every AI coding tool builds your apps the same way: stack, structure, naming, UI, integrations and guardrails.',
    canonical: `${appUrl}/p`,
    body,
    jsonLd: { '@context': 'https://schema.org', '@type': 'CollectionPage', name: 'AI coding playbooks', url: `${appUrl}/p` },
  });
}

export async function sitemapXml(db: Db, appUrl: string): Promise<string> {
  const list = await listPublicPlaybooks(db, 5000);
  const urls = [
    { loc: `${appUrl}/`, lastmod: null },
    { loc: `${appUrl}/check`, lastmod: null },
    { loc: `${appUrl}/p`, lastmod: null },
    ...list.map((p) => ({ loc: `${appUrl}/p/${p.slug}`, lastmod: String(p.updated_at).slice(0, 10) })),
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `<url><loc>${esc(u.loc)}</loc>${u.lastmod ? `<lastmod>${esc(new Date(u.lastmod).toISOString().slice(0, 10))}</lastmod>` : ''}</url>`).join('\n')}
</urlset>
`;
}
