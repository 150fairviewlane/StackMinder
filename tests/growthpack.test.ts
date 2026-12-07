// Growth pack: public look-only demo, public playbooks, and the
// "Fixed by StackMinder" badge.

import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { withUser } from '../src/db.js';
import { saveRule } from '../src/core/memory.js';
import { seedDemo } from '../src/demo/seed.js';
import { DEMO_USER_ID } from '../src/api/auth.js';
import { demoModeFromEnv } from '../src/api/demoGuard.js';
import { monthStats, currentMonth } from '../src/growth/savesCard.js';
import { slugify, playbookText, MAX_PUBLIC_PLAYBOOKS } from '../src/growth/publicPlaybooks.js';
import { badgeSvg } from '../src/growth/badge.js';
import { ensureReferralCode } from '../src/growth/referrals.js';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';

process.env.ENCRYPTION_KEY = 'test-encryption-key-0123456789abcdef';
const db = testDb();
afterAll(closeTestDb);

const users: Record<string, string> = {};
const verifyToken = async (t: string) => (users[t] ? { id: users[t]!, email: `${t}@example.com` } : null);
const as = (x: string) => ({ Authorization: `Bearer ${x}` });

describe('public demo', () => {
  beforeEach(resetDb);

  it('reads DEMO_MODE', () => {
    expect(demoModeFromEnv('public')).toBe('public');
    expect(demoModeFromEnv('true')).toBe('editable');
    expect(demoModeFromEnv(undefined)).toBe(false);
    expect(demoModeFromEnv('yes')).toBe(false);
  });

  it('is look-only and full of saves this month', async () => {
    await seedDemo(db);
    const app = createApp({ db, demoMode: 'public', verifyToken });
    const cfg = (await request(app).get('/api/config').expect(200)).body;
    expect(cfg).toMatchObject({ demoMode: true, demoReadOnly: true });
    await request(app).get('/api/projects').set(as('demo')).expect(200);
    const refused = await request(app).post('/api/lessons').set(as('demo')).send({ title: 'x', problem: 'y', fix: 'z' }).expect(403);
    expect(refused.body.error).toMatch(/look-only demo/);
    await request(app).post('/api/rules').set(as('demo')).send({ rule: 'Always use pnpm' }).expect(403);
    await request(app).delete(`/api/projects/00000000-0000-4000-8000-000000000001`).set(as('demo')).expect(403);
    const stats = await withUser(db, DEMO_USER_ID, (tx) => monthStats(tx, currentMonth()));
    expect(stats.stopped).toBeGreaterThanOrEqual(5);
    expect(stats.rules_followed).toBeGreaterThanOrEqual(3);
  });

  it('the editable demo still allows changes (local testing)', async () => {
    await seedDemo(db);
    const app = createApp({ db, demoMode: true, verifyToken });
    await request(app).post('/api/rules').set(as('demo')).send({ rule: 'Always use pnpm for installs' }).expect(200);
    // ...but not publishing a public playbook.
    await request(app).post('/api/public-playbooks').set(as('demo')).send({ title: 'Demo playbook' }).expect(403);
  });

  it('without demo mode the demo token is just a bad sign-in', async () => {
    const app = createApp({ db, verifyToken });
    await request(app).get('/api/projects').set(as('demo')).expect(401);
  });
});

describe('public playbooks', () => {
  let ann: string;
  let bob: string;
  const app = createApp({ db, verifyToken });

  beforeEach(async () => {
    await resetDb();
    ann = await createUser('ann@example.com');
    bob = await createUser('bob@example.com');
    users.ann = ann;
    users.bob = bob;
  });

  async function annRules() {
    await withUser(db, ann, async (tx) => {
      const p = (await tx.query(`insert into projects (user_id, name) values ($1, 'Acme Portal') returning id`, [ann])).rows[0].id;
      await saveRule(tx, ann, { rule: 'Use Tailwind for all styling.', category: 'ui' });
      await saveRule(tx, ann, { rule: 'Keep Stripe keys in Secrets, never sk_live_51Habcdefghijklmnopq in code.', category: 'guardrail' });
      await saveRule(tx, ann, { rule: 'Deploy Acme Portal from https://acme-portal.vercel.app only after tests pass.', category: 'workflow' });
      await saveRule(tx, ann, { rule: 'Name components in PascalCase.', category: 'naming', reason: 'Matches React docs' });
      await saveRule(tx, ann, { rule: 'Only for this project: use Supabase storage for uploads.', category: 'integrations', projectId: p });
      await saveRule(tx, ann, { rule: 'Draft idea not approved yet', status: 'draft' });
    });
  }

  it('slugs and text export', () => {
    expect(slugify('My Lovable + Stripe Setup!')).toMatch(/^my-lovable-stripe-setup-[0-9a-f]{6}$/);
    expect(slugify('!!')).toMatch(/^playbook-/);
    const t = playbookText({ slug: 'x', title: 'T', summary: null, author_name: null, rules: [{ category: 'ui', rule: 'Use Tailwind', reason: 'fast' }], rule_count: 1, copies: 0, views: 0, published_at: '', updated_at: '' });
    expect(t).toContain('## Look and feel');
    expect(t).toContain('- Use Tailwind (fast)');
  });

  it('publish a scrubbed snapshot, view it publicly, copy it once per person', async () => {
    await annRules();
    await request(app).post('/api/public-playbooks').set(as('ann')).send({ title: 'x' }).expect(400);
    const pub = (await request(app).post('/api/public-playbooks').set(as('ann')).send({ title: 'Ann\'s Next.js + Stripe playbook', summary: 'For SaaS apps', author_name: 'Ann Smith' }).expect(200)).body.playbook;
    expect(pub.url).toMatch(/\/p\/anns-nextjs-stripe-playbook-[0-9a-f]{6}$/);
    expect(pub.author_name).toBe('Ann');
    expect(pub.rule_count).toBe(4); // all-projects, active only

    const page = (await request(app).get(`/p/${pub.slug}`).expect(200)).text;
    expect(page).toContain('<link rel="canonical"');
    expect(page).toContain('application/ld+json');
    expect(page).toContain('Use Tailwind for all styling.');
    expect(page).not.toMatch(/sk_live|acme-portal\.vercel|Acme Portal|Draft idea|Supabase storage/);
    expect(page).toContain(`/?copy=${pub.slug}`);
    expect(page).not.toContain('<script>'); // CSP: no inline scripts
    const gallery = (await request(app).get('/p').expect(200)).text;
    expect(gallery).toContain('Ann&#39;s Next.js + Stripe playbook');
    expect(gallery).toContain('/p/starter-essentials');
    const sitemap = (await request(app).get('/sitemap.xml').expect(200)).text;
    expect(sitemap).toContain(`/p/${pub.slug}</loc>`);
    expect((await request(app).get('/robots.txt').expect(200)).text).toContain('Sitemap:');

    // Later edits to Ann's rules don't leak until she presses Update.
    await withUser(db, ann, (tx) => saveRule(tx, ann, { rule: 'Brand new private rule', category: 'general' }));
    expect((await request(app).get(`/p/${pub.slug}`)).text).not.toContain('Brand new private rule');
    await request(app).patch(`/api/public-playbooks/${pub.slug}`).set(as('ann')).send({ refresh: true }).expect(200);
    expect((await request(app).get(`/p/${pub.slug}`)).text).toContain('Brand new private rule');

    // Bob copies it (twice: counted once, no duplicate rules).
    const c1 = (await request(app).post(`/api/public-playbooks/${pub.slug}/copy`).set(as('bob')).send({}).expect(200)).body;
    expect(c1).toMatchObject({ added: 5, total: 5 });
    const c2 = (await request(app).post(`/api/public-playbooks/${pub.slug}/copy`).set(as('bob')).send({}).expect(200)).body;
    expect(c2.added).toBe(0);
    expect((await db.query(`select copies from public_playbooks where slug = $1`, [pub.slug])).rows[0].copies).toBe(1);
    const bobRules = (await withUser(db, bob, (tx) => tx.query(`select source from rules`))).rows;
    expect(bobRules.every((r: { source: string }) => r.source === 'shared')).toBe(true);

    // Bob can't touch Ann's playbook.
    await request(app).patch(`/api/public-playbooks/${pub.slug}`).set(as('bob')).send({ title: 'Hacked title' }).expect(404);
    await request(app).delete(`/api/public-playbooks/${pub.slug}`).set(as('bob')).expect(404);
    // Starters copy too.
    expect((await request(app).post('/api/public-playbooks/starter-essentials/copy').set(as('bob')).send({}).expect(200)).body.added).toBeGreaterThan(3);
    // Unpublish removes the page.
    await request(app).delete(`/api/public-playbooks/${pub.slug}`).set(as('ann')).expect(200);
    await request(app).get(`/p/${pub.slug}`).expect(404);
  });

  it('limits how many one person publishes', async () => {
    await annRules();
    for (let i = 0; i < MAX_PUBLIC_PLAYBOOKS; i++) await request(app).post('/api/public-playbooks').set(as('ann')).send({ title: `Playbook number ${i}` }).expect(200);
    const r = await request(app).post('/api/public-playbooks').set(as('ann')).send({ title: 'One too many' }).expect(400);
    expect(r.body.error).toMatch(/up to/);
  });
});

const svgText = (path: string) =>
  request(createApp({ db, verifyToken })).get(path).expect(200).buffer(true)
    .parse((res, cb) => { let d = ''; res.on('data', (c: Buffer) => (d += c)); res.on('end', () => cb(null, d)); })
    .then((r) => ({ type: r.headers['content-type'] as string, text: r.body as string }));

describe('Fixed by StackMinder badge', () => {
  const app = createApp({ db, verifyToken });
  beforeEach(resetDb);

  it('shows no number until turned on, then the all-time count', async () => {
    const u = await createUser('cat@example.com');
    users.cat = u;
    const code = await ensureReferralCode(db, u);
    for (let i = 0; i < 3; i++) await db.query(`insert into check_events (user_id, mcp_tool, result_count) values ($1, 'find_similar_error', 1)`, [u]);
    await db.query(`insert into check_events (user_id, mcp_tool, result_count) values ($1, 'find_similar_error', 0)`, [u]);
    let svg = await svgText(`/badge/${code}.svg`);
    expect(svg.type).toMatch(/svg/);
    expect(svg.text).toContain('never twice');
    const info = (await request(app).get('/api/badge').set(as('cat')).expect(200)).body;
    expect(info.enabled).toBe(false);
    expect(info.markdown).toContain(`/badge/${code}.svg`);
    expect(info.markdown).toContain(`?ref=${code}`);
    await request(app).post('/api/badge').set(as('cat')).send({ enabled: true }).expect(200);
    svg = await svgText(`/badge/${code}.svg`);
    expect(svg.text).toContain('3 repeat bugs stopped');
    await request(app).get('/badge/zzzzzzzz.svg').expect(200); // unknown code: plain badge
    await request(app).get('/badge.svg').expect(200);
    expect(badgeSvg(1)).toContain('1 repeat bug stopped');
    expect(badgeSvg(null, 'dark')).toContain('#0F172A');
  });
});
