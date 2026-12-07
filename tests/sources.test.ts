// Live-error sources: Supabase, Vercel, Stripe, GitHub Actions and the
// alert inbox. Simulated API responses are shaped like each service's
// documented API (NEEDS LIVE CHECK for the exact shapes).

import crypto from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { withUser } from '../src/db.js';
import { saveLesson } from '../src/core/memory.js';
import { saveSecret } from '../src/integrations/secrets.js';
import { fetchSupabaseErrors } from '../src/importers/supabase.js';
import { fetchVercelErrors } from '../src/importers/vercel.js';
import { fetchStripeErrors } from '../src/importers/stripeWatch.js';
import { fetchActionsFailures } from '../src/importers/githubActions.js';
import { detectService, emailToError, parseInbound, verifySvix } from '../src/importers/inbox.js';
import { errorLines, groupErrors } from '../src/importers/production.js';
import { runAutoSync } from '../src/automation/autopilot.js';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';

process.env.ENCRYPTION_KEY = 'test-encryption-key-0123456789abcdef';
const db = testDb();
afterAll(closeTestDb);

type Route = (url: URL, init?: RequestInit) => unknown | Response;
function fakeFetch(routes: Record<string, Route>) {
  const calls: string[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(`${url.host}${url.pathname}`);
    for (const [prefix, fn] of Object.entries(routes)) {
      if (`${url.host}${url.pathname}`.startsWith(prefix)) {
        const out = fn(url, init);
        if (out instanceof Response) return out;
        return new Response(typeof out === 'string' ? out : JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }
    return new Response('{"message":"not found"}', { status: 404 });
  }) as typeof fetch;
  return { f, calls };
}

const NOW = new Date('2026-12-06T12:00:00Z');

// --- Simulated services ------------------------------------------------------

const supabaseApi: Record<string, Route> = {
  'api.supabase.com/v1/projects/abcdefghijklmnop/analytics/endpoints/logs': (url, init) => {
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer sbp_test');
    expect(url.searchParams.get('sql')).toMatch(/FROM logs/);
    const span = new Date(url.searchParams.get('iso_timestamp_end')!).getTime() - new Date(url.searchParams.get('iso_timestamp_start')!).getTime();
    expect(span).toBeLessThanOrEqual(24 * 3600_000);
    return {
      result: [
        { timestamp: 1765000000000000, source_name: 'postgres_logs', event_message: 'new row violates row-level security policy for table "orders"' },
        { timestamp: 1765000100000000, source_name: 'postgres_logs', event_message: 'new row violates row-level security policy for table "orders"' },
        { timestamp: '2026-12-06T10:00:00Z', source_name: 'function_logs', event_message: JSON.stringify({ msg: 'Error: OPENAI_API_KEY is not set sk-proj-abcDEF1234567890abcDEF1234567890xyz' }) },
      ],
      error: null,
    };
  },
  'api.supabase.com/v1/projects/abcdefghijklmnop/advisors/security': () => ({
    lints: [
      { name: 'rls_disabled_in_public', title: 'RLS Disabled in Public', level: 'ERROR', detail: 'Table public.notes is public, but RLS has not been enabled.', remediation: 'Enable RLS on public.notes', cache_key: 'rls_disabled_in_public_public_notes' },
      { name: 'info_only', title: 'Something minor', level: 'INFO', detail: 'x', cache_key: 'i1' },
    ],
  }),
};

const vercelApi: Record<string, Route> = {
  'api.vercel.com/v6/deployments': (url) => {
    expect(url.searchParams.get('state')).toBe('ERROR');
    expect(url.searchParams.get('projectId')).toBe('shop-web');
    expect(url.searchParams.get('teamId')).toBe('team_123');
    return { deployments: [{ uid: 'dpl_1', name: 'shop-web', target: 'production', createdAt: NOW.getTime() - 3600_000, inspectorUrl: 'https://vercel.com/x/dpl_1', meta: { githubCommitMessage: 'Add checkout page' } }] };
  },
  'api.vercel.com/v3/deployments/dpl_1/events': () => [
    { type: 'stdout', created: 1, payload: { text: 'Running "npm run build"' } },
    { type: 'stderr', created: 2, payload: { text: "Module not found: Can't resolve './components/Header'" } },
    { type: 'stderr', created: 3, payload: { text: 'Error: Command "npm run build" exited with 1' } },
  ],
};

const stripeApi: Record<string, Route> = {
  'api.stripe.com/v1/events': (url) => {
    if (url.searchParams.get('delivery_success') === 'false') {
      return { data: [{ type: 'checkout.session.completed', created: 1764900000, livemode: false }, { type: 'checkout.session.completed', created: 1764990000, livemode: false }] };
    }
    expect(url.searchParams.get('type')).toBe('payment_intent.payment_failed');
    return {
      data: [
        { created: 1764990000, data: { object: { last_payment_error: { type: 'invalid_request_error', code: 'parameter_invalid_integer', message: 'Invalid integer: 9.99' } } } },
        { created: 1764990000, data: { object: { last_payment_error: { type: 'card_error', code: 'card_declined', message: 'Your card was declined. jane@gmail.com' } } } },
      ],
    };
  },
  'api.stripe.com/v1/webhook_endpoints': () => ({ data: [{ id: 'we_1', url: 'https://shop.example/api/stripe/webhook', status: 'disabled', livemode: false }, { id: 'we_2', url: 'https://x.example/hook', status: 'enabled' }] }),
};

const actionsApi: Record<string, Route> = {
  'api.github.com/repos/dave/shop/actions/runs/77/jobs': () => ({ jobs: [{ id: 501, name: 'test', conclusion: 'failure', html_url: 'https://github.com/dave/shop/actions/runs/77/job/501', steps: [{ name: 'Install', conclusion: 'success' }, { name: 'Run tests', conclusion: 'failure' }] }] }),
  'api.github.com/repos/dave/shop/actions/runs': (url) => {
    expect(url.searchParams.get('status')).toBe('failure');
    return { workflow_runs: [{ id: 77, name: 'CI', display_title: 'Add checkout', head_branch: 'main', updated_at: '2026-12-05T10:00:00Z' }] };
  },
  'api.github.com/repos/dave/shop/actions/jobs/501/logs': () =>
    new Response(
      "2026-12-05T10:00:01.0000000Z npm ERR! `npm ci` can only install packages when your package.json and package-lock.json are in sync\n2026-12-05T10:00:02.0000000Z ##[error]Process completed with exit code 1.",
      { status: 200 },
    ),
};

describe('source readers', () => {
  it('Supabase: log errors and security advisor, within the 24-hour window', async () => {
    const { f } = fakeFetch(supabaseApi);
    const errs = await fetchSupabaseErrors({ token: 'sbp_test', projectRef: 'abcdefghijklmnop', fetchImpl: f, now: NOW });
    expect(errs.map((e) => e.title)).toEqual([
      'Supabase database error: new row violates row-level security policy for table "orders"',
      'Supabase database error: new row violates row-level security policy for table "orders"',
      expect.stringMatching(/^Supabase Edge Function error: Error: OPENAI_API_KEY is not set/),
      'Supabase security advisor: RLS Disabled in Public',
    ]);
    expect(groupErrors(errs)).toHaveLength(3);
    expect(groupErrors(errs)[0].count).toBe(2);
  });

  it('Vercel: failed deployments with the real error line from the build log', async () => {
    const { f } = fakeFetch(vercelApi);
    const [e] = await fetchVercelErrors({ token: 'vc', project: 'shop-web', team: 'team_123', fetchImpl: f, now: NOW });
    expect(e.title).toBe("Vercel build failed: Module not found: Can't resolve './components/Header'");
    expect(e.body).toMatch(/production deployment of shop-web failed after the commit "Add checkout page"/);
    expect(e.ref).toBe('vercel:dpl_1');
  });

  it('Stripe: undelivered webhooks, disabled endpoints and integration payment errors (not card declines)', async () => {
    const { f } = fakeFetch(stripeApi);
    const errs = await fetchStripeErrors({ key: 'rk_test_x', fetchImpl: f, now: NOW });
    expect(errs.map((e) => e.ref)).toEqual(['stripe:webhook:checkout.session.completed', 'stripe:endpoint-disabled:we_1', 'stripe:payment-error:parameter_invalid_integer']);
    expect(errs[0].count).toBe(2);
    expect(JSON.stringify(errs)).not.toContain('card_declined');
  });

  it('GitHub Actions: failed runs with the useful log line', async () => {
    const { f } = fakeFetch(actionsApi);
    const [e] = await fetchActionsFailures({ repo: 'dave/shop', token: 'ghp', fetchImpl: f, now: NOW });
    expect(e.title).toBe('CI failed at "Run tests": npm ERR! `npm ci` can only install packages when your package.json and package-lock.json are in sync');
    expect(e.errorText).not.toMatch(/exit code 1/);
  });

  it('error line picker skips stack frames and timestamps', () => {
    expect(errorLines('2026-01-01T00:00:00Z TypeError: x is undefined\n    at foo (a.js:1:1)\nok')).toEqual(['TypeError: x is undefined']);
  });
});

describe('alert inbox parsing', () => {
  const forwarded = {
    From: 'Dave <dave@gmail.com>',
    OriginalRecipient: 'fix-abc12345ef@in.stackminder.app',
    To: 'fix-abc12345ef@in.stackminder.app',
    Subject: 'Fwd: Failed production deployment on team Dave',
    TextBody: '---------- Forwarded message ---------\nFrom: Vercel <notifications@vercel.com>\nDate: Dec 6\nSubject: Failed production deployment\n\nThe build failed.\nError: Missing environment variable OPENAI_API_KEY during build\nView logs: https://vercel.com/x',
    MessageID: 'msg-1',
  };
  it('reads Postmark, Resend and plain payloads', async () => {
    const pm = (await parseInbound(forwarded))!;
    expect(pm.to).toEqual(['fix-abc12345ef@in.stackminder.app']);
    expect(detectService(pm)).toBe('Vercel');
    const e = emailToError(pm);
    expect(e.title).toBe('Vercel: Failed production deployment on team Dave');
    expect(e.errorText).toMatch(/Missing environment variable OPENAI_API_KEY/);

    const generic = (await parseInbound({ to: 'X <fix-abc12345ef@in.stackminder.app>', from: 'alerts@render.com', subject: 'Deploy failed', html: '<p>Error: <b>EADDRINUSE</b></p>' }))!;
    expect(generic.text).toMatch(/Error: EADDRINUSE/);
    expect(detectService(generic)).toBe('Render');

    process.env.RESEND_API_KEY = 're_test';
    try {
      const { f } = fakeFetch({ 'api.resend.com/emails/receiving/em_1': () => ({ text: 'Webhook signature verification failed' }) });
      const rs = (await parseInbound({ type: 'email.received', data: { email_id: 'em_1', from: 'Stripe <notifications@stripe.com>', to: ['fix-abc12345ef@in.stackminder.app'], subject: 'Webhook failing' } }, { fetchImpl: f }))!;
      expect(rs.text).toBe('Webhook signature verification failed');
      expect(detectService(rs)).toBe('Stripe');
    } finally {
      delete process.env.RESEND_API_KEY;
    }
    expect(await parseInbound({ hello: 'world' })).toBeNull();
  });

  it('checks Svix signatures', () => {
    const secret = 'whsec_' + Buffer.from('supersecretkey123').toString('base64');
    const body = '{"a":1}';
    const ts = '1765000000';
    const sig = crypto.createHmac('sha256', Buffer.from('supersecretkey123')).update(`msg_1.${ts}.${body}`).digest('base64');
    const h = { 'svix-id': 'msg_1', 'svix-timestamp': ts, 'svix-signature': `v1,${sig}` };
    expect(verifySvix(secret, h, body, 1765000010)).toBe(true);
    expect(verifySvix(secret, h, body + ' ', 1765000010)).toBe(false);
    expect(verifySvix(secret, h, body, 1765009999)).toBe(false); // too old
  });
});

describe('end to end through the app', () => {
  let u: string;
  let other: string;
  const users: Record<string, string> = {};
  const { f } = fakeFetch({ ...supabaseApi, ...vercelApi, ...stripeApi, ...actionsApi });
  const app = createApp({ db, fetchImpl: f, verifyToken: async (t) => (users[t] ? { id: users[t]!, email: `${t}@example.com` } : null) });
  const as = (x: string) => ({ Authorization: `Bearer ${x}` });

  beforeEach(async () => {
    await resetDb();
    u = await createUser('dave@example.com', 'pro');
    other = await createUser('eve@example.com');
    users.dave = u;
    users.eve = other;
    process.env.INBOUND_EMAIL_DOMAIN = 'in.stackminder.app';
    process.env.INBOUND_WEBHOOK_SECRET = 'hook-secret-123';
  });

  async function project(name = 'Shop') {
    return (await request(app).post('/api/projects').set(as('dave')).send({ name, github_repo: 'dave/shop' }).expect(200)).body.project;
  }

  it('settings, token checks and imports for each source', async () => {
    const p = await project();
    // Wrong kind of token is caught when pasted.
    expect((await request(app).put('/api/integrations/stripe').set(as('dave')).send({ token: 'pk_test_123456789' })).body.error).toMatch(/restricted key/);
    expect((await request(app).put('/api/integrations/supabase').set(as('dave')).send({ token: 'eyJhbGciOiJIUzI1NiJ9.x.y' })).body.error).toMatch(/personal access token/);
    // Import before setup explains what is missing.
    expect((await request(app).post(`/api/projects/${p.id}/import/supabase`).set(as('dave'))).body.error).toMatch(/Supabase project ref/);

    for (const [prov, tok] of [['supabase', 'sbp_test'], ['vercel', 'vercel_tok'], ['stripe', 'rk_test_abcdef'], ['github', 'ghp_test_token']]) {
      await request(app).put(`/api/integrations/${prov}`).set(as('dave')).send({ token: tok }).expect(200);
    }
    expect((await request(app).patch(`/api/projects/${p.id}`).set(as('dave')).send({ supabase_project_ref: 'not a ref!' })).status).toBe(400);
    await request(app).patch(`/api/projects/${p.id}`).set(as('dave')).send({ supabase_project_ref: 'abcdefghijklmnop', vercel_project: 'shop-web', vercel_team: 'team_123', stripe_watch: true, actions_watch: true }).expect(200);

    // A fix Dave already knows, from another project.
    await withUser(db, u, (tx) => saveLesson(tx, u, { title: 'Build broke on Linux: file name case', errorMessage: "Module not found: Can't resolve './components/Header'", fix: 'Renamed header.tsx to Header.tsx with git mv' }));

    const v = (await request(app).post(`/api/projects/${p.id}/import/vercel?wait=1`).set(as('dave')).expect(200)).body;
    expect(v.linked).toHaveLength(1);
    const s = (await request(app).post(`/api/projects/${p.id}/import/supabase?wait=1`).set(as('dave')).expect(200)).body;
    expect(s.library.map((x: { fixId: string }) => x.fixId)).toContain('supabase-rls-insert');
    expect(s.lessonsCreated).toBe(3); // open problems: RLS, missing key, advisor
    const st = (await request(app).post(`/api/projects/${p.id}/import/stripe?wait=1`).set(as('dave')).expect(200)).body;
    expect(st.itemsSeen).toBe(3);
    const ga = (await request(app).post(`/api/projects/${p.id}/import/github_actions?wait=1`).set(as('dave')).expect(200)).body;
    expect(ga.library.map((x: { fixId: string }) => x.fixId)).toEqual(['actions-npm-ci']);

    // Known fix and library alerts show on the Overview.
    const alerts = (await request(app).get('/api/alerts').set(as('dave'))).body.alerts;
    expect(alerts[0].kind).toBe('production_match');
    expect(alerts.map((a: { title: string }) => a.title)).toContain("Known fix for a live error: Vercel build failed: Module not found: Can't resolve './components/Header'");
    // The "repeat bugs stopped" counter counts the live match.
    const stats = (await request(app).get('/api/stats').set(as('dave')).expect(200)).body;
    expect(stats).toMatchObject({ live: 1, repeat_bugs_stopped: 1, repeat_bugs_stopped_30: 1 });
    // Secrets never stored.
    expect(JSON.stringify((await db.query('select * from lessons')).rows)).not.toContain('sk-proj-abcDEF');
    // Running again adds nothing new.
    const again = (await request(app).post(`/api/projects/${p.id}/import/supabase?wait=1`).set(as('dave')).expect(200)).body;
    expect(again.lessonsCreated).toBe(0);
    // Lessons carry their source.
    const sources = (await db.query(`select distinct source from lessons where user_id = $1 order by 1`, [u])).rows.map((r) => r.source);
    expect(sources).toEqual(expect.arrayContaining(['supabase', 'stripe', 'github_actions']));
  });

  it('alert inbox: address per project, webhook secret, unknown addresses ignored', async () => {
    const p = await project();
    const { address } = (await request(app).post(`/api/projects/${p.id}/inbox`).set(as('dave')).expect(200)).body;
    expect(address).toMatch(/^fix-[a-z0-9]+@in\.stackminder\.app$/);
    expect((await request(app).post(`/api/projects/${p.id}/inbox`).set(as('dave'))).body.address).toBe(address); // stable
    expect((await request(app).get('/api/projects').set(as('dave'))).body.projects[0].inbox_address).toBe(address);
    // Eve cannot create one for Dave's project.
    expect((await request(app).post(`/api/projects/${p.id}/inbox`).set(as('eve'))).status).toBe(404);

    const mail = { From: 'notifications@vercel.com', To: address, OriginalRecipient: address, Subject: 'Failed production deployment', TextBody: 'Error: Missing required environment variable during build: STRIPE_SECRET_KEY', MessageID: 'm-1' };
    expect((await request(app).post('/webhooks/inbound-email/wrong-secret').send(mail)).status).toBe(404);
    const r = await request(app).post('/webhooks/inbound-email/hook-secret-123').send(mail).expect(200);
    expect(r.body).toMatchObject({ accepted: true, library: 1, saved: 1 });
    const lesson = (await db.query(`select title, source, project_id from lessons where user_id = $1`, [u])).rows[0];
    expect(lesson).toMatchObject({ title: 'Vercel: Failed production deployment', source: 'email', project_id: p.id });
    // Same email again: nothing new.
    expect((await request(app).post('/webhooks/inbound-email/hook-secret-123').send(mail).expect(200)).body.saved).toBe(0);
    // Unknown address: accepted by the server (no retries) but ignored.
    const stray = await request(app).post('/webhooks/inbound-email/hook-secret-123').send({ ...mail, To: 'fix-nobody123@in.stackminder.app', OriginalRecipient: 'fix-nobody123@in.stackminder.app' }).expect(200);
    expect(stray.body.accepted).toBe(false);
  });

  it('nightly autopilot also reads live errors', async () => {
    const p = await project();
    await saveSecret(db, u, 'vercel', 'vercel_tok');
    await db.query(`update projects set vercel_project = 'shop-web', vercel_team = 'team_123', auto_sync = true where id = $1`, [p.id]);
    const [r] = await runAutoSync(db, NOW, { fetchImpl: f });
    expect(r.live).toEqual({ vercel: 1 });
  });
});
