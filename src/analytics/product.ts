// Product analytics for the person running StackMinder: who gets through
// setup, which sources people connect, and whether saves really happen.
//
// Private by design:
//   - Almost everything is counted from data StackMinder already keeps
//     (projects, keys, check events, lessons, alerts), so there is no
//     tracking script, no cookie and no third party.
//   - The few things only the dashboard knows (which tool someone picked,
//     hiding the setup list) are stored as an event name plus a couple of
//     allow-listed values. Never free text, page contents, IP addresses or
//     browser details. Events are deleted after 180 days.
//   - The report only shows totals. It never lists people or emails.
//   - Only addresses in ADMIN_EMAILS can open it.

import type { Db } from '../db.js';
import { DEMO_USER_ID } from '../api/auth.js';

const TOOLS = ['replit', 'lovable', 'bolt', 'claude', 'chatgpt', 'cursor', 'claude-code', 'codex', 'grok', 'other'] as const;

/** Allowed events and, for each, the allowed values of its one property. */
export const EVENTS: Record<string, { prop?: string; values?: readonly string[] }> = {
  tool_picked: { prop: 'tool', values: TOOLS },
  setup_tab: { prop: 'tool', values: TOOLS },
  onboarding_hidden: {},
  onboarding_finished: {},
  demo_opened: {},
  demo_signup_clicked: {},
  hooks_shown: {},
  saves_card_made: {},
  playbook_published: {},
  playbook_copied: {},
  extension_connected: {},
  extension_saved: { prop: 'platform', values: ['lovable', 'bolt', 'replit', 'other'] },
  extension_auto_saved: { prop: 'platform', values: ['lovable', 'bolt', 'replit', 'other'] },
  wizard_started: {},
  wizard_sample_run: {},
  wizard_finished: {},
  wizard_skipped: {},
  digest_test_sent: {},
};

export function adminEmails(): string[] {
  return (process.env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}
export const isAdmin = (email: string | null | undefined) => Boolean(email) && adminEmails().includes(String(email).toLowerCase());

/** Store one event, or nothing if it is not on the list. Returns whether it was stored. */
export async function trackEvent(db: Db, userId: string | null, name: string, props: Record<string, unknown> = {}): Promise<boolean> {
  const spec = EVENTS[name];
  if (!spec) return false;
  let value: string | null = null;
  if (spec.prop) {
    const v = String(props[spec.prop] ?? '').toLowerCase();
    value = spec.values!.includes(v) ? v : 'other';
  }
  // The demo account is a shared login, so its "user" is not a person.
  const uid = userId === DEMO_USER_ID ? null : userId;
  await db.query(`insert into product_events (user_id, name, value) values ($1, $2, $3)`, [uid, name, value]);
  return true;
}

export async function pruneEvents(db: Db, days = 180): Promise<number> {
  return (await db.query(`delete from product_events where created_at < now() - make_interval(days => $1)`, [days])).rowCount ?? 0;
}

const pct = (n: number, d: number) => (d ? Math.round((n / d) * 100) : 0);

/** Setup steps in order; each step's count only includes people who also did every earlier step. */
export const FUNNEL = [
  ['signed_up', 'Signed up'],
  ['project', 'Named a project'],
  ['connected', 'Connected an AI tool'],
  ['checked', 'An agent checked StackMinder'],
  ['lesson', 'First lesson saved'],
  ['save', 'First repeat bug stopped'],
] as const;

export async function productReport(db: Db, opts: { days?: number } = {}) {
  const days = Math.min(Math.max(Math.floor(opts.days ?? 30), 1), 365);
  const demo = DEMO_USER_ID;

  // One row per person who signed up in the window, with when they reached each step.
  const people = (
    await db.query(
      `select p.id, p.created_at,
         (select min(created_at) from projects where user_id = p.id) as project,
         (select min(last_used_at) from api_keys where user_id = p.id and last_used_at is not null) as connected,
         (select min(created_at) from check_events where user_id = p.id) as checked,
         (select min(created_at) from lessons where user_id = p.id and source not in ('demo', 'sample')) as lesson,
         least(
           (select min(created_at) from check_events where user_id = p.id and mcp_tool = 'find_similar_error' and result_count > 0),
           (select min(created_at) from alerts where user_id = p.id and kind = 'production_match' and lesson_id is not null)
         ) as save,
         exists (select 1 from rules where user_id = p.id and status = 'active') as playbook,
         p.plan
       from profiles p
       where p.id <> $1 and p.created_at >= now() - make_interval(days => $2)`,
      [demo, days],
    )
  ).rows as Array<Record<string, any>>;

  const funnel: { step: string; label: string; people: number; percent: number; stuck_here: number }[] = [];
  let still = people;
  for (const [i, [key, label]] of FUNNEL.entries()) {
    if (i > 0) still = still.filter((p) => p[key]);
    funnel.push({ step: key, label, people: still.length, percent: pct(still.length, people.length), stuck_here: 0 });
  }
  for (let i = 0; i < funnel.length - 1; i++) funnel[i]!.stuck_here = funnel[i]!.people - funnel[i + 1]!.people;

  const hours = (a: Date, b: Date) => (b.getTime() - a.getTime()) / 3_600_000;
  const median = (xs: number[]) => {
    if (!xs.length) return null;
    const s = [...xs].sort((a, b) => a - b);
    const m = s.length >> 1;
    return Math.round((s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2) * 10) / 10;
  };
  const timeTo = (key: string) => median(people.filter((p) => p[key]).map((p) => hours(new Date(p.created_at), new Date(p[key]))));

  // Which AI tools agents use, and which sources people connect (everyone, not just the window).
  const tools = (
    await db.query(
      `select tool, count(distinct user_id)::int as people, count(*)::int as checks
         from check_events where user_id <> $1 and created_at >= now() - make_interval(days => $2)
        group by tool order by people desc, checks desc`,
      [demo, days],
    )
  ).rows;
  const connectedSources = (
    await db.query(`select provider as source, count(distinct user_id)::int as people from integration_secrets where user_id <> $1 group by provider`, [demo])
  ).rows;
  const usedSources = (
    await db.query(
      `select source, count(distinct user_id)::int as people, count(*)::int as runs,
              sum(case when status = 'failed' then 1 else 0 end)::int as failed
         from import_runs where user_id <> $1 and started_at >= now() - make_interval(days => $2)
        group by source order by people desc`,
      [demo, days],
    )
  ).rows;
  const addresses = (
    await db.query(
      `select count(*) filter (where hook_token is not null)::int as webhook_projects,
              count(*) filter (where inbox_token is not null)::int as inbox_projects
         from projects where user_id <> $1`,
      [demo],
    )
  ).rows[0];

  // Saves per week (last 8 weeks): the number that says whether StackMinder is worth paying for.
  const weekly = (
    await db.query(
      `with weeks as (select generate_series(date_trunc('week', now()) - interval '7 weeks', date_trunc('week', now()), interval '1 week') as week)
       select to_char(w.week, 'YYYY-MM-DD') as week,
         (select count(*) from check_events c where c.user_id <> $1 and c.mcp_tool = 'find_similar_error' and c.result_count > 0 and date_trunc('week', c.created_at) = w.week)::int as memory_saves,
         (select count(*) from alerts a where a.user_id <> $1 and a.kind = 'production_match' and a.lesson_id is not null and date_trunc('week', a.created_at) = w.week)::int as live_saves,
         (select count(*) from fix_outcomes f where f.user_id <> $1 and f.worked and date_trunc('week', f.created_at) = w.week)::int as fixes_held,
         (select count(*) from fix_outcomes f where f.user_id <> $1 and not f.worked and date_trunc('week', f.created_at) = w.week)::int as fixes_failed,
         (select count(distinct c.user_id) from check_events c where c.user_id <> $1 and date_trunc('week', c.created_at) = w.week)::int as active_people
       from weeks w order by w.week`,
      [demo],
    )
  ).rows;

  const events = (
    await db.query(
      `select name, value, count(*)::int as times, count(distinct user_id)::int as people
         from product_events where created_at >= now() - make_interval(days => $1)
        group by name, value order by name, times desc`,
      [days],
    )
  ).rows;

  const plans = (await db.query(`select plan, count(*)::int as people from profiles where id <> $1 group by plan order by people desc`, [demo])).rows;

  return {
    days,
    generated_at: new Date().toISOString(),
    signups: people.length,
    funnel,
    median_hours_to: { connect: timeTo('connected'), first_check: timeTo('checked'), first_save: timeTo('save') },
    playbook_people: people.filter((p) => p.playbook).length,
    tools,
    sources: { connected: connectedSources, imports: usedSources, ...addresses },
    weekly,
    events,
    plans,
  };
}
