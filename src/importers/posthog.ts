// PostHog source: exceptions your users hit in the browser (PostHog error
// tracking, the $exception event), grouped by type and message, with how many
// people hit each one in the last day.
//
// Built from PostHog's query API docs (Dec 2026):
//   POST {host}/api/projects/{project_id}/query/
//   Authorization: Bearer <personal API key>   (needs the "Query Read" scope)
//   body { query: { kind: "HogQLQuery", query: "SELECT ..." }, name }
//   response { results: [[...row], ...], columns?: [...] }
//   Hosts: https://us.posthog.com, https://eu.posthog.com, or self-hosted.
// Exception events carry $exception_list (newer SDKs: [{type, value}]) or
// $exception_type / $exception_message (older SDKs); both are read.
// NEEDS LIVE CHECK: the HogQL property names on a real project.

import type { ProdError } from './production.js';

export function posthogHost(v: string | null | undefined): string {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s || s === 'us') return 'https://us.posthog.com';
  if (s === 'eu') return 'https://eu.posthog.com';
  const url = s.startsWith('http') ? s : `https://${s}`;
  return url.replace(/\/$/, '');
}

export const POSTHOG_EXCEPTIONS_SQL = `SELECT
  properties.$exception_list AS list,
  properties.$exception_type AS type,
  properties.$exception_message AS message,
  any(properties.$current_url) AS url,
  count() AS times,
  count(DISTINCT distinct_id) AS people,
  max(timestamp) AS last_seen
FROM events
WHERE event = '$exception' AND timestamp >= now() - INTERVAL 1 DAY
GROUP BY list, type, message
ORDER BY times DESC
LIMIT 50`;

function exceptionOf(list: unknown, type: unknown, message: unknown): { type: string; message: string } | null {
  let parsed: any = list;
  if (typeof list === 'string') {
    try {
      parsed = JSON.parse(list);
    } catch {
      parsed = null;
    }
  }
  const first = Array.isArray(parsed) ? parsed[0] : null;
  const t = String(first?.type ?? type ?? '').trim();
  const m = String(first?.value ?? first?.message ?? message ?? '').trim();
  if (!t && !m) return null;
  return { type: t || 'Error', message: m };
}

/** Browser noise that is not a bug in the app. */
const NOISE = /ResizeObserver loop|Script error\.?$|chrome-extension:|moz-extension:|safari-extension:|Non-Error promise rejection captured|NetworkError when attempting to fetch resource|Load failed$/i;

export async function fetchPosthogErrors(opts: { key: string; projectId: string; host?: string | null; fetchImpl?: typeof fetch; now?: Date }): Promise<ProdError[]> {
  const f = opts.fetchImpl ?? fetch;
  if (!isSafePosthogHost(opts.host)) throw new Error('PostHog address must be "us", "eu", or a public https address.');
  const host = posthogHost(opts.host);
  const res = await f(`${host}/api/projects/${encodeURIComponent(opts.projectId)}/query/`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${opts.key}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ query: { kind: 'HogQLQuery', query: POSTHOG_EXCEPTIONS_SQL }, name: 'StackMinder: exceptions in the last day' }),
  });
  if (res.status === 401 || res.status === 403) throw new Error('PostHog did not accept the key. Create a personal API key with the "Query Read" scope (Settings > Personal API keys).');
  if (res.status === 404) throw new Error('PostHog could not find that project. Check the project ID (Settings > Project) and the region (US or EU).');
  if (!res.ok) throw new Error(`PostHog returned ${res.status}`);
  const j: any = await res.json();
  const rows: any[] = Array.isArray(j?.results) ? j.results : [];
  const cols: string[] = Array.isArray(j?.columns) ? j.columns : ['list', 'type', 'message', 'url', 'times', 'people', 'last_seen'];
  const at = (row: any[], name: string) => row[cols.indexOf(name)];
  const out: ProdError[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const ex = exceptionOf(at(row, 'list'), at(row, 'type'), at(row, 'message'));
    if (!ex || NOISE.test(`${ex.type}: ${ex.message}`)) continue;
    const key = `${ex.type}:${ex.message}`.slice(0, 200);
    if (seen.has(key)) continue;
    seen.add(key);
    const times = Number(at(row, 'times')) || 1;
    const people = Number(at(row, 'people')) || 1;
    const page = String(at(row, 'url') ?? '').replace(/\?.*$/, '');
    out.push({
      ref: `posthog:${key}`,
      title: `${ex.type}: ${ex.message}`.slice(0, 160),
      errorText: `${ex.type}: ${ex.message}`.slice(0, 2000),
      body: `${people} ${people === 1 ? 'person' : 'people'} hit this in the browser ${times} time${times === 1 ? '' : 's'} in the last day${page ? `, for example on ${page}` : ''} (from PostHog).`,
      occurredAt: at(row, 'last_seen') ? new Date(String(at(row, 'last_seen'))).toISOString() : (opts.now ?? new Date()).toISOString(),
      count: times,
      url: `${host}/project/${opts.projectId}/error_tracking`,
    });
  }
  return out;
}

/** Region names or a public https address only, so the key is never sent to an internal address. */
export function isSafePosthogHost(v: string | null | undefined): boolean {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s || s === 'us' || s === 'eu') return true;
  let u: URL;
  try {
    u = new URL(s.startsWith('http') ? s : `https://${s}`);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
  const h = u.hostname;
  if (!h.includes('.') || /^[\d.]+$/.test(h) || h.includes(':') || /(^|\.)(localhost|local|internal|lan|home|corp)$/.test(h)) return false;
  return true;
}
