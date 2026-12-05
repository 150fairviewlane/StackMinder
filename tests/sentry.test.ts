// Sentry importer tests with simulated responses shaped like Sentry's
// documented Organization Issues endpoint. NEEDS LIVE CHECK.

import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { withUser } from '../src/db.js';
import { findSimilar, saveLesson } from '../src/core/memory.js';
import { fetchSentryIssues, issueErrorText } from '../src/importers/sentry.js';
import { saveSecret } from '../src/integrations/secrets.js';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';

process.env.ENCRYPTION_KEY = 'test-encryption-key-0123456789abcdef';
const db = testDb();
afterAll(closeTestDb);

const ISSUES = [
  {
    id: '101', shortId: 'RECIPES-1', title: "TypeError: Cannot read properties of undefined (reading 'map')", culprit: 'RecipeList in src/RecipeList.tsx',
    permalink: 'https://sentry.io/organizations/dave/issues/101/', count: '57', userCount: 12, level: 'error', status: 'unresolved',
    firstSeen: '2026-11-10T10:00:00Z', lastSeen: '2026-11-30T10:00:00Z',
    metadata: { type: 'TypeError', value: "Cannot read properties of undefined (reading 'map')" },
  },
  {
    id: '102', title: 'Error: Webhook signature verification failed', culprit: 'POST /api/stripe/webhook', count: '9', userCount: 0, level: 'error',
    lastSeen: '2026-11-29T10:00:00Z', metadata: { type: 'Error', value: 'Webhook signature verification failed' },
  },
  { id: '103', title: 'Slow DB query', level: 'warning', count: '3', metadata: {} },
];

function fakeSentry() {
  const calls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(url.pathname + url.search);
    if ((init?.headers as Record<string, string>)?.Authorization !== 'Bearer sntrys_test') return new Response('{"detail":"Invalid token"}', { status: 401 });
    if (url.pathname !== '/api/0/organizations/dave/issues/') return new Response('{}', { status: 404 });
    const second = url.searchParams.get('cursor') === 'next1';
    const headers = new Headers({ 'content-type': 'application/json' });
    headers.set(
      'link',
      second
        ? '<https://sentry.io/api/0/organizations/dave/issues/?cursor=prev>; rel="previous"; results="true"; cursor="prev", <https://sentry.io/x>; rel="next"; results="false"; cursor="n2"'
        : `<https://sentry.io/api/0/organizations/dave/issues/?cursor=prev>; rel="previous"; results="false"; cursor="prev", <https://sentry.io/api/0/organizations/dave/issues/?project=recipes&cursor=next1>; rel="next"; results="true"; cursor="next1"`,
    );
    return new Response(JSON.stringify(second ? ISSUES.slice(2) : ISSUES.slice(0, 2)), { status: 200, headers });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe('Sentry importer', () => {
  it('reads issues with pagination and keeps only errors', async () => {
    const s = fakeSentry();
    const issues = await fetchSentryIssues({ token: 'sntrys_test', org: 'dave', project: 'recipes', fetchImpl: s.fetchImpl });
    expect(issues.map((i) => i.id)).toEqual(['101', '102']);
    expect(s.calls[0]).toMatch(/^\/api\/0\/organizations\/dave\/issues\/\?project=recipes&statsPeriod=90d/);
    expect(s.calls).toHaveLength(2);
    expect(issueErrorText(issues[0])).toBe("TypeError: Cannot read properties of undefined (reading 'map')");
    await expect(fetchSentryIssues({ token: 'bad', org: 'dave', project: 'recipes', fetchImpl: s.fetchImpl })).rejects.toThrow(/401/);
  });

  let u: string;
  let pid: string;
  beforeEach(async () => {
    await resetDb();
    u = await createUser('dave@example.com', 'builder');
    pid = (await db.query(`insert into projects (user_id, name, sentry_org, sentry_project) values ($1, 'Recipes', 'dave', 'recipes') returning id`, [u])).rows[0].id;
  });

  it('links production errors to known fixes and saves unknown ones as open problems', async () => {
    const other = (await db.query(`insert into projects (user_id, name) values ($1, 'Postcard App') returning id`, [u])).rows[0].id;
    await withUser(db, u, (tx) =>
      saveLesson(tx, u, {
        projectId: other,
        title: 'Stripe webhook signature fails',
        errorMessage: 'Error: Webhook signature verification failed',
        fix: 'Use express.raw() for the webhook route so the raw body is verified',
        tags: ['stripe'],
      }),
    );
    const s = fakeSentry();
    const app = createApp({ db, verifyToken: async () => ({ id: u, email: null }), fetchImpl: s.fetchImpl });
    const auth = { Authorization: 'Bearer t' };
    expect((await request(app).post(`/api/projects/${pid}/import/sentry`).set(auth)).status).toBe(400);
    await saveSecret(db, u, 'sentry', 'sntrys_test');

    const r = await request(app).post(`/api/projects/${pid}/import/sentry?wait=1`).set(auth);
    expect(r.status).toBe(200);
    expect(r.body.linked).toEqual([
      expect.objectContaining({ issue: 'Error: Webhook signature verification failed', lessonTitle: 'Stripe webhook signature fails' }),
    ]);
    expect(r.body.lessonsCreated).toBe(1);

    const alert = await db.query(`select title, body from alerts where user_id = $1`, [u]);
    expect(alert.rows[0].title).toBe('Production error has a known fix: Error: Webhook signature verification failed');
    expect(alert.rows[0].body).toMatch(/from Postcard App\): Use express.raw\(\)/);

    const open = await db.query(`select title, fix, source, tool, problem from lessons where source = 'sentry'`);
    expect(open.rows[0]).toMatchObject({ fix: '', source: 'sentry', tool: 'sentry' });
    expect(open.rows[0].problem).toMatch(/57 events, 12 users affected/);

    // Running again changes nothing.
    const again = await request(app).post(`/api/projects/${pid}/import/sentry?wait=1`).set(auth);
    expect(again.body.lessonsCreated).toBe(0);
    expect((await db.query(`select count(*)::int as n from alerts`)).rows[0].n).toBe(1);
  });

  it('when an agent later fixes the production error, the fix lands on the same lesson', async () => {
    const s = fakeSentry();
    await saveSecret(db, u, 'sentry', 'sntrys_test');
    const app = createApp({ db, verifyToken: async () => ({ id: u, email: null }), fetchImpl: s.fetchImpl });
    await request(app).post(`/api/projects/${pid}/import/sentry?wait=1`).set({ Authorization: 'Bearer t' });

    const res = await withUser(db, u, (tx) =>
      saveLesson(tx, u, {
        projectId: pid,
        title: 'Recipe list crashes when API returns nothing',
        errorMessage: "TypeError: Cannot read properties of undefined (reading 'map')\n    at RecipeList (src/RecipeList.tsx:12:20)",
        fix: 'Default recipes to [] before calling .map()',
        tool: 'replit',
        source: 'mcp',
      }),
    );
    expect(res.created).toBe(false);
    expect(res.lesson.fix).toBe('Default recipes to [] before calling .map()');

    const hits = await withUser(db, u, (tx) => findSimilar(tx, "TypeError: Cannot read properties of undefined (reading 'map')"));
    expect(hits[0].fix).toBe('Default recipes to [] before calling .map()');
  });
});
