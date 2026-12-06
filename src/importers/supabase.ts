// Supabase source: errors from the project's logs (database, Edge Functions,
// auth) and its security advisor, through the Supabase Management API with a
// personal access token (sbp_...).
//
// Built from the Management API docs (Dec 2026):
//   GET /v1/projects/{ref}/analytics/endpoints/logs?sql=...&iso_timestamp_start=...&iso_timestamp_end=...
//     ClickHouse SQL over one "logs" table (columns: timestamp, event_message,
//     source_name, log_attributes). The window may be at most 24 hours.
//     Token permission: analytics_logs_read.
//   GET /v1/projects/{ref}/advisors/security  (lints: name, title, level, detail, remediation, cache_key)
// NEEDS LIVE CHECK: exact column values (source_name), timestamp format and
// advisors response shape.

import crypto from 'node:crypto';
import type { ProdError } from './production.js';

export const supabaseApiBase = () => (process.env.SUPABASE_API_URL || 'https://api.supabase.com').replace(/\/$/, '');

const SOURCES = ['postgres_logs', 'function_logs', 'auth_logs', 'function_edge_logs', 'storage_logs', 'realtime_logs'];
const ERROR_RE = '(?i)(error|fatal|panic|exception|violates|denied|failed|timed out|timeout|uncaught|unhandled)';

export function supabaseLogQuery(): string {
  return `SELECT timestamp, event_message, source_name FROM logs
WHERE source_name IN (${SOURCES.map((s) => `'${s}'`).join(', ')})
  AND match(event_message, '${ERROR_RE}')
ORDER BY timestamp DESC
LIMIT 500`;
}

const PLACE: Record<string, string> = {
  postgres_logs: 'database',
  function_logs: 'Edge Function',
  function_edge_logs: 'Edge Function',
  auth_logs: 'sign-in (Auth)',
  storage_logs: 'Storage',
  realtime_logs: 'Realtime',
};

function toIso(ts: unknown): string {
  if (typeof ts === 'number') {
    // Supabase log timestamps are microseconds since 1970.
    const ms = ts > 1e14 ? ts / 1000 : ts > 1e11 ? ts : ts * 1000;
    return new Date(ms).toISOString();
  }
  const d = new Date(String(ts ?? ''));
  return isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

function firstLine(msg: string): string {
  // Auth and function logs are often JSON lines; use their message field.
  try {
    const j = JSON.parse(msg);
    const m = j.msg ?? j.message ?? j.error ?? j.event_message;
    if (typeof m === 'string' && m) return m;
  } catch {
    /* plain text */
  }
  return msg.split('\n')[0];
}

async function call(f: typeof fetch, token: string, path: string): Promise<any> {
  const res = await f(`${supabaseApiBase()}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Supabase returned ${res.status}${body ? `: ${body.slice(0, 200)}` : ''}`);
  }
  return res.json();
}

export async function fetchSupabaseErrors(opts: { token: string; projectRef: string; fetchImpl?: typeof fetch; now?: Date }): Promise<ProdError[]> {
  const f = opts.fetchImpl ?? fetch;
  const ref = encodeURIComponent(opts.projectRef);
  const end = opts.now ?? new Date();
  const start = new Date(end.getTime() - 24 * 3_600_000 + 60_000); // just under the 24-hour maximum
  const qs = new URLSearchParams({ sql: supabaseLogQuery(), iso_timestamp_start: start.toISOString(), iso_timestamp_end: end.toISOString() });
  const logs = await call(f, opts.token, `/v1/projects/${ref}/analytics/endpoints/logs?${qs}`);
  if (logs?.error) throw new Error(`Supabase logs query failed: ${typeof logs.error === 'string' ? logs.error : logs.error.message ?? 'unknown error'}`);
  const out: ProdError[] = [];
  for (const row of (logs?.result ?? []) as { timestamp: unknown; event_message?: string; source_name?: string }[]) {
    const msg = firstLine(String(row.event_message ?? '')).trim();
    if (!msg) continue;
    const where = PLACE[row.source_name ?? ''] ?? 'project';
    out.push({
      ref: `supabase:${opts.projectRef}:${crypto.createHash('sha1').update(msg.replace(/\d+/g, '#')).digest('hex').slice(0, 16)}`,
      title: `Supabase ${where} error: ${msg.slice(0, 140)}`,
      errorText: msg.slice(0, 1000),
      body: `Supabase ${where} logged this error in the last 24 hours.`,
      occurredAt: toIso(row.timestamp),
      url: `https://supabase.com/dashboard/project/${opts.projectRef}/logs/explorer`,
    });
  }

  // Security advisor: problems like "RLS disabled on a public table".
  try {
    const adv = await call(f, opts.token, `/v1/projects/${ref}/advisors/security`);
    for (const l of (adv?.lints ?? []) as { name?: string; title?: string; level?: string; detail?: string; description?: string; remediation?: string; cache_key?: string }[]) {
      if (l.level && !['ERROR', 'WARN'].includes(l.level.toUpperCase())) continue;
      const text = `${l.title ?? l.name ?? 'Security advisor warning'}: ${l.detail ?? l.description ?? ''}`.trim();
      out.push({
        ref: `supabase-advisor:${opts.projectRef}:${l.cache_key ?? l.name ?? text.slice(0, 60)}`,
        title: `Supabase security advisor: ${(l.title ?? l.name ?? '').slice(0, 140)}`,
        errorText: text.slice(0, 1000),
        body: `Supabase's security advisor flagged this (${(l.level ?? 'WARN').toLowerCase()}).${l.remediation ? ` How to fix: ${l.remediation}` : ''}`,
        occurredAt: end.toISOString(),
        url: `https://supabase.com/dashboard/project/${opts.projectRef}/advisors/security`,
      });
    }
  } catch (err) {
    // Advisors are a bonus; logs still count.
    console.warn('[supabase] advisors unavailable:', (err as Error).message);
  }
  return out;
}
