// Sentry importer: pulls a project's production errors and links each one
// to a fix StackMinder already knows. Errors with no known fix are saved as
// "open" lessons (no fix yet); when an agent later saves the fix, it merges
// into the same lesson.
//
// Built from Sentry's API docs (Organization Issues endpoint):
// GET /api/0/organizations/{org}/issues/?project=...  NEEDS LIVE CHECK.

import { deliverChatAlerts } from '../chat/notify.js';
import { config } from '../config.js';
import { withUser, type Db } from '../db.js';
import { findSimilar, isStrongMatch, type Project } from '../core/memory.js';
import { runImport, type ImportResult } from './runner.js';
import type { RawItem } from './types.js';

export interface SentryIssue {
  id: string;
  shortId?: string;
  title: string;
  culprit?: string;
  permalink?: string;
  count?: string | number;
  userCount?: number;
  firstSeen?: string;
  lastSeen?: string;
  level?: string;
  status?: string;
  metadata?: { type?: string; value?: string; title?: string; filename?: string; function?: string };
}

const MAX_PAGES = 2;
const LINK_SCORE = 0.3;

export const sentryApiBase = () => (process.env.SENTRY_API_URL || 'https://sentry.io').replace(/\/$/, '');

function nextFromLink(link: string | null): string | null {
  // Sentry pagination: Link: <url>; rel="next"; results="true"; cursor="..."
  if (!link) return null;
  for (const part of link.split(',')) {
    if (/rel="next"/.test(part) && /results="true"/.test(part)) {
      const m = /<([^>]+)>/.exec(part);
      if (m) return m[1];
    }
  }
  return null;
}

export async function fetchSentryIssues(opts: {
  token: string;
  org: string;
  project: string;
  fetchImpl?: typeof fetch;
}): Promise<SentryIssue[]> {
  const f = opts.fetchImpl ?? fetch;
  const qs = new URLSearchParams({
    project: opts.project,
    statsPeriod: `${config.importWindowDays}d`,
    query: '',
    sort: 'freq',
    limit: '100',
  });
  let url: string | null = `${sentryApiBase()}/api/0/organizations/${encodeURIComponent(opts.org)}/issues/?${qs}`;
  const out: SentryIssue[] = [];
  for (let page = 0; url && page < MAX_PAGES; page++) {
    const res: Response = await f(url, { headers: { Authorization: `Bearer ${opts.token}`, Accept: 'application/json' } });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Sentry returned ${res.status}${body ? `: ${body.slice(0, 200)}` : ''}`);
    }
    out.push(...((await res.json()) as SentryIssue[]));
    url = nextFromLink(res.headers.get('link'));
  }
  return out.filter((i) => !i.level || i.level === 'error' || i.level === 'fatal');
}

export function issueErrorText(i: SentryIssue): string {
  const m = i.metadata ?? {};
  if (m.type && m.value) return `${m.type}: ${m.value}`;
  return m.value || m.title || i.title;
}

export function issueToRawItem(i: SentryIssue): RawItem {
  const events = Number(i.count ?? 0);
  const users = i.userCount ?? 0;
  return {
    kind: 'sentry_issue',
    ref: `sentry:${i.id}`,
    title: i.title.slice(0, 200),
    body: `Production error${i.culprit ? ` in ${i.culprit}` : ''}: ${events} event${events === 1 ? '' : 's'}, ${users} user${users === 1 ? '' : 's'} affected${i.status ? `, status ${i.status}` : ''}.${i.permalink ? ` ${i.permalink}` : ''}`,
    errorText: issueErrorText(i),
    occurredAt: i.lastSeen ?? i.firstSeen ?? new Date().toISOString(),
    tool: 'sentry',
    url: i.permalink,
  };
}

export interface SentryImportResult extends ImportResult {
  linked: { issue: string; lessonId: string; lessonTitle: string }[];
}

export async function runSentryImport(opts: {
  db: Db;
  userId: string;
  project: Project;
  token: string;
  fetchImpl?: typeof fetch;
}): Promise<SentryImportResult> {
  const { db, userId, project } = opts;
  const linked: SentryImportResult['linked'] = [];

  const result = await runImport({
    db,
    userId,
    projectId: project.id,
    source: 'sentry',
    fetchItems: async () => {
      const issues = await fetchSentryIssues({ token: opts.token, org: project.sentry_org!, project: project.sentry_project!, fetchImpl: opts.fetchImpl });
      const unmatched: RawItem[] = [];
      await withUser(db, userId, async (tx) => {
        for (const issue of issues) {
          const text = issueErrorText(issue);
          const [best] = await findSimilar(tx, `${text}\n${issue.title}`, { projectId: project.id, limit: 1, semantic: false });
          if (best && (best.score ?? 0) >= LINK_SCORE && best.fix && best.source !== 'sentry' && (await isStrongMatch(tx, best.id, text))) {
            linked.push({ issue: issue.title, lessonId: best.id, lessonTitle: best.title });
            await tx.query(`update lessons set last_seen_at = now(), times_seen = times_seen + 1 where id = $1`, [best.id]);
            const events = Number(issue.count ?? 0);
            await tx.query(
              `insert into alerts (user_id, project_id, kind, title, body, lesson_id, dedupe_key)
               values ($1, $2, 'production_match', $3, $4, $5, $6)
               on conflict (user_id, dedupe_key) do nothing`,
              [
                userId,
                project.id,
                `Production error has a known fix: ${issue.title.slice(0, 120)}`,
                `Sentry shows ${events} event${events === 1 ? '' : 's'} in ${project.name}. StackMinder already knows a fix (${best.title}${
                  best.project_name && best.project_name !== project.name ? `, from ${best.project_name}` : ''
                }): ${best.fix.slice(0, 300)}`,
                best.id,
                `sentry:${issue.id}:${best.id}`,
              ],
            );
          } else {
            unmatched.push(issueToRawItem(issue));
          }
        }
      });
      return unmatched;
    },
  });
  if (linked.length) await deliverChatAlerts(db, userId).catch((err) => console.warn('[chat] alert delivery failed:', err.message));
  return { ...result, linked };
}
