// The launch check script, run against a local copy of the app.

import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createApiKey } from '../src/auth/apiKeys.js';
import { withUser } from '../src/db.js';
import { CHECKS, missingNeeds, reportMarkdown, runChecks } from '../src/launch/liveCheck.js';
import { closeTestDb, createUser, resetDb, testDb, TEST_DATABASE_URL } from './helpers/db.js';

const db = testDb();
let server: Server;
let base: string;
let key: string;
const saved = { ...process.env };

beforeAll(async () => {
  server = createApp({ db, demoMode: 'public' }).listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.APP_URL = base;
  process.env.SUPABASE_URL = 'https://abc.supabase.co';
  process.env.SUPABASE_ANON_KEY = 'anon';
  await resetDb();
  const u = await createUser('dave@example.com', 'pro');
  key = (await withUser(db, u, (tx) => createApiKey(tx, u, 'Live check'))).key;
});
afterAll(async () => {
  process.env = saved;
  server.close();
  await closeTestDb();
});

describe('live check', () => {
  it('app checks pass against a healthy app (except https, which a local copy cannot have)', async () => {
    const results = await runChecks({ appUrl: base, only: ['app'], env: { LIVE_API_KEY: key, DATABASE_URL: TEST_DATABASE_URL } });
    const by = Object.fromEntries(results.map((r) => [r.check.id, r.outcome]));
    expect(by['app-https']!.status).toBe('fail');
    for (const id of ['app-health', 'app-headers', 'app-config', 'app-oauth', 'app-mcp-locked', 'app-mcp-tools', 'app-public-pages', 'app-demo', 'app-webhooks-locked', 'app-database']) {
      expect([id, by[id]!.status, by[id]!.detail]).toEqual([id, 'pass', expect.any(String)]);
    }
    expect(by['app-mcp-tools']!.detail).toMatch(/9 tools/);
  });

  it('catches a wrong APP_URL', async () => {
    process.env.APP_URL = 'https://wrong.example';
    try {
      const results = await runChecks({ appUrl: base, only: ['app-oauth', 'app-mcp-locked'], env: {} });
      expect(results.map((r) => r.outcome!.status)).toEqual(['fail', 'fail']);
      expect(results[0]!.outcome!.detail).toMatch(/Set APP_URL/);
    } finally {
      process.env.APP_URL = base;
    }
  });

  it('service checks: skipped without keys, run the real reader with them, never print keys', async () => {
    const f = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('api.netlify.com')) return new Response(JSON.stringify([{ id: 'd1', state: 'error', created_at: new Date().toISOString(), error_message: 'Build failed with key sk_live_abcdefghijklmnop1234' }]));
      if (url.includes('api.render.com')) return new Response('[]');
      if (url.includes('posthog')) return new Response('{}', { status: 401 });
      return new Response('{}', { status: 404 });
    }) as typeof fetch;
    const results = await runChecks({
      appUrl: base,
      only: ['service'],
      fetchImpl: f,
      env: { LIVE_NETLIFY_TOKEN: 't', LIVE_NETLIFY_SITE: 'shop.netlify.app', LIVE_RENDER_KEY: 'rnd_x', LIVE_RENDER_SERVICE: 'srv-1', LIVE_POSTHOG_KEY: 'phx_x', LIVE_POSTHOG_PROJECT: '1' },
    });
    const by = Object.fromEntries(results.map((r) => [r.check.id, r.outcome!]));
    expect(by['svc-netlify']!.status).toBe('pass');
    expect(by['svc-netlify']!.detail).not.toMatch(/sk_live_abcdefghijklmnop1234/);
    expect(by['svc-render']!.status).toBe('warn');
    expect(by['svc-posthog']).toMatchObject({ status: 'fail', detail: expect.stringMatching(/Query Read/) });
    expect(by['svc-stripe']).toMatchObject({ status: 'skip', detail: 'set LIVE_STRIPE_KEY to run this' });
    expect(missingNeeds(CHECKS.find((c) => c.id === 'svc-ai-models')!, { LIVE_ANTHROPIC_KEY: 'x' })).toEqual([]);
  });

  it('writes a report with the hand-done checks', async () => {
    const results = await runChecks({ appUrl: base, only: ['app-health', 'manual'], env: {} });
    const md = reportMarkdown(base, results, new Date('2026-12-08T09:00:00Z'));
    expect(md).toMatch(/1 passed, 0 to look at, 0 failed, 0 skipped/);
    expect(md).toMatch(/\| PASS \| App is up \|/);
    expect(md).toMatch(/- \[ \] \*\*One-tap sign-in in each AI tool\.\*\*/);
  });
});
