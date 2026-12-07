// Growth features: free Stack Health Check, Saves cards, referrals and the
// community fix library.

import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { withUser } from '../src/db.js';
import { saveLesson } from '../src/core/memory.js';
import { effectivePlan } from '../src/plans.js';
import { runHealthCheck, validateInput } from '../src/healthcheck/check.js';
import { cardPng, cardSvg, monthStats } from '../src/growth/savesCard.js';
import { claimReferral, ensureReferralCode, processReferralRewards, MAX_REWARDS_PER_YEAR, welcomeTrialEnd } from '../src/growth/referrals.js';
import { anonymize, formatCommunity, searchCommunity, setSharing } from '../src/community/community.js';
import { RateLimiter } from '../src/security/rateLimit.js';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';

process.env.ENCRYPTION_KEY = 'test-encryption-key-0123456789abcdef';
const db = testDb();
afterAll(closeTestDb);

const NOW = new Date('2026-12-07T12:00:00Z');
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const SERVICE_JWT = `eyJhbGciOiJIUzI1NiJ9.${b64({ role: 'service_role', iss: 'supabase' })}.sig_sig_sig`;
const ANON_JWT = `eyJhbGciOiJIUzI1NiJ9.${b64({ role: 'anon', iss: 'supabase' })}.sig_sig_sig`;

// --- A fake public GitHub repo, DNS and Supabase --------------------------------

const REPO_FILES: Record<string, string> = {
  '.env': 'OPENAI_API_KEY=sk-proj-REALLOOKINGKEY1234567890abcdefghijklmnop\n',
  '.env.example': 'OPENAI_API_KEY=sk-your-key-here\n',
  'src/lib/ai.ts': `import OpenAI from 'openai';\nconst model = "claude-sonnet-4-5-20250929";\nconst key = "sk_live_51Habcdefghijklmnopq";\nconst pub = "pk_live_51Habcdefghijklmnopqrstuv";`,
  'src/components/Admin.tsx': `const supabase = createClient(url, import.meta.env.VITE_SUPABASE_SERVICE_ROLE_KEY)`,
  'src/server/email.ts': `import { Resend } from 'resend';\nawait resend.emails.send({ from: 'onboarding@resend.dev', to })`,
  'supabase/migrations/001_init.sql': `create table public.profiles (id uuid primary key);\nalter table public.profiles enable row level security;\ncreate table public.orders (id uuid);\ncreate table if not exists messages (id uuid);\ncreate policy "anyone" on public.orders for insert with check (true);`,
  'firestore.rules': `rules_version = '2';\nservice cloud.firestore { match /databases/{database}/documents { match /{document=**} { allow read, write: if true; } } }`,
  'node_modules/x/index.js': 'const k = "sk_live_51Hshouldneverberead";',
};

function fakeNet(opts: { privateRepo?: boolean } = {}) {
  const calls: string[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(`${init?.method ?? 'GET'} ${url.host}${url.pathname}`);
    if (url.host === 'api.github.com' && url.pathname === '/repos/dave/shop') {
      return opts.privateRepo ? new Response('{}', { status: 404 }) : Response.json({ default_branch: 'main', private: false });
    }
    if (url.host === 'api.github.com' && url.pathname === '/repos/dave/shop/git/trees/main') {
      return Response.json({ tree: Object.keys(REPO_FILES).map((path) => ({ type: 'blob', path, size: REPO_FILES[path].length })) });
    }
    if (url.host === 'raw.githubusercontent.com') {
      const path = decodeURIComponent(url.pathname.replace('/dave/shop/main/', ''));
      return REPO_FILES[path] != null ? new Response(REPO_FILES[path]) : new Response('', { status: 404 });
    }
    if (url.host === 'abcdefghijklmnopqrst.supabase.co') {
      if (url.pathname === '/rest/v1/') return Response.json({ paths: { '/': {}, '/profiles': {}, '/orders': {}, '/rpc/do_thing': {} } });
      if (url.pathname === '/rest/v1/orders') return new Response(null, { status: 206, headers: { 'content-range': '0-0/42' } });
      if (url.pathname === '/rest/v1/profiles') return new Response(null, { status: 200, headers: { 'content-range': '*/0' } });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  return { f, calls };
}
const resolveTxt = async (name: string) => (name === 'shop.example' ? [['v=spf1 include:amazonses.com ~all']] : []);

describe('Stack Health Check', () => {
  it('checks input and refuses the secret Supabase key', () => {
    expect(() => validateInput({})).toThrow(/Paste a GitHub/);
    expect(() => validateInput({ repo: 'not a repo!' })).toThrow(/GitHub address/);
    expect(() => validateInput({ supabaseUrl: 'https://evil.example', supabaseKey: ANON_JWT })).toThrow(/supabase\.co/);
    expect(() => validateInput({ supabaseUrl: 'https://abcdefghijklmnopqrst.supabase.co', supabaseKey: SERVICE_JWT })).toThrow(/SECRET Supabase key/);
    expect(() => validateInput({ supabaseUrl: 'https://abcdefghijklmnopqrst.supabase.co', supabaseKey: 'sb_secret_abc' })).toThrow(/SECRET/);
  });

  it('finds keys, retired models, open database and email problems, without showing secrets', async () => {
    const { f, calls } = fakeNet();
    const r = await runHealthCheck(
      { repo: 'https://github.com/dave/shop', domain: 'shop.example', supabaseUrl: 'https://abcdefghijklmnopqrst.supabase.co', supabaseKey: ANON_JWT },
      { fetchImpl: f, resolveTxt, now: NOW },
    );
    const titles = r.items.map((i) => i.title);
    expect(titles).toEqual(
      expect.arrayContaining([
        '.env file committed to the repository',
        'Stripe key written in the code',
        'OpenAI key written in the code',
        'Secret Supabase key used in browser code',
        'Retired AI model: claude-sonnet-4-5-20250929',
        '2 tables without row-level security',
        '1 policy let anyone write data',
        'Firebase rules allow anyone to read or write',
        "Emails sent from Resend's test address",
        'No DMARC record on shop.example',
        'Resend DKIM record not found',
        '1 table anyone can read',
      ]),
    );
    expect(r.items.find((i) => i.title === 'Stripe key written in the code')!.where).toEqual(['src/lib/ai.ts:3']);
    expect(r.items.find((i) => i.title === '1 table anyone can read')!.detail).toMatch(/orders \(42 rows\)/);
    expect(r.grade).toBe('F');
    expect(r.summary.keys.critical).toBeGreaterThanOrEqual(3);
    // Secrets never come back, node_modules and example files are never read, rows are never fetched.
    const json = JSON.stringify(r);
    expect(json).not.toMatch(/REALLOOKINGKEY|sk_live_51H|pk_live|shouldneverberead/);
    expect(calls.join()).not.toMatch(/node_modules|\.env\.example/);
    expect(calls.filter((c) => c.includes('supabase.co/rest/v1/orders'))).toEqual(['HEAD abcdefghijklmnopqrst.supabase.co/rest/v1/orders']);
  });

  it('a clean repo gets an A', async () => {
    const f = (async (input: RequestInfo | URL) => {
      const u = new URL(String(input));
      if (u.pathname === '/repos/amy/clean') return Response.json({ default_branch: 'main' });
      if (u.pathname.endsWith('/git/trees/main')) return Response.json({ tree: [{ type: 'blob', path: 'src/ai.ts', size: 20 }] });
      return new Response('const m = "claude-sonnet-5-5";');
    }) as typeof fetch;
    const r = await runHealthCheck({ repo: 'amy/clean' }, { fetchImpl: f, now: NOW });
    expect(r.grade).toBe('A');
    expect(r.items.map((i) => i.severity)).not.toContain('critical');
  });

  it('public endpoint: no sign-in, private repos refused, 5 checks an hour per address', async () => {
    const { f } = fakeNet({ privateRepo: true });
    const app = createApp({ db, fetchImpl: f, resolveTxt, limiter: new RateLimiter() });
    const res = await request(app).post('/public/health-check').send({ repo: 'dave/shop' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/public repositories/);
    for (let i = 0; i < 4; i++) await request(app).post('/public/health-check').send({ domain: 'shop.example' }).expect(200);
    expect((await request(app).post('/public/health-check').send({ domain: 'shop.example' })).status).toBe(429);
    expect((await request(app).get('/check')).text).toMatch(/Free Stack Health Check/);
  });
});

// --- Saves card, referrals, community ---------------------------------------------

describe('Saves cards and referrals through the app', () => {
  let u: string;
  let friend: string;
  const users: Record<string, string> = {};
  const credits: { customer: string; amount: number }[] = [];
  const fakeStripe = { customers: { createBalanceTransaction: async (customer: string, p: { amount: number }) => (credits.push({ customer, amount: p.amount }), { id: 'cbtxn_1' }) } } as never;
  const app = createApp({ db, stripe: fakeStripe, verifyToken: async (t) => (users[t] ? { id: users[t]!, email: `${t}@example.com` } : null) });
  const as = (x: string) => ({ Authorization: `Bearer ${x}` });

  beforeEach(async () => {
    await resetDb();
    credits.length = 0;
    u = await createUser('dave@example.com');
    friend = await createUser('amy@example.com');
    users.dave = u;
    users.amy = friend;
  });

  async function makeActive(userId: string) {
    await db.query(`insert into api_keys (user_id, label, key_prefix, key_hash, last_used_at) values ($1, 'Replit', 'dfx_x', $2, now())`, [userId, `h-${userId}`]);
    await db.query(`insert into check_events (user_id, mcp_tool, result_count) values ($1, 'find_similar_error', 1)`, [userId]);
  }

  it('month numbers, image and the public page', async () => {
    const p = (await request(app).post('/api/projects').set(as('dave')).send({ name: 'Secret Client Portal' }).expect(200)).body.project;
    for (let i = 0; i < 3; i++) await db.query(`insert into check_events (user_id, mcp_tool, result_count, project_id) values ($1, 'find_similar_error', 1, $2)`, [u, p.id]);
    await db.query(`insert into check_events (user_id, mcp_tool, result_count) values ($1, 'find_similar_error', 0)`, [u]);
    const stats = await withUser(db, u, (tx) => monthStats(tx, new Date().toISOString().slice(0, 7)));
    expect(stats).toMatchObject({ stopped: 3, answered: 3, live: 0, hours_saved: 1.5 });

    const svg = cardSvg({ ...stats, month: '2026-12' }, { size: 'square', name: 'Dave <script>', link: 'https://app.example/?ref=abc' });
    expect(svg).toContain('Dave &lt;script&gt;');
    expect(svg).toContain('December 2026');
    expect(cardPng(svg).subarray(1, 4).toString()).toBe('PNG');

    const card = (await request(app).post('/api/share-cards').set(as('dave')).send({ name: 'Dave Smith' }).expect(200)).body;
    expect(card.url).toMatch(/\/s\/[A-Za-z0-9_-]{12}$/);
    const code = card.code;
    const page = (await request(app).get(`/s/${code}`).expect(200)).text;
    expect(page).toMatch(new RegExp(`og:image" content="[^"]*/s/${code}\\.png"`));
    expect(page).toMatch(/twitter:card" content="summary_large_image/);
    expect(page).toMatch(/Dave's AI coding agents didn't repeat 3 bugs/);
    const refCode = (await db.query(`select referral_code from profiles where id = $1`, [u])).rows[0].referral_code;
    expect(page).toContain(`?ref=${refCode}`);
    expect(page).not.toContain('Smith');
    expect(page).not.toContain('Secret Client Portal');
    const png = await request(app).get(`/s/${code}.png?size=square`).expect(200);
    expect(png.headers['content-type']).toMatch(/png/);
    await request(app).get('/s/nope-nope-nope').expect(404);
  });

  it('a friend who joins and gets going earns a free month (plan grant without a subscription)', async () => {
    const code = await ensureReferralCode(db, u);
    expect(await ensureReferralCode(db, u)).toBe(code);
    expect((await claimReferral(db, u, code)).reason).toMatch(/own invite/);
    expect((await claimReferral(db, friend, 'zzzzzzzz')).reason).toMatch(/not valid/);
    const claim = (await request(app).post('/api/referrals/claim').set(as('amy')).send({ code }).expect(200)).body;
    // The friend gets their own first month of Builder right away.
    expect(claim.welcome_until).toBeTruthy();
    expect(await withUser(db, friend, (tx) => effectivePlan(tx, friend))).toBe('builder');
    const trialEnd = await welcomeTrialEnd(db, friend);
    expect(trialEnd).toBeGreaterThan(Date.now() / 1000 + 29 * 86400);
    // Once they have had a subscription, no more trial.
    await db.query(`insert into subscriptions (user_id, stripe_customer_id, plan, price_key, status) values ($1, 'cus_amy', 'builder', 'builder_monthly', 'canceled')`, [friend]);
    expect(await welcomeTrialEnd(db, friend)).toBeNull();
    expect((await request(app).post('/api/referrals/claim').set(as('amy')).send({ code })).body.error).toMatch(/already used/);
    // Old accounts can't claim.
    const old = await createUser('old@example.com');
    await db.query(`update profiles set created_at = now() - interval '30 days' where id = $1`, [old]);
    expect((await claimReferral(db, old, code)).reason).toMatch(/new accounts/);

    // Not active yet: nothing.
    let s = (await request(app).get('/api/referrals').set(as('dave')).expect(200)).body;
    expect(s).toMatchObject({ joined: 1, pending: 1, rewarded: 0 });
    expect(s.link).toMatch(new RegExp(`\\?ref=${code}$`));
    await makeActive(friend);
    s = (await request(app).get('/api/referrals').set(as('dave')).expect(200)).body;
    expect(s).toMatchObject({ joined: 1, pending: 0, rewarded: 1 });
    expect(s.free_until).toBeTruthy();
    expect(await withUser(db, u, (tx) => effectivePlan(tx, u))).toBe('builder');
    expect((await request(app).get('/api/me').set(as('dave'))).body.limits.projects).toBeGreaterThan(3);
    // Running again does nothing more.
    expect(await processReferralRewards(db, null)).toEqual({ rewarded: 0, capped: 0 });
  });

  it('with a subscription the month is a Stripe credit; at most 12 a year', async () => {
    await db.query(`insert into subscriptions (user_id, stripe_customer_id, plan, price_key, status) values ($1, 'cus_dave', 'pro', 'pro_monthly', 'active')`, [u]);
    await db.query(`update profiles set plan = 'pro' where id = $1`, [u]);
    const code = await ensureReferralCode(db, u);
    await claimReferral(db, friend, code);
    await makeActive(friend);
    expect(await processReferralRewards(db, fakeStripe)).toEqual({ rewarded: 1, capped: 0 });
    expect(credits).toEqual([{ customer: 'cus_dave', amount: -2900 }]);
    // Fill up to the yearly cap.
    for (let i = 1; i < MAX_REWARDS_PER_YEAR + 1; i++) {
      const f = await createUser(`f${i}@example.com`);
      await claimReferral(db, f, code);
      await makeActive(f);
    }
    expect(await processReferralRewards(db, fakeStripe)).toEqual({ rewarded: MAX_REWARDS_PER_YEAR - 1, capped: 1 });
    expect(credits).toHaveLength(MAX_REWARDS_PER_YEAR);
  });
});

describe('community fix library', () => {
  beforeEach(resetDb);

  it('anonymizes fixes', () => {
    const t = anonymize(
      'In Acme Portal I set STRIPE key sk_live_51Habcdefghijklmnopq, see https://acme-portal.vercel.app/admin and https://docs.stripe.com/webhooks, mail jane@acme.com, repo acme/portal.git',
      ['Acme Portal'],
    );
    expect(t).not.toMatch(/Acme Portal|sk_live|acme-portal|jane@|acme\/portal/);
    expect(t).toContain('https://docs.stripe.com/webhooks');
    expect(t).toContain('[project]');
  });

  it('opt-in only, shown once 3 builders hit the same error, opt-out removes', async () => {
    const err = 'StripeSignatureVerificationError: No signatures found matching the expected signature for payload';
    const ids: string[] = [];
    for (const [i, email] of ['a@x.com', 'b@x.com', 'c@x.com'].entries()) {
      const id = await createUser(email);
      ids.push(id);
      await withUser(db, id, async (tx) => {
        await tx.query(`insert into projects (user_id, name) values ($1, $2)`, [id, `Client${i} Shop`]);
        const r = await saveLesson(tx, id, { title: `Webhook broke in Client${i} Shop`, errorMessage: err, problem: `${err} in /app/api/stripe/route.ts`, fix: `Read the raw body in Client${i} Shop with await req.text() before constructEvent; secret whsec_abcdefghijklmnop1234 moved to env` });
        if (i === 0) await tx.query(`update lessons set fix_worked_count = 2 where id = $1`, [r.lesson.id]);
      });
    }
    const reader = await createUser('reader@x.com');
    // The reader shares their own fixes (give-to-get), so they may see others'.
    await setSharing(db, reader, true);
    const search = () => withUser(db, reader, (tx) => searchCommunity(tx, err));

    // Nobody opted in: nothing shared.
    expect(await search()).toBeNull();
    await setSharing(db, ids[0], true);
    await setSharing(db, ids[1], true);
    // Two builders: still hidden (k-anonymity).
    expect(await search()).toBeNull();
    expect(await setSharing(db, ids[2], true)).toBe(1);
    const hit = (await search())!;
    expect(hit).toMatchObject({ builders: 3, worked: 1 });
    expect(hit.fix).toMatch(/raw body/);
    expect(hit.locked).toBe(false);
    expect(JSON.stringify(hit)).not.toMatch(/Client\d|whsec_|route\.ts/);
    // Give-to-get: someone who doesn't share sees that a fix exists, not the fix.
    const lurker = await createUser('lurker@x.com');
    const locked = (await withUser(db, lurker, (tx) => searchCommunity(tx, err)))!;
    expect(locked).toMatchObject({ locked: true, fix: null, builders: 3 });
    expect(formatCommunity(locked)).toMatch(/Share my fixes anonymously/);
    expect(formatCommunity(locked)).not.toMatch(/raw body/);
    // Signed-in users can't read the contributions table directly.
    await expect(withUser(db, reader, (tx) => tx.query('select * from community_contributions'))).rejects.toThrow(/permission denied/);
    // One opts out: back under the threshold.
    await setSharing(db, ids[1], false);
    expect(await search()).toBeNull();
  });
});
