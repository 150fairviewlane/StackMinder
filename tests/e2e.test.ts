// End to end: a new user signs up, connects two AI tools, and memory flows
// between them. Real HTTP server, real MCP client, real Postgres; only the
// Supabase sign-in check is simulated.

import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApp } from '../src/app.js';
import { closeTestDb, resetDb, testDb } from './helpers/db.js';

const db = testDb();
let server: Server;
let base: string;
const tokens = new Map<string, { id: string; email: string }>();

beforeAll(async () => {
  await resetDb();
  const app = createApp({ db, verifyToken: async (t) => tokens.get(t) ?? null });
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.close();
  await closeTestDb();
});

/** What Supabase does when someone signs in for the first time. */
async function signUp(email: string) {
  const r = await db.query('insert into auth.users (email) values ($1) returning id', [email]);
  const token = `token-${email}`;
  tokens.set(token, { id: r.rows[0].id, email });
  return { id: r.rows[0].id as string, auth: { Authorization: `Bearer ${token}` } };
}

async function mcp(url: string, headers: Record<string, string> = {}) {
  const client = new Client({ name: 'e2e-agent', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  return client;
}
const text = (r: unknown) => ((r as { content: { text: string }[] }).content ?? []).map((c) => c.text).join('\n');

describe('end to end: sign up, connect two tools, share memory', () => {
  it('runs the whole first-week journey', async () => {
    const dave = await signUp('dave@example.com');
    const api = () => request(base);

    // 1. First visit: empty account on the Free plan.
    const me = await api().get('/api/me').set(dave.auth).expect(200);
    expect(me.body.profile.plan).toBe('free');
    expect(me.body.usage).toMatchObject({ projects: 0, memories: 0, tools: 0 });

    // 2. Setup page: one key for Replit (header), one for Claude (key in URL).
    const setup = await api().get('/api/setup').set(dave.auth).expect(200);
    expect(JSON.stringify(setup.body)).toContain('get_project_context');
    const replitKey = (await api().post('/api/keys').set(dave.auth).send({ label: 'Replit' }).expect(200)).body;
    const claudeKey = (await api().post('/api/keys').set(dave.auth).send({ label: 'Claude' }).expect(200)).body;
    expect(replitKey.key).toMatch(/^smk_/);
    expect(claudeKey.mcp_url_with_key).toMatch(new RegExp(`/mcp/${claudeKey.key}$`));
    // Free plan: 2 tools. A third key asks to upgrade.
    const third = await api().post('/api/keys').set(dave.auth).send({ label: 'Cursor' });
    expect(third.status).toBe(402);
    expect(third.body.upgrade).toBe(true);

    // 3. Replit Agent starts a task, hits an error, finds nothing, fixes it, saves the lesson.
    const replit = await mcp(`${base}/mcp`, { Authorization: `Bearer ${replitKey.key}` });
    expect(text(await replit.callTool({ name: 'get_project_context', arguments: { project: 'Church Site' } }))).toMatch(/No project named/);
    const err = 'Error: new row violates row-level security policy for table "sermons"';
    expect(text(await replit.callTool({ name: 'find_similar_error', arguments: { error_message: err, project: 'Church Site' } }))).toMatch(/No match/);
    const saved = await replit.callTool({
      name: 'save_lesson',
      arguments: {
        project: 'Church Site',
        title: 'Supabase insert blocked by RLS on sermons',
        error_message: err,
        fix: 'Add an insert policy on sermons: with check (auth.uid() = author_id).',
        tags: ['supabase', 'rls'],
      },
    });
    expect(text(saved)).toMatch(/Saved/);
    await replit.close();

    // 4. Days later Claude (a different tool, key in the URL) hits the same error on another table.
    const claude = await mcp(`${base}/mcp/${claudeKey.key}`);
    const found = text(
      await claude.callTool({
        name: 'find_similar_error',
        arguments: { error_message: 'new row violates row-level security policy for table "announcements"' },
      }),
    );
    expect(found).toMatch(/Supabase insert blocked by RLS/);
    expect(found).toMatch(/Seen in Church Site/);
    const lessonId = /lesson_id: ([0-9a-f-]{36})/.exec(found)![1];
    expect(text(await claude.callTool({ name: 'mark_fix_outcome', arguments: { lesson_id: lessonId, worked: true } }))).toMatch(/held 1 time/);
    await claude.close();

    // 5. Dashboard shows it all.
    const projects = (await api().get('/api/projects').set(dave.auth).expect(200)).body.projects;
    expect(projects.map((p: { name: string }) => p.name)).toEqual(['Church Site']);
    const lessons = (await api().get('/api/lessons').set(dave.auth).expect(200)).body.lessons;
    expect(lessons).toHaveLength(1);
    expect(lessons[0]).toMatchObject({ fix_worked_count: 1, tool: 'replit' });
    const search = (await api().get('/api/search').query({ q: 'row-level security' }).set(dave.auth).expect(200)).body.results;
    expect(search[0].id).toBe(lessonId);
    const rates = (await api().get('/api/check-rate').set(dave.auth).expect(200)).body.tools;
    expect(rates.map((t: { tool: string }) => t.tool).sort()).toEqual(['claude', 'replit']);
    expect(rates.every((t: { rate: number }) => t.rate === 100)).toBe(true);
    const pack = (await api().get(`/api/projects/${projects[0].id}/context-pack`).set(dave.auth).expect(200)).body.markdown;
    expect(pack).toContain('with check (auth.uid() = author_id)');

    // 6. Someone else signs up: they see none of Dave's memory, anywhere.
    const eve = await signUp('eve@example.com');
    expect((await api().get('/api/lessons').set(eve.auth).expect(200)).body.lessons).toHaveLength(0);
    expect((await api().get(`/api/projects/${projects[0].id}/context-pack`).set(eve.auth)).status).toBe(404);
    const eveKey = (await api().post('/api/keys').set(eve.auth).send({ label: 'Replit' }).expect(200)).body.key;
    const eveAgent = await mcp(`${base}/mcp`, { Authorization: `Bearer ${eveKey}` });
    expect(text(await eveAgent.callTool({ name: 'find_similar_error', arguments: { error_message: err } }))).toMatch(/No match/);
    expect(text(await eveAgent.callTool({ name: 'mark_fix_outcome', arguments: { lesson_id: lessonId, worked: false } }))).not.toMatch(/held/);
    await eveAgent.close();
    expect((await api().get('/api/lessons').set(dave.auth)).body.lessons[0].fix_failed_count).toBe(0);

    // 7. Dave removes the Replit key: that tool is cut off at once.
    await api().delete(`/api/keys/${replitKey.id}`).set(dave.auth).expect(200);
    const after = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${replitKey.key}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(after.status).toBe(401);

    // 8. Dave deletes the lesson; it is gone for every tool.
    await api().delete(`/api/lessons/${lessonId}`).set(dave.auth).expect(200);
    const claude2 = await mcp(`${base}/mcp/${claudeKey.key}`);
    expect(text(await claude2.callTool({ name: 'find_similar_error', arguments: { error_message: err } }))).toMatch(/No match/);
    await claude2.close();
  });
});
