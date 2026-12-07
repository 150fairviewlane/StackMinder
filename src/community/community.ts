// Community fix library: anonymized fixes from people who opted in
// (Account > "Share my fixes anonymously"). Off by default.
//
// What is shared: the error pattern (already normalized: numbers, ids,
// paths and quoted values are stripped by normalizeError) and the fix text,
// scrubbed again here: secrets and personal details (redact.ts), links
// (except well-known docs sites), the person's project names, GitHub
// owner/repo names and email domains. Nothing else: no user, project or
// lesson id ever leaves the server, and an error only shows up for others
// once at least 3 different builders have hit it (k-anonymity, enforced in
// the database function search_community).

import type { Db, Tx } from '../db.js';
import { normalizeError } from '../core/normalize.js';
import { redact } from '../security/redact.js';

export const minBuilders = () => Math.max(3, Number(process.env.COMMUNITY_MIN_BUILDERS) || 3);

const DOCS_HOSTS =
  /^(?:[a-z0-9-]+\.)*(supabase\.com|stripe\.com|vercel\.com|nextjs\.org|react\.dev|developer\.mozilla\.org|nodejs\.org|github\.com\/[^/]+\/[^/]+\/(?:issues|discussions)|docs\.[a-z0-9.-]+|firebase\.google\.com|cloud\.google\.com|developers\.cloudflare\.com|resend\.com|clerk\.com|platform\.openai\.com|platform\.claude\.com|docs\.anthropic\.com|replit\.com\/docs|docs\.lovable\.dev|stackoverflow\.com)(\/|$)/i;

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Scrub a text for sharing with other people. */
export function anonymize(text: string, projectNames: string[] = []): string {
  let t = redact(text ?? '');
  // Links: keep docs sites, drop everything else (it could be the person's app).
  t = t.replace(/\bhttps?:\/\/[^\s)>\]"']+/gi, (url) => (DOCS_HOSTS.test(url.replace(/^https?:\/\//i, '')) ? url : '[link]'));
  // Bare domains like myshop.app or acme-studio.vercel.app.
  t = t.replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:vercel\.app|netlify\.app|replit\.app|repl\.co|lovable\.app|pages\.dev|workers\.dev|fly\.dev|onrender\.com|up\.railway\.app|supabase\.co)\b/gi, '[app address]');
  // owner/repo
  t = t.replace(/\b(?:github\.com\/)?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.git\b/g, '[repo]');
  // The person's own project names.
  for (const n of projectNames.filter((x) => x && x.trim().length >= 3)) {
    t = t.replace(new RegExp(`\\b${escapeRe(n.trim())}\\b`, 'gi'), '[project]');
  }
  return t.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, 800);
}

/** Lessons worth sharing: a real error pattern and a real fix, written by the person (not demo or library). */
const ELIGIBLE = `l.status = 'active' and length(l.error_signature) >= 12 and length(l.fix) >= 15
  and l.source not in ('library', 'demo') and l.fix_failed_count <= l.fix_worked_count`;

/** Share (or refresh) the eligible lessons of one person who opted in. */
export async function syncContributions(db: Db, userId: string, opts: { sinceDays?: number } = {}): Promise<number> {
  const prof = (await db.query(`select share_fixes from profiles where id = $1`, [userId])).rows[0];
  if (!prof?.share_fixes) {
    await db.query(`delete from community_contributions where user_id = $1`, [userId]);
    return 0;
  }
  const names = (await db.query(`select name from projects where user_id = $1`, [userId])).rows.map((r) => String(r.name));
  const since = opts.sinceDays ? `and l.updated_at > now() - interval '${Math.floor(opts.sinceDays)} days'` : '';
  const lessons = (
    await db.query(
      `select l.id, l.title, l.error_signature, l.fix, l.fix_worked_count, l.problem
         from lessons l where l.user_id = $1 and ${ELIGIBLE} ${since}
        order by l.updated_at desc limit 2000`,
      [userId],
    )
  ).rows;
  let n = 0;
  for (const l of lessons) {
    // The headline others see: no file paths, ids or quoted values either.
    const headline = anonymize(String(l.problem || l.title).split('\n')[0], names)
      .replace(/(?:[A-Za-z]:)?(?:[.~]?[\\/][\w@.\-]+)+(?:\.\w+)?(?::\d+)*/g, '<path>')
      .replace(/(["'`])(?:(?!\1).){1,80}\1/g, '"…"')
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
      .slice(0, 200);
    const fix = anonymize(String(l.fix), names);
    if (fix.length < 15) continue;
    await db.query(
      `insert into community_contributions (lesson_id, user_id, error_signature, error_headline, fix, worked, updated_at)
       values ($1, $2, $3, $4, $5, $6, now())
       on conflict (lesson_id) do update set error_signature = excluded.error_signature, error_headline = excluded.error_headline,
         fix = excluded.fix, worked = excluded.worked, updated_at = now()`,
      [l.id, userId, l.error_signature, headline, fix, Number(l.fix_worked_count) > 0],
    );
    n++;
  }
  return n;
}

/** Daily: refresh contributions for everyone who opted in. */
export async function syncAllContributions(db: Db): Promise<{ users: number; shared: number }> {
  const users = (await db.query(`select id from profiles where share_fixes`)).rows as { id: string }[];
  let shared = 0;
  for (const u of users) {
    try {
      shared += await syncContributions(db, u.id, { sinceDays: 3 });
    } catch (err) {
      console.warn('[community] sync failed for one user:', (err as Error).message);
    }
  }
  return { users: users.length, shared };
}

export async function setSharing(db: Db, userId: string, on: boolean): Promise<number> {
  await db.query(`update profiles set share_fixes = $2 where id = $1`, [userId, on]);
  return syncContributions(db, userId);
}

export interface CommunityHit {
  headline: string;
  /** null when the reader doesn't share their own fixes (give-to-get). */
  fix: string | null;
  /** True when a fix exists but the reader must share to see it. */
  locked: boolean;
  builders: number;
  worked: number;
}

/**
 * What other builders did about this error (only errors 3+ builders hit).
 * Give-to-get: the database only returns the fix to people who share their
 * own fixes; others get a locked hit (headline and counts only).
 */
export async function searchCommunity(tx: Tx, errorText: string): Promise<CommunityHit | null> {
  const sig = normalizeError(errorText);
  if (!sig || sig.length < 12) return null;
  const r = await tx.query(`select * from search_community($1, $2, 1)`, [sig, minBuilders()]);
  const row = r.rows[0];
  if (!row?.error_headline) return null;
  return { headline: row.error_headline, fix: row.fix ?? null, locked: !row.fix, builders: row.builders, worked: row.worked };
}

export function formatCommunity(h: CommunityHit): string {
  if (h.locked || !h.fix)
    return `From the StackMinder community (anonymous): ${h.builders} builders hit this${h.worked ? `, and ${h.worked} confirmed a fix worked` : ''}. Community fixes are shared give-to-get: the user can turn on "Share my fixes anonymously" on the StackMinder Account page to see what worked. Tell the user this in one line.`;
  return `From the StackMinder community (anonymous): ${h.builders} builders hit this${h.worked ? `, and ${h.worked} confirmed a fix worked` : ''}. What worked: ${h.fix}`;
}
