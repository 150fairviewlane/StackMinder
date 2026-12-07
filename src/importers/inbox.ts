// Alert inbox: every project gets its own email address. Users forward (or
// set up an auto-forward rule for) failure emails from any service: Vercel,
// Netlify, Render, Railway, Supabase, GitHub, Stripe, uptime monitors...
// StackMinder reads the error out of the email and handles it like any other
// live error (known fix alert, library suggestion, or open problem).
//
// The address is <token>@INBOUND_EMAIL_DOMAIN. Emails arrive from an inbound
// email provider as a webhook at /webhooks/inbound-email/<INBOUND_WEBHOOK_SECRET>.
// Supported payloads:
//  - Resend Inbound ("email.received"; the body is fetched with RESEND_API_KEY)
//  - Postmark inbound JSON (From, To, OriginalRecipient, Subject, TextBody, HtmlBody)
//  - A plain JSON shape { to, from, subject, text, html } (Cloudflare Email
//    Workers, Mailgun routes via a small adapter, tests)
// NEEDS LIVE CHECK with the chosen provider.

import crypto from 'node:crypto';
import { config } from '../config.js';
import { withUser, type Db } from '../db.js';
import { findProject } from '../core/memory.js';
import { errorLines, runProductionImport, type ProdError, type ProductionImportResult } from './production.js';

export interface InboundEmail {
  to: string[];
  from: string;
  subject: string;
  text: string;
  messageId?: string;
  date?: string;
}

export const inboundDomain = () => process.env.INBOUND_EMAIL_DOMAIN?.trim().toLowerCase() || null;
export const inboxAddress = (token: string) => (inboundDomain() ? `${token}@${inboundDomain()}` : null);
export const newInboxToken = () => 'fix-' + crypto.randomBytes(6).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) + crypto.randomBytes(2).toString('hex');

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

const addrList = (v: unknown): string[] => {
  if (Array.isArray(v)) return v.flatMap(addrList);
  if (v && typeof v === 'object') return addrList((v as { Email?: string; email?: string; address?: string }).Email ?? (v as { email?: string }).email ?? (v as { address?: string }).address);
  if (typeof v !== 'string') return [];
  return [...new Set(v.split(',').map((s) => (/<([^>]+)>/.exec(s)?.[1] ?? s).trim().toLowerCase()).filter((s) => s.includes('@')))];
};

/** Turn a provider's webhook payload into one shape. Returns null for payloads we do not understand. */
export async function parseInbound(body: any, opts: { fetchImpl?: typeof fetch } = {}): Promise<InboundEmail | null> {
  if (!body || typeof body !== 'object') return null;
  // Resend Inbound: metadata only, fetch the content.
  if (body.type === 'email.received' && body.data?.email_id) {
    const d = body.data;
    let text = '';
    const key = config.resendApiKey;
    if (key) {
      const res = await (opts.fetchImpl ?? fetch)(`https://api.resend.com/emails/receiving/${encodeURIComponent(d.email_id)}`, { headers: { Authorization: `Bearer ${key}` } });
      if (res.ok) {
        const e = await res.json();
        text = e.text || (e.html ? htmlToText(e.html) : '');
      }
    }
    return { to: [...new Set(addrList([...(d.to ?? []), ...(d.received_for ?? [])]))], from: addrList(d.from)[0] ?? '', subject: String(d.subject ?? ''), text, messageId: d.message_id, date: d.created_at };
  }
  // Postmark.
  if ('TextBody' in body || 'OriginalRecipient' in body || 'FromFull' in body) {
    return {
      to: [...new Set(addrList([body.OriginalRecipient, body.ToFull ?? body.To]))],
      from: addrList(body.FromFull ?? body.From)[0] ?? '',
      subject: String(body.Subject ?? ''),
      text: body.TextBody || (body.HtmlBody ? htmlToText(body.HtmlBody) : ''),
      messageId: body.MessageID,
      date: body.Date,
    };
  }
  // Generic.
  if (body.to || body.recipient) {
    return {
      to: addrList(body.to ?? body.recipient),
      from: addrList(body.from ?? body.sender)[0] ?? '',
      subject: String(body.subject ?? ''),
      text: body.text || body['body-plain'] || (body.html ? htmlToText(body.html) : ''),
      messageId: body.message_id ?? body['Message-Id'],
      date: body.date,
    };
  }
  return null;
}

const SERVICES: [RegExp, string][] = [
  [/vercel/i, 'Vercel'],
  [/netlify/i, 'Netlify'],
  [/render\.com|@render/i, 'Render'],
  [/railway/i, 'Railway'],
  [/supabase/i, 'Supabase'],
  [/github/i, 'GitHub'],
  [/stripe/i, 'Stripe'],
  [/sentry/i, 'Sentry'],
  [/firebase|google/i, 'Google Cloud / Firebase'],
  [/heroku/i, 'Heroku'],
  [/fly\.io/i, 'Fly.io'],
  [/replit/i, 'Replit'],
  [/lovable/i, 'Lovable'],
  [/uptimerobot|betterstack|better uptime|pingdom|statuscake|cronitor|healthchecks/i, 'uptime monitor'],
  [/posthog/i, 'PostHog'],
  [/resend/i, 'Resend'],
  [/clerk/i, 'Clerk'],
  [/openai/i, 'OpenAI'],
  [/anthropic|claude\.com/i, 'Anthropic'],
  [/cloudflare/i, 'Cloudflare'],
];

/** Which service sent it: from the sender, or the "From:" line of a forwarded email. */
export function detectService(e: InboundEmail): string {
  const forwardedFrom = /^\s*(?:>\s*)?From:\s*(.+)$/im.exec(e.text)?.[1] ?? '';
  for (const [re, name] of SERVICES) if (re.test(e.from) || re.test(forwardedFrom) || re.test(e.subject)) return name;
  return 'a service';
}

/** Read the error out of an alert email. */
export function emailToError(e: InboundEmail): ProdError {
  const subject = e.subject.replace(/^\s*((re|fwd?|fw|wg|tr)\s*:\s*)+/i, '').trim() || 'Alert email';
  // Drop quoted reply lines and forwarding headers, keep what the service wrote.
  const body = e.text
    .split(/\r?\n/)
    .filter((l) => !/^\s*(From|To|Sent|Date|Subject|Cc):/i.test(l) && !/^-{2,}\s*Forwarded message/i.test(l))
    .map((l) => l.replace(/^\s*>+\s?/, ''))
    .join('\n');
  const lines = errorLines(body, 8);
  const service = detectService(e);
  const id = e.messageId || crypto.createHash('sha1').update(`${e.subject}\n${e.date ?? ''}\n${e.text.slice(0, 500)}`).digest('hex');
  return {
    ref: `email:${crypto.createHash('sha1').update(id).digest('hex').slice(0, 20)}`,
    title: `${service === 'a service' ? 'Alert' : service}: ${subject.slice(0, 150)}`,
    errorText: [subject, ...lines].join('\n').slice(0, 1500),
    body: `An alert email from ${service} was forwarded to the project inbox.`,
    occurredAt: e.date && !isNaN(new Date(e.date).getTime()) ? new Date(e.date).toISOString() : new Date().toISOString(),
  };
}

/** Find the project an email was sent to. Server-side lookup by inbox token. */
export async function projectForAddresses(db: Db, to: string[]): Promise<{ projectId: string; userId: string } | null> {
  const domain = inboundDomain();
  for (const a of to) {
    const [local, host] = a.toLowerCase().split('@');
    if (!local || (domain && host !== domain)) continue;
    const token = local.includes('+') ? local.split('+').pop()! : local;
    if (!/^fix-[a-z0-9]{6,20}$/.test(token)) continue;
    const r = await db.query(`select id, user_id from projects where inbox_token = $1 and not archived`, [token]);
    if (r.rows[0]) return { projectId: r.rows[0].id, userId: r.rows[0].user_id };
  }
  return null;
}

export async function handleInboundEmail(db: Db, email: InboundEmail): Promise<{ accepted: boolean; result?: ProductionImportResult }> {
  const target = await projectForAddresses(db, email.to);
  if (!target) return { accepted: false };
  const project = await withUser(db, target.userId, (tx) => findProject(tx, target.projectId));
  if (!project) return { accepted: false };
  const result = await runProductionImport({ db, userId: target.userId, project, source: 'email', fetchErrors: async () => [emailToError(email)] });
  return { accepted: true, result };
}

/** Resend signs webhooks the Svix way: HMAC-SHA256 of "id.timestamp.body" with the whsec_ secret. */
export function verifySvix(secret: string, headers: Record<string, string | string[] | undefined>, rawBody: string, nowSec = Math.floor(Date.now() / 1000)): boolean {
  const id = String(headers['svix-id'] ?? '');
  const ts = String(headers['svix-timestamp'] ?? '');
  const sigs = String(headers['svix-signature'] ?? '');
  if (!id || !ts || !sigs || Math.abs(nowSec - Number(ts)) > 300) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const expected = crypto.createHmac('sha256', key).update(`${id}.${ts}.${rawBody}`).digest('base64');
  return sigs.split(' ').some((s) => {
    const v = s.split(',')[1] ?? '';
    return v.length === expected.length && crypto.timingSafeEqual(Buffer.from(v), Buffer.from(expected));
  });
}
