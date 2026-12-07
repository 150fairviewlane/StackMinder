// Clerk source: sign-in and sign-up flows that failed for a reason that
// points at the app's setup (wrong domain, missing redirect, bot protection
// blocking real people, OAuth provider misconfigured...), through Clerk's
// Backend API with the instance's secret key (sk_live_/sk_test_).
//
// Built from Clerk's Application Logs docs (Backend API, Oct/Nov 2026):
//   GET https://api.clerk.com/v1/logs?group_type=sign_in&status=failed&limit=100
//     Grouped view (default): one item per sign-in or sign-up flow, with
//     group_type, status ("completed" | "failed"), event_count, events,
//     first_event, subject. Failure event types: sign_in.failed,
//     sign_up.failed, sign_in.rejected, sign_up.rejected.
//   Results only go back as far as the plan's retention period.
// NEEDS LIVE CHECK: the exact names of the timestamp and error fields inside
// events (the docs do not show a full example), so the reader below accepts
// several likely spellings.

import type { ProdError } from './production.js';

export const clerkApiBase = () => (process.env.CLERK_API_URL || 'https://api.clerk.com').replace(/\/$/, '');

/**
 * Failures that are normal user behaviour (wrong password, wrong code,
 * unknown email...). They are not bugs, so they are skipped. Anything else
 * that fails is reported.
 */
const USER_MISTAKES =
  /password_incorrect|form_password|identifier_not_found|form_identifier|code_incorrect|verification_failed|verification_expired|form_code|too_many_requests|user_locked|session_exists|identifier_exists|form_param|already_signed_in|not_allowed_access|oauth_access_denied|form_username|pwned|password_length|password_validation/i;

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function when(o: any): string | null {
  const v = o?.timestamp ?? o?.created_at ?? o?.occurred_at ?? o?.started_at ?? o?.time;
  if (v == null) return null;
  const d = typeof v === 'number' ? new Date(v < 1e12 ? v * 1000 : v) : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** The error code and message of a failed flow, wherever Clerk put them. */
export function clerkFailure(group: any): { code: string; message: string; type: string } | null {
  const events: any[] = [group?.first_event, ...(Array.isArray(group?.events) ? group.events : [])].filter(Boolean);
  const failed = events.find((e) => /\.(failed|rejected)$/.test(str(e?.type ?? e?.event_type))) ?? (group?.status === 'failed' ? events[events.length - 1] ?? group : null);
  if (!failed) return null;
  const d = failed.data ?? failed.payload ?? failed;
  const err = d?.error ?? (Array.isArray(d?.errors) ? d.errors[0] : null) ?? d?.reason ?? null;
  const code = str(err?.code ?? d?.error_code ?? d?.reason_code ?? (typeof err === 'string' ? err : '')) || str(failed.type ?? failed.event_type) || 'failed';
  const message = str(err?.long_message ?? err?.message ?? d?.message ?? d?.reason ?? '') || code.replace(/_/g, ' ');
  return { code, message, type: str(failed.type ?? failed.event_type ?? group?.group_type) };
}

async function call(f: typeof fetch, key: string, path: string): Promise<any> {
  const res = await f(`${clerkApiBase()}${path}`, { headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' } });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    if (res.status === 401) throw new Error('Clerk did not accept the secret key. Copy it again from Clerk > Configure > API keys.');
    throw new Error(`Clerk returned ${res.status}${body ? `: ${body.slice(0, 200)}` : ''}`);
  }
  return res.json();
}

export async function fetchClerkErrors(opts: { key: string; fetchImpl?: typeof fetch; now?: Date; hours?: number }): Promise<ProdError[]> {
  const f = opts.fetchImpl ?? fetch;
  const now = opts.now ?? new Date();
  const since = now.getTime() - (opts.hours ?? 24) * 3600_000;
  const out: ProdError[] = [];
  for (const groupType of ['sign_in', 'sign_up']) {
    const page = await call(f, opts.key, `/v1/logs?group_type=${groupType}&status=failed&limit=100`);
    const items: any[] = Array.isArray(page) ? page : Array.isArray(page?.data) ? page.data : [];
    for (const g of items) {
      const at = when(g) ?? when(g?.first_event);
      if (at && new Date(at).getTime() < since) continue;
      const fail = clerkFailure(g);
      if (!fail || USER_MISTAKES.test(fail.code) || USER_MISTAKES.test(fail.message)) continue;
      const what = groupType === 'sign_in' ? 'Sign-in' : 'Sign-up';
      out.push({
        ref: `clerk:${groupType}:${fail.code}`,
        title: `Clerk ${what.toLowerCase()} failed: ${fail.message.slice(0, 140)}`,
        errorText: `Clerk ${fail.code}: ${fail.message}`,
        body: `${what} attempts in your app failed with "${fail.code}". This usually means a setup problem (domains, redirect URLs, social sign-in or bot protection), not a user mistake.`,
        occurredAt: at ?? now.toISOString(),
        url: 'https://dashboard.clerk.com',
      });
    }
  }
  return out;
}
