// The memory engine. Every function runs inside withUser(), so row-level
// security limits it to the signed-in user's own rows. Used by the MCP
// server, the dashboard API and the importers.

import type { Tx } from '../db.js';
import { config } from '../config.js';
import { embedQuery, semanticEnabled, toVectorLiteral } from '../search/semantic.js';
import { effectivePlan, limitsFor, PlanLimitError } from '../plans.js';
import { errorTitle, normalizeError } from './normalize.js';
import { redact } from '../security/redact.js';

export type Moment = 'task_start' | 'before_build' | 'error' | 'after_fix' | 'other';

export interface Project {
  id: string;
  name: string;
  description: string | null;
  github_repo: string | null;
  lovable_project_id: string | null;
  sentry_org: string | null;
  sentry_project: string | null;
  supabase_project_ref?: string | null;
  vercel_project?: string | null;
  vercel_team?: string | null;
  stripe_watch?: boolean;
  actions_watch?: boolean;
  inbox_token?: string | null;
  /** Settings for the newer live sources (see WatchSettings in importers/sources.ts). */
  watch_settings?: Record<string, unknown> | null;
  created_at: string;
  /** Set when the project is shared with a team. */
  team_id?: string | null;
  team_name?: string | null;
  /** True when the signed-in person created the project. */
  is_owner?: boolean;
  auto_sync?: boolean;
  auto_push_file?: string | null;
  last_auto_sync_at?: string | null;
}

export interface Lesson {
  id: string;
  project_id: string | null;
  project_name?: string | null;
  title: string;
  problem: string;
  error_signature: string;
  fix: string;
  tags: string[];
  tool: string | null;
  source: string;
  source_ref?: string | null;
  occurred_at: string;
  last_seen_at?: string;
  times_seen?: number;
  fix_worked_count: number;
  fix_failed_count: number;
  status?: string;
  score?: number;
  /** How a search found it: text, meaning or both. */
  matched_by?: string;
}

export const RULE_CATEGORIES = ['stack', 'structure', 'naming', 'ui', 'integrations', 'workflow', 'testing', 'guardrail', 'general'] as const;
export type RuleCategory = (typeof RULE_CATEGORIES)[number];
export type RuleSource = 'manual' | 'agent' | 'starter' | 'import' | 'shared';

/** Plain-language names for playbook sections, in the order agents see them. */
export const CATEGORY_LABELS: Record<RuleCategory, string> = {
  stack: 'Stack and tools',
  structure: 'Folder layout',
  naming: 'Naming',
  ui: 'Look and feel',
  integrations: 'Integrations (payments, auth, email, data)',
  workflow: 'How to work',
  testing: 'Testing and checks',
  guardrail: 'Guardrails (never do this)',
  general: 'Other rules',
};

export interface Rule {
  id: string;
  project_id: string | null;
  rule: string;
  reason: string | null;
  tool: string | null;
  category: RuleCategory;
  source: RuleSource;
  status: 'active' | 'draft';
  starter_id: string | null;
  applied_count: number;
  last_applied_at: string | null;
  created_at: string;
}

async function userPlan(tx: Tx, userId: string): Promise<string> {
  return effectivePlan(tx, userId);
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

export async function listProjects(tx: Tx): Promise<Project[]> {
  const r = await tx.query(
    `select p.id, p.name, p.description, p.github_repo, p.lovable_project_id, p.sentry_org, p.sentry_project, p.supabase_project_ref, p.vercel_project, p.vercel_team, p.stripe_watch, p.actions_watch, p.inbox_token, p.watch_settings, p.created_at,
            p.team_id, t.name as team_name, p.user_id = auth.uid() as is_owner, p.auto_sync, p.auto_push_file, p.last_auto_sync_at
       from projects p left join teams t on t.id = p.team_id
      where not p.archived order by p.created_at`,
  );
  return r.rows;
}

/** Find a project by id or (case-insensitive) name. */
export async function findProject(tx: Tx, ref: string | null | undefined): Promise<Project | null> {
  if (!ref) return null;
  const trimmed = ref.trim();
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed);
  const r = await tx.query(
    `select p.id, p.name, p.description, p.github_repo, p.lovable_project_id, p.sentry_org, p.sentry_project, p.supabase_project_ref, p.vercel_project, p.vercel_team, p.stripe_watch, p.actions_watch, p.inbox_token, p.watch_settings, p.created_at,
            p.team_id, t.name as team_name, p.user_id = auth.uid() as is_owner, p.auto_sync, p.auto_push_file, p.last_auto_sync_at
       from projects p left join teams t on t.id = p.team_id
      where ${isUuid ? 'p.id = $1::uuid' : 'lower(p.name) = lower($1)'}
      order by (p.user_id = auth.uid()) desc, p.archived, p.created_at
      limit 1`,
    [trimmed],
  );
  return r.rows[0] ?? null;
}

export async function createProject(
  tx: Tx,
  userId: string,
  input: { name: string; description?: string | null; github_repo?: string | null },
): Promise<Project> {
  const plan = await userPlan(tx, userId);
  // Only projects this person owns count toward their plan (not team projects).
  const count = (await tx.query('select count(*)::int as n from projects where not archived and not is_sample and user_id = $1', [userId])).rows[0].n;
  const limit = limitsFor(plan).projects;
  if (count >= limit) {
    throw new PlanLimitError(
      `Your plan includes ${limit} project${limit === 1 ? '' : 's'}. Upgrade to Builder for unlimited projects.`,
    );
  }
  const r = await tx.query(
    `insert into projects (user_id, name, description, github_repo) values ($1, $2, $3, $4)
     returning id, name, description, github_repo, lovable_project_id, sentry_org, sentry_project, created_at`,
    [userId, input.name.trim().slice(0, 120), input.description ?? null, input.github_repo ?? null],
  );
  return r.rows[0];
}

/** Find a project by name, creating it if it does not exist yet. */
export async function ensureProject(tx: Tx, userId: string, ref: string | null | undefined): Promise<Project | null> {
  if (!ref || !ref.trim()) return null;
  return (await findProject(tx, ref)) ?? createProject(tx, userId, { name: ref });
}

// ---------------------------------------------------------------------------
// Lessons
// ---------------------------------------------------------------------------

export interface SaveLessonInput {
  projectId?: string | null;
  title?: string | null;
  problem?: string | null;
  errorMessage?: string | null;
  fix: string;
  tags?: string[];
  tool?: string | null;
  source?: string;
  sourceRef?: string | null;
  occurredAt?: string | Date | null;
  extractedBy?: 'manual' | 'ai' | 'rules';
}

export interface SaveLessonResult {
  lesson: Lesson;
  created: boolean; // false = merged into an existing near-duplicate
}

/**
 * Save a lesson. If the same project already has a lesson with a nearly
 * identical error, the two are merged (times_seen goes up, the newer fix is
 * kept) instead of filling memory with duplicates.
 */
export async function saveLesson(tx: Tx, userId: string, raw: SaveLessonInput): Promise<SaveLessonResult> {
  // Secrets and personal details never reach the database (see security/redact.ts).
  const input: SaveLessonInput = {
    ...raw,
    title: raw.title != null ? redact(raw.title) : raw.title,
    problem: raw.problem != null ? redact(raw.problem) : raw.problem,
    errorMessage: raw.errorMessage != null ? redact(raw.errorMessage) : raw.errorMessage,
    fix: redact(raw.fix),
  };
  const signature = normalizeError(input.errorMessage);
  const title = (input.title?.trim() || (input.errorMessage ? errorTitle(input.errorMessage) : '') || input.fix.slice(0, 80)).slice(0, 300);
  const tags = (input.tags ?? []).map((t) => t.toLowerCase().trim()).filter(Boolean).slice(0, 12);
  const occurredAt = input.occurredAt ? new Date(input.occurredAt) : new Date();

  // Imports are idempotent: the same commit or file never creates two lessons.
  if (input.sourceRef && input.source) {
    const existing = await tx.query(
      `select id from lessons where source = $1 and source_ref = $2 limit 1`,
      [input.source, input.sourceRef],
    );
    if (existing.rows[0]) {
      const lesson = await getLesson(tx, existing.rows[0].id);
      return { lesson: lesson!, created: false };
    }
  }

  if (signature.length >= 12) {
    const dup = await tx.query(
      `select id from lessons
        where status <> 'archived'
          and project_id is not distinct from $1
          and error_signature <> ''
          and extensions.similarity(error_signature, $2) > 0.85
        order by extensions.similarity(error_signature, $2) desc
        limit 1`,
      [input.projectId ?? null, signature],
    );
    if (dup.rows[0]) {
      await tx.query(
        `update lessons
            set times_seen = times_seen + 1,
                last_seen_at = greatest(last_seen_at, $2),
                fix = case when $3 <> '' then $3 else fix end,
                problem = case when $4 <> '' then $4 else problem end,
                tags = (select array(select distinct unnest(tags || $5::text[])))
          where id = $1`,
        [dup.rows[0].id, occurredAt, input.fix.trim(), (input.problem ?? '').trim(), tags],
      );
      const lesson = await getLesson(tx, dup.rows[0].id);
      return { lesson: lesson!, created: false };
    }
  }

  const plan = await userPlan(tx, userId);
  const count = (await tx.query(`select count(*)::int as n from lessons where status <> 'archived' and user_id = $1`, [userId])).rows[0].n;
  const limit = limitsFor(plan).memories;
  if (count >= limit) {
    throw new PlanLimitError(`Memory is full (${limit} lessons on your plan). Archive old lessons or upgrade.`);
  }

  const r = await tx.query(
    `insert into lessons (user_id, project_id, title, problem, error_signature, fix, tags, tool, source, source_ref,
                          occurred_at, last_seen_at, extracted_by)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11, $12)
     returning id`,
    [
      userId,
      input.projectId ?? null,
      title,
      (input.problem ?? '').trim().slice(0, 4000),
      signature,
      input.fix.trim().slice(0, 6000),
      tags,
      input.tool ?? null,
      input.source ?? 'manual',
      input.sourceRef ?? null,
      occurredAt,
      input.extractedBy ?? 'manual',
    ],
  );
  return { lesson: (await getLesson(tx, r.rows[0].id))!, created: true };
}

const LESSON_COLUMNS = `l.id, l.project_id, p.name as project_name, l.title, l.problem, l.error_signature, l.fix,
  l.tags, l.tool, l.source, l.source_ref, l.occurred_at, l.last_seen_at, l.times_seen,
  l.fix_worked_count, l.fix_failed_count, l.status`;

export async function getLesson(tx: Tx, id: string): Promise<Lesson | null> {
  const r = await tx.query(
    `select ${LESSON_COLUMNS} from lessons l left join projects p on p.id = l.project_id where l.id = $1`,
    [id],
  );
  return r.rows[0] ?? null;
}

export async function listLessons(
  tx: Tx,
  opts: { projectId?: string | null; q?: string | null; limit?: number; offset?: number; status?: string } = {},
): Promise<Lesson[]> {
  const params: unknown[] = [];
  const where: string[] = [];
  if (opts.projectId) {
    params.push(opts.projectId);
    where.push(`l.project_id = $${params.length}`);
  }
  if (opts.status) {
    params.push(opts.status);
    where.push(`l.status = $${params.length}`);
  } else {
    where.push(`l.status <> 'archived'`);
  }
  if (opts.q && opts.q.trim()) {
    params.push(opts.q.trim());
    where.push(`(l.search @@ websearch_to_tsquery('english', $${params.length})
                 or l.title ilike '%' || $${params.length} || '%')`);
  }
  params.push(Math.min(opts.limit ?? 50, 200), opts.offset ?? 0);
  const r = await tx.query(
    `select ${LESSON_COLUMNS} from lessons l left join projects p on p.id = l.project_id
      ${where.length ? 'where ' + where.join(' and ') : ''}
      order by l.last_seen_at desc
      limit $${params.length - 1} offset $${params.length}`,
    params,
  );
  return r.rows;
}

export async function updateLesson(
  tx: Tx,
  id: string,
  patch: Partial<Pick<Lesson, 'title' | 'problem' | 'fix' | 'tags' | 'status'>> & { project_id?: string | null },
): Promise<Lesson | null> {
  const allowed = ['title', 'problem', 'fix', 'tags', 'status', 'project_id'] as const;
  for (const k of ['title', 'problem', 'fix'] as const) if (typeof patch[k] === 'string') patch = { ...patch, [k]: redact(patch[k]) };
  const sets: string[] = [];
  const params: unknown[] = [id];
  for (const k of allowed) {
    if (k in patch) {
      params.push((patch as Record<string, unknown>)[k]);
      sets.push(`${k} = $${params.length}`);
    }
  }
  if (!sets.length) return getLesson(tx, id);
  const r = await tx.query(`update lessons set ${sets.join(', ')} where id = $1 returning id`, params);
  return r.rows[0] ? getLesson(tx, id) : null;
}

export async function deleteLesson(tx: Tx, id: string): Promise<boolean> {
  return ((await tx.query('delete from lessons where id = $1', [id])).rowCount ?? 0) > 0;
}

/** Find lessons that match an error message or question. */
export async function findSimilar(
  tx: Tx,
  query: string,
  opts: { projectId?: string | null; limit?: number; semantic?: boolean } = {},
): Promise<Lesson[]> {
  const limit = opts.limit ?? 5;
  const signature = normalizeError(query);
  const r = await tx.query(
    `select s.*, p.name as project_name
       from search_lessons($1, $2, $3, $4) s
       left join projects p on p.id = s.project_id`,
    [query.slice(0, 2000), signature || null, opts.projectId ?? null, limit],
  );
  // Drop very weak matches: they cost the agent attention for nothing.
  const text = (r.rows as Lesson[]).filter((row) => (row.score ?? 0) >= 0.02);
  if (opts.semantic === false || !semanticEnabled()) return text;

  const v = await embedQuery(query);
  if (!v) return text;
  const s = await tx.query(
    `select s.*, p.name as project_name
       from search_lessons_semantic($1::extensions.vector, $2, $3, $4) s
       left join projects p on p.id = s.project_id`,
    [toVectorLiteral(v), opts.projectId ?? null, limit, config.semanticMinSimilarity],
  );
  return fuseResults(text, s.rows as (Lesson & { similarity: number })[], limit);
}

/**
 * Is a lesson really about this error? Search ranking is generous (any shared
 * word counts), which is right for an agent looking things up but too loose
 * for telling someone "you fixed this before". Requires the same error shape
 * (trigram similarity of the normalized text) or most of the error's
 * meaningful words. Same rule as the library search.
 */
export async function isStrongMatch(tx: Tx, lessonId: string, errorText: string): Promise<boolean> {
  const r = await tx.query(
    `with q as (select array(select unnest(tsvector_to_array(to_tsvector('english', left($2, 300)))) limit 16) as lex, $3::text as sig)
     select case when l.error_signature <> '' and q.sig <> '' then extensions.similarity(l.error_signature, q.sig) else 0 end as sim,
            (select count(*) from unnest(q.lex) w where l.search @@ quote_literal(w)::tsquery)::int as hits,
            greatest(cardinality(q.lex), 1) as total
       from lessons l, q where l.id = $1`,
    [lessonId, errorText, normalizeError(errorText)],
  );
  const m = r.rows[0];
  if (!m) return false;
  const cov = m.hits / m.total;
  return m.sim >= 0.45 || (m.hits >= 3 && cov >= 0.6) || (m.sim >= 0.3 && cov >= 0.5);
}

/**
 * Combine full-text and meaning matches with reciprocal rank fusion: a lesson
 * found by both ranks highest; one found by only one still shows up.
 */
export function fuseResults(text: Lesson[], meaning: (Lesson & { similarity: number })[], limit: number): Lesson[] {
  const K = 60;
  const byId = new Map<string, { lesson: Lesson; rrf: number; how: Set<string> }>();
  text.forEach((l, i) => byId.set(l.id, { lesson: l, rrf: 1 / (K + i + 1), how: new Set(['text']) }));
  meaning.forEach((l, i) => {
    const e = byId.get(l.id);
    if (e) {
      e.rrf += 1 / (K + i + 1);
      e.how.add('meaning');
    } else byId.set(l.id, { lesson: { ...l, score: l.score }, rrf: 1 / (K + i + 1), how: new Set(['meaning']) });
  });
  return [...byId.values()]
    .sort((a, b) => b.rrf - a.rrf)
    .slice(0, limit)
    .map((e) => ({ ...e.lesson, matched_by: e.how.size === 2 ? 'both' : [...e.how][0] }) as Lesson);
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

const RULE_COLUMNS = 'id, project_id, rule, reason, tool, category, source, status, starter_id, applied_count, last_applied_at, created_at';
const CATEGORY_ORDER = `array_position(array[${RULE_CATEGORIES.map((c) => `'${c}'`).join(',')}]::text[], category)`;

/**
 * Rules for a project (plus all-project rules), or every rule when no project
 * is given. Drafts are left out unless asked for: agents never see them.
 */
export async function listRules(
  tx: Tx,
  projectId?: string | null,
  opts: { includeDrafts?: boolean; draftsOnly?: boolean } = {},
): Promise<Rule[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (projectId) {
    params.push(projectId);
    where.push(`(project_id = $${params.length} or project_id is null)`);
  }
  if (opts.draftsOnly) where.push(`status = 'draft'`);
  else if (!opts.includeDrafts) where.push(`status = 'active'`);
  const r = await tx.query(
    `select ${RULE_COLUMNS} from rules
      ${where.length ? `where ${where.join(' and ')}` : ''}
      order by ${CATEGORY_ORDER}, project_id nulls first, created_at`,
    params,
  );
  return r.rows;
}

export async function saveRule(
  tx: Tx,
  userId: string,
  input: {
    rule: string;
    reason?: string | null;
    projectId?: string | null;
    tool?: string | null;
    category?: RuleCategory | null;
    source?: RuleSource;
    status?: 'active' | 'draft';
    starterId?: string | null;
  },
): Promise<Rule & { created: boolean }> {
  input = { ...input, rule: redact(input.rule), reason: input.reason != null ? redact(input.reason) : input.reason };
  const existing = await tx.query(
    `select ${RULE_COLUMNS} from rules
      where lower(rule) = lower($1) and project_id is not distinct from $2 limit 1`,
    [input.rule.trim(), input.projectId ?? null],
  );
  if (existing.rows[0]) {
    // Saving a rule that waits as a draft, as an active rule, approves it.
    if (existing.rows[0].status === 'draft' && (input.status ?? 'active') === 'active') {
      const u = await tx.query(`update rules set status = 'active' where id = $1 returning ${RULE_COLUMNS}`, [existing.rows[0].id]);
      return { ...u.rows[0], created: false };
    }
    return { ...existing.rows[0], created: false };
  }
  const r = await tx.query(
    `insert into rules (user_id, project_id, rule, reason, tool, category, source, status, starter_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     returning ${RULE_COLUMNS}`,
    [
      userId,
      input.projectId ?? null,
      input.rule.trim().slice(0, 1000),
      input.reason ?? null,
      input.tool ?? null,
      input.category ?? guessCategory(input.rule),
      input.source ?? 'manual',
      input.status ?? 'active',
      input.starterId ?? null,
    ],
  );
  return { ...r.rows[0], created: true };
}

export async function updateRule(
  tx: Tx,
  id: string,
  patch: { rule?: string; reason?: string | null; category?: RuleCategory; projectId?: string | null; status?: 'active' | 'draft' },
): Promise<Rule | null> {
  const sets: string[] = [];
  const params: unknown[] = [id];
  const add = (col: string, v: unknown) => {
    params.push(v);
    sets.push(`${col} = $${params.length}`);
  };
  if (patch.rule !== undefined) add('rule', redact(patch.rule).trim().slice(0, 1000));
  if (patch.reason !== undefined) add('reason', patch.reason != null ? redact(patch.reason) : null);
  if (patch.category !== undefined) add('category', patch.category);
  if (patch.projectId !== undefined) add('project_id', patch.projectId);
  if (patch.status !== undefined) add('status', patch.status);
  if (!sets.length) return (await tx.query(`select ${RULE_COLUMNS} from rules where id = $1`, [id])).rows[0] ?? null;
  const r = await tx.query(`update rules set ${sets.join(', ')} where id = $1 returning ${RULE_COLUMNS}`, params);
  return r.rows[0] ?? null;
}

export async function deleteRule(tx: Tx, id: string): Promise<boolean> {
  return ((await tx.query('delete from rules where id = $1', [id])).rowCount ?? 0) > 0;
}

/** Approve drafts (agents start seeing them) and remove the ones not kept. */
export async function reviewDrafts(tx: Tx, keep: string[], discard: string[]): Promise<{ kept: number; discarded: number }> {
  const kept = keep.length
    ? ((await tx.query(`update rules set status = 'active' where status = 'draft' and id = any($1::uuid[])`, [keep])).rowCount ?? 0)
    : 0;
  const discarded = discard.length
    ? ((await tx.query(`delete from rules where status = 'draft' and id = any($1::uuid[])`, [discard])).rowCount ?? 0)
    : 0;
  return { kept, discarded };
}

/** Short id shown to agents next to each rule, so they can say which ones they followed. */
export function shortRuleId(id: string): string {
  return id.replace(/-/g, '').slice(0, 8);
}

/** Count that an agent followed these rules (full or short ids). Returns the rules found. */
export async function markRulesApplied(tx: Tx, ids: string[]): Promise<Rule[]> {
  const shorts = [
    ...new Set(ids.map((i) => i.trim().toLowerCase().replace(/-/g, '')).filter((i) => /^[0-9a-f]{6,32}$/.test(i))),
  ];
  if (!shorts.length) return [];
  const r = await tx.query(
    `update rules set applied_count = applied_count + 1, last_applied_at = now()
      where status = 'active' and exists (select 1 from unnest($1::text[]) s where replace(id::text, '-', '') like s || '%')
      returning ${RULE_COLUMNS}`,
    [shorts],
  );
  return r.rows;
}

const TOPIC_SECTIONS: [RuleCategory, RegExp][] = [
  ['integrations', /\b(stripe|payments?|checkout|subscriptions?|billing|auth|login|log in|sign[- ]?(in|up)|email|webhooks?|api|openai|anthropic|claude|supabase|firebase|database|db|storage|uploads?)\b/i],
  ['ui', /\b(ui|pages?|screens?|design|style|css|tailwind|layout|buttons?|forms?|components?|theme|colou?rs?|fonts?|mobile|responsive|dashboard)\b/i],
  ['structure', /\b(folders?|structure|files?|routes?|modules?|new project|scaffold|set ?up)\b/i],
  ['naming', /\b(names?|naming)\b/i],
  ['testing', /\b(tests?|testing)\b/i],
];
const STOP = new Set(['with', 'that', 'this', 'from', 'into', 'page', 'make', 'build', 'create', 'want', 'need', 'some', 'have', 'should', 'would', 'about', 'new', 'add', 'adding']);

/**
 * Playbook rules that bear on a piece of work ("add Stripe checkout", "new
 * settings page"): the sections the topic touches, plus any rule that shares a
 * word with it. Stack and guardrail rules always come along, since they apply
 * to all building work.
 */
export async function rulesForTopic(tx: Tx, topic: string, projectId?: string | null): Promise<Rule[]> {
  const all = (await listRules(tx, projectId ?? null)).filter((r) => projectId || !r.project_id);
  const sections = new Set<RuleCategory>(['stack', 'guardrail']);
  for (const [c, re] of TOPIC_SECTIONS) if (re.test(topic)) sections.add(c);
  const words = topic
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 3 && !STOP.has(w));
  return all.filter((r) => sections.has(r.category) || words.some((w) => r.rule.toLowerCase().includes(w)));
}

/** Best guess at a playbook section for a rule saved without one. */
export function guessCategory(rule: string): RuleCategory {
  const t = rule.toLowerCase();
  if (/^(never|don'?t|do not|ask before|always ask)\b/.test(t) || /\bnever\b/.test(t)) return 'guardrail';
  if (/\b(stripe|payments?|checkout|webhooks?|auth|login|email|supabase|firebase|openai|resend|clerk)\b/.test(t)) return 'integrations';
  if (/\b(tailwind|css|fonts?|colou?rs?|design|ui|buttons?|layout|mobile|responsive|dark mode|shadcn|icons?)\b/.test(t)) return 'ui';
  if (/\b(folders?|directory|file structure)\b/.test(t) || /\bsrc\//.test(t)) return 'structure';
  if (/\b(naming|camelcase|kebab-case|pascalcase|snake_case)\b/.test(t)) return 'naming';
  if (/\b(tests?|vitest|jest|playwright|lint)\b/.test(t)) return 'testing';
  if (/\b(typescript|react|next\.?js|vite|node|express|python|pnpm|npm|yarn|bun|framework)\b/.test(t)) return 'stack';
  if (/\b(commits?|branch|pull request|explain|ask me|plan)\b/.test(t)) return 'workflow';
  return 'general';
}

// ---------------------------------------------------------------------------
// Fix outcomes and check logging
// ---------------------------------------------------------------------------

export async function markFixOutcome(
  tx: Tx,
  userId: string,
  input: { lessonId: string; worked: boolean; notes?: string | null; projectId?: string | null; tool?: string | null },
): Promise<Lesson | null> {
  const lesson = await getLesson(tx, input.lessonId);
  if (!lesson) return null;
  await tx.query(
    `insert into fix_outcomes (user_id, lesson_id, project_id, worked, notes, tool) values ($1, $2, $3, $4, $5, $6)`,
    [userId, input.lessonId, input.projectId ?? lesson.project_id, input.worked, input.notes ? redact(input.notes) : null, input.tool ?? null],
  );
  return getLesson(tx, input.lessonId);
}

export async function logCheck(
  tx: Tx,
  userId: string,
  e: { tool: string; mcpTool: string; moment: Moment; projectId?: string | null; query?: string | null; resultCount?: number },
): Promise<void> {
  await tx.query(
    `insert into check_events (user_id, project_id, tool, mcp_tool, moment, query, result_count)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [userId, e.projectId ?? null, e.tool, e.mcpTool, e.moment, e.query ? redact(e.query).slice(0, 500) : null, e.resultCount ?? 0],
  );
}

// ---------------------------------------------------------------------------
// Project context (used at the start of a task)
// ---------------------------------------------------------------------------

export interface ProjectContext {
  project: Project;
  rules: Rule[];
  lessons: Lesson[];
  alerts: { title: string; body: string }[];
}

export async function getProjectContext(tx: Tx, project: Project, lessonLimit = 15): Promise<ProjectContext> {
  const rules = await listRules(tx, project.id);
  const lessons = (
    await tx.query(
      `select ${LESSON_COLUMNS} from lessons l left join projects p on p.id = l.project_id
        where l.project_id = $1 and l.status = 'active'
        order by (l.times_seen + l.fix_worked_count * 2 - l.fix_failed_count * 2) desc, l.last_seen_at desc
        limit $2`,
      [project.id, lessonLimit],
    )
  ).rows;
  const alerts = (
    await tx.query(
      `select title, body from alerts where status = 'open' and (project_id = $1 or project_id is null)
        order by created_at desc limit 5`,
      [project.id],
    )
  ).rows;
  return { project, rules, lessons, alerts };
}
