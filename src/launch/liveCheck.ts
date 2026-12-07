// Launch checks: run against the deployed app and the real services, with
// real keys, to confirm the things that could only be tested with simulated
// responses here. `npm run live:check` (see docs/DEPLOY.md).
//
// Three kinds of check:
//   app      calls the live StackMinder address (APP_URL) like a visitor or an AI tool would
//   service  runs the same reader the app uses against a real account, with a key from
//            the environment, so a changed field name or endpoint shows up here first
//   manual   steps only a person can do (sign in with a tool, buy a plan); printed as a list
//
// Nothing here writes to a service. Keys are read from the environment only and
// never printed; error titles are redacted before they are shown.

import fs from 'node:fs';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import pg from 'pg';
import { redact } from '../security/redact.js';
import type { ProdError } from '../importers/production.js';
import { fetchSupabaseErrors } from '../importers/supabase.js';
import { fetchVercelErrors } from '../importers/vercel.js';
import { fetchStripeErrors } from '../importers/stripeWatch.js';
import { fetchActionsFailures } from '../importers/githubActions.js';
import { fetchClerkErrors } from '../importers/clerk.js';
import { fetchResendErrors } from '../importers/resend.js';
import { fetchAiModelProblems } from '../importers/aiModels.js';
import { fetchFirebaseErrors, parseServiceAccount } from '../importers/firebase.js';
import { fetchCloudflareErrors } from '../importers/cloudflare.js';
import { fetchNetlifyErrors, fetchRenderErrors, fetchRailwayErrors } from '../importers/hosting.js';
import { fetchPosthogErrors } from '../importers/posthog.js';
import { fetchSentryIssues } from '../importers/sentry.js';
import { voyageEmbedder, EMBEDDING_DIMENSIONS } from '../search/semantic.js';

export type Status = 'pass' | 'warn' | 'fail' | 'skip';
export interface Outcome {
  status: Status;
  detail: string;
}
export interface Check {
  id: string;
  kind: 'app' | 'service' | 'manual';
  name: string;
  /** Environment variables this check needs (skipped when any is missing). */
  needs?: string[];
  run?: (ctx: Ctx) => Promise<Outcome>;
  /** For manual checks: what to do. */
  steps?: string;
}
export interface Ctx {
  appUrl: string;
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
}

export const EXPECTED_SCHEMA_VERSION = 8;
export const EXPECTED_TOOLS = ['check_playbook', 'find_similar_error', 'get_project_context', 'list_projects', 'list_rules', 'mark_fix_outcome', 'report_playbook_use', 'save_lesson', 'save_rule'];

const pass = (detail: string): Outcome => ({ status: 'pass', detail });
const warn = (detail: string): Outcome => ({ status: 'warn', detail });
const fail = (detail: string): Outcome => ({ status: 'fail', detail });

async function get(ctx: Ctx, path: string, init: RequestInit = {}) {
  return ctx.fetch(`${ctx.appUrl}${path}`, { redirect: 'manual', ...init });
}

/** What a reader returned: errors are fine, an exception is not. 0 errors means field names were not seen. */
function readerOutcome(name: string, errors: { title: string }[]): Outcome {
  if (!errors.length) return warn(`${name} answered and the key works, but nothing failed recently, so the error fields could not be checked. Run again after a real failure.`);
  return pass(`${errors.length} problem${errors.length === 1 ? '' : 's'} read. First: "${redact(errors[0]!.title).slice(0, 120)}"`);
}
const svc =
  (name: string, read: (ctx: Ctx) => Promise<{ title: string }[]>) =>
  async (ctx: Ctx): Promise<Outcome> =>
    readerOutcome(name, await read(ctx));

// --- App checks -------------------------------------------------------------

const appChecks: Check[] = [
  {
    id: 'app-health',
    kind: 'app',
    name: 'App is up',
    run: async (ctx) => {
      const r = await get(ctx, '/health');
      const j: any = await r.json().catch(() => null);
      return r.ok && j?.ok ? pass('GET /health answered ok') : fail(`GET /health returned ${r.status}`);
    },
  },
  {
    id: 'app-https',
    kind: 'app',
    name: 'Address uses https',
    run: async (ctx) => (ctx.appUrl.startsWith('https://') ? pass(ctx.appUrl) : fail(`APP_URL should start with https:// (is ${ctx.appUrl})`)),
  },
  {
    id: 'app-headers',
    kind: 'app',
    name: 'Security headers',
    run: async (ctx) => {
      const r = await get(ctx, '/');
      const want = ['content-security-policy', 'x-content-type-options', 'referrer-policy'];
      if (ctx.appUrl.startsWith('https://')) want.push('strict-transport-security');
      const missing = want.filter((h) => !r.headers.get(h));
      return missing.length ? fail(`Missing: ${missing.join(', ')}`) : pass(`${want.length} headers present`);
    },
  },
  {
    id: 'app-config',
    kind: 'app',
    name: 'Sign-in is configured (Supabase address and public key)',
    run: async (ctx) => {
      const r = await get(ctx, '/api/config');
      const j: any = await r.json().catch(() => ({}));
      if (!r.ok) return fail(`/api/config returned ${r.status}`);
      if (!j.supabaseUrl || !j.supabaseAnonKey) return fail('SUPABASE_URL or SUPABASE_ANON_KEY is not set in the deployment secrets');
      if (j.demoMode && !j.demoReadOnly) return warn('DEMO_MODE=true (editable demo) is on in production; use DEMO_MODE=public or remove it');
      return pass('Supabase settings present');
    },
  },
  {
    id: 'app-oauth',
    kind: 'app',
    name: 'One-tap sign-in metadata points at this address',
    run: async (ctx) => {
      const r = await get(ctx, '/.well-known/oauth-authorization-server');
      const j: any = await r.json().catch(() => null);
      if (!r.ok || !j) return fail(`/.well-known/oauth-authorization-server returned ${r.status}`);
      const bad = ['issuer', 'authorization_endpoint', 'token_endpoint', 'registration_endpoint'].filter((k) => !String(j[k] ?? '').startsWith(ctx.appUrl));
      return bad.length ? fail(`${bad.join(', ')} do not start with ${ctx.appUrl}. Set APP_URL in the deployment secrets to the public address.`) : pass('issuer and endpoints match APP_URL');
    },
  },
  {
    id: 'app-mcp-locked',
    kind: 'app',
    name: 'MCP endpoint refuses calls without a key',
    run: async (ctx) => {
      const r = await get(ctx, '/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      const www = r.headers.get('www-authenticate') ?? '';
      if (r.status !== 401) return fail(`Expected 401, got ${r.status}`);
      if (!www.includes(`${ctx.appUrl}/.well-known/oauth-protected-resource`)) return fail(`WWW-Authenticate does not point at ${ctx.appUrl} (tools cannot find the sign-in page): ${www}`);
      return pass('401 with a sign-in pointer');
    },
  },
  {
    id: 'app-mcp-tools',
    kind: 'app',
    name: 'MCP tools work with a real key',
    needs: ['LIVE_API_KEY'],
    run: async (ctx) => {
      const client = new Client({ name: 'stackminder-live-check', version: '1.0.0' });
      const transport = new StreamableHTTPClientTransport(new URL(`${ctx.appUrl}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${ctx.env.LIVE_API_KEY}` } },
        fetch: ctx.fetch,
      } as never);
      try {
        await client.connect(transport);
        const { tools } = await client.listTools();
        const names = tools.map((t) => t.name);
        const missing = EXPECTED_TOOLS.filter((t) => !names.includes(t));
        if (missing.length) return fail(`Missing tools: ${missing.join(', ')}`);
        const r: any = await client.callTool({ name: 'list_projects', arguments: {} });
        if (r?.isError) return fail(`list_projects failed: ${JSON.stringify(r.content).slice(0, 200)}`);
        return pass(`${names.length} tools listed; list_projects answered`);
      } finally {
        await client.close().catch(() => {});
      }
    },
  },
  {
    id: 'app-public-pages',
    kind: 'app',
    name: 'Public pages load (health check, playbooks, privacy, terms, sitemap)',
    run: async (ctx) => {
      const paths = ['/check', '/p', '/privacy', '/terms', '/sitemap.xml', '/robots.txt', '/badge.svg'];
      const bad: string[] = [];
      for (const p of paths) {
        const r = await get(ctx, p);
        if (r.status !== 200) bad.push(`${p} ${r.status}`);
      }
      return bad.length ? fail(bad.join(', ')) : pass(`${paths.length} pages answered 200`);
    },
  },
  {
    id: 'app-demo',
    kind: 'app',
    name: 'Look-only demo (optional)',
    run: async (ctx) => {
      const j: any = await (await get(ctx, '/api/config')).json().catch(() => ({}));
      if (!j.demoMode) return { status: 'skip', detail: 'DEMO_MODE is not set, so there is no public demo. Set DEMO_MODE=public to show one at /demo.' };
      if (!j.demoReadOnly) return fail('The demo is editable. Use DEMO_MODE=public in production.');
      const r = await get(ctx, '/api/lessons', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer demo' }, body: '{}' });
      return r.status === 403 ? pass('demo is look-only') : fail(`A change in the demo returned ${r.status}, expected 403`);
    },
  },
  {
    id: 'app-webhooks-locked',
    kind: 'app',
    name: 'Webhooks refuse unsigned or unknown calls',
    run: async (ctx) => {
      const stripe = await get(ctx, '/webhooks/stripe', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
      const hook = await get(ctx, '/webhooks/project/hk_notarealtoken0000000000/tally', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
      const inbox = await get(ctx, '/webhooks/inbound-email/not-the-secret', { method: 'POST', body: '{}' });
      const cron = await get(ctx, '/internal/cron?task=alerts', { method: 'POST' });
      const problems = [
        stripe.status === 200 ? 'Stripe webhook accepted an unsigned call' : '',
        hook.status !== 404 ? `unknown project webhook returned ${hook.status}` : '',
        inbox.status === 200 ? 'alert inbox accepted a wrong secret' : '',
        cron.status !== 401 ? `cron without a secret returned ${cron.status}` : '',
      ].filter(Boolean);
      return problems.length ? fail(problems.join('; ')) : pass('Stripe, project hooks, alert inbox and cron all refuse');
    },
  },
  {
    id: 'app-database',
    kind: 'app',
    name: 'Database: schema version, vector search, row-level security',
    needs: ['DATABASE_URL'],
    run: async (ctx) => {
      const client = new pg.Client({ connectionString: ctx.env.DATABASE_URL, ssl: /sslmode=disable|localhost|127\.0\.0\.1/.test(ctx.env.DATABASE_URL!) ? undefined : { rejectUnauthorized: false } });
      await client.connect();
      try {
        const v = (await client.query(`select version from public.schema_version where id = 1`)).rows[0]?.version;
        const vec = (await client.query(`select 1 from pg_extension where extname = 'vector'`)).rowCount;
        const noRls = (await client.query(
          `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity
              and c.relname in ('lessons','rules','projects','alerts','api_keys','integration_secrets','public_playbooks','product_events')`,
        )).rows.map((r) => r.relname);
        const problems = [
          v !== EXPECTED_SCHEMA_VERSION ? `schema version ${v ?? 'missing'} (expected ${EXPECTED_SCHEMA_VERSION}; restart the app to apply it)` : '',
          !vec ? 'pgvector is off (Database > Extensions > vector), so smart search is off' : '',
          noRls.length ? `row-level security is OFF on ${noRls.join(', ')}` : '',
        ].filter(Boolean);
        if (noRls.length || v !== EXPECTED_SCHEMA_VERSION) return fail(problems.join('; '));
        return problems.length ? warn(problems.join('; ')) : pass(`schema ${v}, pgvector on, RLS on`);
      } finally {
        await client.end();
      }
    },
  },
];

// --- Service checks (same readers the app uses) ------------------------------

const e = (ctx: Ctx, k: string) => ctx.env[k]!.trim();
const serviceChecks: Check[] = [
  { id: 'svc-supabase', kind: 'service', name: 'Supabase logs', needs: ['LIVE_SUPABASE_TOKEN', 'LIVE_SUPABASE_REF'],
    run: svc('Supabase', (c) => fetchSupabaseErrors({ token: e(c, 'LIVE_SUPABASE_TOKEN'), projectRef: e(c, 'LIVE_SUPABASE_REF'), fetchImpl: c.fetch })) },
  { id: 'svc-vercel', kind: 'service', name: 'Vercel builds', needs: ['LIVE_VERCEL_TOKEN', 'LIVE_VERCEL_PROJECT'],
    run: svc('Vercel', (c) => fetchVercelErrors({ token: e(c, 'LIVE_VERCEL_TOKEN'), project: e(c, 'LIVE_VERCEL_PROJECT'), team: c.env.LIVE_VERCEL_TEAM || null, fetchImpl: c.fetch })) },
  { id: 'svc-stripe', kind: 'service', name: 'Stripe events (use a test-mode restricted key)', needs: ['LIVE_STRIPE_KEY'],
    run: svc('Stripe', (c) => fetchStripeErrors({ key: e(c, 'LIVE_STRIPE_KEY'), fetchImpl: c.fetch })) },
  { id: 'svc-github-actions', kind: 'service', name: 'GitHub Actions failures', needs: ['LIVE_GITHUB_TOKEN', 'LIVE_GITHUB_REPO'],
    run: svc('GitHub Actions', (c) => fetchActionsFailures({ token: e(c, 'LIVE_GITHUB_TOKEN'), repo: e(c, 'LIVE_GITHUB_REPO'), fetchImpl: c.fetch })) },
  { id: 'svc-sentry', kind: 'service', name: 'Sentry issues', needs: ['LIVE_SENTRY_TOKEN', 'LIVE_SENTRY_ORG', 'LIVE_SENTRY_PROJECT'],
    run: svc('Sentry', async (c) => (await fetchSentryIssues({ token: e(c, 'LIVE_SENTRY_TOKEN'), org: e(c, 'LIVE_SENTRY_ORG'), project: e(c, 'LIVE_SENTRY_PROJECT'), fetchImpl: c.fetch })).map((i: any) => ({ title: String(i.title ?? i.culprit ?? 'issue') }))) },
  { id: 'svc-clerk', kind: 'service', name: 'Clerk sign-in logs', needs: ['LIVE_CLERK_KEY'],
    run: svc('Clerk', (c) => fetchClerkErrors({ key: e(c, 'LIVE_CLERK_KEY'), fetchImpl: c.fetch })) },
  { id: 'svc-resend', kind: 'service', name: 'Resend emails and API log', needs: ['LIVE_RESEND_KEY'],
    run: svc('Resend', (c) => fetchResendErrors({ key: e(c, 'LIVE_RESEND_KEY'), fetchImpl: c.fetch })) },
  { id: 'svc-ai-models', kind: 'service', name: 'OpenAI / Anthropic key and model check', needs: ['LIVE_OPENAI_KEY|LIVE_ANTHROPIC_KEY'],
    run: async (c) => {
      const out: ProdError[] = await fetchAiModelProblems({ openaiKey: c.env.LIVE_OPENAI_KEY || null, anthropicKey: c.env.LIVE_ANTHROPIC_KEY || null, github: c.env.LIVE_GITHUB_TOKEN && c.env.LIVE_GITHUB_REPO ? { token: e(c, 'LIVE_GITHUB_TOKEN'), repo: e(c, 'LIVE_GITHUB_REPO') } : null, fetchImpl: c.fetch });
      // Here an empty list is the good outcome: keys work, no retired models.
      return out.length ? warn(`${out.length} warning(s). Check each is real (a false "can't use" is a bug): ${out.map((x) => redact(x.title)).join(' | ').slice(0, 300)}`) : pass('keys work and no retired models found');
    } },
  { id: 'svc-firebase', kind: 'service', name: 'Firebase logs', needs: ['LIVE_FIREBASE_SA_FILE'],
    run: async (c) => {
      const sa = parseServiceAccount(fs.readFileSync(e(c, 'LIVE_FIREBASE_SA_FILE'), 'utf8'));
      if (typeof sa === 'string') return fail(sa);
      return readerOutcome('Firebase', await fetchFirebaseErrors({ serviceAccount: sa, projectId: c.env.LIVE_FIREBASE_PROJECT || null, fetchImpl: c.fetch }));
    } },
  { id: 'svc-cloudflare', kind: 'service', name: 'Cloudflare Workers, Pages and domain', needs: ['LIVE_CLOUDFLARE_TOKEN', 'LIVE_CLOUDFLARE_ACCOUNT|LIVE_CLOUDFLARE_ZONE'],
    run: svc('Cloudflare', (c) => fetchCloudflareErrors({ token: e(c, 'LIVE_CLOUDFLARE_TOKEN'), settings: { account: c.env.LIVE_CLOUDFLARE_ACCOUNT || null, zone: c.env.LIVE_CLOUDFLARE_ZONE || null, pages: c.env.LIVE_CLOUDFLARE_PAGES || null, worker: c.env.LIVE_CLOUDFLARE_WORKER || null }, fetchImpl: c.fetch })) },
  { id: 'svc-netlify', kind: 'service', name: 'Netlify deploys', needs: ['LIVE_NETLIFY_TOKEN', 'LIVE_NETLIFY_SITE'],
    run: svc('Netlify', (c) => fetchNetlifyErrors({ token: e(c, 'LIVE_NETLIFY_TOKEN'), site: e(c, 'LIVE_NETLIFY_SITE'), fetchImpl: c.fetch, hours: 24 * 30 })) },
  { id: 'svc-render', kind: 'service', name: 'Render deploys', needs: ['LIVE_RENDER_KEY', 'LIVE_RENDER_SERVICE'],
    run: svc('Render', (c) => fetchRenderErrors({ key: e(c, 'LIVE_RENDER_KEY'), service: e(c, 'LIVE_RENDER_SERVICE'), fetchImpl: c.fetch, hours: 24 * 30 })) },
  { id: 'svc-railway', kind: 'service', name: 'Railway deployments', needs: ['LIVE_RAILWAY_TOKEN', 'LIVE_RAILWAY_PROJECT'],
    run: svc('Railway', (c) => fetchRailwayErrors({ token: e(c, 'LIVE_RAILWAY_TOKEN'), tokenKind: c.env.LIVE_RAILWAY_TOKEN_KIND === 'project' ? 'project' : 'account', projectId: e(c, 'LIVE_RAILWAY_PROJECT'), serviceId: c.env.LIVE_RAILWAY_SERVICE || null, fetchImpl: c.fetch, hours: 24 * 30 })) },
  { id: 'svc-posthog', kind: 'service', name: 'PostHog exceptions', needs: ['LIVE_POSTHOG_KEY', 'LIVE_POSTHOG_PROJECT'],
    run: svc('PostHog', (c) => fetchPosthogErrors({ key: e(c, 'LIVE_POSTHOG_KEY'), projectId: e(c, 'LIVE_POSTHOG_PROJECT'), host: c.env.LIVE_POSTHOG_HOST || 'us', fetchImpl: c.fetch })) },
  { id: 'svc-voyage', kind: 'service', name: 'Voyage AI embeddings (smart search)', needs: ['VOYAGE_API_KEY'],
    run: async (c) => {
      const [v] = await voyageEmbedder(e(c, 'VOYAGE_API_KEY'), undefined, c.fetch).embed(['TypeError: Cannot read properties of undefined'], 'query');
      return v?.length === EMBEDDING_DIMENSIONS ? pass(`${EMBEDDING_DIMENSIONS} numbers per text, as expected`) : fail(`got ${v?.length ?? 0} numbers, expected ${EMBEDDING_DIMENSIONS}`);
    } },
];

// --- Manual checks (STATUS.md "Needs a live check", the parts a script can't do) ---

const manual = (id: string, name: string, steps: string): Check => ({ id, kind: 'manual', name, steps });
const manualChecks: Check[] = [
  manual('man-replit', 'Replit Agent follows StackMinder', 'Connect StackMinder in Replit (Setup page), give Agent a task with a known error, and confirm it calls find_similar_error, check_playbook before building something new, and announces saved fixes.'),
  manual('man-one-tap', 'One-tap sign-in in each AI tool', 'Claude, ChatGPT, Replit, Lovable, Grok Build, Claude Code, Codex: add StackMinder with the address only; confirm the Allow page opens, works, and the tool still works an hour later.'),
  manual('man-lovable', 'Lovable import', 'Connect Lovable, import one project\'s chat history, and check a lesson looks right.'),
  manual('man-ai-extract', 'AI lesson extraction and playbook draft', 'With ANTHROPIC_API_KEY set, run one GitHub import and one "Draft my playbook".'),
  manual('man-stripe-checkout', 'Stripe test-mode purchases', 'npm run stripe:setup, add the webhook, buy each plan with card 4242 4242 4242 4242, a Team plan with 2+ seats, and switch plans in the customer portal.'),
  manual('man-emails', 'Emails from your domain', 'Get the Monday digest and a team invite from your verified Resend domain; click unsubscribe.'),
  manual('man-cron', 'Scheduled jobs', 'Set up Supabase pg_cron (README) and confirm the next morning that alerts, autopilot and the nightly demo reset ran (import history, demo looks fresh).'),
  manual('man-inbox', 'Alert inbox', 'Add the MX record, forward one real failure email to a project address, and confirm the lesson appears.'),
  manual('man-hooks', 'Uptime and bug report webhooks', 'For each you use (Better Stack, UptimeRobot, Crisp, Intercom, Tally): paste the project address from the project page and send the service\'s test event or a real one. Confirm it appears (chat messages only if they sound like a bug).'),
  manual('man-slack-discord', 'Slack and Discord apps', 'Create the Slack app from docs/slack-app-manifest.yml and the Discord app; Add to Slack/Discord, send a test alert, and save a fix with "fixed it" / the message command.'),
  manual('man-delete', 'Delete account', 'With SUPABASE_SERVICE_ROLE_KEY set, delete a test account from Account and confirm the Supabase user is gone.'),
  manual('man-healthcheck', 'Health check grades feel fair', 'Run /check on 3 or 4 real public Lovable/Replit/Bolt repos.'),
  manual('man-previews', 'Link previews', 'Post a Saves card link and a public playbook link on X, LinkedIn and Reddit; check the image and title show.'),
  manual('man-invites', 'Invite reward', 'In Stripe test mode, have a friend claim an invite and connect a tool; check the credit on the inviter\'s next invoice and the trial end on the friend\'s checkout.'),
  manual('man-rate-limit', 'Rate limits per visitor', 'From two networks (phone data and Wi-Fi), run 6 health checks each; the second network should not be blocked by the first. If it is, set TRUST_PROXY=1.'),
];

export const CHECKS: Check[] = [...appChecks, ...serviceChecks, ...manualChecks];

/** A need like "A|B" is met when either is set. */
export function missingNeeds(check: Check, env: Record<string, string | undefined>): string[] {
  return (check.needs ?? []).filter((n) => !n.split('|').some((k) => env[k]?.trim()));
}

export async function runChecks(opts: { appUrl: string; env?: Record<string, string | undefined>; fetchImpl?: typeof fetch; only?: string[] }) {
  const ctx: Ctx = { appUrl: opts.appUrl.replace(/\/$/, ''), env: opts.env ?? process.env, fetch: opts.fetchImpl ?? fetch };
  const results: { check: Check; outcome: Outcome | null }[] = [];
  for (const check of CHECKS) {
    if (opts.only?.length && !opts.only.some((o) => check.id === o || check.id.startsWith(`${o}-`) || check.kind === o)) continue;
    if (check.kind === 'manual') {
      results.push({ check, outcome: null });
      continue;
    }
    const missing = missingNeeds(check, ctx.env);
    if (missing.length) {
      results.push({ check, outcome: { status: 'skip', detail: `set ${missing.join(' and ')} to run this` } });
      continue;
    }
    try {
      results.push({ check, outcome: await check.run!(ctx) });
    } catch (err) {
      results.push({ check, outcome: fail(redact((err as Error).message ?? String(err)).slice(0, 400)) });
    }
  }
  return results;
}

const ICON: Record<Status, string> = { pass: 'PASS', warn: 'WARN', fail: 'FAIL', skip: 'skip' };

export function reportMarkdown(appUrl: string, results: Awaited<ReturnType<typeof runChecks>>, when = new Date()): string {
  const auto = results.filter((r) => r.outcome);
  const count = (s: Status) => auto.filter((r) => r.outcome!.status === s).length;
  const lines = [
    `# StackMinder live check`,
    ``,
    `${appUrl}, ${when.toISOString().slice(0, 16).replace('T', ' ')} UTC. ${count('pass')} passed, ${count('warn')} to look at, ${count('fail')} failed, ${count('skip')} skipped.`,
    ``,
    `| | Check | Result |`,
    `|---|---|---|`,
    ...auto.map((r) => `| ${ICON[r.outcome!.status]} | ${r.check.name} | ${r.outcome!.detail.replace(/\|/g, '/').replace(/\n/g, ' ')} |`),
  ];
  const man = results.filter((r) => !r.outcome);
  if (man.length) {
    lines.push('', '## Do these by hand', '', ...man.map((r) => `- [ ] **${r.check.name}.** ${r.check.steps}`));
  }
  return lines.join('\n') + '\n';
}
