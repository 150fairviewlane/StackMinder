// Post new alerts to Slack and Discord. Only alerts worth interrupting
// someone for: a live error with a known fix, a fix that keeps failing, an
// error that keeps coming back. Each alert is posted once, and only alerts
// created after the chat was connected (so connecting doesn't flood the
// channel with old news).

import { config } from '../config.js';
import type { Db } from '../db.js';
import { chatConnectionsFor } from './connections.js';
import { postDiscordWebhook } from './discord.js';
import { postSlackWebhook } from './slack.js';

const CHAT_KINDS = ['production_match', 'failing_fix', 'recurring_error'];
const MAX_PER_RUN = 10;

function slackEscape(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export async function deliverChatAlerts(db: Db, userId: string, fetchImpl: typeof fetch = fetch): Promise<{ sent: number }> {
  const conns = (await chatConnectionsFor(db, userId)).filter((c) => c.send_alerts && c.webhook_url);
  if (!conns.length) return { sent: 0 };
  const since = conns.map((c) => c.created_at).sort()[0];
  const alerts = (
    await db.query(
      `select a.id, a.kind, a.title, a.body, a.created_at, p.name as project_name
         from alerts a left join projects p on p.id = a.project_id
        where a.user_id = $1 and a.status = 'open' and a.notified_at is null
          and a.kind = any($2) and a.created_at >= $3 and a.created_at > now() - interval '2 days'
        order by a.created_at limit $4`,
      [userId, CHAT_KINDS, since, MAX_PER_RUN],
    )
  ).rows;
  let sent = 0;
  for (const a of alerts) {
    const link = `${config.appUrl}/#alerts`;
    const where = a.project_name ? ` (${a.project_name})` : '';
    for (const c of conns) {
      if (new Date(a.created_at) < new Date(c.created_at)) continue;
      try {
        if (c.provider === 'slack') {
          await postSlackWebhook(c.webhook_url!, `*${slackEscape(a.title)}*${slackEscape(where)}\n${slackEscape(a.body)}\n<${link}|Open in DejaFixed> to copy a ready-made fix prompt.`, fetchImpl);
        } else {
          await postDiscordWebhook(c.webhook_url!, { title: `${a.title}${where}`, description: `${a.body}\n\nOpen DejaFixed to copy a ready-made fix prompt.`, url: link }, fetchImpl);
        }
        sent++;
      } catch (err) {
        console.warn(`[chat] could not post to ${c.provider}: ${(err as Error).message}`);
      }
    }
    await db.query(`update alerts set notified_at = now() where id = $1`, [a.id]);
  }
  return { sent };
}

/** Run for everyone with a chat connection (hourly tick and /internal/cron?task=alerts). */
export async function deliverChatAlertsForAll(db: Db, fetchImpl: typeof fetch = fetch): Promise<{ users: number; sent: number }> {
  const users = (await db.query(`select distinct user_id from chat_connections where send_alerts`)).rows as { user_id: string }[];
  let sent = 0;
  for (const u of users) {
    try {
      sent += (await deliverChatAlerts(db, u.user_id, fetchImpl)).sent;
    } catch (err) {
      console.warn(`[chat] failed for one user: ${(err as Error).message}`);
    }
  }
  return { users: users.length, sent };
}
