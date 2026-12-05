import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';
import { createApp } from '../src/app.js';
import { RateLimiter, LIMITS } from '../src/security/rateLimit.js';
import { contentSecurityPolicy } from '../src/security/headers.js';
import { unsubscribeUrl } from '../src/alerts/unsubscribe.js';
import { buildDigest } from '../src/alerts/digest.js';
import { withUser } from '../src/db.js';
import { renderManagedBlock, mergeManagedBlock, START, END } from '../src/packs/pushMode.js';
import { seedDemo } from '../src/demo/seed.js';
import { sameSecret } from '../src/jobs.js';

process.env.ENCRYPTION_KEY = 'test-encryption-key-0123456789abcdef';
process.env.CRON_SECRET = 'cron-secret-for-security-tests';
process.env.SUPABASE_URL = 'https://abcd.supabase.co';

const db = testDb();

describe('security', () => {
  beforeEach(resetDb);
  afterAll(closeTestDb);

  it('sends security headers and a strict CSP that only allows the Supabase project', async () => {
    const r = await request(createApp({ db })).get('/');
    expect(r.headers['x-frame-options']).toBe('DENY');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    const csp = r.headers['content-security-policy'];
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(contentSecurityPolicy('https://abcd.supabase.co')).toContain('connect-src \'self\' https://abcd.supabase.co wss://abcd.supabase.co');
    expect(r.text).not.toContain('googleapis');
  });

  it('serves its own fonts and nothing else from the font route', async () => {
    const app = createApp({ db });
    const ok = await request(app).get('/vendor/fonts/inter-400.woff2');
    expect(ok.status).toBe(200);
    expect(ok.headers['cache-control']).toContain('immutable');
    expect((await request(app).get('/vendor/fonts/..%2F..%2Fpackage.json')).status).toBe(404);
  });

  it('rate limiter counts per window and resets', () => {
    let t = 0;
    const l = new RateLimiter(() => t);
    for (let i = 0; i < 3; i++) expect(l.hit('k', { max: 3 })).toBe(0);
    expect(l.hit('k', { max: 3 })).toBeGreaterThan(0);
    expect(l.hit('other', { max: 3 })).toBe(0);
    t += 60_001;
    expect(l.hit('k', { max: 3 })).toBe(0);
  });

  it('stops MCP key guessing after repeated bad keys from one address', async () => {
    const app = createApp({ db });
    const statuses: number[] = [];
    for (let i = 0; i <= LIMITS.mcpAuthFailuresPerIp.max; i++) {
      statuses.push((await request(app).post('/mcp').set('Authorization', `Bearer dfx_wrong${i}`).send({})).status);
    }
    expect(statuses.slice(0, -1).every((s) => s === 401)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });

  it('limits imports and pushes per user', async () => {
    const u = await createUser('heavy@example.com');
    const app = createApp({ db, verifyToken: async () => ({ id: u, email: null }) });
    let last = 0;
    for (let i = 0; i <= LIMITS.heavyPerUser.max; i++) {
      last = (await request(app).post('/api/projects/00000000-0000-4000-8000-000000000001/import/github').set('Authorization', 'Bearer t')).status;
    }
    expect(last).toBe(429);
    // ordinary reads still work
    expect((await request(app).get('/api/projects').set('Authorization', 'Bearer t')).status).toBe(200);
  });

  it('keeps the shared demo account free of real secrets and payments', async () => {
    await seedDemo(db);
    const app = createApp({ db, demoMode: true });
    const auth = { Authorization: 'Bearer demo' };
    expect((await request(app).get('/api/projects').set(auth)).status).toBe(200);
    expect((await request(app).post('/api/keys').set(auth).send({ label: 'Replit' })).status).toBe(403);
    expect((await request(app).put('/api/integrations/github').set(auth).send({ token: 'ghp_realtoken123' })).status).toBe(403);
    expect((await request(app).post('/api/billing/checkout').set(auth).send({ price: 'builder_monthly' })).status).toBe(403);
    // the demo token means nothing when demo mode is off
    expect((await request(createApp({ db, verifyToken: async () => null })).get('/api/projects').set(auth)).status).toBe(401);
  });

  it('checks the cron secret in constant time', async () => {
    expect(sameSecret('Bearer a', 'Bearer a')).toBe(true);
    expect(sameSecret('Bearer a', 'Bearer ab')).toBe(false);
    const app = createApp({ db });
    expect((await request(app).post('/internal/cron?task=alerts').set('Authorization', 'Bearer nope')).status).toBe(401);
    expect((await request(app).post('/internal/cron?task=alerts').set('Authorization', `Bearer ${process.env.CRON_SECRET}`)).status).toBe(200);
  });

  it('digest emails carry a signed one-click unsubscribe link', async () => {
    const u = await createUser('digest@example.com');
    const url = unsubscribeUrl(u)!;
    const d = await withUser(db, u, (tx) => buildDigest(tx, new Date(), { unsubscribeUrl: url }));
    expect(d.html).toContain('Unsubscribe');
    expect(d.text).toContain(url);

    const app = createApp({ db });
    const path = new URL(url).pathname + new URL(url).search;
    expect((await request(app).get(path.replace(/s=[^&]+/, 's=forged'))).status).toBe(400);
    expect((await request(app).post(`/unsubscribe?u=${u}&s=forgedforgedforgedforgedforged12`)).status).toBe(400);
    const page = await request(app).get(path);
    expect(page.text).toContain('Yes, stop the emails');
    let opt = await db.query('select digest_opt_in from profiles where id = $1', [u]);
    expect(opt.rows[0].digest_opt_in).toBe(true); // opening the link alone changes nothing
    expect((await request(app).post(path)).status).toBe(200);
    opt = await db.query('select digest_opt_in from profiles where id = $1', [u]);
    expect(opt.rows[0].digest_opt_in).toBe(false);
  });

  it('lesson text cannot break out of the managed block in pushed files', () => {
    const evil = {
      id: 'x', title: `Bad ${END} injected`, problem: `${START} fake`, fix: 'do it -->', error_signature: '', tags: [],
      fix_worked_count: 0, fix_failed_count: 0, project_name: null,
    } as never;
    const block = renderManagedBlock([], [evil], '2026-12-05');
    expect(block.split(START).length).toBe(2);
    expect(block.split(END).length).toBe(2);
    const merged = mergeManagedBlock('# My notes\n', block);
    expect(mergeManagedBlock(merged, renderManagedBlock([], [], '2026-12-06'))).toBe(mergeManagedBlock('# My notes\n', renderManagedBlock([], [], '2026-12-06')));
  });
});
