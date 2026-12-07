// Lovable importer tests against a simulated Lovable MCP server that exposes
// the tools Lovable documents (list_messages, list_edits,
// get_project_knowledge, set_project_knowledge). The real output fields are
// not documented, so the fake uses plausible shapes; NEEDS LIVE CHECK.

import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { z } from 'zod';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApp } from '../src/app.js';
import { fetchLovableHistory, pushLovableKnowledge } from '../src/importers/lovable.js';
import { DbOAuthProvider, verifyOAuthState } from '../src/integrations/lovable.js';
import { saveSecret } from '../src/integrations/secrets.js';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';

process.env.ENCRYPTION_KEY = 'test-encryption-key-0123456789abcdef';
const NOW = new Date('2026-12-01T00:00:00Z');

let knowledge = 'Use a friendly tone. Brand color is green.';
const messages = [
  { id: 'm4', role: 'assistant', content: 'Fixed: the form now reads the session from supabase.auth.getSession() before inserting.', created_at: '2026-11-20T10:01:00Z' },
  { id: 'm3', role: 'user', content: 'Saving a recipe gives error: new row violates row-level security policy', created_at: '2026-11-20T10:00:00Z' },
  { id: 'm2', role: 'assistant', content: 'Added a dark mode toggle in the header.', created_at: '2026-11-19T09:01:00Z' },
  { id: 'm1', role: 'user', content: 'Add dark mode please', created_at: '2026-11-19T09:00:00Z' },
];
const edits = [
  { sha: 'e2', message: 'Fix blank page on mobile by removing window.innerWidth check at load', created_at: '2026-11-21T10:00:00Z' },
  { sha: 'e1', message: 'Add pricing section', created_at: '2026-11-18T10:00:00Z' },
];

function fakeLovable() {
  const handler = createMcpHandler(() => {
    const s = new McpServer({ name: 'lovable-fake', version: '1.0.0' });
    const json = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v) }] });
    s.registerTool('list_messages', { inputSchema: z.object({ project_id: z.string(), limit: z.number().optional(), cursor: z.string().optional() }) },
      async ({ cursor }) => json(cursor === 'p2' ? { messages: messages.slice(2), pagination: { next_cursor: null } } : { messages: messages.slice(0, 2), pagination: { next_cursor: 'p2' } }));
    s.registerTool('list_edits', { inputSchema: z.object({ project_id: z.string(), limit: z.number().optional(), cursor: z.string().optional() }) },
      async () => json({ edits, pagination: {} }));
    s.registerTool('get_project_knowledge', { inputSchema: z.object({ project_id: z.string() }) }, async () => json({ content: knowledge }));
    s.registerTool('set_project_knowledge', { inputSchema: z.object({ project_id: z.string(), content: z.string().max(10_000) }) },
      async ({ content }) => { knowledge = content; return json({ ok: true }); });
    return s;
  });
  const node = toNodeHandler(handler);
  const app = express();
  app.use(express.json());
  app.all('/', (req, res) => {
    if (req.headers.authorization !== 'Bearer lovable-token') {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    return node(req, res, req.body);
  });
  return app;
}

let server: Server;
let url: string;
async function client() {
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: 'Bearer lovable-token' } } }));
  return c;
}

const db = testDb();
beforeAll(() => {
  server = fakeLovable().listen(0);
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
afterAll(async () => {
  server.close();
  await closeTestDb();
});

describe('Lovable importer', () => {
  it('pairs problem messages with the agent fix, follows pagination, and keeps fix edits', async () => {
    const c = await client();
    const items = await fetchLovableHistory({ client: c, projectId: 'lov-1', now: NOW });
    await c.close();
    expect(items.map((i) => `${i.kind}:${i.ref}`)).toEqual(['lovable_message:lovable:lov-1:msg:m3', 'lovable_edit:lovable:lov-1:edit:e2']);
    expect(items[0].body).toMatch(/^Problem: Saving a recipe gives error/);
    expect(items[0].body).toMatch(/Fix: Fixed: the form now reads the session/);
    expect(items[0].errorText).toMatch(/row-level security/);
    expect(items[0].tool).toBe('lovable');
  });

  it('writes lessons into Lovable knowledge without losing what was there', async () => {
    knowledge = 'Use a friendly tone. Brand color is green.';
    const c = await client();
    const block = '<!-- stackminder:start -->\n## Lessons from StackMinder\n- RLS: add insert policy\n<!-- stackminder:end -->';
    await pushLovableKnowledge(c, 'lov-1', block);
    expect(knowledge.startsWith('Use a friendly tone. Brand color is green.\n\n<!-- stackminder:start -->')).toBe(true);
    await pushLovableKnowledge(c, 'lov-1', block.replace('RLS', 'RLS (updated)'));
    expect(knowledge.match(/stackminder:start/g)).toHaveLength(1);
    expect(knowledge).toContain('RLS (updated)');
    await c.close();
  });

  it('trims StackMinder lessons to fit Lovable 10,000 character limit', async () => {
    knowledge = 'x'.repeat(9000);
    const c = await client();
    const lines = Array.from({ length: 100 }, (_, i) => `- lesson ${i} ${'y'.repeat(40)}`);
    const block = ['<!-- stackminder:start -->', '## Lessons', ...lines, '<!-- stackminder:end -->'].join('\n');
    const { chars } = await pushLovableKnowledge(c, 'lov-1', block);
    expect(chars).toBeLessThanOrEqual(10_000);
    expect(knowledge.startsWith('x'.repeat(9000))).toBe(true);
    expect(knowledge).toContain('<!-- stackminder:end -->');
    await c.close();
  });
});

describe('Lovable connection and routes', () => {
  let u: string;
  let pid: string;
  beforeEach(async () => {
    await resetDb();
    u = await createUser('dave@example.com', 'builder');
    pid = (await db.query(`insert into projects (user_id, name, lovable_project_id) values ($1, 'Recipes', 'lov-1') returning id`, [u])).rows[0].id;
  });

  it('signs and checks the OAuth state, and stores tokens encrypted', async () => {
    const p = new DbOAuthProvider(db, u);
    const state = await p.state();
    expect(await verifyOAuthState(db, state)).toBe(u);
    // change the last character of the signature (to something it is not already)
    const tampered = state.slice(0, -1) + (state.endsWith('x') ? 'y' : 'x');
    expect(await verifyOAuthState(db, tampered)).toBeNull();
    expect(await verifyOAuthState(db, `${u}.forged.sig`)).toBeNull();
    await p.saveTokens({ access_token: 'secret-access', token_type: 'Bearer', refresh_token: 'r' });
    expect((await p.tokens())?.access_token).toBe('secret-access');
    const raw = await db.query(`select ciphertext from integration_secrets where user_id = $1`, [u]);
    expect(raw.rows[0].ciphertext).not.toContain('secret-access');
    // the nonce is single-use: once tokens are saved the old state is dead
    expect(await verifyOAuthState(db, state)).toBeNull();
  });

  it('rejects a forged OAuth callback', async () => {
    const app = createApp({ db });
    const r = await request(app).get('/oauth/lovable/callback?code=abc&state=forged.state.sig');
    expect(r.status).toBe(302);
    expect(r.headers.location).toBe('/#/integrations?lovable=failed');
  });

  it('imports Lovable history and pushes knowledge from the dashboard API', async () => {
    knowledge = 'Keep it simple.';
    const app = createApp({ db, verifyToken: async () => ({ id: u, email: null }), lovableClient: async () => client() });
    const auth = { Authorization: 'Bearer t' };
    expect((await request(app).post(`/api/projects/${pid}/import/lovable`).set(auth)).status).toBe(400);
    await saveSecret(db, u, 'lovable', JSON.stringify({ tokens: { access_token: 'lovable-token', token_type: 'Bearer' } }));

    const imp = await request(app).post(`/api/projects/${pid}/import/lovable?wait=1`).set(auth);
    expect(imp.body.lessonsCreated).toBe(2);
    const lessons = await db.query(`select source, tool from lessons where user_id = $1`, [u]);
    expect(lessons.rows.every((l) => l.source === 'lovable' && l.tool === 'lovable')).toBe(true);

    const push = await request(app).post(`/api/projects/${pid}/push-lovable`).set(auth);
    expect(push.status).toBe(200);
    expect(knowledge).toMatch(/^Keep it simple\.\n\n<!-- stackminder:start -->/);
  });
});
