// Runs one import: fetch raw history, skip what was already imported,
// extract lessons in batches, save them, and record the run.

import { withService, withUser, type Db } from '../db.js';
import { saveLesson } from '../core/memory.js';
import { defaultExtractor, type Extractor } from '../extraction/extract.js';
import { PlanLimitError } from '../plans.js';
import type { RawItem, RawKind } from './types.js';
import { scheduleEmbedding } from '../search/semantic.js';
import { redact } from '../security/redact.js';

export type ImportSource =
  | 'github'
  | 'lovable'
  | 'sentry'
  | 'supabase'
  | 'vercel'
  | 'stripe'
  | 'github_actions'
  | 'email'
  | 'clerk'
  | 'resend'
  | 'ai_models'
  | 'firebase'
  | 'cloudflare'
  | 'netlify'
  | 'render'
  | 'railway'
  | 'posthog'
  | 'betterstack'
  | 'uptimerobot'
  | 'crisp'
  | 'intercom'
  | 'tally';

const LESSON_SOURCE: Record<RawKind, string> = {
  commit: 'github',
  replit_md: 'replit_md',
  agent_memory: 'replit_memory',
  lovable_message: 'lovable',
  lovable_edit: 'lovable',
  sentry_issue: 'sentry',
  production_error: 'email', // overridden by RawItem.lessonSource
};

export interface ImportResult {
  runId: string;
  itemsSeen: number;
  newItems: number;
  lessonsCreated: number;
  lessonsMerged: number;
  stoppedByLimit?: string;
}

export async function runImport(opts: {
  db: Db;
  userId: string;
  projectId: string;
  source: ImportSource;
  fetchItems: () => Promise<RawItem[]>;
  extractor?: Extractor;
}): Promise<ImportResult> {
  const { db, userId, projectId, source } = opts;
  const runId = await withService(db, async (tx) =>
    (
      await tx.query(`insert into import_runs (user_id, project_id, source) values ($1, $2, $3) returning id`, [
        userId,
        projectId,
        source,
      ])
    ).rows[0].id as string,
  );

  try {
    // Clean secrets out of raw history before it goes anywhere (AI model included).
    const items = (await opts.fetchItems()).map((i) => ({
      ...i,
      title: redact(i.title),
      body: redact(i.body),
      diff: i.diff ? redact(i.diff) : i.diff,
      errorText: i.errorText ? redact(i.errorText) : i.errorText,
    }));

    // Skip items imported before, so the AI is never paid twice for the same thing.
    const refs = items.map((i) => i.ref);
    const known = await withUser(db, userId, async (tx) => {
      if (!refs.length) return new Set<string>();
      const r = await tx.query(
        `select distinct regexp_replace(source_ref, '~[0-9]+$', '') as ref from lessons
          where source_ref is not null and regexp_replace(source_ref, '~[0-9]+$', '') = any($1::text[])`,
        [refs],
      );
      return new Set<string>(r.rows.map((x) => x.ref));
    });
    const fresh = items.filter((i) => !known.has(i.ref));
    const kindByRef = new Map(fresh.map((i) => [i.ref, i.kind]));
    const sourceByRef = new Map(fresh.map((i) => [i.ref, i.lessonSource ?? LESSON_SOURCE[i.kind]]));

    const extracted = fresh.length ? await (opts.extractor ?? defaultExtractor())(fresh) : [];

    let created = 0;
    let merged = 0;
    let stoppedByLimit: string | undefined;
    await withUser(db, userId, async (tx) => {
      for (const l of extracted) {
        const baseRef = l.ref.replace(/~\d+$/, '');
        const kind = kindByRef.get(baseRef) ?? 'commit';
        try {
          const res = await saveLesson(tx, userId, {
            projectId,
            title: l.title,
            problem: l.problem,
            errorMessage: l.errorMessage,
            fix: l.fix,
            tags: l.tags,
            tool: l.tool,
            source: sourceByRef.get(baseRef) ?? LESSON_SOURCE[kind],
            sourceRef: l.ref,
            occurredAt: l.occurredAt,
            extractedBy: l.extractedBy,
          });
          if (res.created) created++;
          else merged++;
        } catch (err) {
          if (err instanceof PlanLimitError) {
            stoppedByLimit = err.message;
            break;
          }
          throw err;
        }
      }
    });

    await withService(db, (tx) =>
      tx.query(
        `update import_runs set status = 'done', items_seen = $2, lessons_created = $3, error = $4, finished_at = now() where id = $1`,
        [runId, items.length, created, stoppedByLimit ?? null],
      ),
    );
    scheduleEmbedding(opts.db, 1000);
    return { runId, itemsSeen: items.length, newItems: fresh.length, lessonsCreated: created, lessonsMerged: merged, stoppedByLimit };
  } catch (err) {
    await withService(db, (tx) =>
      tx.query(`update import_runs set status = 'failed', error = $2, finished_at = now() where id = $1`, [
        runId,
        (err as Error).message.slice(0, 500),
      ]),
    );
    throw err;
  }
}
