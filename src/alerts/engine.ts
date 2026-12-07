// Alerts engine: looks across all of a user's projects for trouble worth a
// heads-up. Runs as the user (row-level security applies). Each alert has a
// dedupe key, so the same warning is never raised twice, and a dismissed
// alert stays dismissed.

import type { Tx } from '../db.js';
import { checkRates } from '../core/checkRate.js';

export interface NewAlert {
  kind: 'production_match' | 'recurring_error' | 'sibling_fix' | 'outdated_note' | 'failing_fix' | 'low_check_rate';
  title: string;
  body: string;
  projectId?: string | null;
  lessonId?: string | null;
  relatedProjectId?: string | null;
  dedupeKey: string;
}

// Tags too generic to say two projects share a setup.
const GENERIC_TAGS = new Set(['api', 'deploy', 'dependencies', 'typescript', 'react', 'networking', 'env', 'bug', 'fix', 'error']);

const DAY = 86_400_000;

export async function findAlerts(tx: Tx, now = new Date()): Promise<NewAlert[]> {
  const alerts: NewAlert[] = [];
  const monthAgo = new Date(now.getTime() - 30 * DAY);

  // 1. Recurring errors: the same problem keeps coming back.
  const recurring = (
    await tx.query(
      `select l.id, l.title, l.times_seen, l.project_id, p.name as project_name
         from lessons l left join projects p on p.id = l.project_id
        where l.status = 'active' and l.times_seen >= 3 and l.last_seen_at >= $1
        order by l.times_seen desc limit 10`,
      [monthAgo],
    )
  ).rows;
  for (const l of recurring) {
    const tier = l.times_seen >= 10 ? 10 : l.times_seen >= 5 ? 5 : 3;
    alerts.push({
      kind: 'recurring_error',
      title: `Recurring error: ${l.title}`,
      body: `This has come up ${l.times_seen} times${l.project_name ? ` in ${l.project_name}` : ''}. A lasting fix (or a rule) may save more credits than fixing it again.`,
      projectId: l.project_id,
      lessonId: l.id,
      dedupeKey: `recurring:${l.id}:${tier}`,
    });
  }

  // 2. Fixes that do not hold.
  const failing = (
    await tx.query(
      `select l.id, l.title, l.fix_failed_count, l.fix_worked_count, l.project_id
         from lessons l
        where l.status = 'active' and l.fix_failed_count >= 2 and l.fix_failed_count > l.fix_worked_count
        order by l.fix_failed_count desc limit 10`,
    )
  ).rows;
  for (const l of failing) {
    alerts.push({
      kind: 'failing_fix',
      title: `Fix not holding: ${l.title}`,
      body: `The remembered fix failed ${l.fix_failed_count} times and worked ${l.fix_worked_count}. Update the lesson once you find the real fix, so agents stop repeating the old one.`,
      projectId: l.project_id,
      lessonId: l.id,
      dedupeKey: `failing:${l.id}:${l.fix_failed_count >= 5 ? 5 : 2}`,
    });
  }

  // 3. A fix in one project that a sibling project with the same setup may need.
  const projects = (
    await tx.query(
      `select p.id, p.name, coalesce(array_agg(distinct t) filter (where t is not null), '{}') as tags
         from projects p
         left join lessons l on l.project_id = p.id and l.status <> 'archived'
         left join lateral unnest(l.tags) t on true
        where not p.archived
        group by p.id, p.name`,
    )
  ).rows as { id: string; name: string; tags: string[] }[];
  if (projects.length > 1) {
    const recentFixes = (
      await tx.query(
        `select l.id, l.title, l.tags, l.error_signature, l.project_id, p.name as project_name
           from lessons l join projects p on p.id = l.project_id
          where l.status = 'active' and l.fix <> '' and l.occurred_at >= $1
            and l.fix_failed_count <= l.fix_worked_count
          order by l.fix_worked_count desc, l.occurred_at desc limit 30`,
        [monthAgo],
      )
    ).rows;
    let count = 0;
    for (const fix of recentFixes) {
      const specific = (fix.tags as string[]).filter((t) => !GENERIC_TAGS.has(t));
      if (!specific.length) continue;
      for (const other of projects) {
        if (other.id === fix.project_id || count >= 5) continue;
        const shared = specific.filter((t) => other.tags.includes(t));
        if (!shared.length) continue;
        // Skip if the sibling already has a lesson like this one.
        const has = (
          await tx.query(
            `select 1 from lessons
              where project_id = $1 and status <> 'archived'
                and (lower(title) = lower($2)
                     or ($3 <> '' and error_signature <> '' and extensions.similarity(error_signature, $3) > 0.6))
              limit 1`,
            [other.id, fix.title, fix.error_signature],
          )
        ).rowCount;
        if (has) continue;
        alerts.push({
          kind: 'sibling_fix',
          title: `Fix not yet applied: ${fix.title}`,
          body: `You fixed this in ${fix.project_name}. ${other.name} uses the same setup (${shared.join(', ')}), so it may have the same problem.`,
          projectId: other.id,
          lessonId: fix.id,
          relatedProjectId: fix.project_id,
          dedupeKey: `sibling:${fix.id}:${other.id}`,
        });
        count++;
      }
    }
  }

  // 4. Outdated notes: old lessons nobody has used or confirmed in months.
  const stale = (
    await tx.query(
      `select l.id, l.title, l.project_id, l.last_seen_at
         from lessons l
        where l.status = 'active' and l.last_seen_at < $1 and l.fix_worked_count = 0
        order by l.last_seen_at asc limit 5`,
      [new Date(now.getTime() - 120 * DAY)],
    )
  ).rows;
  for (const l of stale) {
    alerts.push({
      kind: 'outdated_note',
      title: `Possibly outdated: ${l.title}`,
      body: 'Nobody has needed or confirmed this lesson in over four months. Keep it, update it, or mark it outdated so agents trust it less.',
      projectId: l.project_id,
      lessonId: l.id,
      dedupeKey: `outdated:${l.id}`,
    });
  }

  // 5. Tools that stopped checking memory.
  for (const t of await checkRates(tx, now)) {
    if (t.health !== 'poor' && t.health !== 'off') continue;
    if (t.health === 'off' && !t.lastSeen) continue;
    const week = Math.floor(now.getTime() / (7 * DAY));
    alerts.push({
      kind: 'low_check_rate',
      title: t.health === 'off' ? `${t.label} stopped using memory` : `${t.label} rarely checks memory`,
      body:
        t.health === 'off'
          ? `${t.label} has not called StackMinder in over two weeks. It may be disconnected. Use "Reconnect" on the Overview page.`
          : `${t.label} checked memory in only ${t.rate}% of work sessions this month. Use "Fix it" on the Overview page.`,
      dedupeKey: `checkrate:${t.tool}:${week}`,
    });
  }

  return alerts;
}

/** Find alerts and store the new ones. Returns how many were added. */
export async function refreshAlerts(tx: Tx, userId: string, now = new Date()): Promise<number> {
  const found = await findAlerts(tx, now);
  let added = 0;
  for (const a of found) {
    const r = await tx.query(
      `insert into alerts (user_id, project_id, kind, title, body, lesson_id, related_project_id, dedupe_key)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (user_id, dedupe_key) do nothing`,
      [userId, a.projectId ?? null, a.kind, a.title, a.body, a.lessonId ?? null, a.relatedProjectId ?? null, a.dedupeKey],
    );
    added += r.rowCount ?? 0;
  }
  return added;
}

export const ALERT_PRIORITY: Record<NewAlert['kind'], number> = {
  production_match: -1,
  failing_fix: 0,
  recurring_error: 1,
  sibling_fix: 2,
  low_check_rate: 3,
  outdated_note: 4,
};

export async function openAlerts(tx: Tx) {
  const rows = (
    await tx.query(
      `select a.id, a.kind, a.title, a.body, a.created_at, a.project_id, a.lesson_id, p.name as project_name
         from alerts a left join projects p on p.id = a.project_id
        where a.status = 'open'
        order by a.created_at desc limit 50`,
    )
  ).rows;
  return rows.sort(
    (a, b) => ALERT_PRIORITY[a.kind as NewAlert['kind']] - ALERT_PRIORITY[b.kind as NewAlert['kind']],
  );
}
