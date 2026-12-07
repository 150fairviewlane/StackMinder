// Slack and Discord: alerts posted to a channel, fixes saved from chat.

import crypto from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { withUser } from '../src/db.js';
import { saveLesson } from '../src/core/memory.js';
import { isFixedMessage, lessonFromThread } from '../src/chat/fixDetect.js';
import { checkWebhookUrl, makeChatState, readChatState, saveChatConnection } from '../src/chat/connections.js';
import { deliverChatAlerts } from '../src/chat/notify.js';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';

process.env.ENCRYPTION_KEY = 'test-encryption-key-0123456789abcdef';
const db = testDb();
afterAll(closeTestDb);

describe('spotting fixes in chat', () => {
  it('knows "fixed" from "not fixed"', () => {
    for (const t of ['fixed it!', 'that worked, thanks', 'works now 🎉', 'Solved: it was the env var', '✅', 'ok that did it']) expect(isFixedMessage(t), t).toBe(true);
    for (const t of ['still not fixed', 'is it fixed?', "didn't work", 'hello', 'this is not working']) expect(isFixedMessage(t), t).toBe(false);
  });

  it('builds a lesson from a thread: error first, fix in between', () => {
    const l = lessonFromThread([
      { text: 'Deploy broke:\n```Error: Cannot find module \'./Header\'```' },
      { text: 'probably the file name case, header.tsx vs Header.tsx' },
      { text: 'bot says hi', isBot: true },
      { text: 'renamed it with git mv' },
      { text: 'fixed it!' },
    ])!;
    expect(l.errorMessage).toBe("Error: Cannot find module './Header'");
    expect(l.fix).toBe('probably the file name case, header.tsx vs Header.tsx\nrenamed it with git mv');
    expect(lessonFromThread([{ text: 'lunch?' }, { text: 'fixed it' }])).toBeNull();
    // The "fixed" message can carry the explanation itself.
    expect(lessonFromThread([{ text: 'TypeError: x is undefined' }, { text: 'fixed it by adding the missing await in loadUser' }])!.fix).toMatch(/missing await/);
  });
});

describe('connections', () => {
  it('accepts only real Slack and Discord webhook addresses', () => {
    expect(checkWebhookUrl('slack', 'https://hooks.slack.com/services/T1/B2/xyz')).toBeNull();
    expect(checkWebhookUrl('slack', 'https://evil.example/services/x')).toMatch(/hooks\.slack\.com/);
    expect(checkWebhookUrl('discord', 'https://discord.com/api/webhooks/1/abc')).toBeNull();
    expect(checkWebhookUrl('discord', 'http://discord.com/api/webhooks/1/abc')).toMatch(/https/);
  });

  it('signed state for the sign-in round trip', () => {
    const s = makeChatState('11111111-1111-1111-1111-111111111111', 'slack', null);
    expect(readChatState(s, 'slack')?.userId).toBe('11111111-1111-1111-1111-111111111111');
    expect(readChatState(s, 'discord')).toBeNull();
    const [body, sig] = s.split('.');
    expect(readChatState(`${body}.${sig[0] === 'A' ? 'B' : 'A'}${sig.slice(1)}`, 'slack')).toBeNull();
    expect(readChatState(`${Buffer.from(JSON.stringify({ u: 'someone-else', p: 'slack', e: Date.now() + 1e6 })).toString('base64url')}.${sig}`, 'slack')).toBeNull();
    expect(readChatState(makeChatState('u', 'slack', null, Date.now() - 3600_000), 'slack')).toBeNull();
  });
});

// --- Through the app -----------------------------------------------------------

const SLACK_SECRET = 'slack-signing-secret';
const { publicKey: dPub, privateKey: dPriv } = crypto.generateKeyPairSync('ed25519');
const DISCORD_PUBLIC_HEX = (dPub.export({ format: 'der', type: 'spki' }) as Buffer).subarray(12).toString('hex');

function slackSigned(body: unknown) {
  const raw = JSON.stringify(body);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `v0=${crypto.createHmac('sha256', SLACK_SECRET).update(`v0:${ts}:${raw}`).digest('hex')}`;
  return { raw, headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': sig, 'content-type': 'application/json' } };
}
function discordSigned(body: unknown) {
  const raw = JSON.stringify(body);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = crypto.sign(null, Buffer.from(ts + raw), dPriv).toString('hex');
  return { raw, headers: { 'x-signature-ed25519': sig, 'x-signature-timestamp': ts, 'content-type': 'application/json' } };
}

describe('Slack and Discord through the app', () => {
  let u: string;
  const users: Record<string, string> = {};
  const posted: { url: string; body: any }[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (String(init.body).startsWith('{') ? JSON.parse(String(init.body)) : Object.fromEntries(new URLSearchParams(String(init.body)))) : null;
    posted.push({ url, body });
    if (url.includes('/oauth.v2.access')) {
      return Response.json({ ok: true, access_token: 'xoxb-test', team: { id: 'T1', name: 'Dave Co' }, incoming_webhook: { channel: '#alerts', channel_id: 'C1', url: 'https://hooks.slack.com/services/T1/B1/abc' } });
    }
    if (url.includes('/oauth2/token')) {
      return Response.json({ access_token: 'x', webhook: { url: 'https://discord.com/api/webhooks/9/tok', guild_id: 'G1', channel_id: 'C9', name: 'StackMinder' }, guild: { id: 'G1', name: 'Builders' } });
    }
    if (url.includes('conversations.replies')) {
      return Response.json({
        ok: true,
        messages: [
          { ts: '1.0', user: 'U1', text: 'Checkout broke: `StripeSignatureVerificationError: No signatures found matching the expected signature for payload`' },
          { ts: '2.0', user: 'U2', text: 'use the raw body for the webhook route, express.json() runs first' },
          { ts: '3.0', user: 'U1', text: 'that fixed it 🙌' },
          { ts: '4.0', user: 'U3', text: 'later message' },
        ],
      });
    }
    return new Response('ok', { status: 200 });
  }) as typeof fetch;
  const app = createApp({ db, fetchImpl: f, verifyToken: async (t) => (users[t] ? { id: users[t]!, email: `${t}@example.com` } : null) });
  const as = (x: string) => ({ Authorization: `Bearer ${x}` });

  beforeEach(async () => {
    await resetDb();
    posted.length = 0;
    u = await createUser('dave@example.com', 'pro');
    users.dave = u;
    process.env.SLACK_CLIENT_ID = 'sc';
    process.env.SLACK_CLIENT_SECRET = 'ss';
    process.env.SLACK_SIGNING_SECRET = SLACK_SECRET;
    process.env.DISCORD_CLIENT_ID = 'dc';
    process.env.DISCORD_CLIENT_SECRET = 'ds';
    process.env.DISCORD_PUBLIC_KEY = DISCORD_PUBLIC_HEX;
  });

  it('one tap Slack: connect, alerts posted once, "fixed it" in a thread saves the fix', async () => {
    const p = (await request(app).post('/api/projects').set(as('dave')).send({ name: 'Shop' }).expect(200)).body.project;
    expect((await request(app).get('/api/chat').set(as('dave'))).body.one_tap).toEqual({ slack: true, discord: true });
    const { url } = (await request(app).post('/api/chat/slack/connect').set(as('dave')).send({ project_id: p.id }).expect(200)).body;
    const state = new URL(url).searchParams.get('state')!;
    expect(new URL(url).searchParams.get('scope')).toBe('incoming-webhook,chat:write,channels:history,groups:history');
    expect((await request(app).get(`/oauth/slack/callback?code=c1&state=${encodeURIComponent(state)}`)).headers.location).toBe('/#/integrations?slack=connected');
    expect((await request(app).get('/oauth/slack/callback?code=c1&state=forged.sig')).headers.location).toBe('/#/integrations?slack=failed');
    const conns = (await request(app).get('/api/chat').set(as('dave'))).body.connections;
    expect(conns).toEqual([expect.objectContaining({ provider: 'slack', workspace_name: 'Dave Co', channel_name: '#alerts', project_id: p.id, can_save_fixes: true })]);
    expect(JSON.stringify(conns)).not.toMatch(/hooks\.slack|xoxb/);

    // An alert after connecting is posted once.
    await db.query(`insert into alerts (user_id, project_id, kind, title, body, dedupe_key) values ($1, $2, 'production_match', 'Known fix for a live error: X', 'Body <b>', 'k1')`, [u, p.id]);
    await db.query(`insert into alerts (user_id, project_id, kind, title, body, dedupe_key) values ($1, $2, 'low_check_rate', 'Not for chat', 'b', 'k2')`, [u, p.id]);
    expect((await deliverChatAlerts(db, u, f)).sent).toBe(1);
    expect((await deliverChatAlerts(db, u, f)).sent).toBe(0);
    const msg = posted.find((x) => x.url.startsWith('https://hooks.slack.com/'))!;
    expect(msg.body.text).toMatch(/^\*Known fix for a live error: X\* \(Shop\)\nBody &lt;b&gt;/);

    // Bad signature is refused.
    const ev = {
      type: 'event_callback',
      team_id: 'T1',
      event: { type: 'message', channel: 'C1', user: 'U1', text: 'that fixed it 🙌', ts: '3.0', thread_ts: '1.0' },
    };
    const s = slackSigned(ev);
    await request(app).post('/webhooks/slack/events').set({ ...s.headers, 'x-slack-signature': 'v0=bad' }).send(s.raw).expect(401);
    // URL check.
    const chal = slackSigned({ type: 'url_verification', challenge: 'abc' });
    expect((await request(app).post('/webhooks/slack/events').set(chal.headers).send(chal.raw).expect(200)).body).toEqual({ challenge: 'abc' });
    await request(app).post('/webhooks/slack/events').set(s.headers).send(s.raw).expect(200);
    await new Promise((r) => setTimeout(r, 300));
    const lessons = (await db.query(`select title, problem, fix, source, project_id from lessons where user_id = $1`, [u])).rows;
    expect(lessons).toEqual([
      expect.objectContaining({ source: 'slack', project_id: p.id, problem: expect.stringMatching(/StripeSignatureVerificationError/), fix: 'use the raw body for the webhook route, express.json() runs first' }),
    ]);
    const confirm = posted.find((x) => x.url.endsWith('/chat.postMessage'))!;
    expect(confirm.body).toMatchObject({ channel: 'C1', thread_ts: '1.0' });
    expect(confirm.body.text).toMatch(/^Saved to StackMinder/);
  });

  it('Discord: paste a webhook or one tap, and "Save fix to StackMinder" saves from a reply', async () => {
    expect((await request(app).put('/api/chat/discord').set(as('dave')).send({ webhook_url: 'https://evil.example/x' })).status).toBe(400);
    const { url } = (await request(app).post('/api/chat/discord/connect').set(as('dave')).send({}).expect(200)).body;
    const state = new URL(url).searchParams.get('state')!;
    await request(app).get(`/oauth/discord/callback?code=c2&state=${encodeURIComponent(state)}`).expect(302);
    await request(app).post('/api/chat/discord/test').set(as('dave')).expect(200);
    expect(posted.some((x) => x.url === 'https://discord.com/api/webhooks/9/tok')).toBe(true);

    const ping = discordSigned({ type: 1 });
    expect((await request(app).post('/webhooks/discord/interactions').set(ping.headers).send(ping.raw).expect(200)).body).toEqual({ type: 1 });
    await request(app).post('/webhooks/discord/interactions').set({ ...ping.headers, 'x-signature-ed25519': '0'.repeat(128) }).send(ping.raw).expect(401);

    const cmd = (guild: string) =>
      discordSigned({
        type: 2,
        guild_id: guild,
        channel_id: 'C9',
        data: {
          name: 'Save fix to StackMinder',
          type: 3,
          target_id: 'M2',
          resolved: {
            messages: {
              M2: {
                id: 'M2',
                content: 'fixed it by adding the Vercel domain to Supabase redirect URLs',
                referenced_message: { id: 'M1', content: 'AuthApiError: redirect_to is not allowed', author: { bot: false } },
              },
            },
          },
        },
      });
    const out = (await request(app).post('/webhooks/discord/interactions').set(cmd('G1').headers).send(cmd('G1').raw).expect(200)).body;
    expect(out).toMatchObject({ type: 4, data: { flags: 64 } });
    expect(out.data.content).toMatch(/^Saved to StackMinder/);
    const l = (await db.query(`select problem, fix, source from lessons where user_id = $1`, [u])).rows[0];
    expect(l).toMatchObject({ source: 'discord', problem: expect.stringContaining('AuthApiError: redirect_to is not allowed') });
    expect(l.fix).toMatch(/Supabase redirect URLs/);
    // Another server that never connected can't write into Dave's memory.
    const other = (await request(app).post('/webhooks/discord/interactions').set(cmd('G2').headers).send(cmd('G2').raw).expect(200)).body;
    expect(other.data.content).toMatch(/not connected/);

    // Settings and disconnect.
    await request(app).patch('/api/chat/discord').set(as('dave')).send({ save_fixes: false }).expect(200);
    expect((await request(app).post('/webhooks/discord/interactions').set(cmd('G1').headers).send(cmd('G1').raw)).body.data.content).toMatch(/not connected/);
    await request(app).delete('/api/chat/discord').set(as('dave')).expect(200);
    expect((await request(app).get('/api/chat').set(as('dave'))).body.connections).toEqual([]);
  });

  it('alerts from a live-error import go to the connected chat', async () => {
    const p = (await request(app).post('/api/projects').set(as('dave')).send({ name: 'Shop' }).expect(200)).body.project;
    await saveChatConnection(db, u, { provider: 'discord', webhookUrl: 'https://discord.com/api/webhooks/1/x' });
    await withUser(db, u, (tx) => saveLesson(tx, u, { title: 'Raw body', errorMessage: 'StripeSignatureVerificationError: No signatures found matching the expected signature for payload', fix: 'Use express.raw on the webhook route' }));
    const { runProductionImport } = await import('../src/importers/production.js');
    const { findProject } = await import('../src/core/memory.js');
    const project = await withUser(db, u, (tx) => findProject(tx, p.id));
    await runProductionImport({
      db,
      userId: u,
      project: project!,
      source: 'cloudflare',
      chatFetch: f,
      fetchErrors: async () => [{ ref: 'x1', title: 'Worker error', errorText: 'StripeSignatureVerificationError: No signatures found matching the expected signature for payload', body: 'b', occurredAt: new Date().toISOString() }],
    });
    const d = posted.find((x) => x.url === 'https://discord.com/api/webhooks/1/x')!;
    expect(d.body.embeds[0].title).toMatch(/^Known fix for a live error: Worker error/);
    expect(d.body.allowed_mentions).toEqual({ parse: [] });
  });
});
