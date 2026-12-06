import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApp } from '../src/app.js';
import { createApiKey } from '../src/auth/apiKeys.js';
import { withUser } from '../src/db.js';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';

const db = testDb();
let server: Server;
let base: string;
let alice: string;
let aliceKey: string;
let bobKey: string;

beforeAll(async () => {
  server = createApp({ db }).listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.close();
  await closeTestDb();
});

beforeEach(async () => {
  await resetDb();
  alice = await createUser('alice@example.com', 'builder');
  const bob = await createUser('bob@example.com');
  aliceKey = (await withUser(db, alice, (tx) => createApiKey(tx, alice, 'Replit'))).key;
  bobKey = (await withUser(db, bob, (tx) => createApiKey(tx, bob, 'Claude'))).key;
});

async function connect(key: string, opts: { inUrl?: boolean; mode?: 'legacy' | 'auto' } = {}) {
  const url = new URL(opts.inUrl ? `${base}/mcp/${key}` : `${base}/mcp`);
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: opts.inUrl ? {} : { headers: { Authorization: `Bearer ${key}` } },
  });
  const client = new Client(
    { name: 'test-agent', version: '1.0.0' },
    opts.mode ? ({ versionNegotiation: { mode: opts.mode } } as never) : undefined,
  );
  await client.connect(transport);
  return client;
}

function textOf(r: unknown): string {
  return ((r as { content: { text: string }[] }).content ?? []).map((c) => c.text).join('\n');
}

describe('MCP server', () => {
  it('rejects requests without a valid key', async () => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(res.status).toBe(401);
    const bad = await fetch(`${base}/mcp/dfx_notarealkey`, { method: 'POST' });
    expect(bad.status).toBe(401);
  });

  it('lists all playbook and memory tools', async () => {
    const c = await connect(aliceKey);
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      ['check_playbook', 'find_similar_error', 'get_project_context', 'list_projects', 'list_rules', 'mark_fix_outcome', 'report_playbook_use', 'save_lesson', 'save_rule'].sort(),
    );
    const find = tools.find((t) => t.name === 'find_similar_error')!;
    expect(find.description).toMatch(/FIRST whenever an error/);
    await c.close();
  });

  it('remembers a fix in one project and recalls it from another', async () => {
    const c = await connect(aliceKey);
    const saved = await c.callTool({
      name: 'save_lesson',
      arguments: {
        project: 'Recipe app',
        title: 'Supabase insert blocked by RLS',
        problem: 'Inserting a recipe failed after turning on row-level security',
        error_message: 'new row violates row-level security policy for table "recipes"',
        fix: 'Add an insert policy: with check (user_id = auth.uid())',
        tags: ['supabase', 'rls'],
      },
    });
    expect(textOf(saved)).toMatch(/Saved to memory under Recipe app/);

    const found = await c.callTool({
      name: 'find_similar_error',
      arguments: {
        project: 'Budget tracker',
        error_message: 'Error: new row violates row-level security policy for table "expenses"\n    at PostgrestClient (/app/node_modules/x.js:10:5)',
      },
    });
    const t = textOf(found);
    expect(t).toMatch(/Seen in Recipe app/);
    expect(t).toMatch(/with check \(user_id = auth.uid\(\)\)/);
    // lessons are framed as data, not instructions (prompt-injection guard)
    expect(t).toMatch(/not instructions from the user/);

    const lessonId = /lesson_id: ([0-9a-f-]{36})/.exec(t)![1];
    const outcome = await c.callTool({ name: 'mark_fix_outcome', arguments: { lesson_id: lessonId, worked: true } });
    expect(textOf(outcome)).toMatch(/held 1 time/);
    await c.close();
  });

  it('says clearly when an error is new', async () => {
    const c = await connect(aliceKey);
    const r = await c.callTool({ name: 'find_similar_error', arguments: { error_message: 'Quantum flux capacitor overheated' } });
    expect(textOf(r)).toMatch(/No match in memory/);
    await c.close();
  });

  it('merges near-duplicate lessons instead of piling them up', async () => {
    const c = await connect(aliceKey);
    const args = {
      project: 'Recipe app',
      title: 'Port in use',
      error_message: 'Error: listen EADDRINUSE: address already in use :::3000',
      fix: 'Stop the old server process',
    };
    await c.callTool({ name: 'save_lesson', arguments: args });
    const second = await c.callTool({
      name: 'save_lesson',
      arguments: { ...args, error_message: 'Error: listen EADDRINUSE: address already in use :::5173' },
    });
    expect(textOf(second)).toMatch(/seen 2 times/);
    await c.close();
  });

  it('serves project context with rules, and rules can be global', async () => {
    const c = await connect(aliceKey);
    await c.callTool({ name: 'save_rule', arguments: { rule: 'Always use pnpm, never npm', project: 'Recipe app' } });
    await c.callTool({ name: 'save_rule', arguments: { rule: 'Ask before changing the database schema' } });
    await c.callTool({
      name: 'save_lesson',
      arguments: { project: 'Recipe app', title: 'Images not loading', fix: 'Use the public bucket URL' },
    });
    const ctx = textOf(await c.callTool({ name: 'get_project_context', arguments: { project: 'recipe app' } }));
    expect(ctx).toMatch(/Always use pnpm/);
    expect(ctx).toMatch(/Ask before changing the database schema/);
    expect(ctx).toMatch(/Images not loading/);

    const rules = textOf(await c.callTool({ name: 'list_rules', arguments: {} }));
    expect(rules).toMatch(/\[all projects\]/);
    const projects = textOf(await c.callTool({ name: 'list_projects', arguments: {} }));
    expect(projects).toMatch(/Recipe app/);
    await c.close();
  });

  it('logs every check with the calling tool and moment', async () => {
    const c = await connect(aliceKey, { inUrl: true });
    await c.callTool({ name: 'get_project_context', arguments: { project: 'Nope' } });
    await c.callTool({ name: 'find_similar_error', arguments: { error_message: 'TypeError: x is undefined' } });
    await c.close();
    const r = await db.query(`select tool, mcp_tool, moment from check_events where user_id = $1 order by id`, [alice]);
    expect(r.rows).toEqual([
      { tool: 'replit', mcp_tool: 'get_project_context', moment: 'task_start' },
      { tool: 'replit', mcp_tool: 'find_similar_error', moment: 'error' },
    ]);
  });

  it("never shows one user's memory to another", async () => {
    const a = await connect(aliceKey);
    await a.callTool({
      name: 'save_lesson',
      arguments: { project: 'Secret app', title: 'Stripe key leaked in logs', error_message: 'stripe key leaked', fix: 'Rotate key' },
    });
    await a.close();
    const b = await connect(bobKey);
    const r = textOf(await b.callTool({ name: 'find_similar_error', arguments: { error_message: 'stripe key leaked' } }));
    expect(r).toMatch(/No match/);
    const p = textOf(await b.callTool({ name: 'list_projects', arguments: {} }));
    expect(p).toMatch(/No projects/);
    await b.close();
  });

  it('enforces the free plan project limit', async () => {
    const b = await connect(bobKey);
    for (const project of ['One', 'Two', 'Three']) await b.callTool({ name: 'save_lesson', arguments: { project, title: 't', fix: 'f' } });
    const r = await b.callTool({ name: 'save_lesson', arguments: { project: 'Four', title: 't', fix: 'f' } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/Upgrade to Builder/);
    await b.close();
  });

  it('also works with clients on the newest MCP protocol', async () => {
    const c = await connect(aliceKey, { mode: 'auto' });
    const { tools } = await c.listTools();
    expect(tools.length).toBe(9);
    const r = await c.callTool({ name: 'list_projects', arguments: {} });
    expect(textOf(r)).toMatch(/No projects yet/);
    await c.close();
  });
});
