// Slack: post StackMinder alerts to a channel, and save a fix when someone
// says "fixed it" in a thread that started with an error.
//
// One tap ("Add to Slack") needs a Slack app owned by StackMinder:
//   SLACK_CLIENT_ID, SLACK_CLIENT_SECRET, SLACK_SIGNING_SECRET
// (docs/slack-app-manifest.yml creates it in two minutes). Without them,
// people can still paste an incoming webhook address for alerts only.
//
// Built from Slack's docs:
//   Authorize: https://slack.com/oauth/v2/authorize?client_id&scope&redirect_uri&state
//   Token:     POST https://slack.com/api/oauth.v2.access (client_id, client_secret, code, redirect_uri)
//              -> { ok, access_token, team: { id, name }, incoming_webhook: { channel, channel_id, url } }
//   Events:    POST <app>/webhooks/slack/events, signed with
//              X-Slack-Signature = "v0=" + hex(HMAC_SHA256(signing secret, "v0:" + X-Slack-Request-Timestamp + ":" + body))
//              url_verification -> reply with { challenge }; reply within 3 s.
//   Thread:    GET https://slack.com/api/conversations.replies?channel&ts  (channels:history / groups:history)
//   Reply:     POST https://slack.com/api/chat.postMessage { channel, thread_ts, text }

import crypto from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { config } from '../config.js';
import { withUser, type Db } from '../db.js';
import { saveLesson } from '../core/memory.js';
import { chatConnectionsForWorkspace, saveChatConnection } from './connections.js';
import { isFixedMessage, lessonFromThread, type ChatMessage } from './fixDetect.js';

export const SLACK_SCOPES = ['incoming-webhook', 'chat:write', 'channels:history', 'groups:history'];
export const slackApiBase = () => (process.env.SLACK_API_URL || 'https://slack.com/api').replace(/\/$/, '');

export function slackConfigured(): boolean {
  return Boolean(process.env.SLACK_CLIENT_ID && process.env.SLACK_CLIENT_SECRET && process.env.SLACK_SIGNING_SECRET);
}

export const slackRedirectUri = () => `${config.appUrl}/oauth/slack/callback`;

export function slackAuthorizeUrl(state: string): string {
  const u = new URL('https://slack.com/oauth/v2/authorize');
  u.searchParams.set('client_id', process.env.SLACK_CLIENT_ID ?? '');
  u.searchParams.set('scope', SLACK_SCOPES.join(','));
  u.searchParams.set('redirect_uri', slackRedirectUri());
  u.searchParams.set('state', state);
  return u.toString();
}

export async function finishSlackInstall(db: Db, userId: string, projectId: string | null, code: string, fetchImpl: typeof fetch = fetch) {
  const res = await fetchImpl(`${slackApiBase()}/oauth.v2.access`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.SLACK_CLIENT_ID ?? '',
      client_secret: process.env.SLACK_CLIENT_SECRET ?? '',
      code,
      redirect_uri: slackRedirectUri(),
    }).toString(),
  });
  const body = (await res.json().catch(() => ({}))) as any;
  if (!body.ok) throw new Error(`Slack did not finish the connection (${body.error ?? res.status}).`);
  await saveChatConnection(db, userId, {
    provider: 'slack',
    webhookUrl: body.incoming_webhook?.url ?? null,
    botToken: body.access_token ?? null,
    workspaceId: body.team?.id ?? null,
    workspaceName: body.team?.name ?? null,
    channelName: body.incoming_webhook?.channel ?? null,
    projectId,
  });
  return { workspace: body.team?.name ?? 'Slack', channel: body.incoming_webhook?.channel ?? null };
}

/** Check a request really comes from Slack (and is less than 5 minutes old). */
export function verifySlack(signingSecret: string, headers: IncomingHttpHeaders, raw: string, now = Date.now()): boolean {
  const ts = String(headers['x-slack-request-timestamp'] ?? '');
  const sig = String(headers['x-slack-signature'] ?? '');
  if (!ts || !sig || Math.abs(now / 1000 - Number(ts)) > 300) return false;
  const expected = `v0=${crypto.createHmac('sha256', signingSecret).update(`v0:${ts}:${raw}`).digest('hex')}`;
  return sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

async function slackCall(f: typeof fetch, token: string, method: string, params: Record<string, string>, post = false): Promise<any> {
  const url = post ? `${slackApiBase()}/${method}` : `${slackApiBase()}/${method}?${new URLSearchParams(params)}`;
  const res = await f(url, {
    method: post ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, ...(post ? { 'Content-Type': 'application/json; charset=utf-8' } : {}) },
    body: post ? JSON.stringify(params) : undefined,
  });
  return res.json().catch(() => ({ ok: false }));
}

/**
 * Handle one Events API delivery. Returns what to send back right away
 * (Slack wants an answer within 3 seconds); slow work goes in `later`.
 */
export function handleSlackEvent(
  db: Db,
  body: any,
  fetchImpl: typeof fetch = fetch,
): { reply: unknown; later?: () => Promise<{ saved: number }> } {
  if (body?.type === 'url_verification') return { reply: { challenge: String(body.challenge ?? '') } };
  if (body?.type !== 'event_callback') return { reply: { ok: true } };
  const ev = body.event ?? {};
  // Only plain messages from people, inside a thread.
  if (ev.type !== 'message' || ev.subtype || ev.bot_id || !ev.thread_ts || ev.thread_ts === ev.ts) return { reply: { ok: true } };
  if (!isFixedMessage(String(ev.text ?? ''))) return { reply: { ok: true } };
  const team = String(body.team_id ?? ev.team ?? '');
  return {
    reply: { ok: true },
    later: async () => {
      let saved = 0;
      for (const c of await chatConnectionsForWorkspace(db, 'slack', team)) {
        if (!c.save_fixes || !c.bot_token) continue;
        const thread = await slackCall(fetchImpl, c.bot_token, 'conversations.replies', { channel: ev.channel, ts: ev.thread_ts, limit: '50' });
        if (!thread.ok) {
          console.warn('[slack] could not read the thread:', thread.error);
          continue;
        }
        const msgs: ChatMessage[] = ((thread.messages ?? []) as any[])
          .filter((m) => Number(m.ts) <= Number(ev.ts))
          .map((m) => ({ text: String(m.text ?? ''), author: m.user, isBot: Boolean(m.bot_id) }));
        const lesson = lessonFromThread(msgs);
        if (!lesson) continue;
        const r = await withUser(db, c.user_id, (tx) =>
          saveLesson(tx, c.user_id, {
            projectId: c.project_id,
            title: lesson.title,
            problem: lesson.errorMessage,
            errorMessage: lesson.errorMessage,
            fix: lesson.fix,
            source: 'slack',
            sourceRef: `slack:${team}:${ev.channel}:${ev.thread_ts}`,
            tool: 'slack',
            tags: ['slack'],
          }),
        );
        saved++;
        await slackCall(
          fetchImpl,
          c.bot_token,
          'chat.postMessage',
          {
            channel: ev.channel,
            thread_ts: ev.thread_ts,
            text: `${r.created ? 'Saved to StackMinder' : 'Updated in StackMinder'}: "${r.lesson.title.slice(0, 100)}". Next time an AI agent hits this error, it gets this fix.`,
          },
          true,
        );
      }
      return { saved };
    },
  };
}

/** Post one message through an incoming webhook. */
export async function postSlackWebhook(url: string, text: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const res = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, unfurl_links: false }) });
  if (!res.ok) throw new Error(`Slack returned ${res.status}`);
}
