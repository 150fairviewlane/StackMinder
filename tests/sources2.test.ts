// Run 5 sources: Clerk, Resend, OpenAI/Anthropic model check, Firebase and
// Cloudflare. Simulated responses follow each service's documented API
// (NEEDS LIVE CHECK for exact shapes).

import crypto from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { fetchClerkErrors, clerkFailure } from '../src/importers/clerk.js';
import { fetchResendErrors } from '../src/importers/resend.js';
import { fetchAiModelProblems } from '../src/importers/aiModels.js';
import { fetchFirebaseErrors, parseServiceAccount } from '../src/importers/firebase.js';
import { fetchCloudflareErrors } from '../src/importers/cloudflare.js';
import { findModelIds, retirementFor, MODEL_RETIREMENTS } from '../src/library/models.js';
import { configuredSources } from '../src/importers/sources.js';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';

process.env.ENCRYPTION_KEY = 'test-encryption-key-0123456789abcdef';
const db = testDb();
afterAll(closeTestDb);

type Route = (url: URL, init?: RequestInit) => unknown | Response;
function fakeFetch(routes: Record<string, Route>) {
  const calls: string[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(`${init?.method ?? 'GET'} ${url.host}${url.pathname}`);
    for (const [prefix, fn] of Object.entries(routes)) {
      if (`${url.host}${url.pathname}`.startsWith(prefix)) {
        const out = fn(url, init);
        if (out instanceof Response) return out;
        return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }
    return new Response('{"message":"not found"}', { status: 404 });
  }) as typeof fetch;
  return { f, calls };
}

const NOW = new Date('2026-12-07T12:00:00Z');
const hdr = (init?: RequestInit) => (init?.headers ?? {}) as Record<string, string>;

// --- Simulated services ------------------------------------------------------

const clerkApi: Record<string, Route> = {
  'api.clerk.com/v1/logs': (url, init) => {
    expect(hdr(init).Authorization).toBe('Bearer sk_test_clerk');
    expect(url.searchParams.get('status')).toBe('failed');
    if (url.searchParams.get('group_type') === 'sign_up') {
      return { data: [{ object: 'log_group', group_type: 'sign_up', status: 'failed', started_at: '2026-12-07T09:00:00Z', events: [{ type: 'sign_up.failed', data: { error: { code: 'captcha_invalid', message: 'Bot protection could not verify you' } } }] }] };
    }
    return {
      data: [
        { group_type: 'sign_in', status: 'failed', started_at: '2026-12-07T10:00:00Z', first_event: { type: 'sign_in.failed', data: { error: { code: 'form_password_incorrect', message: 'Password is incorrect' } } } },
        { group_type: 'sign_in', status: 'failed', started_at: '2026-12-07T10:05:00Z', first_event: { type: 'sign_in.failed', data: { error: { code: 'origin_invalid', message: 'Production Keys are only allowed for domain "shop.example"' } } } },
        { group_type: 'sign_in', status: 'failed', started_at: '2026-11-01T10:05:00Z', first_event: { type: 'sign_in.failed', data: { error: { code: 'origin_invalid', message: 'old' } } } },
      ],
    };
  },
};

const resendApi: Record<string, Route> = {
  'api.resend.com/emails': () => ({
    object: 'list',
    has_more: false,
    data: [
      { id: 'e1', subject: 'Reset your password', created_at: '2026-12-07 08:00:00.000000+00', last_event: 'bounced', to: ['a@x.com'] },
      { id: 'e2', subject: 'Reset your password', created_at: '2026-12-07 09:00:00.000000+00', last_event: 'bounced', to: ['b@x.com'] },
      { id: 'e3', subject: 'Welcome', created_at: '2026-12-07 09:00:00.000000+00', last_event: 'bounced', to: ['typo@x.com'] },
      { id: 'e4', subject: 'Your receipt', created_at: '2026-12-07 09:00:00.000000+00', last_event: 'failed', to: ['c@x.com'] },
      { id: 'e5', subject: 'Hi', created_at: '2026-12-07 09:00:00.000000+00', last_event: 'delivered', to: ['d@x.com'] },
    ],
  }),
  'api.resend.com/logs': () => ({
    object: 'list',
    data: [
      { id: 'l1', created_at: '2026-12-07 10:00:00+00', endpoint: '/emails', method: 'POST', response_status: 429 },
      { id: 'l2', created_at: '2026-12-07 10:01:00+00', endpoint: '/emails', method: 'POST', response_status: 429 },
      { id: 'l3', created_at: '2026-12-07 10:02:00+00', endpoint: '/emails', method: 'POST', response_status: 200 },
    ],
  }),
};

const aiApi: Record<string, Route> = {
  'api.openai.com/v1/models': (_u, init) => {
    if (hdr(init).Authorization === 'Bearer sk-broke') {
      return new Response(JSON.stringify({ error: { code: 'insufficient_quota', message: 'You exceeded your current quota, please check your plan and billing details.' } }), { status: 429 });
    }
    return { data: [{ id: 'gpt-5-mini' }, { id: 'gpt-6.1-terra' }, { id: 'gpt-4o-2024-08-06' }] };
  },
  'api.anthropic.com/v1/models': (_u, init) => {
    expect(hdr(init)['anthropic-version']).toBe('2023-06-01');
    return { data: [{ id: 'claude-sonnet-5-5' }, { id: 'claude-opus-4-5-20251101' }] };
  },
  'api.github.com/repos/dave/shop/git/trees/HEAD': () => ({
    tree: [
      { type: 'blob', path: 'src/ai/chat.ts', size: 500 },
      { type: 'blob', path: 'src/ai/summary.py', size: 300 },
      { type: 'blob', path: 'node_modules/openai/index.js', size: 100 },
      { type: 'blob', path: 'README.md', size: 100 },
    ],
  }),
  'api.github.com/repos/dave/shop/contents/src/ai/chat.ts': () => ({
    type: 'file',
    sha: 'a',
    content: Buffer.from(`const MODEL = "gpt-5-mini";\nconst OLD = 'claude-sonnet-4-5-20250929';\nconst t = "gpt-6.1-terrra"; // typo\n// we used o1 before`).toString('base64'),
  }),
  'api.github.com/repos/dave/shop/contents/src/ai/summary.py': () => ({ type: 'file', sha: 'b', content: Buffer.from(`model="claude-opus-4-5"\nother="claude-sonnet-5-5"`).toString('base64') }),
};

const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const SA = JSON.stringify({ type: 'service_account', project_id: 'shop-prod', client_email: 'logs@shop-prod.iam.gserviceaccount.com', private_key: privateKey });

const firebaseApi: Record<string, Route> = {
  'oauth2.googleapis.com/token': (_u, init) => {
    const body = new URLSearchParams(String(init?.body));
    expect(body.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const [, claims] = body.get('assertion')!.split('.');
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString()).scope).toBe('https://www.googleapis.com/auth/logging.read');
    return { access_token: 'ya29.test', expires_in: 3600 };
  },
  'logging.googleapis.com/v2/entries:list': (_u, init) => {
    expect(hdr(init).Authorization).toBe('Bearer ya29.test');
    const b = JSON.parse(String(init?.body));
    expect(b.resourceNames).toEqual(['projects/shop-prod']);
    expect(b.filter).toMatch(/severity>=ERROR/);
    return {
      entries: [
        { insertId: 'i1', timestamp: '2026-12-07T11:00:00Z', severity: 'ERROR', resource: { type: 'cloud_function', labels: { function_name: 'createCheckout' } }, textPayload: 'Error: Billing account not configured. External network is not accessible and quotas are severely limited.' },
        { insertId: 'i2', timestamp: '2026-12-07T11:05:00Z', severity: 'ERROR', resource: { type: 'cloud_run_revision', labels: { service_name: 'api' } }, jsonPayload: { message: 'FAILED_PRECONDITION: The query requires an index. You can create it here: https://console.firebase.google.com/...' } },
      ],
    };
  },
};

const cloudflareApi: Record<string, Route> = {
  'api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/workers/observability/telemetry/query': (_u, init) => {
    const b = JSON.parse(String(init?.body));
    expect(b.view).toBe('events');
    expect(b.queryId).toBeTruthy();
    expect(b.parameters.filters[0]).toMatchObject({ key: '$metadata.error', operation: 'exists' });
    return { success: true, result: { events: { count: 1, events: [{ timestamp: NOW.getTime() - 60_000, $metadata: { id: 'ev1', error: 'TypeError: Cannot read properties of undefined (reading "OPENAI_API_KEY")', service: 'api-worker', statusCode: 500 } }] } } };
  },
  'api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/pages/projects/shop-site/deployments': () => ({
    success: true,
    result: [
      { id: 'd1', url: 'https://d1.shop-site.pages.dev', created_on: '2026-12-07T09:00:00Z', latest_stage: { name: 'build', status: 'failure' } },
      { id: 'd2', latest_stage: { name: 'deploy', status: 'success' } },
    ],
  }),
  'api.cloudflare.com/client/v4/zones/z1/settings/ssl': () => ({ success: true, result: { id: 'ssl', value: 'flexible' } }),
  'api.cloudflare.com/client/v4/zones/z1/ssl/certificate_packs': () => ({ success: true, result: [{ id: 'cp1', status: 'pending_validation', hosts: ['shop.example', '*.shop.example'] }] }),
  'api.cloudflare.com/client/v4/zones': () => ({ success: true, result: [{ id: 'z1', name: 'shop.example', status: 'pending', name_servers: ['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com'] }] }),
};

// --- Readers -------------------------------------------------------------------

describe('Clerk', () => {
  it('reports setup failures from the last day and skips user mistakes', async () => {
    const { f } = fakeFetch(clerkApi);
    const errs = await fetchClerkErrors({ key: 'sk_test_clerk', fetchImpl: f, now: NOW });
    expect(errs.map((e) => e.ref)).toEqual(['clerk:sign_in:origin_invalid', 'clerk:sign_up:captcha_invalid']);
    expect(errs[0].title).toMatch(/Production Keys are only allowed/);
    expect(JSON.stringify(errs)).not.toContain('password');
  });

  it('reads the error wherever Clerk puts it', () => {
    expect(clerkFailure({ status: 'failed', events: [{ event_type: 'sign_in.rejected', payload: { errors: [{ code: 'x_code', long_message: 'Long' }] } }] })).toMatchObject({ code: 'x_code', message: 'Long' });
    expect(clerkFailure({ status: 'completed', events: [{ type: 'sign_in.completed' }] })).toBeNull();
  });
});

describe('Resend', () => {
  it('groups bounces and failures, ignores one-off bounces, and reports rejected requests', async () => {
    const { f } = fakeFetch(resendApi);
    const errs = await fetchResendErrors({ key: 're_test', fetchImpl: f, now: NOW });
    const titles = errs.map((e) => e.title);
    expect(titles).toContain('Resend: 2 "Reset your password" emails bounced (the receiving server refused it)');
    expect(titles).toContain('Resend: 1 "Your receipt" email failed to send');
    expect(titles.join()).not.toContain('Welcome');
    expect(titles).toContain('Resend rejected 2 requests (429 on POST /emails)');
  });

  it('explains when the key cannot read email status', async () => {
    const f = (async () => new Response('{"message":"restricted"}', { status: 401 })) as typeof fetch;
    await expect(fetchResendErrors({ key: 're_x', fetchImpl: f, now: NOW })).rejects.toThrow(/Full access/);
  });
});

describe('OpenAI and Anthropic', () => {
  it('finds quoted model names only', () => {
    expect(findModelIds(`m = "gpt-5-mini"; n = 'claude-sonnet-5-5'; // o1 is old; x = "o3-mini"`).sort()).toEqual(['claude-sonnet-5-5', 'gpt-5-mini', 'o3-mini']);
    expect(retirementFor('claude-sonnet-4-5')?.date).toBe('2026-11-30');
    expect(new Set(MODEL_RETIREMENTS.flatMap((r) => r.ids)).size).toBe(MODEL_RETIREMENTS.flatMap((r) => r.ids).length);
  });

  it('flags retired, soon-retiring and unknown models in the code, with replacements', async () => {
    const { f, calls } = fakeFetch(aiApi);
    const errs = await fetchAiModelProblems({ openaiKey: 'sk-good', anthropicKey: 'sk-ant-good', github: { token: 'ghp_x', repo: 'dave/shop' }, fetchImpl: f, now: NOW });
    const byRef = Object.fromEntries(errs.map((e) => [e.ref, e]));
    expect(byRef['ai:retired:claude-sonnet-4-5-20250929'].body).toMatch(/Switch to claude-sonnet-5-5.*|Used in src\/ai\/chat\.ts/);
    expect(byRef['ai:retiring:gpt-5-mini:2026-12-11'].title).toBe('AI model retires in 4 days: gpt-5-mini');
    expect(byRef['ai:retiring:gpt-5-mini:2026-12-11'].body).toMatch(/gpt-6\.1-terra/);
    expect(byRef['ai:unknown:gpt-6.1-terrra']).toBeTruthy();
    // claude-opus-4-5 retires Jan 22 (more than 60 days? no: 46 days) and claude-sonnet-5-5 is fine.
    expect(byRef['ai:retiring:claude-opus-4-5:2027-01-22']).toBeTruthy();
    expect(Object.keys(byRef).join()).not.toContain('claude-sonnet-5-5');
    // node_modules is never read.
    expect(calls.join()).not.toContain('node_modules');
  });

  it('reports a key that is out of credits', async () => {
    const { f } = fakeFetch(aiApi);
    const [e] = await fetchAiModelProblems({ openaiKey: 'sk-broke', fetchImpl: f, now: NOW });
    expect(e.title).toBe('OpenAI: out of credits or over the usage limit');
    expect(e.errorText).toMatch(/insufficient_quota/);
  });
});

describe('Firebase', () => {
  it('checks the service account file', () => {
    expect(parseServiceAccount('nope')).toMatch(/whole service account JSON/);
    expect(parseServiceAccount('{"type":"authorized_user"}')).toMatch(/not a service account/);
    expect(parseServiceAccount(SA)).toMatchObject({ project_id: 'shop-prod' });
  });

  it('signs in with the service account and reads errors from Cloud Logging', async () => {
    const { f } = fakeFetch(firebaseApi);
    const sa = parseServiceAccount(SA) as Exclude<ReturnType<typeof parseServiceAccount>, string>;
    const errs = await fetchFirebaseErrors({ serviceAccount: sa, fetchImpl: f, now: NOW });
    expect(errs.map((e) => e.title)).toEqual([
      'Firebase Cloud Function "createCheckout" error: Error: Billing account not configured. External network is not accessible and quotas are severely limited.',
      'Firebase Cloud Functions (2nd gen) / App Hosting "api" error: FAILED_PRECONDITION: The query requires an index. You can create it here: https://console.firebase.google.com/...',
    ]);
  });
});

describe('Cloudflare', () => {
  it('reads Worker errors, failed Pages builds, and domain/SSL problems', async () => {
    const { f } = fakeFetch(cloudflareApi);
    const errs = await fetchCloudflareErrors({
      token: 'cf_tok',
      settings: { account: '0123456789abcdef0123456789abcdef', zone: 'shop.example', pages: 'shop-site' },
      fetchImpl: f,
      now: NOW,
    });
    expect(errs.map((e) => e.ref)).toEqual([
      'cloudflare:worker:ev1',
      'cloudflare:pages:d1',
      'cloudflare:zone-status:shop.example:pending',
      'cloudflare:ssl-flexible:shop.example',
      'cloudflare:cert:cp1:pending_validation',
    ]);
    expect(errs[2].body).toMatch(/ada\.ns\.cloudflare\.com/);
  });

  it('says which permission is missing', async () => {
    const f = (async () => new Response(JSON.stringify({ success: false, errors: [{ message: 'Authentication error' }] }), { status: 403 })) as typeof fetch;
    await expect(fetchCloudflareErrors({ token: 't', settings: { zone: 'shop.example' }, fetchImpl: f, now: NOW })).rejects.toThrow(/missing a permission/);
  });
});

// --- Through the app -------------------------------------------------------------

describe('end to end through the app', () => {
  let u: string;
  const users: Record<string, string> = {};
  const { f } = fakeFetch({ ...clerkApi, ...resendApi, ...aiApi, ...firebaseApi, ...cloudflareApi });
  const app = createApp({ db, fetchImpl: f, verifyToken: async (t) => (users[t] ? { id: users[t]!, email: `${t}@example.com` } : null) });
  const as = (x: string) => ({ Authorization: `Bearer ${x}` });

  beforeEach(async () => {
    await resetDb();
    u = await createUser('dave@example.com', 'pro');
    users.dave = u;
  });

  it('token checks, settings and imports for each new source', async () => {
    const p = (await request(app).post('/api/projects').set(as('dave')).send({ name: 'Shop', github_repo: 'dave/shop' }).expect(200)).body.project;
    const bad = async (prov: string, token: string) => (await request(app).put(`/api/integrations/${prov}`).set(as('dave')).send({ token })).body.error;
    expect(await bad('clerk', 'pk_test_abcdefgh')).toMatch(/publishable key/);
    expect(await bad('resend', 'sk_abcdefgh')).toMatch(/re_/);
    expect(await bad('anthropic', 'sk-proj-abcdefgh')).toMatch(/sk-ant-/);
    expect(await bad('firebase', '{"type":"x","a":"bcdefgh"}')).toMatch(/not a service account/);

    // Nothing set up yet: the import explains what's missing.
    expect((await request(app).post(`/api/projects/${p.id}/import/clerk`).set(as('dave'))).body.error).toMatch(/Watch Clerk/);

    const fb = (await request(app).put('/api/integrations/firebase').set(as('dave')).send({ token: SA }).expect(200)).body;
    expect(fb.firebase_project).toBe('shop-prod');
    for (const [prov, tok] of [['clerk', 'sk_test_clerk'], ['resend', 're_test_key'], ['openai', 'sk-good-key'], ['anthropic', 'sk-ant-good'], ['cloudflare', 'cf_token_123'], ['github', 'ghp_test_token']]) {
      await request(app).put(`/api/integrations/${prov}`).set(as('dave')).send({ token: tok }).expect(200);
    }
    expect((await request(app).patch(`/api/projects/${p.id}`).set(as('dave')).send({ watch_settings: { cloudflare_account: 'nope' } })).status).toBe(400);
    expect((await request(app).patch(`/api/projects/${p.id}`).set(as('dave')).send({ watch_settings: { surprise: true } })).status).toBe(400);
    await request(app)
      .patch(`/api/projects/${p.id}`)
      .set(as('dave'))
      .send({ watch_settings: { clerk: true, resend: true, ai_models: true, firebase_project: 'shop-prod', cloudflare_account: '0123456789abcdef0123456789abcdef', cloudflare_zone: 'Shop.Example', cloudflare_pages: 'shop-site' } })
      .expect(200);
    // Settings merge; null removes one.
    const after = (await request(app).patch(`/api/projects/${p.id}`).set(as('dave')).send({ watch_settings: { cloudflare_pages: null } }).expect(200)).body.project;
    expect(after.watch_settings).toMatchObject({ clerk: true, cloudflare_zone: 'shop.example' });
    expect(after.watch_settings.cloudflare_pages).toBeUndefined();
    expect(configuredSources(after)).toEqual(['clerk', 'resend', 'ai_models', 'firebase', 'cloudflare']);

    const run = async (src: string) => (await request(app).post(`/api/projects/${p.id}/import/${src}?wait=1`).set(as('dave')).expect(200)).body;
    const clerk = await run('clerk');
    expect(clerk.library.map((x: { fixId: string }) => x.fixId)).toContain('clerk-origin-invalid');
    const resend = await run('resend');
    expect(resend.library.map((x: { fixId: string }) => x.fixId)).toContain('resend-rate-limit');
    const ai = await run('ai_models');
    expect(ai.library.map((x: { fixId: string }) => x.fixId)).toContain('ai-model-retired');
    const fire = await run('firebase');
    expect(fire.library.map((x: { fixId: string }) => x.fixId)).toEqual(expect.arrayContaining(['firebase-functions-billing', 'firestore-index-required']));
    const cf = await run('cloudflare');
    expect(cf.library.map((x: { fixId: string }) => x.fixId)).toEqual(expect.arrayContaining(['cloudflare-too-many-redirects', 'cloudflare-nameservers-pending']));

    const sources = (await db.query(`select distinct source from lessons where user_id = $1 order by 1`, [u])).rows.map((r) => r.source);
    expect(sources).toEqual(['ai_models', 'clerk', 'cloudflare', 'firebase', 'resend']);
    // Keys never end up in saved lessons.
    expect(JSON.stringify((await db.query('select * from lessons')).rows)).not.toMatch(/sk_test_clerk|re_test_key|BEGIN PRIVATE KEY/);
  });
});
