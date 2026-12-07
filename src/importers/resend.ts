// Resend source: emails your app sent that bounced or failed (password
// resets that never arrive...), and send requests Resend rejected
// (unverified domain, bad API key, rate or daily limits), through the Resend
// API with a full-access API key (re_...).
//
// Built from Resend's API reference (Dec 2026):
//   GET /emails?limit=100   -> { object: 'list', has_more, data: [{ id, to[], from, subject, created_at, last_event }] }
//   GET /logs?limit=100     -> { object: 'list', has_more, data: [{ id, created_at, endpoint, method, response_status, user_agent }] }
//   last_event values used: bounced, failed, delivery_delayed (complained
//   and suppressed are reported only when they repeat).
// NEEDS LIVE CHECK: whether /emails and /logs need a full-access key (a
// "sending access" key will be refused, and we say so), and the
// created_at format.

import type { ProdError } from './production.js';

export const resendApiBase = () => (process.env.RESEND_API_URL || 'https://api.resend.com').replace(/\/$/, '');

async function call(f: typeof fetch, key: string, path: string): Promise<any> {
  const res = await f(`${resendApiBase()}${path}`, { headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' } });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    if (res.status === 401 || res.status === 403) {
      throw new Error('Resend refused the key. Create a key with "Full access" (Resend > API Keys); "Sending access" keys cannot read email status.');
    }
    throw new Error(`Resend returned ${res.status}${body ? `: ${body.slice(0, 200)}` : ''}`);
  }
  return res.json();
}

function iso(v: unknown, fallback: Date): string {
  const d = new Date(String(v ?? '').replace(' ', 'T').replace(/\+00$/, 'Z'));
  return Number.isNaN(d.getTime()) ? fallback.toISOString() : d.toISOString();
}

/** What a failing status code from Resend usually means. */
const STATUS_HINT: Record<number, string> = {
  400: 'the request was malformed (check the from/to fields)',
  401: 'the API key is missing or wrong in your app',
  403: 'the sending domain is not verified, or you are sending from a domain you do not own',
  422: 'a field is invalid (often the from address or an attachment)',
  429: 'you hit the rate limit or the daily sending limit',
  500: 'Resend had a problem; retry later',
};

const PROBLEM_EVENTS: Record<string, string> = {
  bounced: 'bounced (the receiving server refused it)',
  failed: 'failed to send',
  delivery_delayed: 'were delayed',
  complained: 'were marked as spam',
  suppressed: 'were not sent because the address is on the suppression list',
};

export async function fetchResendErrors(opts: { key: string; fetchImpl?: typeof fetch; now?: Date; hours?: number }): Promise<ProdError[]> {
  const f = opts.fetchImpl ?? fetch;
  const now = opts.now ?? new Date();
  const since = now.getTime() - (opts.hours ?? 72) * 3600_000;
  const out: ProdError[] = [];

  // 1. Emails that did not arrive, grouped by subject and outcome.
  const emails = await call(f, opts.key, '/emails?limit=100');
  const groups = new Map<string, { n: number; last: string; subject: string; event: string; id: string }>();
  for (const e of (emails?.data ?? []) as any[]) {
    const event = String(e?.last_event ?? '');
    if (!PROBLEM_EVENTS[event]) continue;
    const at = iso(e.created_at, now);
    if (new Date(at).getTime() < since) continue;
    const subject = String(e.subject ?? '(no subject)').slice(0, 120);
    const key = `${event}:${subject.toLowerCase()}`;
    const g = groups.get(key);
    if (g) {
      g.n++;
      if (at > g.last) g.last = at;
    } else groups.set(key, { n: 1, last: at, subject, event, id: String(e.id ?? '') });
  }
  for (const [key, g] of groups) {
    // One complaint or bounce can be a typo; report those only when they repeat.
    if ((g.event === 'complained' || g.event === 'bounced' || g.event === 'suppressed') && g.n < 2) continue;
    const what = PROBLEM_EVENTS[g.event];
    out.push({
      ref: `resend:email:${key}`,
      title: `Resend: ${g.n} "${g.subject}" email${g.n === 1 ? '' : 's'} ${what}`,
      errorText: `Resend email ${g.event}: ${g.subject}`,
      body: `${g.n} email${g.n === 1 ? '' : 's'} with the subject "${g.subject}" ${what}. Check the sending domain's DNS records (SPF, DKIM) in Resend > Domains, and the recipient addresses.`,
      occurredAt: g.last,
      count: g.n,
      url: g.id ? `https://resend.com/emails/${g.id}` : 'https://resend.com/emails',
    });
  }

  // 2. Send requests Resend rejected, grouped by endpoint and status.
  try {
    const logs = await call(f, opts.key, '/logs?limit=100');
    const bad = new Map<string, { n: number; last: string; status: number; endpoint: string; method: string }>();
    for (const l of (logs?.data ?? []) as any[]) {
      const status = Number(l?.response_status);
      if (!(status >= 400)) continue;
      const at = iso(l.created_at, now);
      if (new Date(at).getTime() < since) continue;
      const k = `${l.method} ${l.endpoint} ${status}`;
      const g = bad.get(k);
      if (g) {
        g.n++;
        if (at > g.last) g.last = at;
      } else bad.set(k, { n: 1, last: at, status, endpoint: String(l.endpoint ?? ''), method: String(l.method ?? '') });
    }
    for (const [k, g] of bad) {
      const hint = STATUS_HINT[g.status] ?? 'Resend rejected the request';
      out.push({
        ref: `resend:api:${k}`,
        title: `Resend rejected ${g.n} request${g.n === 1 ? '' : 's'} (${g.status} on ${g.method} ${g.endpoint})`,
        errorText: `Resend API error ${g.status} ${g.method} ${g.endpoint}: ${hint}`,
        body: `Your app's calls to Resend failed with ${g.status}: usually ${hint}.`,
        occurredAt: g.last,
        count: g.n,
        url: 'https://resend.com/logs',
      });
    }
  } catch (err) {
    // Older keys may not reach /logs; the email check above still counts.
    if (!/Resend refused/.test((err as Error).message)) console.warn('[resend] logs unavailable:', (err as Error).message);
  }
  return out;
}
