// The built-in library answers common errors on day one, and a library fix
// that works is copied into the user's own memory.

import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApp } from '../src/app.js';
import { createApiKey } from '../src/auth/apiKeys.js';
import { withUser } from '../src/db.js';
import { LIBRARY } from '../src/library/fixes.js';
import { searchLibrary, seedLibrary } from '../src/library/library.js';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';

const db = testDb();
let server: Server;
let base: string;
let u: string;
let key: string;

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
  u = await createUser('newbie@example.com');
  key = (await withUser(db, u, (tx) => createApiKey(tx, u, 'Replit'))).key;
});

const textOf = (r: unknown) => ((r as { content: { text: string }[] }).content ?? []).map((c) => c.text).join('\n');

async function connect() {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
  return client;
}

describe('library of common fixes', () => {
  it('has about a hundred unique, complete entries', async () => {
    expect(LIBRARY.length).toBeGreaterThanOrEqual(100);
    expect(new Set(LIBRARY.map((f) => f.id)).size).toBe(LIBRARY.length);
    for (const f of LIBRARY) {
      expect(f.title.length).toBeGreaterThan(5);
      expect(f.fix.length).toBeGreaterThan(20);
      expect(f.tags.length).toBeGreaterThan(0);
    }
    expect((await db.query('select count(*)::int as n from library_fixes')).rows[0].n).toBe(LIBRARY.length);
    // Re-seeding is harmless.
    await seedLibrary(db);
    expect((await db.query('select count(*)::int as n from library_fixes')).rows[0].n).toBe(LIBRARY.length);
  });

  it('finds the right fix for real-world error text', async () => {
    const cases: [string, string][] = [
      ['new row violates row-level security policy for table "todos"', 'supabase-rls-insert'],
      ['StripeSignatureVerificationError: No signatures found matching the expected signature for payload. Are you passing the raw request body you received from Stripe?', 'stripe-webhook-signature'],
      ["TypeError: Cannot read properties of undefined (reading 'map')\n    at RecipeList (RecipeList.tsx:12:20)", 'react-map-undefined'],
      ['Error: Hydration failed because the server rendered HTML didn\'t match the client.', 'next-hydration'],
      ['Error: listen EADDRINUSE: address already in use :::5000', 'node-eaddrinuse'],
      ["Access to fetch at 'https://api.x.com' from origin 'https://app.y.com' has been blocked by CORS policy: No 'Access-Control-Allow-Origin' header is present", 'cors-basic'],
      ['Error 400: redirect_uri_mismatch', 'oauth-redirect-mismatch'],
    ];
    await withUser(db, u, async (tx) => {
      for (const [err, id] of cases) {
        const [top] = await searchLibrary(tx, err);
        expect(top?.id, err).toBe(id);
      }
      expect(await searchLibrary(tx, 'how do I bake bread')).toEqual([]);
    });
  });

  it('answers a brand-new user over MCP and keeps a fix that worked', async () => {
    const c = await connect();
    const r = textOf(await c.callTool({ name: 'find_similar_error', arguments: { error_message: 'new row violates row-level security policy for table "orders"', project: 'Shop' } }));
    expect(r).toMatch(/No match in the user's own memory/);
    expect(r).toMatch(/StackMinder library of common fixes/);
    expect(r).toContain('lesson_id: lib:supabase-rls-insert');

    const done = textOf(await c.callTool({ name: 'mark_fix_outcome', arguments: { lesson_id: 'lib:supabase-rls-insert', worked: true, project: 'Shop' } }));
    expect(done).toMatch(/Saved this library fix to the user's own memory/);
    const l = (await db.query(`select title, source, fix_worked_count from lessons where user_id = $1`, [u])).rows;
    expect(l).toEqual([{ title: 'Supabase insert blocked by row-level security', source: 'library', fix_worked_count: 1 }]);

    // Next time it comes from the user's own memory.
    const again = textOf(await c.callTool({ name: 'find_similar_error', arguments: { error_message: 'new row violates row-level security policy for table "orders"' } }));
    expect(again).toMatch(/in the user's memory/);
    expect(again).not.toMatch(/library of common fixes/);
    await c.close();
  });

  it('dashboard search shows library matches and can save one', async () => {
    const app = createApp({ db, verifyToken: async (t) => (t === 'u' ? { id: u, email: 'newbie@example.com' } : null) });
    const s = await request(app).get('/api/search').query({ q: 'Error: listen EADDRINUSE: address already in use :::3000' }).set('Authorization', 'Bearer u').expect(200);
    expect(s.body.results).toEqual([]);
    expect(s.body.library[0].id).toBe('node-eaddrinuse');
    const a = await request(app).post('/api/library/node-eaddrinuse/adopt').set('Authorization', 'Bearer u').send({}).expect(200);
    expect(a.body.lesson.source).toBe('library');
    await request(app).post('/api/library/not-a-real-fix/adopt').set('Authorization', 'Bearer u').send({}).expect(404);
  });
});
