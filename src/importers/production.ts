// Shared pipeline for errors from live services (Supabase, Vercel, Stripe,
// GitHub Actions, forwarded alert emails). Same idea as the Sentry importer:
//
//  1. Each error is matched against the user's own memory. A match with a
//     fix raises a "known fix" alert ("Vercel build failed: you fixed this
//     in Recipes on Nov 3 by ...") and counts as a repeat bug caught.
//  2. Otherwise the built-in library is tried; a match raises an alert with
//     the general fix.
//  3. Errors with no fix are saved as open problems. When an agent later
//     saves the fix, it merges into the same lesson.
//
// Everything passes through runImport, so secrets are stripped and items
// already imported are skipped.

import { withUser, type Db } from '../db.js';
import { findSimilar, isStrongMatch, type Project } from '../core/memory.js';
import { normalizeError } from '../core/normalize.js';
import { searchLibrary } from '../library/library.js';
import { redact } from '../security/redact.js';
import { runImport, type ImportResult } from './runner.js';
import type { RawItem } from './types.js';
import { deliverChatAlerts } from '../chat/notify.js';

export type ProductionSource =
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

export const SOURCE_LABEL: Record<ProductionSource, string> = {
  supabase: 'Supabase',
  vercel: 'Vercel',
  stripe: 'Stripe',
  github_actions: 'GitHub Actions',
  email: 'An alert email',
  clerk: 'Clerk',
  resend: 'Resend',
  ai_models: 'The AI model check',
  firebase: 'Firebase',
  cloudflare: 'Cloudflare',
  netlify: 'Netlify',
  render: 'Render',
  railway: 'Railway',
  posthog: 'PostHog',
  betterstack: 'Better Stack',
  uptimerobot: 'UptimeRobot',
  crisp: 'A Crisp chat',
  intercom: 'An Intercom conversation',
  tally: 'A Tally bug report form',
};

export interface ProdError {
  /** Stable id, so the same error is never imported twice. */
  ref: string;
  /** One line for people, e.g. "Vercel build failed: Module not found". */
  title: string;
  /** The error text used for matching. */
  errorText: string;
  /** Context: where, how often, link. */
  body: string;
  occurredAt: string;
  url?: string;
  /** How many times it happened in the window. */
  count?: number;
}

const LINK_SCORE = 0.3;

export interface ProductionImportResult extends ImportResult {
  linked: { error: string; lessonId: string; lessonTitle: string }[];
  library: { error: string; fixId: string; title: string }[];
}

/** Collapse repeats of the same error (same normalized text) into one, keeping a count. */
export function groupErrors(errors: ProdError[]): ProdError[] {
  const by = new Map<string, ProdError>();
  for (const e of errors) {
    const key = normalizeError(e.errorText) || e.ref;
    const cur = by.get(key);
    if (!cur) by.set(key, { ...e, count: e.count ?? 1 });
    else {
      cur.count = (cur.count ?? 1) + (e.count ?? 1);
      if (e.occurredAt > cur.occurredAt) cur.occurredAt = e.occurredAt;
    }
  }
  return [...by.values()];
}

export async function runProductionImport(opts: {
  db: Db;
  userId: string;
  project: Project;
  source: ProductionSource;
  fetchErrors: () => Promise<ProdError[]>;
  /** Used to post alerts to Slack/Discord (tests pass a fake). */
  chatFetch?: typeof fetch;
}): Promise<ProductionImportResult> {
  const { db, userId, project, source } = opts;
  const label = SOURCE_LABEL[source];
  const linked: ProductionImportResult['linked'] = [];
  const library: ProductionImportResult['library'] = [];

  const result = await runImport({
    db,
    userId,
    projectId: project.id,
    source,
    fetchItems: async () => {
      const errors = groupErrors(await opts.fetchErrors()).map((e) => ({ ...e, title: redact(e.title), errorText: redact(e.errorText), body: redact(e.body) }));
      const unmatched: RawItem[] = [];
      await withUser(db, userId, async (tx) => {
        for (const e of errors) {
          const times = e.count && e.count > 1 ? ` (${e.count} times)` : '';
          const [best] = await findSimilar(tx, `${e.errorText}\n${e.title}`, { projectId: project.id, limit: 1, semantic: false });
          if (best && (best.score ?? 0) >= LINK_SCORE && best.fix && (await isStrongMatch(tx, best.id, e.errorText))) {
            linked.push({ error: e.title, lessonId: best.id, lessonTitle: best.title });
            await tx.query(`update lessons set last_seen_at = now(), times_seen = times_seen + 1 where id = $1`, [best.id]);
            const where = best.project_name && best.project_name !== project.name ? `, from ${best.project_name}` : '';
            await tx.query(
              `insert into alerts (user_id, project_id, kind, title, body, lesson_id, dedupe_key)
               values ($1, $2, 'production_match', $3, $4, $5, $6)
               on conflict (user_id, dedupe_key) do nothing`,
              [
                userId,
                project.id,
                `Known fix for a live error: ${e.title.slice(0, 120)}`,
                `${label} reported this in ${project.name}${times}. You fixed it before (${best.title}${where}): ${best.fix.slice(0, 300)}`,
                best.id,
                `${source}:${e.ref}:${best.id}`,
              ],
            );
            continue;
          }
          const [lib] = await searchLibrary(tx, e.errorText, 1);
          if (lib) {
            library.push({ error: e.title, fixId: lib.id, title: lib.title });
            await tx.query(
              `insert into alerts (user_id, project_id, kind, title, body, dedupe_key)
               values ($1, $2, 'production_match', $3, $4, $5)
               on conflict (user_id, dedupe_key) do nothing`,
              [
                userId,
                project.id,
                `Live error with a common fix: ${e.title.slice(0, 120)}`,
                `${label} reported this in ${project.name}${times}. StackMinder's library suggests (${lib.title}): ${lib.fix.slice(0, 300)}`,
                `${source}:${e.ref}:lib:${lib.id}`,
              ],
            );
          }
          unmatched.push({
            kind: 'production_error',
            lessonSource: source,
            ref: e.ref,
            title: e.title.slice(0, 200),
            body: `${e.body}${times}`,
            errorText: e.errorText,
            occurredAt: e.occurredAt,
            tool: source,
            url: e.url,
          });
        }
      });
      return unmatched;
    },
  });
  if (linked.length || library.length) {
    await deliverChatAlerts(db, userId, opts.chatFetch).catch((err) => console.warn('[chat] alert delivery failed:', err.message));
  }
  return { ...result, linked, library };
}

/** Pick the lines of a log that say what went wrong (for build and CI logs). */
export function errorLines(log: string, max = 12): string[] {
  const lines = log
    .split(/\r?\n/)
    .map((l) => l.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s?/, '').replace(/\u001b\[[0-9;]*m/g, '').trimEnd())
    .filter((l) => l.trim());
  const hits: string[] = [];
  for (let i = 0; i < lines.length && hits.length < max; i++) {
    const l = lines[i];
    if (/##\[error\]|error|exception|\bfail(s|ed|ure)?\b|panic|fatal|cannot find|not found|ERR!|✖|×/i.test(l) && !/^\s*(at|\d+\s*\|)\s/.test(l) && !/^\s*\d+ (passing|failing|errors?)\s*$/i.test(l)) {
      hits.push(l.replace(/##\[error\]/, '').trim().slice(0, 400));
    }
  }
  return [...new Set(hits)];
}
