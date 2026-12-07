// Push sources: services that call StackMinder when something goes wrong,
// instead of StackMinder reading them. Each project gets one secret web
// address per service:
//
//   POST /webhooks/project/{hook_token}/{service}
//
//   betterstack  Better Stack Uptime outgoing webhook (incident started)
//   uptimerobot  UptimeRobot "Webhook" alert contact (monitor down)
//   crisp        Crisp website hook, message:send (a visitor's message)
//   intercom     Intercom webhook, conversation.user.created / .replied
//   tally        Tally form webhook, FORM_RESPONSE (a bug report form)
//
// Built from each service's public webhook docs (Dec 2026). Readers accept a
// few likely shapes because the payloads are only shown as examples.
// NEEDS LIVE CHECK: one real delivery from each service.
//
// Privacy: chats and forms hold customer details. Everything passes through
// redact() in runImport (emails, phone numbers, card numbers, keys), and the
// visitor's name is never read. Chat messages that do not look like a bug
// report ("hi, what does it cost?") are ignored and never stored.

import crypto from 'node:crypto';
import { withUser, type Db } from '../db.js';
import { findProject } from '../core/memory.js';
import { config } from '../config.js';
import { runProductionImport, type ProdError, type ProductionImportResult } from './production.js';

export const HOOK_SERVICES = ['betterstack', 'uptimerobot', 'crisp', 'intercom', 'tally'] as const;
export type HookService = (typeof HOOK_SERVICES)[number];

export const newHookToken = () => 'hk_' + crypto.randomBytes(18).toString('base64url');
export const isHookToken = (t: string) => /^hk_[A-Za-z0-9_-]{20,40}$/.test(t);

export function hookUrls(token: string): Record<HookService, string> {
  const base = `${config.appUrl}/webhooks/project/${token}`;
  return Object.fromEntries(HOOK_SERVICES.map((s) => [s, `${base}/${s}`])) as Record<HookService, string>;
}

/** The JSON body to paste into UptimeRobot's webhook alert contact. */
export const UPTIMEROBOT_TEMPLATE = JSON.stringify({
  monitorID: '*monitorID*',
  monitorFriendlyName: '*monitorFriendlyName*',
  monitorURL: '*monitorURL*',
  alertType: '*alertType*',
  alertTypeFriendlyName: '*alertTypeFriendlyName*',
  alertDetails: '*alertDetails*',
  alertDateTime: '*alertDateTime*',
});

/** Words that make a chat message look like a bug report. */
export const BUG_WORDS =
  /\b(bugs?|errors?|broken|breaks?|crash(es|ed|ing)?|doesn'?t work|does not work|not working|isn'?t working|won'?t (load|open|save|work)|can'?t|cannot|unable|fail(s|ed|ing|ure)?|stuck|blank( page| screen)?|frozen|freez(es|ing)|500|404|exception|glitch|went wrong|keeps? (crashing|loading|spinning))\b/i;

const str = (v: unknown, max = 2000) => (v == null ? '' : String(v)).trim().slice(0, max);
const sha = (s: string) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
const iso = (v: unknown) => {
  if (v == null || v === '') return new Date().toISOString();
  const n = typeof v === 'number' ? (v > 1e12 ? v : v * 1000) : /^\d+$/.test(String(v)) ? Number(v) * (String(v).length > 11 ? 1 : 1000) : Date.parse(String(v));
  return Number.isFinite(n) ? new Date(n).toISOString() : new Date().toISOString();
};
export const stripHtml = (s: string) =>
  s
    .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/li>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();

/** A short title from someone's own words. */
const titleFrom = (prefix: string, text: string) => `${prefix}: ${text.replace(/\s+/g, ' ').slice(0, 120)}`;

// --- Readers: payload -> zero or one error -------------------------------------

export function readUptimeRobot(b: any): ProdError | null {
  const type = str(b?.alertType);
  const friendly = str(b?.alertTypeFriendlyName).toLowerCase();
  // 1 = down, 2 = up, 3 = SSL expiry. Only "down" and SSL problems are errors.
  if (type === '2' || friendly === 'up') return null;
  if (!b?.monitorFriendlyName && !b?.monitorURL) return null;
  const name = str(b.monitorFriendlyName, 200) || str(b.monitorURL, 200);
  const details = str(b.alertDetails, 500);
  const what = type === '3' || /ssl/i.test(friendly) ? 'SSL certificate problem' : 'is down';
  return {
    ref: `uptimerobot:${str(b.monitorID, 40) || sha(name)}:${str(b.alertDateTime, 30) || str(b.alertID, 40) || new Date().toISOString().slice(0, 13)}`,
    title: `UptimeRobot: ${name} ${what}${details ? ` (${details.slice(0, 80)})` : ''}`,
    errorText: [`${name} ${what}`, details].filter(Boolean).join('\n'),
    body: `UptimeRobot says ${name}${b.monitorURL ? ` (${str(b.monitorURL, 300)})` : ''} ${what}.`,
    occurredAt: iso(b.alertDateTime),
    url: str(b.monitorURL, 300) || undefined,
  };
}

export function readBetterStack(b: any): ProdError | null {
  const d = b?.data ?? b;
  const a = d?.attributes ?? d ?? {};
  const status = str(a.status ?? b?.event ?? b?.type).toLowerCase();
  if (a.resolved_at || /resolved|acknowledged/.test(status)) return null;
  const name = str(a.name ?? a.title ?? a.monitor_name, 200);
  const cause = str(a.cause ?? a.description ?? a.summary, 1000);
  if (!name && !cause) return null;
  const id = str(d?.id ?? a.id ?? b?.id, 60) || sha(`${name}${cause}${a.started_at ?? ''}`);
  const target = str(a.url ?? a.monitor_url, 300);
  return {
    ref: `betterstack:${id}`,
    title: `Better Stack: ${name || 'incident'}${cause ? `: ${cause.slice(0, 100)}` : ''}`,
    errorText: [name, cause].filter(Boolean).join('\n'),
    body: `Better Stack started an incident${target ? ` for ${target}` : ''}.`,
    occurredAt: iso(a.started_at ?? b?.created_at),
    url: str(a.incident_url ?? d?.links?.self, 300) || undefined,
  };
}

export function readCrisp(b: any): ProdError | null {
  if (b?.event && b.event !== 'message:send') return null;
  const d = b?.data ?? {};
  if (d.from && d.from !== 'user') return null;
  if (d.type && d.type !== 'text') return null;
  const text = str(d.content, 2000);
  if (!text || !BUG_WORDS.test(text)) return null;
  return {
    ref: `crisp:${str(d.session_id, 80) || 'session'}:${str(d.fingerprint ?? d.timestamp ?? b.timestamp, 40) || sha(text)}`,
    title: titleFrom('A user reported in Crisp', text),
    errorText: text,
    body: 'A user described this problem in a Crisp chat. Their words are saved without their name or contact details.',
    occurredAt: iso(d.timestamp ?? b.timestamp),
    url: d.website_id && d.session_id ? `https://app.crisp.chat/website/${str(d.website_id, 80)}/inbox/${str(d.session_id, 80)}/` : undefined,
  };
}

export function readIntercom(b: any): ProdError | null {
  const topic = str(b?.topic);
  if (topic && !/^conversation\.user\.(created|replied)$/.test(topic)) return null;
  const item = b?.data?.item ?? {};
  const parts: any[] = item?.conversation_parts?.conversation_parts ?? [];
  const lastUserPart = [...parts].reverse().find((p) => !p?.author?.type || ['user', 'lead', 'contact'].includes(p.author.type));
  const raw = topic === 'conversation.user.replied' && lastUserPart ? lastUserPart.body : (item?.source?.body ?? lastUserPart?.body);
  const text = stripHtml(str(raw, 4000)).slice(0, 2000);
  const subject = stripHtml(str(item?.source?.subject, 300));
  const all = [subject, text].filter(Boolean).join('\n');
  if (!all || !BUG_WORDS.test(all)) return null;
  const partId = str(lastUserPart?.id ?? item?.source?.id, 40) || sha(all);
  return {
    ref: `intercom:${str(item.id, 40) || 'conv'}:${partId}`,
    title: titleFrom('A user reported in Intercom', text || subject),
    errorText: all,
    body: 'A user described this problem in an Intercom conversation. Their words are saved without their name or contact details.',
    occurredAt: iso(lastUserPart?.created_at ?? item?.created_at ?? b?.created_at),
    url: item.id ? `https://app.intercom.com/a/inbox/_/inbox/conversation/${str(item.id, 40)}` : undefined,
  };
}

/** Tally field value -> text (choices come as ids with an options list). */
function tallyValue(f: any): string {
  const v = f?.value;
  if (v == null) return '';
  if (Array.isArray(v)) {
    const opts: any[] = Array.isArray(f?.options) ? f.options : [];
    return v
      .map((x) => (typeof x === 'object' && x ? (x.name ?? x.url ?? '') : (opts.find((o) => o?.id === x)?.text ?? String(x))))
      .filter(Boolean)
      .join(', ');
  }
  return typeof v === 'object' ? '' : String(v);
}
const PERSONAL_FIELD = /e-?mail|phone|name|address|contact|whatsapp|telegram/i;

export function readTally(b: any): ProdError | null {
  if (b?.eventType && b.eventType !== 'FORM_RESPONSE') return null;
  const d = b?.data ?? {};
  const fields: any[] = Array.isArray(d.fields) ? d.fields : [];
  const lines = fields
    .filter((f) => !PERSONAL_FIELD.test(str(f?.label)) && !/EMAIL|PHONE/.test(str(f?.type)) && f?.type !== 'HIDDEN_FIELDS')
    .map((f) => {
      const v = tallyValue(f).trim();
      return v ? `${str(f.label, 100) || 'Answer'}: ${v.slice(0, 1000)}` : '';
    })
    .filter(Boolean);
  if (!lines.length) return null;
  const longest = lines.map((l) => l.replace(/^[^:]*:\s*/, '')).sort((x, y) => y.length - x.length)[0];
  return {
    ref: `tally:${str(d.responseId ?? b.eventId, 60) || sha(lines.join('\n'))}`,
    title: titleFrom(`Bug report${d.formName ? ` (${str(d.formName, 60)})` : ''}`, longest),
    errorText: lines.join('\n').slice(0, 2000),
    body: 'Someone filled in your Tally bug report form. Name, email and phone fields are left out.',
    occurredAt: iso(d.createdAt ?? b.createdAt),
  };
}

export const HOOK_READERS: Record<HookService, (b: any) => ProdError | null> = {
  betterstack: readBetterStack,
  uptimerobot: readUptimeRobot,
  crisp: readCrisp,
  intercom: readIntercom,
  tally: readTally,
};

export async function projectForHookToken(db: Db, token: string): Promise<{ projectId: string; userId: string } | null> {
  if (!isHookToken(token)) return null;
  const r = await db.query(`select id, user_id from projects where hook_token = $1 and not archived`, [token]);
  return r.rows[0] ? { projectId: r.rows[0].id, userId: r.rows[0].user_id } : null;
}

export type HookOutcome =
  | { status: 'unknown_project' }
  | { status: 'ignored'; reason: string }
  | { status: 'saved'; result: ProductionImportResult };

export async function handleProjectHook(db: Db, token: string, service: HookService, body: unknown): Promise<HookOutcome> {
  const target = await projectForHookToken(db, token);
  if (!target) return { status: 'unknown_project' };
  const err = HOOK_READERS[service](body);
  if (!err) return { status: 'ignored', reason: service === 'crisp' || service === 'intercom' ? 'not a bug report, or not from a user' : 'not a failure' };
  const project = await withUser(db, target.userId, (tx) => findProject(tx, target.projectId));
  if (!project) return { status: 'unknown_project' };
  const result = await runProductionImport({ db, userId: target.userId, project, source: service, fetchErrors: async () => [err] });
  return { status: 'saved', result };
}
