// Weekly digest email: a short summary of the week, with alerts ranked by
// what they are likely costing (failing fixes and recurring errors first).

import { config } from '../config.js';
import { MINUTES_PER_SAVE } from '../growth/savesCard.js';
import { unsubscribeUrl } from './unsubscribe.js';
import { withService, withUser, type Db, type Tx } from '../db.js';
import { checkRates } from '../core/checkRate.js';
import { openAlerts, refreshAlerts } from './engine.js';

export interface Digest {
  subject: string;
  html: string;
  text: string;
  stats: { checks: number; hits: number; saved: number; worked: number; live: number; stopped: number; stopped_total: number; preview_saves: number; hours_saved: number };
}

/** One repeat bug StackMinder stopped, for the list in the email. */
export interface StoppedBug {
  what: string;
  where: string;
}

const TOOL_LABEL: Record<string, string> = {
  'chrome-extension': 'Chrome extension',
  replit: 'Replit',
  lovable: 'Lovable',
  bolt: 'Bolt',
  claude: 'Claude',
  'claude-code': 'Claude Code',
  chatgpt: 'ChatGPT',
  cursor: 'Cursor',
  codex: 'Codex',
  grok: 'Grok',
};
const toolLabel = (t: string | null) => (t ? TOOL_LABEL[t] ?? t.replace(/(^|-)(\w)/g, (_m, d, c) => `${d ? ' ' : ''}${c.toUpperCase()}`) : 'An AI tool');
const firstLine = (t: string | null, n = 90) => {
  const l = String(t ?? '').split('\n').map((x) => x.trim()).find(Boolean) ?? '';
  return l.length > n ? `${l.slice(0, n - 3)}...` : l;
};

export async function stoppedThisWeek(tx: Tx, since: Date, limit = 5): Promise<StoppedBug[]> {
  const r = await tx.query(
    `(select c.query as what, c.tool, p.name as project_name, c.created_at, 'check' as kind
        from check_events c left join projects p on p.id = c.project_id
       where c.created_at >= $1 and c.mcp_tool = 'find_similar_error' and c.result_count > 0)
     union all
     (select a.title as what, null as tool, p.name as project_name, a.created_at, 'live' as kind
        from alerts a left join projects p on p.id = a.project_id
       where a.created_at >= $1 and a.kind = 'production_match' and a.lesson_id is not null)
     order by created_at desc limit $2`,
    [since, limit],
  );
  return r.rows.map((x) => ({
    what: firstLine(x.what) || 'An error you had fixed before',
    where: x.kind === 'live' ? `Live app${x.project_name ? ` · ${x.project_name}` : ''}` : `${toolLabel(x.tool)}${x.project_name ? ` · ${x.project_name}` : ''}`,
  }));
}

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function fmtHours(h: number): string {
  if (h < 1) return `${Math.max(5, Math.round(h * 60))} minutes`;
  return `${h} hour${h === 1 ? '' : 's'}`;
}

export function weekStart(d: Date): string {
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = (x.getUTCDay() + 6) % 7; // Monday = 0
  x.setUTCDate(x.getUTCDate() - day);
  return x.toISOString().slice(0, 10);
}

export async function buildDigest(tx: Tx, now = new Date(), opts: { unsubscribeUrl?: string | null } = {}): Promise<Digest> {
  const since = new Date(now.getTime() - 7 * 86_400_000);
  const s = (
    await tx.query(
      `select
         (select count(*) from check_events where created_at >= $1 and mcp_tool in ('find_similar_error','get_project_context'))::int as checks,
         (select count(*) from check_events where created_at >= $1 and mcp_tool = 'find_similar_error' and result_count > 0)::int as hits,
         (select count(*) from lessons where created_at >= $1 and source not in ('demo', 'sample'))::int as saved,
         (select count(*) from fix_outcomes where created_at >= $1 and worked)::int as worked,
         (select count(*) from alerts where created_at >= $1 and kind = 'production_match' and lesson_id is not null)::int as live,
         (select count(*) from check_events where mcp_tool = 'find_similar_error' and result_count > 0)::int
           + (select count(*) from alerts where kind = 'production_match' and lesson_id is not null)::int as stopped_total,
         (select count(*) from lessons where created_at >= $1 and source = 'browser')::int as preview_saves`,
      [since],
    )
  ).rows[0];
  // "Repeat bugs stopped": errors an agent looked up and found a remembered
  // fix for, plus live errors matched to a fix you already had.
  s.stopped = s.hits + s.live;
  s.hours_saved = Math.round(((s.stopped * MINUTES_PER_SAVE) / 60) * 10) / 10;
  const stopped = s.stopped ? await stoppedThisWeek(tx, since) : [];
  const alerts = (await openAlerts(tx)).slice(0, 5);
  const newLessons = (
    await tx.query(
      `select l.title, l.fix, p.name as project_name from lessons l left join projects p on p.id = l.project_id
        where l.created_at >= $1 and l.source not in ('demo', 'sample') order by l.created_at desc limit 5`,
      [since],
    )
  ).rows;
  const tools = await checkRates(tx, now);

  const subject =
    s.stopped > 0
      ? `StackMinder stopped ${s.stopped} repeat bug${s.stopped === 1 ? '' : 's'} this week`
      : alerts.length
        ? `StackMinder: ${alerts.length} thing${alerts.length === 1 ? '' : 's'} to look at this week`
        : 'StackMinder: your week in memory';

  const statBox = (n: number, label: string) =>
    `<td style="padding:12px;background:#EEF2FF;border-radius:12px;text-align:center;width:25%"><div style="font:700 26px 'Space Grotesk',Arial,sans-serif;color:#3730A3">${n}</div><div style="font-size:12px;color:#475569">${esc(label)}</div></td>`;

  const html = `<!doctype html><html><body style="margin:0;background:#F8FAFC;font-family:Inter,Arial,sans-serif;color:#0F172A">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fff;border-radius:16px;border:1px solid #E2E8F0">
<tr><td style="padding:24px 24px 8px"><div style="font:700 20px 'Space Grotesk',Arial,sans-serif">StackMinder</div>
<div style="font-size:15px;color:#475569;margin-top:4px">Your week in memory</div></td></tr>
${
  s.stopped
    ? `<tr><td style="padding:12px 24px 4px"><div style="background:#4338CA;color:#fff;border-radius:14px;padding:18px 20px">
<div style="font:700 24px 'Space Grotesk',Arial,sans-serif">${s.stopped} repeat bug${s.stopped === 1 ? '' : 's'} stopped</div>
<div style="font-size:15px;margin-top:4px;color:#E0E7FF">About ${esc(fmtHours(s.hours_saved))} of debugging saved this week.${s.stopped_total > s.stopped ? ` ${s.stopped_total} since you started.` : ''}</div></div></td></tr>`
    : ''
}
<tr><td style="padding:8px 24px"><table role="presentation" width="100%" cellspacing="6"><tr>
${statBox(s.stopped, 'repeat bugs stopped')}${statBox(s.checks, 'memory checks')}${statBox(s.saved, 'new lessons')}${statBox(s.worked, 'fixes that held')}
</tr></table></td></tr>
${
  stopped.length
    ? `<tr><td style="padding:16px 24px 0"><div style="font:600 17px 'Space Grotesk',Arial,sans-serif">What StackMinder stopped</div></td></tr>
${stopped
  .map(
    (b) => `<tr><td style="padding:6px 24px"><div style="background:#F0FDF4;border:1px solid #BBF7D0;border-radius:12px;padding:10px 14px">
<div style="font-weight:600;font-size:14px;color:#14532D">${esc(b.what)}</div><div style="font-size:12px;color:#475569;margin-top:2px">${esc(b.where)} · fixed from memory</div></div></td></tr>`,
  )
  .join('')}`
    : ''
}
${
  s.preview_saves
    ? `<tr><td style="padding:12px 24px 0;font-size:14px;color:#334155">The Chrome extension saved <b>${s.preview_saves} new fix${s.preview_saves === 1 ? '' : 'es'}</b> from your previews this week.</td></tr>`
    : ''
}
${
  alerts.length
    ? `<tr><td style="padding:16px 24px 0"><div style="font:600 17px 'Space Grotesk',Arial,sans-serif">Worth a look</div></td></tr>
${alerts
  .map(
    (a) => `<tr><td style="padding:8px 24px"><div style="background:#F8FAFC;border-radius:12px;padding:12px 14px">
<div style="font-weight:600">${esc(a.title)}</div><div style="font-size:14px;color:#475569;margin-top:4px">${esc(a.body)}</div></div></td></tr>`,
  )
  .join('')}`
    : ''
}
${
  newLessons.length
    ? `<tr><td style="padding:16px 24px 0"><div style="font:600 17px 'Space Grotesk',Arial,sans-serif">New lessons</div></td></tr>
<tr><td style="padding:4px 24px"><ul style="padding-left:18px;margin:6px 0;font-size:14px;color:#334155">${newLessons
        .map((l) => `<li style="margin-bottom:6px"><b>${esc(l.title)}</b>${l.project_name ? ` <span style="color:#64748B">(${esc(l.project_name)})</span>` : ''}</li>`)
        .join('')}</ul></td></tr>`
    : ''
}
${
  tools.length
    ? `<tr><td style="padding:16px 24px 0"><div style="font:600 17px 'Space Grotesk',Arial,sans-serif">Memory check rate</div></td></tr>
<tr><td style="padding:4px 24px"><table role="presentation" width="100%" style="font-size:14px">${tools
        .map(
          (t) =>
            `<tr><td style="padding:4px 0">${esc(t.label)}</td><td style="padding:4px 0;text-align:right;font-weight:600;color:${
              t.health === 'healthy' ? '#15803D' : t.health === 'new' ? '#64748B' : '#B91C1C'
            }">${t.rate === null ? 'no activity' : `${t.rate}%`}</td></tr>`,
        )
        .join('')}</table></td></tr>`
    : ''
}
<tr><td style="padding:20px 24px 24px"><a href="${esc(config.appUrl)}" style="display:inline-block;background:#4338CA;color:#fff;text-decoration:none;padding:12px 20px;border-radius:10px;font-weight:600">Open StackMinder</a>
<div style="font-size:12px;color:#94A3B8;margin-top:16px">You get this because the weekly digest is on. ${opts.unsubscribeUrl ? `<a href="${esc(opts.unsubscribeUrl)}" style="color:#64748B">Unsubscribe</a> or change it on the Account page.` : 'Turn it off on the Account page.'}</div></td></tr>
</table></td></tr></table></body></html>`;

  const text = [
    'StackMinder: your week in memory',
    '',
    `Repeat bugs stopped: ${s.stopped} (${s.hits} answered from memory, ${s.live} live errors matched to a known fix)`,
    s.stopped ? `About ${fmtHours(s.hours_saved)} of debugging saved.` : '',
    ...stopped.map((b) => `- ${b.what} (${b.where})`),
    s.preview_saves ? `Fixes saved from your previews by the Chrome extension: ${s.preview_saves}` : '',
    `Memory checks: ${s.checks}`,
    `New lessons: ${s.saved}`,
    `Fixes that held: ${s.worked}`,
    alerts.length ? '\nWorth a look:' : '',
    ...alerts.map((a) => `- ${a.title}: ${a.body}`),
    newLessons.length ? '\nNew lessons:' : '',
    ...newLessons.map((l) => `- ${l.title}${l.project_name ? ` (${l.project_name})` : ''}`),
    '',
    `Open StackMinder: ${config.appUrl}`,
    opts.unsubscribeUrl ? `Unsubscribe: ${opts.unsubscribeUrl}` : '',
  ]
    .filter((l) => l !== '')
    .join('\n');

  return { subject, html, text, stats: s };
}

/**
 * For accounts in their first two weeks that have not had a save yet: one
 * short email with the single next step, instead of an empty digest.
 */
export async function buildStarterNudge(tx: Tx, opts: { unsubscribeUrl?: string | null } = {}): Promise<Digest> {
  const f = (
    await tx.query(`select
      exists (select 1 from api_keys where kind = 'tool' and last_used_at is not null) as connected,
      exists (select 1 from api_keys where kind = 'extension' and revoked_at is null) as extension,
      (select builder_tools from profiles where id = auth.uid()) as tools`)
  ).rows[0];
  const usesPreviewTool = (f.tools ?? []).some((t: string) => ['lovable', 'bolt', 'replit'].includes(t));
  const step = !f.connected
    ? { title: 'Connect the AI tool you build with', body: 'Most tools need one tap, no key. From then on your AI checks your memory before fixing an error and saves what worked.', href: `${config.appUrl}/#/setup`, button: 'Connect my tool' }
    : usesPreviewTool && !f.extension
      ? { title: 'Add the Chrome extension', body: 'It watches your Lovable, Bolt or Replit preview, shows fixes you made before and saves new ones on its own.', href: `${config.appUrl}/#/extension`, button: 'Get the extension' }
      : { title: 'Paste the standing instruction', body: 'Your tool is connected but has not checked StackMinder yet. The one-line instruction tells it when to check.', href: `${config.appUrl}/#/setup`, button: 'Open Setup' };
  const subject = 'StackMinder: one step to your first save';
  const html = `<!doctype html><html><body style="margin:0;background:#F8FAFC;font-family:Inter,Arial,sans-serif;color:#0F172A">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fff;border-radius:16px;border:1px solid #E2E8F0">
<tr><td style="padding:24px"><div style="font:700 20px 'Space Grotesk',Arial,sans-serif">StackMinder</div>
<div style="font-size:15px;color:#475569;margin-top:8px">Nothing to report yet: StackMinder starts counting the bugs it stops once your AI tool can reach it.</div>
<div style="background:#EEF2FF;border-radius:12px;padding:16px;margin-top:16px"><div style="font:600 17px 'Space Grotesk',Arial,sans-serif">${esc(step.title)}</div>
<div style="font-size:14px;color:#334155;margin-top:6px">${esc(step.body)}</div>
<a href="${esc(step.href)}" style="display:inline-block;margin-top:12px;background:#4338CA;color:#fff;text-decoration:none;padding:12px 20px;border-radius:10px;font-weight:600">${esc(step.button)}</a></div>
<div style="font-size:12px;color:#94A3B8;margin-top:16px">${opts.unsubscribeUrl ? `<a href="${esc(opts.unsubscribeUrl)}" style="color:#64748B">Unsubscribe</a> or change it on the Account page.` : 'Turn it off on the Account page.'}</div></td></tr>
</table></td></tr></table></body></html>`;
  const text = [
    'StackMinder: one step to your first save',
    '',
    'Nothing to report yet: StackMinder starts counting the bugs it stops once your AI tool can reach it.',
    '',
    `${step.title}: ${step.body}`,
    `${step.button}: ${step.href}`,
    opts.unsubscribeUrl ? `\nUnsubscribe: ${opts.unsubscribeUrl}` : '',
  ].join('\n');
  return { subject, html, text, stats: { checks: 0, hits: 0, saved: 0, worked: 0, live: 0, stopped: 0, stopped_total: 0, preview_saves: 0, hours_saved: 0 } };
}

export type EmailSender = (msg: { to: string; subject: string; html: string; text: string; unsubscribeUrl?: string | null }) => Promise<string | null>;

/** Resend (https://resend.com/docs/api-reference/emails/send-email). Needs live check. */
export function resendSender(apiKey: string, fetchImpl: typeof fetch = fetch): EmailSender {
  return async (msg) => {
    const res = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: config.digestFrom,
        to: [msg.to],
        subject: msg.subject,
        html: msg.html,
        text: msg.text,
        ...(msg.unsubscribeUrl
          ? { headers: { 'List-Unsubscribe': `<${msg.unsubscribeUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } }
          : {}),
      }),
    });
    const data = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
    if (!res.ok) throw new Error(`Resend error ${res.status}: ${data.message ?? 'unknown'}`);
    return data.id ?? null;
  };
}

/**
 * Build and send this week's digest to everyone who wants one. Safe to run
 * many times: each user gets at most one digest per week. Without an email
 * provider, digests are stored (outbox) and can be previewed in the app.
 */
/** "Send me a test": this week's email to the signed-in person, now. */
export async function sendTestDigest(db: Db, userId: string, sender?: EmailSender | null) {
  const send = sender === undefined ? (config.resendApiKey ? resendSender(config.resendApiKey) : null) : sender;
  const email = (await db.query('select email from profiles where id = $1', [userId])).rows[0]?.email as string | undefined;
  const d = await withUser(db, userId, async (tx) => {
    await refreshAlerts(tx, userId);
    const week = await buildDigest(tx, new Date(), { unsubscribeUrl: unsubscribeUrl(userId) });
    return !week.stats.checks && !week.stats.saved && !week.html.includes('Worth a look') ? buildStarterNudge(tx, { unsubscribeUrl: unsubscribeUrl(userId) }) : week;
  });
  if (!send || !email) return { sent: false, to: email ?? null, subject: d.subject, reason: !email ? 'Your account has no email address.' : 'Email is not set up on the server yet (RESEND_API_KEY).' };
  await send({ to: email, subject: `[Test] ${d.subject}`, html: d.html, text: d.text, unsubscribeUrl: unsubscribeUrl(userId) });
  return { sent: true, to: email, subject: d.subject };
}

export async function sendWeeklyDigests(db: Db, now = new Date(), sender?: EmailSender | null) {
  const send = sender === undefined ? (config.resendApiKey ? resendSender(config.resendApiKey) : null) : sender;
  const week = weekStart(now);
  const users = (
    await db.query(
      `select p.id, p.email, p.created_at from profiles p
        where p.digest_opt_in and p.email is not null
          and not exists (select 1 from digests d where d.user_id = p.id and d.week_start = $1 and d.sent_at is not null)`,
      [week],
    )
  ).rows as { id: string; email: string; created_at: Date }[];

  let built = 0;
  let sent = 0;
  for (const u of users) {
    try {
      const isNew = now.getTime() - new Date(u.created_at).getTime() < 14 * 86_400_000;
      const d = await withUser(db, u.id, async (tx) => {
        await refreshAlerts(tx, u.id, now);
        const week = await buildDigest(tx, now, { unsubscribeUrl: unsubscribeUrl(u.id) });
        const empty = !week.stats.checks && !week.stats.saved && !week.html.includes('Worth a look');
        // New accounts with nothing yet get one next step instead; older quiet accounts get nothing.
        if (empty) return isNew ? buildStarterNudge(tx, { unsubscribeUrl: unsubscribeUrl(u.id) }) : null;
        return week;
      });
      if (!d) continue;
      await withService(db, (tx) =>
        tx.query(
          `insert into digests (user_id, week_start, subject, html, text_body) values ($1, $2, $3, $4, $5)
           on conflict (user_id, week_start) do update set subject = excluded.subject, html = excluded.html, text_body = excluded.text_body`,
          [u.id, week, d.subject, d.html, d.text],
        ),
      );
      built++;
      if (send) {
        const id = await send({ to: u.email, subject: d.subject, html: d.html, text: d.text, unsubscribeUrl: unsubscribeUrl(u.id) });
        await db.query(`update digests set sent_at = now(), provider_message_id = $3 where user_id = $1 and week_start = $2`, [u.id, week, id]);
        sent++;
      }
    } catch (err) {
      console.warn(`[digest] failed for one user: ${(err as Error).message}`);
    }
  }
  return { week, built, sent };
}
