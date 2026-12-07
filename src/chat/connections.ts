// Slack and Discord connections: where alerts are posted, and which
// workspace/server can save fixes into whose memory. The table is
// server-side only; the dashboard gets a safe summary (no addresses or
// tokens).

import crypto from 'node:crypto';
import { config } from '../config.js';
import type { Db } from '../db.js';
import { decrypt, encrypt } from '../integrations/secrets.js';

export type ChatProvider = 'slack' | 'discord';

export interface ChatConnection {
  id: string;
  user_id: string;
  provider: ChatProvider;
  webhook_url: string | null;
  bot_token: string | null;
  workspace_id: string | null;
  workspace_name: string | null;
  channel_name: string | null;
  project_id: string | null;
  send_alerts: boolean;
  save_fixes: boolean;
  created_at: string;
}

function toConnection(r: any): ChatConnection {
  return {
    id: r.id,
    user_id: r.user_id,
    provider: r.provider,
    webhook_url: r.webhook_ciphertext ? decrypt(r.webhook_ciphertext) : null,
    bot_token: r.bot_ciphertext ? decrypt(r.bot_ciphertext) : null,
    workspace_id: r.workspace_id,
    workspace_name: r.workspace_name,
    channel_name: r.channel_name,
    project_id: r.project_id,
    send_alerts: r.send_alerts,
    save_fixes: r.save_fixes,
    created_at: r.created_at,
  };
}

/** Webhook addresses people may paste (alerts only, no app needed). */
export function checkWebhookUrl(provider: ChatProvider, url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return 'Paste the whole webhook address, starting with https://';
  }
  if (u.protocol !== 'https:') return 'The webhook address must start with https://';
  if (provider === 'slack' && !(u.hostname === 'hooks.slack.com' && u.pathname.startsWith('/services/'))) {
    return 'Slack webhook addresses start with https://hooks.slack.com/services/';
  }
  if (provider === 'discord' && !(/^(ptb\.|canary\.)?discord(app)?\.com$/.test(u.hostname) && u.pathname.startsWith('/api/webhooks/'))) {
    return 'Discord webhook addresses start with https://discord.com/api/webhooks/';
  }
  return null;
}

export async function saveChatConnection(
  db: Db,
  userId: string,
  c: {
    provider: ChatProvider;
    webhookUrl?: string | null;
    botToken?: string | null;
    workspaceId?: string | null;
    workspaceName?: string | null;
    channelName?: string | null;
    projectId?: string | null;
  },
): Promise<void> {
  await db.query(
    `insert into chat_connections (user_id, provider, webhook_ciphertext, bot_ciphertext, workspace_id, workspace_name, channel_name, project_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (user_id, provider) do update set
       webhook_ciphertext = excluded.webhook_ciphertext, bot_ciphertext = excluded.bot_ciphertext,
       workspace_id = excluded.workspace_id, workspace_name = excluded.workspace_name,
       channel_name = excluded.channel_name, project_id = coalesce(excluded.project_id, chat_connections.project_id),
       created_at = now()`,
    [
      userId,
      c.provider,
      c.webhookUrl ? encrypt(c.webhookUrl) : null,
      c.botToken ? encrypt(c.botToken) : null,
      c.workspaceId ?? null,
      c.workspaceName ?? null,
      c.channelName ?? null,
      c.projectId ?? null,
    ],
  );
}

export async function updateChatSettings(
  db: Db,
  userId: string,
  provider: ChatProvider,
  s: { projectId?: string | null; sendAlerts?: boolean; saveFixes?: boolean },
): Promise<boolean> {
  if (s.projectId) {
    // The project must be one the person can use.
    const ok = await db.query(
      `select 1 from projects p where p.id = $1 and (p.user_id = $2 or exists (
         select 1 from team_members m where m.team_id = p.team_id and m.user_id = $2))`,
      [s.projectId, userId],
    );
    if (!ok.rowCount) return false;
  }
  const r = await db.query(
    `update chat_connections set
       project_id = case when $3::boolean then $4::uuid else project_id end,
       send_alerts = coalesce($5, send_alerts),
       save_fixes = coalesce($6, save_fixes)
     where user_id = $1 and provider = $2`,
    [userId, provider, s.projectId !== undefined, s.projectId ?? null, s.sendAlerts ?? null, s.saveFixes ?? null],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function deleteChatConnection(db: Db, userId: string, provider: ChatProvider): Promise<void> {
  await db.query(`delete from chat_connections where user_id = $1 and provider = $2`, [userId, provider]);
}

export async function chatConnectionsFor(db: Db, userId: string): Promise<ChatConnection[]> {
  const r = await db.query(`select * from chat_connections where user_id = $1 order by provider`, [userId]);
  return r.rows.map(toConnection);
}

/** Connections for a Slack workspace or Discord server (one per person who connected it). */
export async function chatConnectionsForWorkspace(db: Db, provider: ChatProvider, workspaceId: string): Promise<ChatConnection[]> {
  const r = await db.query(`select * from chat_connections where provider = $1 and workspace_id = $2`, [provider, workspaceId]);
  return r.rows.map(toConnection);
}

/** What the dashboard may see. */
export function summary(c: ChatConnection) {
  return {
    provider: c.provider,
    workspace_name: c.workspace_name,
    channel_name: c.channel_name,
    project_id: c.project_id,
    send_alerts: c.send_alerts,
    save_fixes: c.save_fixes,
    can_save_fixes: c.provider === 'slack' ? Boolean(c.bot_token) : Boolean(c.workspace_id),
    connected_at: c.created_at,
  };
}

// --- Signed "state" for the Slack and Discord sign-in round trip ------------

function stateKey(): Buffer {
  return crypto.createHash('sha256').update(`chat-state:${config.encryptionKey ?? ''}`).digest();
}

export function makeChatState(userId: string, provider: ChatProvider, projectId: string | null, now = Date.now()): string {
  const body = Buffer.from(JSON.stringify({ u: userId, p: provider, j: projectId, e: now + 15 * 60_000, n: crypto.randomBytes(8).toString('hex') })).toString('base64url');
  const sig = crypto.createHmac('sha256', stateKey()).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function readChatState(state: string, provider: ChatProvider, now = Date.now()): { userId: string; projectId: string | null } | null {
  const [body, sig] = state.split('.');
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', stateKey()).update(body).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    const j = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (j.p !== provider || typeof j.u !== 'string' || j.e < now) return null;
    return { userId: j.u, projectId: j.j ?? null };
  } catch {
    return null;
  }
}
