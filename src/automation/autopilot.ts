// Pro automation ("autopilot"):
//  - Auto-sync: once a day, import new history for projects that ask for it
//    (GitHub, Sentry, Lovable, whichever are set up). Imports skip anything
//    already imported, so a quiet day costs one or two API calls.
//  - Auto-push: once a week, refresh the lessons pull request for projects
//    that ask for it. No pull request is opened when nothing changed.
// Only for people on Pro or Team. Runs with each person's own tokens and
// their own row-level security, exactly like pressing the buttons.

import type { Client } from '@modelcontextprotocol/client';
import { withService, withUser, type Db } from '../db.js';
import { effectivePlan, hasFeature } from '../plans.js';
import { findProject, listRules, type Project } from '../core/memory.js';
import { getSecret } from '../integrations/secrets.js';
import { connectLovable } from '../integrations/lovable.js';
import { runImport } from '../importers/runner.js';
import { fetchGithubHistory } from '../importers/github.js';
import { fetchLovableHistory } from '../importers/lovable.js';
import { runSentryImport } from '../importers/sentry.js';
import { runProductionImport, SOURCE_LABEL } from '../importers/production.js';
import { configuredSources, productionFetcher } from '../importers/sources.js';
import { packLessons } from '../packs/contextPack.js';
import { openLessonsPullRequest, renderManagedBlock, type TargetFile } from '../packs/pushMode.js';

export interface AutopilotDeps {
  fetchImpl?: typeof fetch;
  lovableClient?: (userId: string) => Promise<Client>;
}

const HOUR = 3_600_000;

interface Due {
  id: string;
  user_id: string;
}

async function due(db: Db, column: 'auto_sync' | 'auto_push', last: string, minAgeMs: number, now: Date): Promise<Due[]> {
  const cond = column === 'auto_sync' ? 'p.auto_sync' : 'p.auto_push_file is not null';
  return (
    await db.query(
      `select p.id, p.user_id from projects p
        where ${cond} and not p.archived and (p.${last} is null or p.${last} < $1)
        order by p.${last} nulls first limit 200`,
      [new Date(now.getTime() - minAgeMs)],
    )
  ).rows;
}

export interface SyncResult {
  projectId: string;
  skipped?: string;
  github?: number;
  sentry?: number;
  lovable?: number;
  /** New open problems per live-error source (Supabase, Vercel, Stripe, GitHub Actions). */
  live?: Record<string, number>;
  errors: string[];
}

/** Import new history for one project, from every source it has set up. */
export async function syncProject(db: Db, userId: string, project: Project, deps: AutopilotDeps = {}): Promise<SyncResult> {
  const out: SyncResult = { projectId: project.id, errors: [] };
  if (project.github_repo) {
    const token = await getSecret(db, userId, 'github');
    if (token) {
      try {
        const r = await runImport({ db, userId, projectId: project.id, source: 'github', fetchItems: () => fetchGithubHistory({ repo: project.github_repo!, token, fetchImpl: deps.fetchImpl }) });
        out.github = r.lessonsCreated;
      } catch (err) {
        out.errors.push(`GitHub: ${(err as Error).message}`);
      }
    }
  }
  if (project.sentry_org && project.sentry_project) {
    const token = await getSecret(db, userId, 'sentry');
    if (token) {
      try {
        out.sentry = (await runSentryImport({ db, userId, project, token, fetchImpl: deps.fetchImpl })).lessonsCreated;
      } catch (err) {
        out.errors.push(`Sentry: ${(err as Error).message}`);
      }
    }
  }
  if (project.lovable_project_id && (await getSecret(db, userId, 'lovable'))) {
    try {
      const r = await runImport({
        db,
        userId,
        projectId: project.id,
        source: 'lovable',
        fetchItems: async () => {
          const client = await (deps.lovableClient ?? ((u) => connectLovable(db, u, deps.fetchImpl)))(userId);
          try {
            return await fetchLovableHistory({ client, projectId: project.lovable_project_id! });
          } finally {
            await client.close().catch(() => {});
          }
        },
      });
      out.lovable = r.lessonsCreated;
    } catch (err) {
      out.errors.push(`Lovable: ${(err as Error).message}`);
    }
  }
  // Live errors: matched to known fixes overnight, so the morning digest and
  // dashboard say "this production error is one you already fixed".
  for (const source of configuredSources(project)) {
    try {
      const fetchErrors = await productionFetcher(db, userId, project, source, deps.fetchImpl);
      if (typeof fetchErrors === 'string') continue; // not connected
      const r = await runProductionImport({ db, userId, project, source, fetchErrors });
      (out.live ??= {})[source] = r.lessonsCreated;
    } catch (err) {
      out.errors.push(`${SOURCE_LABEL[source]}: ${(err as Error).message}`);
    }
  }
  return out;
}

/** Daily: auto-sync every project that asks for it (Pro and Team only). */
export async function runAutoSync(db: Db, now = new Date(), deps: AutopilotDeps = {}): Promise<SyncResult[]> {
  const results: SyncResult[] = [];
  for (const d of await due(db, 'auto_sync', 'last_auto_sync_at', 20 * HOUR, now)) {
    await db.query('update projects set last_auto_sync_at = $2 where id = $1', [d.id, now]);
    const { plan, project } = await withUser(db, d.user_id, async (tx) => ({ plan: await effectivePlan(tx, d.user_id), project: await findProject(tx, d.id) }));
    if (!project) continue;
    if (!hasFeature(plan, 'auto_sync')) {
      results.push({ projectId: d.id, skipped: 'plan', errors: [] });
      continue;
    }
    results.push(await syncProject(db, d.user_id, project, deps));
  }
  return results;
}

export interface PushResult {
  projectId: string;
  skipped?: string;
  prUrl?: string;
  unchanged?: boolean;
  error?: string;
}

/** Weekly: refresh the lessons pull request for projects that ask for it. */
export async function runAutoPush(db: Db, now = new Date(), deps: AutopilotDeps = {}): Promise<PushResult[]> {
  const results: PushResult[] = [];
  const rows = await due(db, 'auto_push', 'last_auto_push_at', 6 * 24 * HOUR, now);
  for (const d of rows) {
    await db.query('update projects set last_auto_push_at = $2 where id = $1', [d.id, now]);
    const data = await withUser(db, d.user_id, async (tx) => {
      const project = await findProject(tx, d.id);
      const file = (await tx.query('select auto_push_file from projects where id = $1', [d.id])).rows[0]?.auto_push_file as TargetFile | null;
      return project ? { plan: await effectivePlan(tx, d.user_id), project, file, rules: await listRules(tx, project.id), lessons: await packLessons(tx, project.id, 30) } : null;
    });
    if (!data?.file || !data.project.github_repo) continue;
    if (!hasFeature(data.plan, 'auto_push')) {
      results.push({ projectId: d.id, skipped: 'plan' });
      continue;
    }
    if (!data.lessons.length && !data.rules.length) {
      results.push({ projectId: d.id, skipped: 'empty' });
      continue;
    }
    const token = await getSecret(db, d.user_id, 'github');
    if (!token) {
      results.push({ projectId: d.id, skipped: 'no_github' });
      continue;
    }
    try {
      const r = await openLessonsPullRequest({
        token,
        repo: data.project.github_repo,
        targetFile: data.file,
        block: renderManagedBlock(data.rules, data.lessons, now.toISOString().slice(0, 10)),
        projectName: data.project.name,
        lessonCount: data.lessons.length,
        fetchImpl: deps.fetchImpl,
      });
      if (r.unchanged) {
        results.push({ projectId: d.id, unchanged: true });
        continue;
      }
      await withService(db, (tx) =>
        tx.query(
          `insert into push_requests (user_id, project_id, repo, target_file, branch, pr_number, pr_url, lesson_count)
           values ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [d.user_id, d.id, data.project.github_repo, data.file, r.branch, r.prNumber, r.prUrl, data.lessons.length],
        ),
      );
      results.push({ projectId: d.id, prUrl: r.prUrl });
    } catch (err) {
      const msg = (err as Error).message.slice(0, 500);
      await withService(db, (tx) =>
        tx.query(
          `insert into push_requests (user_id, project_id, repo, target_file, branch, status, error) values ($1, $2, $3, $4, '', 'failed', $5)`,
          [d.user_id, d.id, data.project.github_repo, data.file, msg],
        ),
      );
      results.push({ projectId: d.id, error: msg });
    }
  }
  return results;
}
