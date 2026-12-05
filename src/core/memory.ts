// The memory engine. Every function runs inside withUser(), so row-level
// security limits it to the signed-in user's own rows. Used by the MCP
// server, the dashboard API and the importers.

import type { Tx } from '../db.js';
import { config } from '../config.js';
import { embedQuery, semanticEnabled, toVectorLiteral } from '../search/semantic.js';
import { effectivePlan, limitsFor, PlanLimitError } from '../plans.js';
import { errorTitle, normalizeError } from './normalize.js';

export type Moment = 'task_start' | 'error' | 'after_fix' | 'other';

export interface Project {
  id: string;
  name: string;
  description: string | null;
  github_repo: string | null;
  lovable_project_id: string | null;
  sentry_org: string | null;
  sentry_project: string | null;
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

export interface Rule {
  id: string;
  project_id: string | null;
  rule: string;
  reason: string | null;
  tool: string | null;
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
    `select p.id, p.name, p.description, p.github_repo, p.lovable_project_id, p.sentry_org, p.sentry_project, p.created_at,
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
    `select p.id, p.name, p.description, p.github_repo, p.lovable_project_id, p.sentry_org, p.sentry_project, p.created_at,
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
  const count = (await tx.query('select count(*)::int as n from projects where not archived and user_id = $1', [userId])).rows[0].n;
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
export async function saveLesson(tx: Tx, userId: string, input: SaveLessonInput): Promise<SaveLessonResult> {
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

export async function listRules(tx: Tx, projectId?: string | null): Promise<Rule[]> {
  const r = await tx.query(
    `select id, project_id, rule, reason, tool, created_at from rules
      where ${projectId ? '(project_id = $1 or project_id is null)' : 'true'}
      order by project_id nulls first, created_at`,
    projectId ? [projectId] : [],
  );
  return r.rows;
}

export async function saveRule(
  tx: Tx,
  userId: string,
  input: { rule: string; reason?: string | null; projectId?: string | null; tool?: string | null },
): Promise<Rule> {
  const existing = await tx.query(
    `select id, project_id, rule, reason, tool, created_at from rules
      where lower(rule) = lower($1) and project_id is not distinct from $2 limit 1`,
    [input.rule.trim(), input.projectId ?? null],
  );
  if (existing.rows[0]) return existing.rows[0];
  const r = await tx.query(
    `insert into rules (user_id, project_id, rule, reason, tool) values ($1, $2, $3, $4, $5)
     returning id, project_id, rule, reason, tool, created_at`,
    [userId, input.projectId ?? null, input.rule.trim().slice(0, 1000), input.reason ?? null, input.tool ?? null],
  );
  return r.rows[0];
}

export async function deleteRule(tx: Tx, id: string): Promise<boolean> {
  return ((await tx.query('delete from rules where id = $1', [id])).rowCount ?? 0) > 0;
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
    [userId, input.lessonId, input.projectId ?? lesson.project_id, input.worked, input.notes ?? null, input.tool ?? null],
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
    [userId, e.projectId ?? null, e.tool, e.mcpTool, e.moment, e.query?.slice(0, 500) ?? null, e.resultCount ?? 0],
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
