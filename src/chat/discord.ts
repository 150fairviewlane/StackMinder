// Discord: post StackMinder alerts to a channel, and save a fix from any
// message with the "Save fix to StackMinder" message command (right-click or
// long-press a message > Apps).
//
// Why a command instead of watching every message: reading all messages
// needs a bot that stays connected to Discord's live gateway and the
// privileged Message Content intent. A message command works over plain
// HTTPS, which fits Autoscale hosting, and Discord includes the chosen
// message's text without the privileged intent.
//
// One tap ("Add to Discord") needs a Discord application owned by StackMinder:
//   DISCORD_CLIENT_ID (application id), DISCORD_CLIENT_SECRET, DISCORD_PUBLIC_KEY,
//   DISCORD_BOT_TOKEN (only for `npm run discord:register`, which creates the command).
// Without them, people can still paste a channel webhook address for alerts.
//
// Built from Discord's docs:
//   Authorize: https://discord.com/oauth2/authorize?client_id&response_type=code&scope=applications.commands%20webhook.incoming&redirect_uri&state
//   Token:     POST https://discord.com/api/v10/oauth2/token (form: grant_type=authorization_code, code, redirect_uri; Basic client auth)
//              -> { access_token, webhook: { url, guild_id, channel_id, name }, ... }
//   Interactions: POST <app>/webhooks/discord/interactions, Ed25519-signed:
//              X-Signature-Ed25519 over (X-Signature-Timestamp + body) with DISCORD_PUBLIC_KEY.
//              PING (type 1) -> { type: 1 }; command (type 2) -> { type: 4, data: { content, flags: 64 } }
//              Message command: data.type 3, data.target_id, data.resolved.messages[target_id]

import crypto from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { config } from '../config.js';
import { withUser, type Db } from '../db.js';
import { saveLesson } from '../core/memory.js';
import { chatConnectionsForWorkspace, saveChatConnection } from './connections.js';
import { lessonFromThread, looksLikeError, type ChatMessage } from './fixDetect.js';

export const DISCORD_COMMAND_NAME = 'Save fix to StackMinder';
export const discordApiBase = () => (process.env.DISCORD_API_URL || 'https://discord.com/api/v10').replace(/\/$/, '');

export function discordConfigured(): boolean {
  return Boolean(process.env.DISCORD_CLIENT_ID && process.env.DISCORD_CLIENT_SECRET && process.env.DISCORD_PUBLIC_KEY);
}

export const discordRedirectUri = () => `${config.appUrl}/oauth/discord/callback`;

export function discordAuthorizeUrl(state: string): string {
  const u = new URL('https://discord.com/oauth2/authorize');
  u.searchParams.set('client_id', process.env.DISCORD_CLIENT_ID ?? '');
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', 'applications.commands webhook.incoming');
  u.searchParams.set('redirect_uri', discordRedirectUri());
  u.searchParams.set('state', state);
  return u.toString();
}

export async function finishDiscordInstall(db: Db, userId: string, projectId: string | null, code: string, fetchImpl: typeof fetch = fetch) {
  const basic = Buffer.from(`${process.env.DISCORD_CLIENT_ID}:${process.env.DISCORD_CLIENT_SECRET}`).toString('base64');
  const res = await fetchImpl(`${discordApiBase()}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${basic}` },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: discordRedirectUri() }).toString(),
  });
  const body = (await res.json().catch(() => ({}))) as any;
  if (!res.ok || !body.webhook?.url) throw new Error(`Discord did not finish the connection (${body.error_description ?? body.error ?? res.status}).`);
  await saveChatConnection(db, userId, {
    provider: 'discord',
    webhookUrl: body.webhook.url,
    workspaceId: body.webhook.guild_id ?? body.guild?.id ?? null,
    workspaceName: body.guild?.name ?? null,
    channelName: body.webhook.name ?? null,
    projectId,
  });
  return { server: body.guild?.name ?? 'Discord' };
}

/** Raw 32-byte Ed25519 public key (hex) to a Node key object. */
function publicKey(hex: string) {
  const der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(hex, 'hex')]);
  return crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
}

export function verifyDiscord(publicKeyHex: string, headers: IncomingHttpHeaders, raw: string): boolean {
  const sig = String(headers['x-signature-ed25519'] ?? '');
  const ts = String(headers['x-signature-timestamp'] ?? '');
  if (!/^[0-9a-f]{128}$/i.test(sig) || !ts || !/^[0-9a-f]{64}$/i.test(publicKeyHex)) return false;
  try {
    return crypto.verify(null, Buffer.from(ts + raw), publicKey(publicKeyHex), Buffer.from(sig, 'hex'));
  } catch {
    return false;
  }
}

const reply = (content: string) => ({ type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } });

/** Handle one interaction from Discord and return the response body. */
export async function handleDiscordInteraction(db: Db, body: any): Promise<unknown> {
  if (body?.type === 1) return { type: 1 };
  if (body?.type !== 2 || body?.data?.name !== DISCORD_COMMAND_NAME) return reply('Unknown command.');
  const guild = String(body.guild_id ?? '');
  const conns = guild ? (await chatConnectionsForWorkspace(db, 'discord', guild)).filter((c) => c.save_fixes) : [];
  if (!conns.length) return reply('This server is not connected to StackMinder yet. Connect it on the StackMinder Integrations page.');
  const target = body.data?.resolved?.messages?.[body.data?.target_id];
  if (!target?.content) return reply('That message has no text to save.');
  // The error can be in the chosen message, or in the message it replied to.
  const msgs: ChatMessage[] = [];
  const ref = target.referenced_message;
  if (ref?.content) msgs.push({ text: String(ref.content), isBot: Boolean(ref.author?.bot) });
  msgs.push({ text: String(target.content), isBot: false });
  let lesson = lessonFromThread(msgs);
  if (!lesson && !looksLikeError(msgs.map((m) => m.text).join('\n'))) {
    return reply('I could not find an error in that message. Use it on a reply to the error message, or on a message that has both the error and the fix.');
  }
  if (!lesson) lesson = { title: String(target.content).slice(0, 120), errorMessage: String(target.content).slice(0, 1500), fix: String(target.content).slice(0, 2000) };
  let title = '';
  for (const c of conns) {
    const r = await withUser(db, c.user_id, (tx) =>
      saveLesson(tx, c.user_id, {
        projectId: c.project_id,
        title: lesson!.title,
        problem: lesson!.errorMessage,
        errorMessage: lesson!.errorMessage,
        fix: lesson!.fix,
        source: 'discord',
        sourceRef: `discord:${guild}:${body.channel_id ?? ''}:${target.id ?? ''}`,
        tool: 'discord',
        tags: ['discord'],
      }),
    );
    title = r.lesson.title;
  }
  return reply(`Saved to StackMinder: "${title.slice(0, 100)}". Next time an AI agent hits this error, it gets this fix.`);
}

/** The message command, for `npm run discord:register`. */
export const DISCORD_COMMANDS = [{ name: DISCORD_COMMAND_NAME, type: 3, contexts: [0], integration_types: [0] }];

export async function postDiscordWebhook(url: string, payload: { title: string; description: string; url?: string }, fetchImpl: typeof fetch = fetch): Promise<void> {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'StackMinder',
      allowed_mentions: { parse: [] },
      embeds: [{ title: payload.title.slice(0, 250), description: payload.description.slice(0, 3800), url: payload.url, color: 0xe5484d }],
    }),
  });
  if (!res.ok) throw new Error(`Discord returned ${res.status}`);
}
