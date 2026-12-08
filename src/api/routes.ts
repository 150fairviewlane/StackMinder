// JSON API behind the dashboard. Every route runs as the signed-in user, so
// row-level security applies to everything here.

import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { z } from 'zod';
import { scheduleEmbedding } from '../search/semantic.js';
import { acceptInvite, createTeam, deleteTeam, getTeam, inviteMember, listTeams, pendingInvites, removeMember, setMemberRole, TeamError, teamMembers } from '../teams/teams.js';
import { sendTeamInvite } from '../teams/email.js';
import type { Client } from '@modelcontextprotocol/client';
import { createApiKey } from '../auth/apiKeys.js';
import { finishWizard, removeSample, runSample, saveWizardProfile, wizardState } from '../setup/wizard.js';
import { recommendStarters } from '../playbook/starters.js';
import { connectExtension, disconnectExtension, extensionStatus } from '../extension/browser.js';
import { connectLovable, startLovableOAuth } from '../integrations/lovable.js';
import { fetchLovableHistory, pushLovableKnowledge, readLovableKnowledge } from '../importers/lovable.js';
import { dedupe, defaultDrafter, githubSnapshot, LOVABLE_KNOWLEDGE, textSnapshot, type Drafter, type DraftRule } from '../playbook/draft.js';
import { findStarter, STARTER_PLAYBOOKS } from '../playbook/starters.js';
import { runSentryImport } from '../importers/sentry.js';
import type Stripe from 'stripe';
import { createCheckout, createPortal, createTeamCheckout, createTeamPortal, foundingOpen, PERSONAL_PRICE_KEYS, PRICE_KEYS, priceId, stripeClient } from '../billing/stripe.js';
import { config } from '../config.js';
import { redact } from '../security/redact.js';
import { withUser, type Db, type Tx } from '../db.js';
import * as mem from '../core/memory.js';
import { advanceFixStep, checkRates } from '../core/checkRate.js';
import { fetchGithubHistory } from '../importers/github.js';
import { runImport } from '../importers/runner.js';
import { adoptLibraryFix, searchLibrary } from '../library/library.js';
import { minBuilders, searchCommunity, setSharing } from '../community/community.js';
import { createShareCard, currentMonth, MINUTES_PER_SAVE, monthStats } from '../growth/savesCard.js';
import { copyPlaybook, MAX_PUBLIC_PLAYBOOKS, PlaybookError, publishPlaybook, updatePlaybook } from '../growth/publicPlaybooks.js';
import { badgeCount, badgeSnippets } from '../growth/badge.js';
import { claimReferral, ensureReferralCode, processReferralRewards, referralSummary } from '../growth/referrals.js';
import { approve, AuthorizePageError, checkAuthorizeRequest, type MetadataFetcher } from '../auth/oauth.js';
import { pickParams } from '../auth/oauthRoutes.js';
import { deleteAccount } from '../account/deleteAccount.js';
import { inboundDomain, inboxAddress, newInboxToken } from '../importers/inbox.js';
import { runProductionImport, type ProductionSource } from '../importers/production.js';
import { parseServiceAccount } from '../importers/firebase.js';
import {
  chatConnectionsFor,
  checkWebhookUrl,
  deleteChatConnection,
  makeChatState,
  saveChatConnection,
  summary as chatSummary,
  updateChatSettings,
} from '../chat/connections.js';
import { postSlackWebhook, slackAuthorizeUrl, slackConfigured } from '../chat/slack.js';
import { discordAuthorizeUrl, discordConfigured, postDiscordWebhook } from '../chat/discord.js';
import { productionFetcher, PULLED_SOURCES, type PulledSource } from '../importers/sources.js';
import { parseRepo } from '../integrations/github.js';
import { connectedProviders, deleteSecret, getSecret, saveSecret, type Provider } from '../integrations/secrets.js';
import { effectivePlan, hasFeature, limitsFor, PlanLimitError } from '../plans.js';
import { openAlerts, refreshAlerts } from '../alerts/engine.js';
import { buildStarterNudge, sendTestDigest, buildDigest } from '../alerts/digest.js';
import { buildContextPack, packLessons } from '../packs/contextPack.js';
import { openLessonsPullRequest, renderManagedBlock, TARGET_FILES } from '../packs/pushMode.js';
import { withService } from '../db.js';
import { EVENTS, isAdmin, productReport, trackEvent } from '../analytics/product.js';
import { isSafePosthogHost } from '../importers/posthog.js';
import { HOOK_SERVICES, hookUrls, newHookToken, UPTIMEROBOT_TEMPLATE } from '../importers/hooks.js';
import { FIX_LADDER, STANDARD_INSTRUCTION, STRONG_INSTRUCTION, toolSetups } from '../setup/instructions.js';

const PROVIDERS = ['github', 'lovable', 'sentry', 'supabase', 'vercel', 'stripe', 'clerk', 'resend', 'openai', 'anthropic', 'firebase', 'cloudflare', 'netlify', 'render', 'railway', 'posthog'] as const;

/** Quick sanity checks so a wrong token is caught when pasted, not at the first import. */
function checkToken(provider: Provider, t: string): string | null {
  if (provider === 'stripe') {
    if (/^(pk|whsec)_/.test(t)) return 'That is not a secret API key. Create a restricted key (rk_...) with read access to Events and Webhook endpoints.';
    if (!/^(rk|sk)_(test|live)_/.test(t)) return 'Stripe keys start with rk_ (restricted, recommended) or sk_.';
  }
  if (provider === 'supabase' && /^eyJ/.test(t)) return 'That is a project API key. Create a personal access token (starts with sbp_) under Account > Access Tokens.';
  if (provider === 'clerk') {
    if (/^pk_/.test(t)) return 'That is the publishable key. Copy the secret key (sk_live_... or sk_test_...) from Clerk > Configure > API keys.';
    if (!/^sk_(live|test)_/.test(t)) return 'Clerk secret keys start with sk_live_ or sk_test_.';
  }
  if (provider === 'resend' && !/^re_/.test(t)) return 'Resend API keys start with re_.';
  if (provider === 'openai' && !/^sk-/.test(t)) return 'OpenAI keys start with sk-.';
  if (provider === 'anthropic' && !/^sk-ant-/.test(t)) return 'Anthropic keys start with sk-ant-.';
  if (provider === 'firebase') {
    const sa = parseServiceAccount(t);
    if (typeof sa === 'string') return sa;
  }
  if (provider === 'render' && !/^rnd_/.test(t)) return 'Render API keys start with rnd_ (Account settings > API keys).';
  if (provider === 'posthog') {
    if (/^phc_/.test(t)) return 'That is the project key used in your app. Create a personal API key (starts with phx_) with the "Query Read" scope under Settings > Personal API keys.';
    if (!/^phx_/.test(t)) return 'PostHog personal API keys start with phx_.';
  }
  if (provider === 'railway' && !/^[0-9a-f-]{32,40}$/i.test(t)) return 'Railway tokens look like a long id with dashes (Account settings > Tokens, or the project\'s Settings > Tokens).';
  return null;
}

export interface ApiDeps {
  db: Db;
  fetchImpl?: typeof fetch;
  /** Opens an MCP client to Lovable for a user (tests pass a fake). */
  lovableClient?: (userId: string) => Promise<Client>;
  stripe?: Stripe | null;
  /** Drafts playbook rules from a project snapshot (tests pass a fake). */
  drafter?: Drafter;
  /** Fetches OAuth client metadata documents (tests pass a fake). */
  metadataFetcher?: MetadataFetcher;
}

type Handler = (req: Request, res: Response, tx: Tx, userId: string) => Promise<unknown>;

/** Wrap a handler: run it as the signed-in user and send its result as JSON. */
export function asUser(db: Db, fn: Handler) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const userId = req.user!.id;
      const out = await withUser(db, userId, (tx) => fn(req, res, tx, userId));
      if (req.method !== 'GET') scheduleEmbedding(db);
      if (!res.headersSent) res.json(out ?? { ok: true });
    } catch (err) {
      next(err);
    }
  };
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export function apiErrorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof z.ZodError) {
    res.status(400).json({ error: err.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ') });
  } else if (err instanceof PlanLimitError) {
    res.status(402).json({ error: err.message, upgrade: true });
  } else if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message });
  } else if ((err as { code?: string })?.code === '23505') {
    res.status(409).json({ error: 'That already exists.' });
  } else if ((err as { code?: string })?.code === '42501') {
    res.status(403).json({ error: 'You do not have permission to do that.' });
  } else if ((err as { code?: string })?.code === '22P02') {
    res.status(400).json({ error: 'Invalid id.' });
  } else {
    console.error('[api] error', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
}

const uuid = z.string().uuid();

export function apiRouter(deps: ApiDeps): Router {
  const { db } = deps;
  const r = express.Router();
  const mcpUrl = `${config.appUrl}/mcp`;

  // --- Account -------------------------------------------------------------
  r.get(
    '/me',
    asUser(db, async (req, _res, tx, userId) => {
      const profile = (await tx.query('select email, display_name, plan, digest_opt_in, timezone from profiles where id = $1', [userId])).rows[0];
      const counts = (
        await tx.query(`select
            (select count(*) from projects where not archived and not is_sample and user_id = $1)::int as projects,
            (select count(*) from lessons where status <> 'archived' and user_id = $1)::int as memories,
            (select count(*) from api_keys where revoked_at is null and kind = 'tool')::int as tools`, [userId])
      ).rows[0];
      const plan = await effectivePlan(tx, userId);
      return {
        user: { id: userId, email: req.user!.email ?? profile?.email },
        profile,
        plan,
        limits: limitsFor(plan),
        usage: counts,
        teams: (await listTeams(tx)).map((t) => ({ id: t.id, name: t.name, role: t.role })),
        integrations: await connectedProviders(db, userId),
        is_admin: isAdmin(req.user!.email ?? profile?.email),
      };
    }),
  );

  r.patch(
    '/me',
    asUser(db, async (req, _res, tx, userId) => {
      const b = z
        .object({ display_name: z.string().max(80).optional(), digest_opt_in: z.boolean().optional(), timezone: z.string().max(60).optional() })
        .parse(req.body);
      const sets = Object.keys(b).map((k, i) => `${k} = $${i + 2}`);
      if (sets.length) await tx.query(`update profiles set ${sets.join(', ')} where id = $1`, [userId, ...Object.values(b)]);
      return { ok: true };
    }),
  );

  // Delete the account and everything in it. The person types DELETE to confirm.
  r.delete('/me', async (req, res, next) => {
    try {
      const b = z.object({ confirm: z.literal('DELETE') }).safeParse(req.body ?? {});
      if (!b.success) throw new HttpError(400, 'Type DELETE to confirm.');
      const s = deps.stripe !== undefined ? deps.stripe : stripeClient();
      const out = await deleteAccount({ db, userId: req.user!.id, stripe: s, fetchImpl: deps.fetchImpl });
      res.json({ deleted: true, canceled_subscriptions: out.canceledSubscriptions });
    } catch (err) {
      next(err instanceof HttpError ? err : new HttpError(409, (err as Error).message));
    }
  });

  // --- Projects ------------------------------------------------------------
  r.get('/projects', asUser(db, async (_req, _res, tx) => {
    const rows = (
      await tx.query(`select p.id, p.name, p.description, p.github_repo, p.lovable_project_id, p.sentry_org, p.sentry_project, p.created_at,
                             p.supabase_project_ref, p.vercel_project, p.vercel_team, p.stripe_watch, p.actions_watch, p.inbox_token, p.watch_settings,
                             p.team_id, t.name as team_name, p.user_id = auth.uid() as is_owner, p.auto_sync, p.auto_push_file, p.last_auto_sync_at,
                             (select count(*) from lessons l where l.project_id = p.id and l.status <> 'archived')::int as lesson_count
                        from projects p left join teams t on t.id = p.team_id
                       where not p.archived order by p.created_at`)
    ).rows;
    return { projects: rows.map((p) => ({ ...p, inbox_address: p.inbox_token ? inboxAddress(p.inbox_token) : null })), inbox_enabled: Boolean(inboundDomain()) };
  }));

  r.post('/projects', asUser(db, async (req, _res, tx, userId) => {
    const b = z.object({ name: z.string().trim().min(1).max(120), description: z.string().max(500).optional(), github_repo: z.string().max(200).optional() }).parse(req.body);
    const repo = b.github_repo ? parseRepo(b.github_repo) : null;
    if (b.github_repo && !repo) throw new HttpError(400, 'GitHub repository should look like owner/name.');
    return { project: await mem.createProject(tx, userId, { ...b, github_repo: repo }) };
  }));

  r.patch('/projects/:id', asUser(db, async (req, _res, tx) => {
    const id = uuid.parse(req.params.id);
    const b = z
      .object({
        name: z.string().trim().min(1).max(120).optional(),
        description: z.string().max(500).nullable().optional(),
        github_repo: z.string().max(200).nullable().optional(),
        lovable_project_id: z.string().max(200).nullable().optional(),
        sentry_org: z.string().max(200).nullable().optional(),
        sentry_project: z.string().max(200).nullable().optional(),
        supabase_project_ref: z.string().trim().regex(/^[a-z0-9]{10,40}$/, 'Supabase project ref: the letters after /project/ in your Supabase dashboard address').nullable().optional(),
        vercel_project: z.string().trim().max(200).nullable().optional(),
        vercel_team: z.string().trim().max(200).nullable().optional(),
        stripe_watch: z.boolean().optional(),
        actions_watch: z.boolean().optional(),
        watch_settings: z
          .object({
            clerk: z.boolean().optional(),
            resend: z.boolean().optional(),
            ai_models: z.boolean().optional(),
            firebase_project: z.string().trim().regex(/^[a-z0-9-]{4,40}$/, 'Firebase project ID: lowercase letters, numbers and dashes (Project settings > General).').nullable().optional(),
            cloudflare_account: z.string().trim().regex(/^[a-f0-9]{32}$/, 'Cloudflare account ID: 32 letters and numbers (on the right of your Cloudflare overview page).').nullable().optional(),
            cloudflare_zone: z.string().trim().toLowerCase().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/, 'Domain should look like myapp.com').nullable().optional(),
            cloudflare_pages: z.string().trim().max(100).nullable().optional(),
            cloudflare_worker: z.string().trim().max(100).nullable().optional(),
            netlify_site: z.string().trim().toLowerCase().max(200).regex(/^[a-z0-9][a-z0-9.:/_-]*$/, 'Netlify site: its name (myapp.netlify.app) or its API ID (Site configuration > General).').nullable().optional(),
            render_service: z.string().trim().regex(/^srv-[a-z0-9]{10,40}$/, 'Render service ID starts with srv- (it is in the service\'s address in the Render dashboard).').nullable().optional(),
            railway_project: z.string().trim().regex(/^[0-9a-f-]{32,40}$/i, 'Railway project ID: the long id in the project\'s address (railway.com/project/...).').nullable().optional(),
            railway_service: z.string().trim().regex(/^[0-9a-f-]{32,40}$/i, 'Railway service ID: the long id after /service/ in the address.').nullable().optional(),
            railway_token_kind: z.enum(['account', 'project']).nullable().optional(),
            posthog_project: z.string().trim().regex(/^\d{1,12}$/, 'PostHog project ID is a number (Settings > Project > Project ID).').nullable().optional(),
            posthog_host: z.string().trim().max(200).refine(isSafePosthogHost, 'PostHog region: "us", "eu", or your own https address.').nullable().optional(),
          })
          .strict()
          .optional(),
        archived: z.boolean().optional(),
        team_id: uuid.nullable().optional(),
        auto_sync: z.boolean().optional(),
        auto_push_file: z.enum(TARGET_FILES).nullable().optional(),
      })
      .parse(req.body);
    if ((b.auto_sync || b.auto_push_file) && !hasFeature(await effectivePlan(tx, req.user!.id), b.auto_sync ? 'auto_sync' : 'auto_push')) {
      throw new PlanLimitError('Automatic import and weekly pull requests are part of Pro ($29/month) and Team.');
    }
    if (b.github_repo) {
      const repo = parseRepo(b.github_repo);
      if (!repo) throw new HttpError(400, 'GitHub repository should look like owner/name.');
      b.github_repo = repo;
    }
    const keys = Object.keys(b);
    if (!keys.length) return { ok: true };
    const r2 = await tx.query(
      `update projects set ${keys
        .map((k, i) => (k === 'watch_settings' ? `watch_settings = jsonb_strip_nulls(watch_settings || $${i + 2}::jsonb)` : `${k} = $${i + 2}`))
        .join(', ')} where id = $1 returning id`,
      [id, ...keys.map((k) => (k === 'watch_settings' ? JSON.stringify((b as any)[k]) : (b as any)[k]))],
    );
    if (!r2.rowCount) throw new HttpError(404, 'Project not found.');
    return { project: await mem.findProject(tx, id) };
  }));

  r.delete('/projects/:id', asUser(db, async (req, _res, tx) => {
    const id = uuid.parse(req.params.id);
    const r2 = await tx.query('delete from projects where id = $1', [id]);
    if (!r2.rowCount) throw new HttpError(404, 'Project not found.');
    return { ok: true };
  }));

  // --- Lessons -------------------------------------------------------------
  r.get('/lessons', asUser(db, async (req, _res, tx) => {
    const q = z
      .object({
        project: uuid.optional(),
        q: z.string().max(300).optional(),
        status: z.enum(['active', 'outdated', 'archived']).optional(),
        limit: z.coerce.number().int().min(1).max(200).optional(),
        offset: z.coerce.number().int().min(0).optional(),
      })
      .parse(req.query);
    return { lessons: await mem.listLessons(tx, { projectId: q.project, q: q.q, status: q.status, limit: q.limit, offset: q.offset }) };
  }));

  r.post('/lessons', asUser(db, async (req, _res, tx, userId) => {
    const b = z
      .object({
        project_id: uuid.nullable().optional(),
        title: z.string().trim().min(1).max(300),
        problem: z.string().max(4000).optional(),
        error_message: z.string().max(8000).optional(),
        fix: z.string().trim().min(1).max(6000),
        tags: z.array(z.string().max(40)).max(12).optional(),
      })
      .parse(req.body);
    const res = await mem.saveLesson(tx, userId, {
      projectId: b.project_id,
      title: b.title,
      problem: b.problem,
      errorMessage: b.error_message,
      fix: b.fix,
      tags: b.tags,
      tool: 'dashboard',
      source: 'manual',
    });
    return res;
  }));

  r.patch('/lessons/:id', asUser(db, async (req, _res, tx) => {
    const id = uuid.parse(req.params.id);
    const b = z
      .object({
        title: z.string().trim().min(1).max(300).optional(),
        problem: z.string().max(4000).optional(),
        fix: z.string().max(6000).optional(),
        tags: z.array(z.string().max(40)).max(12).optional(),
        status: z.enum(['active', 'outdated', 'archived']).optional(),
        project_id: uuid.nullable().optional(),
      })
      .parse(req.body);
    const l = await mem.updateLesson(tx, id, b);
    if (!l) throw new HttpError(404, 'Lesson not found.');
    return { lesson: l };
  }));

  r.delete('/lessons/:id', asUser(db, async (req, _res, tx) => {
    if (!(await mem.deleteLesson(tx, uuid.parse(req.params.id)))) throw new HttpError(404, 'Lesson not found.');
    return { ok: true };
  }));

  r.get('/search', asUser(db, async (req, _res, tx) => {
    const q = z.object({ q: z.string().trim().min(1).max(2000), project: uuid.optional() }).parse(req.query);
    const results = await mem.findSimilar(tx, q.q, { projectId: q.project, limit: 10 });
    return { results, library: await searchLibrary(tx, q.q, results.length ? 2 : 3), community: await searchCommunity(tx, q.q) };
  }));

  // Copy a library fix into the user's own memory ("Save to my memory").
  r.post('/library/:id/adopt', asUser(db, async (req, _res, tx, userId) => {
    const id = z.string().regex(/^(lib:)?[a-z0-9-]{2,80}$/).parse(req.params.id);
    const b = z.object({ project_id: uuid.nullable().optional() }).parse(req.body ?? {});
    const lesson = await adoptLibraryFix(tx, userId, id, { projectId: b.project_id ?? null, tool: 'dashboard' });
    if (!lesson) throw new HttpError(404, 'Library fix not found.');
    return { lesson };
  }));

  r.get('/projects/:id/context-pack', asUser(db, async (req, _res, tx) => {
    const project = await mem.findProject(tx, uuid.parse(req.params.id));
    if (!project) throw new HttpError(404, 'Project not found.');
    return { markdown: await buildContextPack(tx, project) };
  }));

  // Push mode: open a GitHub pull request that writes lessons into replit.md,
  // AGENTS.md or CLAUDE.md. The user approves by merging it on GitHub.
  r.post('/projects/:id/push', async (req, res, next) => {
    try {
      const userId = req.user!.id;
      const { target_file } = z.object({ target_file: z.enum(TARGET_FILES) }).parse(req.body);
      const data = await withUser(db, userId, async (tx) => {
        const project = await mem.findProject(tx, uuid.parse(req.params.id));
        if (!project) throw new HttpError(404, 'Project not found.');
        if (!project.github_repo) throw new HttpError(400, 'Add the GitHub repository to this project first.');
        return { project, rules: await mem.listRules(tx, project.id), lessons: await packLessons(tx, project.id, 30) };
      });
      if (!data.lessons.length && !data.rules.length) throw new HttpError(400, 'This project has no lessons or rules to push yet.');
      const token = await getSecret(db, userId, 'github');
      if (!token) throw new HttpError(400, 'Connect GitHub on the Integrations page first.');
      const block = renderManagedBlock(data.rules, data.lessons, new Date().toISOString().slice(0, 10));
      try {
        const result = await openLessonsPullRequest({
          token,
          repo: data.project.github_repo!,
          targetFile: target_file,
          block,
          projectName: data.project.name,
          lessonCount: data.lessons.length,
          fetchImpl: deps.fetchImpl,
        });
        if (result.unchanged) {
          res.json({ unchanged: true, message: `${target_file} already has these lessons.` });
          return;
        }
        await withService(db, (tx) =>
          tx.query(
            `insert into push_requests (user_id, project_id, repo, target_file, branch, pr_number, pr_url, lesson_count)
             values ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [userId, data.project.id, data.project.github_repo, target_file, result.branch, result.prNumber, result.prUrl, data.lessons.length],
          ),
        );
        res.json({ pr_url: result.prUrl, pr_number: result.prNumber });
      } catch (err) {
        await withService(db, (tx) =>
          tx.query(
            `insert into push_requests (user_id, project_id, repo, target_file, branch, status, error) values ($1, $2, $3, $4, '', 'failed', $5)`,
            [userId, data.project.id, data.project.github_repo, target_file, (err as Error).message.slice(0, 500)],
          ),
        );
        throw new HttpError(502, `GitHub did not accept the pull request: ${(err as Error).message}`);
      }
    } catch (err) {
      next(err);
    }
  });

  // --- Rules ---------------------------------------------------------------
  r.get('/rules', asUser(db, async (req, _res, tx) => {
    const project = uuid.optional().parse(req.query.project || undefined);
    return { rules: await mem.listRules(tx, project) };
  }));
  const category = z.enum(mem.RULE_CATEGORIES);
  r.post('/rules', asUser(db, async (req, _res, tx, userId) => {
    const b = z.object({ rule: z.string().trim().min(1).max(1000), reason: z.string().max(1000).optional(), project_id: uuid.nullable().optional(), category: category.optional() }).parse(req.body);
    return { rule: await mem.saveRule(tx, userId, { rule: b.rule, reason: b.reason, projectId: b.project_id, category: b.category, tool: 'dashboard' }) };
  }));
  r.patch('/rules/:id', asUser(db, async (req, _res, tx) => {
    const b = z
      .object({
        rule: z.string().trim().min(1).max(1000).optional(),
        reason: z.string().max(1000).nullable().optional(),
        category: category.optional(),
        project_id: uuid.nullable().optional(),
      })
      .parse(req.body);
    const updated = await mem.updateRule(tx, uuid.parse(req.params.id), { rule: b.rule, reason: b.reason, category: b.category, projectId: b.project_id });
    if (!updated) throw new HttpError(404, 'Rule not found.');
    return { rule: updated };
  }));
  r.delete('/rules/:id', asUser(db, async (req, _res, tx) => {
    if (!(await mem.deleteRule(tx, uuid.parse(req.params.id)))) throw new HttpError(404, 'Rule not found.');
    return { ok: true };
  }));

  // --- Export (everyone, every plan: your memory is yours) ------------------
  r.get('/export', async (req, res, next) => {
    try {
      const format = z.enum(['json', 'markdown']).default('json').parse(req.query.format);
      const data = await withUser(db, req.user!.id, async (tx) => ({
        exported_at: new Date().toISOString(),
        projects: (await tx.query(`select p.id, p.name, p.description, p.github_repo, p.created_at, t.name as team
                                     from projects p left join teams t on t.id = p.team_id order by p.created_at`)).rows,
        lessons: (await tx.query(`select l.id, p.name as project, l.title, l.problem, l.error_signature as error, l.fix, l.tags, l.tool,
                                         l.source, l.status, l.times_seen, l.fix_worked_count, l.fix_failed_count, l.occurred_at, l.last_seen_at
                                    from lessons l left join projects p on p.id = l.project_id order by p.name nulls first, l.occurred_at`)).rows,
        rules: (await tx.query(`select r.rule, r.reason, r.category, p.name as project, r.created_at from rules r left join projects p on p.id = r.project_id where r.status = 'active' order by p.name nulls first`)).rows,
      }));
      const stamp = data.exported_at.slice(0, 10);
      if (format === 'json') {
        res.set('Content-Disposition', `attachment; filename="stackminder-export-${stamp}.json"`).json(data);
        return;
      }
      const md: string[] = [`# StackMinder export (${stamp})`, ''];
      const groups = new Map<string, typeof data.lessons>();
      for (const l of data.lessons) {
        const k = l.project ?? 'No project';
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k)!.push(l);
      }
      const rulesFor = (name: string | null) => data.rules.filter((r) => r.project === name);
      const general = rulesFor(null);
      if (general.length) md.push('## Rules for all projects', ...general.map((r) => `- ${r.rule}${r.reason ? ` (why: ${r.reason})` : ''}`), '');
      for (const [name, lessons] of groups) {
        md.push(`## ${name}`, '');
        const rr = name === 'No project' ? [] : rulesFor(name);
        if (rr.length) md.push('### Rules', ...rr.map((r) => `- ${r.rule}${r.reason ? ` (why: ${r.reason})` : ''}`), '');
        for (const l of lessons) {
          md.push(`### ${l.title}`);
          if (l.problem) md.push(`**Problem:** ${l.problem}`, '');
          if (l.error) md.push('```', l.error, '```');
          md.push(`**Fix:** ${l.fix || '(none recorded)'}`, '');
          md.push(`_Seen ${l.times_seen}x · fix held ${l.fix_worked_count}x, failed ${l.fix_failed_count}x · ${l.source}${l.tags?.length ? ` · ${l.tags.join(', ')}` : ''}_`, '');
        }
      }
      res.set('Content-Type', 'text/markdown; charset=utf-8').set('Content-Disposition', `attachment; filename="stackminder-export-${stamp}.md"`).send(md.join('\n'));
    } catch (err) {
      next(err);
    }
  });

  // --- First-run checklist -------------------------------------------------
  r.get('/onboarding', asUser(db, async (_req, _res, tx, userId) => {
    const f = (
      await tx.query(`select
        exists (select 1 from projects where not archived and not is_sample) as project,
        exists (select 1 from api_keys where revoked_at is null and kind = 'tool') as key,
        exists (select 1 from api_keys where last_used_at is not null and kind = 'tool') as connected,
        exists (select 1 from check_events where mcp_tool in ('get_project_context', 'find_similar_error')) as instruction,
        exists (select 1 from lessons where source <> 'sample') as lesson,
        exists (select 1 from import_runs) as imported,
        exists (select 1 from rules where status = 'active') as playbook,
        exists (select 1 from projects where hook_token is not null or inbox_token is not null) as hooks`)
    ).rows[0];
    // Stored keys are server-side only (no access for signed-in users), so ask as the service.
    const watchingKey = (await db.query(`select exists (select 1 from integration_secrets where user_id = $1 and provider not in ('github', 'lovable')) as on`, [userId])).rows[0].on;
    f.watching = f.hooks || watchingKey;
    // The first steps get people to the "aha": an agent reaching their memory.
    // Each has a short why, shown on the next step only.
    const steps = [
      { key: 'project', title: 'Name your first project', why: 'Lessons and playbook rules are kept per project, and shared across all of them.', done: f.project, href: '#/?new-project=1' },
      { key: 'connected', title: 'Connect the AI tool you build with', why: 'Most tools need one tap, no key. StackMinder works inside the tool, so you never have to open this page while coding.', done: f.connected, started: f.key, href: '#/setup' },
      { key: 'instruction', title: 'Paste the standing instruction, then start a task', why: 'This tells the agent when to check your memory. Without it, agents forget to.', done: f.instruction, href: '#/setup' },
      { key: 'lesson', title: 'Save your first lesson', why: 'An agent saves one after its next fix, or add one yourself now: the last bug that cost you an afternoon.', done: f.lesson, href: '#/memories?new=1' },
      { key: 'playbook', title: 'Set up your playbook', why: 'One tap: pick a starter, or build it from your best project. Every tool then builds things your way.', done: f.playbook, href: '#/playbook', optional: true },
      { key: 'watch', title: 'Watch your live app', why: 'Connect your host, error tracker or uptime monitor, and StackMinder spots errors you have fixed before.', done: f.watching, href: '#/integrations', optional: true },
      { key: 'import', title: 'Import past fixes from GitHub, Lovable or Sentry', why: 'Starts your memory with fixes you already made.', done: f.imported, href: '#/integrations', optional: true },
    ];
    return { steps, done: steps.filter((s) => !s.optional).every((s) => s.done) };
  }));

  // --- Access keys for AI tools -------------------------------------------
  r.get('/keys', asUser(db, async (_req, _res, tx) => ({
    keys: (await tx.query(`select id, label, key_prefix, created_at, last_used_at, oauth_client_id is not null as one_tap from api_keys where revoked_at is null and kind = 'tool' order by created_at`)).rows,
  })));
  r.post('/keys', asUser(db, async (req, _res, tx, userId) => {
    const b = z.object({ label: z.string().trim().min(1).max(60) }).parse(req.body);
    const k = await createApiKey(tx, userId, b.label);
    return { id: k.id, key: k.key, mcp_url: mcpUrl, mcp_url_with_key: `${mcpUrl}/${k.key}` };
  }));
  r.delete('/keys/:id', asUser(db, async (req, _res, tx) => {
    const r2 = await tx.query(`update api_keys set revoked_at = now() where id = $1 and revoked_at is null`, [uuid.parse(req.params.id)]);
    if (!r2.rowCount) throw new HttpError(404, 'Key not found.');
    return { ok: true };
  }));

  // --- Setup wizard --------------------------------------------------------
  r.get('/wizard', asUser(db, async (_req, _res, tx, userId) => wizardState(tx, userId)));
  r.post('/wizard/profile', asUser(db, async (req, _res, tx, userId) => saveWizardProfile(tx, userId, req.body)));
  r.post('/wizard/sample', asUser(db, async (_req, _res, tx, userId) => {
    const out = await runSample(tx, userId);
    trackEvent(db, userId, 'wizard_sample_run').catch(() => {});
    return out;
  }));
  r.delete('/wizard/sample', asUser(db, async (_req, _res, tx) => removeSample(tx)));
  r.post('/wizard/finish', asUser(db, async (req, _res, tx, userId) => {
    const b = z.object({ keep_sample: z.boolean().default(false), skipped: z.boolean().default(false) }).parse(req.body ?? {});
    if (!b.keep_sample) await removeSample(tx);
    trackEvent(db, userId, b.skipped ? 'wizard_skipped' : 'wizard_finished').catch(() => {});
    return finishWizard(tx, userId);
  }));

  // --- Chrome extension ----------------------------------------------------
  r.get('/extension', asUser(db, async (_req, _res, tx) => ({ ...(await extensionStatus(tx)), store_url: process.env.EXTENSION_STORE_URL?.trim() || null }))); 
  r.post('/extension/connect', asUser(db, async (_req, _res, tx, userId) => {
    const out = await connectExtension(tx, userId);
    trackEvent(db, userId, 'extension_connected').catch(() => {});
    return { key: out.key, app_url: config.appUrl };
  }));
  r.delete('/extension', asUser(db, async (_req, _res, tx) => ({ revoked: await disconnectExtension(tx) })));

  // --- One-tap sign-in (approval page) -------------------------------------
  const oauthCall = (fn: (req: Request, userId: string) => Promise<unknown>) => async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.set('Cache-Control', 'no-store').json(await fn(req, req.user!.id));
    } catch (err) {
      if (err instanceof AuthorizePageError) return next(new HttpError(400, err.message));
      const redirect = (err as { redirect?: string }).redirect;
      if (redirect) return void res.json({ redirect_to: redirect });
      next(err);
    }
  };
  r.get('/oauth/request', oauthCall(async (req) => {
    const c = await checkAuthorizeRequest(db, pickParams(req.query as Record<string, unknown>), deps.metadataFetcher);
    let returnsTo: string;
    try {
      const u = new URL(c.redirectUri);
      returnsTo = u.protocol === 'http:' || u.protocol === 'https:' ? u.host : u.protocol.replace(':', '');
    } catch {
      returnsTo = c.redirectUri;
    }
    return { client_name: c.client.client_name, returns_to: returnsTo, email: req.user!.email };
  }));
  r.post('/oauth/approve', oauthCall(async (req, userId) => ({
    redirect_to: await approve(db, userId, pickParams(req.body ?? {}), deps.metadataFetcher),
  })));

  // --- Setup page and check rate -------------------------------------------
  r.get('/setup', asUser(db, async () => ({
    mcp_url: mcpUrl,
    tools: toolSetups(mcpUrl),
    instructions: { standard: STANDARD_INSTRUCTION, strong: STRONG_INSTRUCTION },
    fix_ladder: FIX_LADDER,
  })));

  r.get('/check-rate', asUser(db, async (_req, _res, tx) => ({ tools: await checkRates(tx), fix_ladder: FIX_LADDER })));

  r.post('/check-rate/:tool/next-step', asUser(db, async (req, _res, tx, userId) => {
    const tool = z.string().min(1).max(40).parse(req.params.tool);
    const step = await advanceFixStep(tx, userId, tool, FIX_LADDER.length);
    return { fix_step: step, step: FIX_LADDER[step] };
  }));

  // --- Integrations (GitHub / Lovable / Sentry tokens) ---------------------
  r.get('/integrations', asUser(db, async (_req, _res, _tx, userId) => ({ connected: await connectedProviders(db, userId) })));

  r.put('/integrations/:provider', async (req, res, next) => {
    try {
      const provider = z.enum(PROVIDERS).parse(req.params.provider) as Provider;
      const b = z.object({ token: z.string().trim().min(8).max(provider === 'firebase' ? 8000 : 500) }).parse(req.body);
      const problem = checkToken(provider, b.token);
      if (problem) throw new HttpError(400, problem);
      await saveSecret(db, req.user!.id, provider, b.token);
      // Firebase: tell the page which project the key belongs to, to fill in project settings.
      const sa = provider === 'firebase' ? parseServiceAccount(b.token) : null;
      res.json({ ok: true, ...(sa && typeof sa !== 'string' ? { firebase_project: sa.project_id } : {}) });
    } catch (err) {
      next(err);
    }
  });

  r.delete('/integrations/:provider', async (req, res, next) => {
    try {
      const provider = z.enum(PROVIDERS).parse(req.params.provider) as Provider;
      await deleteSecret(db, req.user!.id, provider);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // --- "Repeat bugs stopped" counter -----------------------------------------
  r.get('/stats', asUser(db, async (_req, _res, tx) => {
    const s = (
      await tx.query(`select
        (select count(*) from check_events where mcp_tool = 'find_similar_error' and result_count > 0)::int as answered,
        (select count(*) from check_events where mcp_tool = 'find_similar_error' and result_count > 0 and created_at >= now() - interval '30 days')::int as answered_30,
        (select count(*) from alerts where kind = 'production_match' and lesson_id is not null)::int as live,
        (select count(*) from alerts where kind = 'production_match' and lesson_id is not null and created_at >= now() - interval '30 days')::int as live_30,
        (select count(*) from fix_outcomes where worked)::int as held,
        (select count(*) from lessons where source = 'library')::int as from_library,
        (select coalesce(sum(applied_count), 0) from rules)::int as rules_followed`)
    ).rows[0];
    return { ...s, repeat_bugs_stopped: s.answered + s.live, repeat_bugs_stopped_30: s.answered_30 + s.live_30 };
  }));

  // --- Product analytics ----------------------------------------------------
  // A few dashboard events (allow-listed names and values only, no text).
  r.post('/events', async (req, res, next) => {
    try {
      const b = z.object({ name: z.string().max(40), props: z.record(z.string(), z.unknown()).optional() }).parse(req.body);
      if (!EVENTS[b.name]) throw new HttpError(400, 'Unknown event.');
      await trackEvent(db, req.user!.id, b.name, b.props ?? {});
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  // Totals for whoever runs StackMinder (ADMIN_EMAILS). Never lists people.
  r.get('/admin/analytics', async (req, res, next) => {
    try {
      const email = req.user!.email ?? (await db.query(`select email from profiles where id = $1`, [req.user!.id])).rows[0]?.email;
      if (req.user!.demo || !isAdmin(email)) throw new HttpError(404, 'Not found.');
      const days = Number(req.query.days ?? 30);
      res.set('Cache-Control', 'no-store').json(await productReport(db, { days: Number.isFinite(days) ? days : 30 }));
    } catch (err) {
      next(err);
    }
  });

  // --- Alerts and digest ---------------------------------------------------
  r.get('/alerts', asUser(db, async (_req, _res, tx) => ({ alerts: await openAlerts(tx) })));

  r.post('/alerts/refresh', asUser(db, async (_req, _res, tx, userId) => ({ added: await refreshAlerts(tx, userId) })));

  r.post('/alerts/:id/dismiss', asUser(db, async (req, _res, tx) => {
    const r2 = await tx.query(`update alerts set status = 'dismissed' where id = $1`, [uuid.parse(req.params.id)]);
    if (!r2.rowCount) throw new HttpError(404, 'Alert not found.');
    return { ok: true };
  }));

  r.get('/digest/preview', asUser(db, async (_req, _res, tx, userId) => {
    await refreshAlerts(tx, userId);
    const week = await buildDigest(tx);
    const d = !week.stats.checks && !week.stats.saved && !week.html.includes('Worth a look') ? await buildStarterNudge(tx) : week;
    return { subject: d.subject, html: d.html, text: d.text };
  }));

  r.post('/digest/test', async (req, res, next) => {
    try {
      if (req.user!.demo) throw new HttpError(403, 'The demo account cannot send email.');
      const out = await sendTestDigest(db, req.user!.id);
      if (out.sent) trackEvent(db, req.user!.id, 'digest_test_sent').catch(() => {});
      res.json(out);
    } catch (err) {
      next(err);
    }
  });

  // --- Lovable (OAuth sign-in to Lovable's MCP server) ---------------------
  const lovable = (userId: string) => (deps.lovableClient ? deps.lovableClient(userId) : connectLovable(db, userId, deps.fetchImpl));

  r.post('/integrations/lovable/oauth/start', async (req, res, next) => {
    try {
      const url = await startLovableOAuth(db, req.user!.id, deps.fetchImpl);
      res.json(url ? { url } : { connected: true });
    } catch (err) {
      next(new HttpError(502, `Could not reach Lovable sign-in: ${(err as Error).message}`));
    }
  });

  // --- Growth: Saves card, referrals, community library ----------------------
  r.get('/saves', asUser(db, async (req, _res, tx) => {
    const month = z.string().regex(/^\d{4}-\d{2}$/).optional().parse(req.query.month) ?? currentMonth();
    return { stats: await monthStats(tx, month), minutes_per_save: MINUTES_PER_SAVE };
  }));

  r.post('/share-cards', async (req, res, next) => {
    try {
      const userId = req.user!.id;
      const b = z.object({ month: z.string().regex(/^\d{4}-\d{2}$/).optional(), name: z.string().trim().max(30).nullable().optional() }).parse(req.body ?? {});
      const month = b.month ?? currentMonth();
      const stats = await withUser(db, userId, (tx) => monthStats(tx, month));
      await ensureReferralCode(db, userId);
      // Only a first name, and only if the person typed one.
      const name = b.name ? redact(b.name).replace(/[^\p{L}\p{N} .'-]/gu, '').split(' ')[0].slice(0, 20) || null : null;
      const code = await createShareCard(db, userId, stats, name);
      const url = `${config.appUrl}/s/${code}`;
      res.json({ code, url, image_wide: `${url}.png`, image_square: `${url}.png?size=square`, stats });
    } catch (err) {
      next(err);
    }
  });

  r.get('/referrals', async (req, res, next) => {
    try {
      await processReferralRewards(db, stripe(), req.user!.id).catch((err) => console.warn('[referrals]', err.message));
      res.json(await referralSummary(db, req.user!.id));
    } catch (err) {
      next(err);
    }
  });

  r.post('/referrals/claim', async (req, res, next) => {
    try {
      const { code } = z.object({ code: z.string().max(40) }).parse(req.body);
      const out = await claimReferral(db, req.user!.id, code);
      res.status(out.ok ? 200 : 400).json(out.ok ? { ok: true, welcome_until: out.welcome_until ?? null } : { error: out.reason });
    } catch (err) {
      next(err);
    }
  });

  r.get('/community', async (req, res, next) => {
    try {
      const p = (await db.query(`select share_fixes from profiles where id = $1`, [req.user!.id])).rows[0];
      const n = (await db.query(`select count(*)::int as n from community_contributions where user_id = $1`, [req.user!.id])).rows[0].n;
      res.json({ sharing: Boolean(p?.share_fixes), shared: n, min_builders: minBuilders() });
    } catch (err) {
      next(err);
    }
  });

  r.post('/community', async (req, res, next) => {
    try {
      const { share } = z.object({ share: z.boolean() }).parse(req.body);
      const shared = await setSharing(db, req.user!.id, share);
      res.json({ sharing: share, shared });
    } catch (err) {
      next(err);
    }
  });

  // --- Public playbooks ------------------------------------------------------
  const pbErr = (err: unknown) => (err instanceof PlaybookError ? new HttpError(err.status, err.message) : err);
  const pbSlug = z.string().regex(/^(starter-)?[a-z0-9][a-z0-9-]{2,70}$/);

  r.get('/public-playbooks', asUser(db, async (_req, _res, tx) => {
    const mine = (await tx.query(
      `select slug, title, summary, author_name, scope_project_id, rule_count, copies, views, published_at, updated_at
         from public_playbooks order by published_at desc`,
    )).rows;
    return { playbooks: mine.map((p) => ({ ...p, url: `${config.appUrl}/p/${p.slug}` })), max: MAX_PUBLIC_PLAYBOOKS };
  }));

  r.post('/public-playbooks', asUser(db, async (req, _res, tx, userId) => {
    const b = z.object({
      title: z.string().max(200),
      summary: z.string().max(1000).nullable().optional(),
      author_name: z.string().max(100).nullable().optional(),
      project_id: uuid.nullable().optional(),
    }).parse(req.body ?? {});
    try {
      const pb = await publishPlaybook(tx, userId, b);
      return { playbook: { ...pb, url: `${config.appUrl}/p/${pb.slug}` } };
    } catch (err) {
      throw pbErr(err);
    }
  }));

  r.patch('/public-playbooks/:slug', asUser(db, async (req, _res, tx) => {
    const slug = pbSlug.parse(req.params.slug);
    const b = z.object({
      title: z.string().max(200).optional(),
      summary: z.string().max(1000).nullable().optional(),
      author_name: z.string().max(100).nullable().optional(),
      refresh: z.boolean().optional(),
    }).parse(req.body ?? {});
    try {
      return { playbook: await updatePlaybook(tx, slug, b) };
    } catch (err) {
      throw pbErr(err);
    }
  }));

  r.delete('/public-playbooks/:slug', asUser(db, async (req, _res, tx) => {
    const slug = pbSlug.parse(req.params.slug);
    const r2 = await tx.query(`delete from public_playbooks where slug = $1`, [slug]);
    if (!r2.rowCount) throw new HttpError(404, 'Playbook not found.');
    return { ok: true };
  }));

  r.post('/public-playbooks/:slug/copy', asUser(db, async (req, _res, tx, userId) => {
    const slug = pbSlug.parse(req.params.slug);
    const { project_id } = scopeBody.parse(req.body ?? {});
    try {
      return await copyPlaybook(db, tx, userId, slug, project_id ?? null);
    } catch (err) {
      throw pbErr(err);
    }
  }));

  // --- "Fixed by StackMinder" badge -------------------------------------------
  r.get('/badge', async (req, res, next) => {
    try {
      const code = await ensureReferralCode(db, req.user!.id);
      const p = (await db.query(`select badge_enabled from profiles where id = $1`, [req.user!.id])).rows[0];
      res.json({ enabled: Boolean(p?.badge_enabled), count: p?.badge_enabled ? await badgeCount(db, code) : null, ...badgeSnippets(code) });
    } catch (err) {
      next(err);
    }
  });

  r.post('/badge', async (req, res, next) => {
    try {
      const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
      await db.query(`update profiles set badge_enabled = $2 where id = $1`, [req.user!.id, enabled]);
      res.json({ enabled });
    } catch (err) {
      next(err);
    }
  });

  // --- Slack and Discord ----------------------------------------------------
  const chatProvider = z.enum(['slack', 'discord']);

  r.get('/chat', async (req, res, next) => {
    try {
      const conns = await chatConnectionsFor(db, req.user!.id);
      res.json({
        connections: conns.map(chatSummary),
        one_tap: { slack: slackConfigured(), discord: discordConfigured() },
      });
    } catch (err) {
      next(err);
    }
  });

  // One tap: returns the Slack/Discord page that asks the person to pick a channel.
  r.post('/chat/:provider/connect', async (req, res, next) => {
    try {
      const provider = chatProvider.parse(req.params.provider);
      const b = z.object({ project_id: uuid.nullable().optional() }).parse(req.body ?? {});
      const ready = provider === 'slack' ? slackConfigured() : discordConfigured();
      if (!ready) throw new HttpError(503, `One-tap ${provider === 'slack' ? 'Slack' : 'Discord'} is not switched on yet. Paste a webhook address instead.`);
      const state = makeChatState(req.user!.id, provider, b.project_id ?? null);
      res.json({ url: provider === 'slack' ? slackAuthorizeUrl(state) : discordAuthorizeUrl(state) });
    } catch (err) {
      next(err);
    }
  });

  // Paste a webhook address (alerts only, works without StackMinder's own Slack/Discord app).
  r.put('/chat/:provider', async (req, res, next) => {
    try {
      const provider = chatProvider.parse(req.params.provider);
      const b = z.object({ webhook_url: z.string().trim().max(500), project_id: uuid.nullable().optional() }).parse(req.body);
      const problem = checkWebhookUrl(provider, b.webhook_url);
      if (problem) throw new HttpError(400, problem);
      await saveChatConnection(db, req.user!.id, { provider, webhookUrl: b.webhook_url, projectId: b.project_id ?? null });
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  r.patch('/chat/:provider', async (req, res, next) => {
    try {
      const provider = chatProvider.parse(req.params.provider);
      const b = z.object({ project_id: uuid.nullable().optional(), send_alerts: z.boolean().optional(), save_fixes: z.boolean().optional() }).parse(req.body);
      const ok = await updateChatSettings(db, req.user!.id, provider, { projectId: b.project_id, sendAlerts: b.send_alerts, saveFixes: b.save_fixes });
      if (!ok) throw new HttpError(404, 'Not connected, or that project is not yours.');
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  r.delete('/chat/:provider', async (req, res, next) => {
    try {
      await deleteChatConnection(db, req.user!.id, chatProvider.parse(req.params.provider));
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  r.post('/chat/:provider/test', async (req, res, next) => {
    try {
      const provider = chatProvider.parse(req.params.provider);
      const c = (await chatConnectionsFor(db, req.user!.id)).find((x) => x.provider === provider);
      if (!c?.webhook_url) throw new HttpError(404, 'Not connected.');
      const text = 'StackMinder is connected. Live errors with a known fix will show up here.';
      try {
        if (provider === 'slack') await postSlackWebhook(c.webhook_url, text, deps.fetchImpl);
        else await postDiscordWebhook(c.webhook_url, { title: 'StackMinder is connected', description: text }, deps.fetchImpl);
      } catch (err) {
        throw new HttpError(502, `${provider === 'slack' ? 'Slack' : 'Discord'} did not accept the message (${(err as Error).message}). The webhook may have been deleted; connect again.`);
      }
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  async function lovableProject(userId: string, id: string) {
    const project = await withUser(db, userId, (tx) => mem.findProject(tx, uuid.parse(id)));
    if (!project) throw new HttpError(404, 'Project not found.');
    if (!project.lovable_project_id) throw new HttpError(400, 'Add the Lovable project id to this project first.');
    if (!(await getSecret(db, userId, 'lovable'))) throw new HttpError(400, 'Connect Lovable on the Integrations page first.');
    return project;
  }

  r.post('/projects/:id/import/lovable', async (req, res, next) => {
    try {
      const userId = req.user!.id;
      const project = await lovableProject(userId, String(req.params.id));
      const run = runImport({
        db,
        userId,
        projectId: project.id,
        source: 'lovable',
        fetchItems: async () => {
          const client = await lovable(userId);
          try {
            return await fetchLovableHistory({ client, projectId: project.lovable_project_id! });
          } finally {
            await client.close().catch(() => {});
          }
        },
      });
      run.catch((err) => console.warn('[import] lovable import failed:', err.message));
      if (req.query.wait === '1') res.json(await run);
      else res.status(202).json({ started: true });
    } catch (err) {
      next(err);
    }
  });

  r.post('/projects/:id/push-lovable', async (req, res, next) => {
    try {
      const userId = req.user!.id;
      const project = await lovableProject(userId, String(req.params.id));
      const { rules, lessons } = await withUser(db, userId, async (tx) => ({
        rules: await mem.listRules(tx, project.id),
        lessons: await packLessons(tx, project.id, 20),
      }));
      const block = renderManagedBlock(rules, lessons, new Date().toISOString().slice(0, 10));
      const client = await lovable(userId);
      try {
        res.json(await pushLovableKnowledge(client, project.lovable_project_id!, block));
      } finally {
        await client.close().catch(() => {});
      }
    } catch (err) {
      next(err instanceof HttpError ? err : new HttpError(502, `Lovable did not accept the update: ${(err as Error).message}`));
    }
  });

  // --- Playbook (rules about how to build, plus guardrails) ----------------
  // Starter playbooks are applied with one tap. "Build from my best project"
  // drafts rules from an existing project; drafts stay hidden from agents
  // until the user keeps them.
  const scopeBody = z.object({ project_id: uuid.nullable().optional() });

  r.get('/playbook', asUser(db, async (req, _res, tx, userId) => {
    const project = uuid.optional().parse(req.query.project || undefined);
    const prof = (await tx.query('select builder_tools, builder_stack from profiles where id = $1', [userId])).rows[0];
    // Starters that fit what this person builds with (from the setup wizard), best first.
    const recommended = prof && (prof.builder_tools?.length || prof.builder_stack?.length) ? recommendStarters(prof.builder_tools, prof.builder_stack, 4) : [];
    const rules = await mem.listRules(tx, project, { includeDrafts: true });
    const applied = (
      await tx.query(`select starter_id, project_id, count(*)::int as n from rules where starter_id is not null group by 1, 2`)
    ).rows as { starter_id: string; project_id: string | null; n: number }[];
    return {
      rules: rules.filter((r) => r.status === 'active'),
      drafts: rules.filter((r) => r.status === 'draft'),
      categories: mem.RULE_CATEGORIES.map((id) => ({ id, label: mem.CATEGORY_LABELS[id] })),
      recommended: recommended,
      starters: STARTER_PLAYBOOKS.map((s) => ({
        id: s.id,
        name: s.name,
        summary: s.summary,
        fits: s.fits,
        rules: s.rules,
        applied_to: applied.filter((a) => a.starter_id === s.id).map((a) => a.project_id),
      })),
    };
  }));

  r.post('/playbook/starters/:id', asUser(db, async (req, _res, tx, userId) => {
    const starter = findStarter(String(req.params.id));
    if (!starter) throw new HttpError(404, 'No starter playbook with that name.');
    const { project_id } = scopeBody.parse(req.body ?? {});
    if (project_id && !(await mem.findProject(tx, project_id))) throw new HttpError(404, 'Project not found.');
    let added = 0;
    for (const sr of starter.rules) {
      const r2 = await mem.saveRule(tx, userId, {
        rule: sr.rule,
        reason: sr.reason,
        category: sr.category,
        projectId: project_id ?? null,
        source: 'starter',
        starterId: starter.id,
        tool: 'dashboard',
      });
      if (r2.created) added++;
    }
    return { added, total: starter.rules.length };
  }));

  r.delete('/playbook/starters/:id', asUser(db, async (req, _res, tx) => {
    const { project_id } = scopeBody.parse(req.query.project_id ? { project_id: req.query.project_id } : {});
    const res2 = await tx.query(
      `delete from rules where starter_id = $1 and project_id is not distinct from $2 and source = 'starter'`,
      [String(req.params.id), project_id ?? null],
    );
    return { removed: res2.rowCount ?? 0 };
  }));

  // Draft a playbook from one existing project (GitHub repository or Lovable project).
  r.post('/playbook/draft', async (req, res, next) => {
    try {
      const userId = req.user!.id;
      const b = z
        .object({
          source: z.enum(['github', 'lovable']),
          repo: z.string().trim().max(300).optional(),
          project_id: uuid.optional(),
          scope: z.enum(['all', 'project']).default('all'),
        })
        .parse(req.body);
      const project = b.project_id ? await withUser(db, userId, (tx) => mem.findProject(tx, b.project_id!)) : null;
      if (b.project_id && !project) throw new HttpError(404, 'Project not found.');
      if (b.scope === 'project' && !project) throw new HttpError(400, 'Pick the project these rules are for.');

      let drafts: DraftRule[];
      if (b.source === 'github') {
        const repo = parseRepo(b.repo || project?.github_repo || '');
        if (!repo) throw new HttpError(400, 'Enter the GitHub repository, like yourname/your-app.');
        const token = await getSecret(db, userId, 'github');
        if (!token) throw new HttpError(400, 'Connect GitHub on the Integrations page first.');
        try {
          const snap = await githubSnapshot({ token, repo, fetchImpl: deps.fetchImpl });
          drafts = await (deps.drafter ?? defaultDrafter())(snap);
        } catch (err) {
          if (err instanceof HttpError) throw err;
          throw new HttpError(502, `Could not read ${repo} on GitHub: ${(err as Error).message}`);
        }
      } else {
        if (!project) throw new HttpError(400, 'Pick the Lovable project to read.');
        await lovableProject(userId, project.id);
        const client = await lovable(userId);
        let knowledge = '';
        try {
          knowledge = await readLovableKnowledge(client, project.lovable_project_id!);
        } finally {
          await client.close().catch(() => {});
        }
        const lovableStack = findStarter('lovable-supabase')!.rules
          .filter((r) => r.category === 'stack')
          .map((r) => ({ rule: r.rule, category: r.category, evidence: 'Lovable\'s standard stack' }));
        const fromKnowledge = knowledge ? await (deps.drafter ?? defaultDrafter())(textSnapshot(LOVABLE_KNOWLEDGE, knowledge)) : [];
        drafts = dedupe([...lovableStack, ...fromKnowledge]);
      }

      const saved = await withUser(db, userId, async (tx) => {
        const out: mem.Rule[] = [];
        for (const d of drafts.slice(0, 30)) {
          const r2 = await mem.saveRule(tx, userId, {
            rule: d.rule,
            reason: `Found in ${d.evidence}`,
            category: d.category,
            projectId: b.scope === 'project' ? project!.id : null,
            source: 'import',
            status: 'draft',
            tool: b.source,
          });
          if (r2.created) out.push(r2);
        }
        return out;
      });
      res.json({ drafts: saved, found: drafts.length });
    } catch (err) {
      next(err);
    }
  });

  r.post('/playbook/review', asUser(db, async (req, _res, tx) => {
    const b = z.object({ keep: z.array(uuid).max(200).default([]), discard: z.array(uuid).max(200).default([]) }).parse(req.body);
    return await mem.reviewDrafts(tx, b.keep, b.discard);
  }));

  // --- Sentry --------------------------------------------------------------
  r.post('/projects/:id/import/sentry', async (req, res, next) => {
    try {
      const userId = req.user!.id;
      const project = await withUser(db, userId, (tx) => mem.findProject(tx, uuid.parse(req.params.id)));
      if (!project) throw new HttpError(404, 'Project not found.');
      if (!project.sentry_org || !project.sentry_project) throw new HttpError(400, 'Add the Sentry organization and project to this project first.');
      const token = await getSecret(db, userId, 'sentry');
      if (!token) throw new HttpError(400, 'Connect Sentry on the Integrations page first.');
      const run = runSentryImport({ db, userId, project, token, fetchImpl: deps.fetchImpl });
      run.catch((err) => console.warn('[import] sentry import failed:', err.message));
      if (req.query.wait === '1') res.json(await run);
      else res.status(202).json({ started: true });
    } catch (err) {
      next(err);
    }
  });

  // --- Live error sources (Supabase, Vercel, Stripe, GitHub Actions) --------
  r.post('/projects/:id/import/:source', async (req, res, next) => {
    if (!(PULLED_SOURCES as string[]).includes(String(req.params.source))) return next();
    try {
      const userId = req.user!.id;
      const source = req.params.source as PulledSource;
      const project = await withUser(db, userId, (tx) => mem.findProject(tx, uuid.parse(req.params.id)));
      if (!project) throw new HttpError(404, 'Project not found.');
      const fetchErrors = await productionFetcher(db, userId, project, source, deps.fetchImpl);
      if (typeof fetchErrors === 'string') throw new HttpError(400, fetchErrors);
      const run = runProductionImport({ db, userId, project, source, fetchErrors, chatFetch: deps.fetchImpl });
      run.catch((err) => console.warn(`[import] ${source} import failed:`, err.message));
      if (req.query.wait === '1') res.json(await run);
      else res.status(202).json({ started: true });
    } catch (err) {
      next(err);
    }
  });

  // The project's alert inbox address (created on first use).
  r.post('/projects/:id/inbox', asUser(db, async (req, _res, tx) => {
    if (!inboundDomain()) throw new HttpError(503, 'The alert inbox is not switched on yet (INBOUND_EMAIL_DOMAIN is not set).');
    const id = uuid.parse(req.params.id);
    const rotate = req.query.rotate === '1';
    const cur = (await tx.query(`select inbox_token from projects where id = $1`, [id])).rows[0];
    if (!cur) throw new HttpError(404, 'Project not found.');
    let token = cur.inbox_token as string | null;
    if (!token || rotate) {
      token = newInboxToken();
      await tx.query(`update projects set inbox_token = $2 where id = $1`, [id, token]);
    }
    return { address: inboxAddress(token) };
  }));

  // The project's webhook addresses for uptime monitors and bug reports
  // (created on first use; ?rotate=1 makes new ones and retires the old).
  r.post('/projects/:id/hooks', asUser(db, async (req, _res, tx) => {
    const id = uuid.parse(req.params.id);
    const cur = (await tx.query(`select hook_token from projects where id = $1`, [id])).rows[0];
    if (!cur) throw new HttpError(404, 'Project not found.');
    let token = cur.hook_token as string | null;
    if (!token || req.query.rotate === '1') {
      token = newHookToken();
      await tx.query(`update projects set hook_token = $2 where id = $1`, [id, token]);
    }
    return { urls: hookUrls(token), services: HOOK_SERVICES, uptimerobot_template: UPTIMEROBOT_TEMPLATE };
  }));

  // --- Billing -------------------------------------------------------------
  const stripe = () => (deps.stripe !== undefined ? deps.stripe : stripeClient());

  r.get('/billing', asUser(db, async (_req, _res, tx, userId) => {
    const sub = (await tx.query(`select plan, status, current_period_end from subscriptions where user_id = $1`, [userId])).rows[0] ?? null;
    return {
      enabled: Boolean(stripe() && PRICE_KEYS.some((k) => priceId(k))),
      prices: PRICE_KEYS.filter((k) => priceId(k)),
      founding_open: await foundingOpen(db),
      subscription: sub,
    };
  }));

  r.post('/billing/checkout', async (req, res, next) => {
    try {
      const s = stripe();
      if (!s) throw new HttpError(503, 'Payments are not switched on yet.');
      const { price } = z.object({ price: z.enum(PERSONAL_PRICE_KEYS) }).parse(req.body);
      if (price.startsWith('founding') && !(await foundingOpen(db))) throw new HttpError(409, 'Founding spots are all taken.');
      if (!priceId(price)) throw new HttpError(503, 'That plan is not available yet.');
      res.json({ url: await createCheckout({ stripe: s, db, userId: req.user!.id, email: req.user!.email, price }) });
    } catch (err) {
      next(err);
    }
  });

  r.post('/billing/portal', async (req, res, next) => {
    try {
      const s = stripe();
      if (!s) throw new HttpError(503, 'Payments are not switched on yet.');
      res.json({ url: await createPortal({ stripe: s, db, userId: req.user!.id }) });
    } catch (err) {
      next(err instanceof HttpError ? err : new HttpError(400, (err as Error).message));
    }
  });

  // --- Imports -------------------------------------------------------------
  r.get('/imports', asUser(db, async (_req, _res, tx) => ({
    runs: (
      await tx.query(
        `select r.id, r.source, r.status, r.items_seen, r.lessons_created, r.error, r.started_at, r.finished_at, p.name as project_name
           from import_runs r left join projects p on p.id = r.project_id order by r.started_at desc limit 20`,
      )
    ).rows,
  })));

  r.post('/projects/:id/import/github', async (req, res, next) => {
    try {
      const userId = req.user!.id;
      const project = await withUser(db, userId, (tx) => mem.findProject(tx, uuid.parse(req.params.id)));
      if (!project) throw new HttpError(404, 'Project not found.');
      if (!project.github_repo) throw new HttpError(400, 'Add the GitHub repository to this project first.');
      const token = await getSecret(db, userId, 'github');
      if (!token) throw new HttpError(400, 'Connect GitHub on the Integrations page first.');
      const run = runImport({
        db,
        userId,
        projectId: project.id,
        source: 'github',
        fetchItems: () => fetchGithubHistory({ repo: project.github_repo!, token, fetchImpl: deps.fetchImpl }),
      });
      // Imports can take a minute; answer now and let the dashboard poll /imports.
      run.catch((err) => console.warn('[import] github import failed:', err.message));
      if (req.query.wait === '1') res.json(await run);
      else res.status(202).json({ started: true });
    } catch (err) {
      next(err);
    }
  });

  // --- Teams ------------------------------------------------------------------
  const teamId = (req: Request) => uuid.parse(req.params.teamId);
  const teamCall = (fn: Handler) =>
    asUser(db, async (req, res, tx, userId) => {
      try {
        return await fn(req, res, tx, userId);
      } catch (err) {
        if (err instanceof TeamError) throw new HttpError(err.status, err.message);
        throw err;
      }
    });

  r.get('/teams', teamCall(async (_req, _res, tx) => {
    const teams = await listTeams(tx);
    return {
      teams: await Promise.all(
        teams.map(async (t) => ({
          ...t,
          members: await teamMembers(tx, t.id),
          invites: t.role === 'member' ? [] : await pendingInvites(tx, t.id),
          projects: (await tx.query(`select id, name from projects where team_id = $1 and not archived order by name`, [t.id])).rows,
        })),
      ),
      team_price_available: Boolean(stripe() && priceId('team_monthly')),
    };
  }));

  r.post('/teams', teamCall(async (req, _res, tx, userId) => {
    const b = z.object({ name: z.string().trim().min(1).max(80) }).parse(req.body);
    return { team: await createTeam(tx, userId, b.name) };
  }));

  r.patch('/teams/:teamId', teamCall(async (req, _res, tx) => {
    const b = z.object({ name: z.string().trim().min(1).max(80) }).parse(req.body);
    const r2 = await tx.query(`update teams set name = $2 where id = $1`, [teamId(req), b.name]);
    if (!r2.rowCount) throw new HttpError(403, 'Only team owners and admins can rename the team.');
    return { ok: true };
  }));

  r.delete('/teams/:teamId', teamCall(async (req, _res, tx) => {
    await deleteTeam(tx, teamId(req));
    return { ok: true };
  }));

  r.post('/teams/:teamId/invites', teamCall(async (req, _res, tx, userId) => {
    const b = z.object({ email: z.string().trim().email().max(200), role: z.enum(['admin', 'member']).default('member') }).parse(req.body);
    const { invite, url, team } = await inviteMember(tx, userId, teamId(req), b.email, b.role);
    const emailed = await sendTeamInvite(b.email, team.name, req.user!.email, url).catch((err) => {
      console.warn('[teams] invite email failed:', (err as Error).message);
      return false;
    });
    // The link is shown once so it can also be sent by hand.
    return { invite, url, emailed };
  }));

  r.delete('/teams/:teamId/invites/:inviteId', teamCall(async (req, _res, tx) => {
    const r2 = await tx.query(`delete from team_invites where id = $1 and team_id = $2`, [uuid.parse(req.params.inviteId), teamId(req)]);
    if (!r2.rowCount) throw new HttpError(404, 'Invite not found.');
    return { ok: true };
  }));

  r.post('/teams/join', teamCall(async (req, _res, tx) => {
    const b = z.object({ token: z.string().min(20).max(100) }).parse(req.body);
    return { team: await acceptInvite(tx, b.token) };
  }));

  r.patch('/teams/:teamId/members/:userId', teamCall(async (req, _res, tx) => {
    const b = z.object({ role: z.enum(['admin', 'member']) }).parse(req.body);
    await setMemberRole(tx, teamId(req), uuid.parse(req.params.userId), b.role);
    return { ok: true };
  }));

  r.delete('/teams/:teamId/members/:userId', teamCall(async (req, _res, tx, userId) => {
    await removeMember(tx, userId, teamId(req), uuid.parse(req.params.userId));
    return { ok: true };
  }));

  r.post('/teams/:teamId/billing/checkout', async (req, res, next) => {
    try {
      const s = stripe();
      if (!s || !priceId('team_monthly')) throw new HttpError(503, 'The Team plan is not switched on yet.');
      const { seats } = z.object({ seats: z.number().int().min(2).max(200) }).parse(req.body);
      const id = uuid.parse(req.params.teamId);
      const team = await withUser(db, req.user!.id, (tx) => getTeam(tx, id)).catch(() => null);
      if (!team || team.role !== 'owner') throw new HttpError(403, 'Only the team owner can manage billing.');
      if (team.plan === 'team') throw new HttpError(409, 'This team already has the Team plan. Use "Manage billing" to change seats.');
      res.json({ url: await createTeamCheckout({ stripe: s, db, userId: req.user!.id, email: req.user!.email, teamId: id, seats }) });
    } catch (err) {
      next(err);
    }
  });

  r.post('/teams/:teamId/billing/portal', async (req, res, next) => {
    try {
      const s = stripe();
      if (!s) throw new HttpError(503, 'Payments are not switched on yet.');
      const id = uuid.parse(req.params.teamId);
      const team = await withUser(db, req.user!.id, (tx) => getTeam(tx, id)).catch(() => null);
      if (!team || team.role !== 'owner') throw new HttpError(403, 'Only the team owner can manage billing.');
      res.json({ url: await createTeamPortal({ stripe: s, db, teamId: id }) });
    } catch (err) {
      next(err);
    }
  });

  return r;
}
