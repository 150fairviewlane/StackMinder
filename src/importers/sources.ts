// Which live-error sources a project has set up, and how to read each one.
// Used by the Import buttons and by the nightly autopilot.

import type { Db } from '../db.js';
import type { Project } from '../core/memory.js';
import { getSecret } from '../integrations/secrets.js';
import type { ProdError, ProductionSource } from './production.js';
import { fetchSupabaseErrors } from './supabase.js';
import { fetchVercelErrors } from './vercel.js';
import { fetchStripeErrors } from './stripeWatch.js';
import { fetchActionsFailures } from './githubActions.js';
import { fetchClerkErrors } from './clerk.js';
import { fetchResendErrors } from './resend.js';
import { fetchAiModelProblems } from './aiModels.js';
import { fetchFirebaseErrors, parseServiceAccount } from './firebase.js';
import { fetchCloudflareErrors } from './cloudflare.js';
import { fetchNetlifyErrors, fetchRenderErrors, fetchRailwayErrors } from './hosting.js';
import { fetchPosthogErrors } from './posthog.js';
import { HOOK_SERVICES, type HookService } from './hooks.js';

export type PulledSource = Exclude<ProductionSource, 'email' | HookService>;
export { HOOK_SERVICES };
export const PULLED_SOURCES: PulledSource[] = [
  'supabase',
  'vercel',
  'stripe',
  'github_actions',
  'clerk',
  'resend',
  'ai_models',
  'firebase',
  'cloudflare',
  'netlify',
  'render',
  'railway',
  'posthog',
];

/** Per-project settings for the newer sources (projects.watch_settings). */
export interface WatchSettings {
  clerk?: boolean;
  resend?: boolean;
  ai_models?: boolean;
  firebase_project?: string | null;
  cloudflare_account?: string | null;
  cloudflare_zone?: string | null;
  cloudflare_pages?: string | null;
  cloudflare_worker?: string | null;
  netlify_site?: string | null;
  render_service?: string | null;
  railway_project?: string | null;
  railway_service?: string | null;
  railway_token_kind?: 'account' | 'project' | null;
  posthog_project?: string | null;
  posthog_host?: string | null;
}

export function watchOf(project: Project): WatchSettings {
  const w = project.watch_settings;
  return w && typeof w === 'object' ? (w as WatchSettings) : {};
}

/** A function that reads the errors, or a sentence saying what is missing. */
export async function productionFetcher(
  db: Db,
  userId: string,
  project: Project,
  source: PulledSource,
  fetchImpl?: typeof fetch,
): Promise<(() => Promise<ProdError[]>) | string> {
  const w = watchOf(project);
  switch (source) {
    case 'supabase': {
      if (!project.supabase_project_ref) return 'Add the Supabase project ref in this project\'s Settings first.';
      const token = await getSecret(db, userId, 'supabase');
      if (!token) return 'Connect Supabase on the Integrations page first.';
      return () => fetchSupabaseErrors({ token, projectRef: project.supabase_project_ref!, fetchImpl });
    }
    case 'vercel': {
      if (!project.vercel_project) return 'Add the Vercel project name in this project\'s Settings first.';
      const token = await getSecret(db, userId, 'vercel');
      if (!token) return 'Connect Vercel on the Integrations page first.';
      return () => fetchVercelErrors({ token, project: project.vercel_project!, team: project.vercel_team, fetchImpl });
    }
    case 'stripe': {
      if (!project.stripe_watch) return 'Turn on "Watch Stripe for this project" in Settings first.';
      const key = await getSecret(db, userId, 'stripe');
      if (!key) return 'Connect Stripe on the Integrations page first.';
      return () => fetchStripeErrors({ key, fetchImpl });
    }
    case 'github_actions': {
      if (!project.github_repo) return 'Add the GitHub repository in this project\'s Settings first.';
      const token = await getSecret(db, userId, 'github');
      if (!token) return 'Connect GitHub on the Integrations page first.';
      return () => fetchActionsFailures({ repo: project.github_repo!, token, fetchImpl });
    }
    case 'clerk': {
      if (!w.clerk) return 'Turn on "Watch Clerk sign-ins" in this project\'s Settings first.';
      const key = await getSecret(db, userId, 'clerk');
      if (!key) return 'Connect Clerk on the Integrations page first.';
      return () => fetchClerkErrors({ key, fetchImpl });
    }
    case 'resend': {
      if (!w.resend) return 'Turn on "Watch Resend emails" in this project\'s Settings first.';
      const key = await getSecret(db, userId, 'resend');
      if (!key) return 'Connect Resend on the Integrations page first.';
      return () => fetchResendErrors({ key, fetchImpl });
    }
    case 'ai_models': {
      if (!w.ai_models) return 'Turn on "Check AI models and keys" in this project\'s Settings first.';
      const [openaiKey, anthropicKey, ghToken] = await Promise.all([
        getSecret(db, userId, 'openai'),
        getSecret(db, userId, 'anthropic'),
        getSecret(db, userId, 'github'),
      ]);
      const github = project.github_repo && ghToken ? { token: ghToken, repo: project.github_repo } : null;
      if (!openaiKey && !anthropicKey && !github) {
        return 'Connect OpenAI or Anthropic on the Integrations page, or add this project\'s GitHub repository so StackMinder can check the models in your code.';
      }
      return () => fetchAiModelProblems({ openaiKey, anthropicKey, github, fetchImpl });
    }
    case 'firebase': {
      const raw = await getSecret(db, userId, 'firebase');
      if (!raw) return 'Connect Firebase on the Integrations page first.';
      if (!w.firebase_project) return 'Add the Firebase project ID in this project\'s Settings first.';
      const sa = parseServiceAccount(raw);
      if (typeof sa === 'string') return sa;
      return () => fetchFirebaseErrors({ serviceAccount: sa, projectId: w.firebase_project, fetchImpl });
    }
    case 'cloudflare': {
      if (!w.cloudflare_account && !w.cloudflare_zone) return 'Add your Cloudflare account ID or domain in this project\'s Settings first.';
      const token = await getSecret(db, userId, 'cloudflare');
      if (!token) return 'Connect Cloudflare on the Integrations page first.';
      return () =>
        fetchCloudflareErrors({
          token,
          settings: { account: w.cloudflare_account, zone: w.cloudflare_zone, pages: w.cloudflare_pages, worker: w.cloudflare_worker },
          fetchImpl,
        });
    }
    case 'netlify': {
      if (!w.netlify_site) return 'Add the Netlify site name in this project\'s Settings first.';
      const token = await getSecret(db, userId, 'netlify');
      if (!token) return 'Connect Netlify on the Integrations page first.';
      return () => fetchNetlifyErrors({ token, site: w.netlify_site!, fetchImpl });
    }
    case 'render': {
      if (!w.render_service) return 'Add the Render service ID in this project\'s Settings first.';
      const key = await getSecret(db, userId, 'render');
      if (!key) return 'Connect Render on the Integrations page first.';
      return () => fetchRenderErrors({ key, service: w.render_service!, fetchImpl });
    }
    case 'railway': {
      if (!w.railway_project) return 'Add the Railway project ID in this project\'s Settings first.';
      const token = await getSecret(db, userId, 'railway');
      if (!token) return 'Connect Railway on the Integrations page first.';
      return () =>
        fetchRailwayErrors({ token, tokenKind: w.railway_token_kind ?? 'account', projectId: w.railway_project!, serviceId: w.railway_service, fetchImpl });
    }
    case 'posthog': {
      if (!w.posthog_project) return 'Add the PostHog project ID in this project\'s Settings first.';
      const key = await getSecret(db, userId, 'posthog');
      if (!key) return 'Connect PostHog on the Integrations page first.';
      return () => fetchPosthogErrors({ key, projectId: w.posthog_project!, host: w.posthog_host, fetchImpl });
    }
  }
}

/** Sources this project is ready to read from (used by autopilot). */
export function configuredSources(project: Project): PulledSource[] {
  const w = watchOf(project);
  const on: Record<PulledSource, boolean> = {
    supabase: Boolean(project.supabase_project_ref),
    vercel: Boolean(project.vercel_project),
    stripe: Boolean(project.stripe_watch),
    github_actions: Boolean(project.actions_watch && project.github_repo),
    clerk: Boolean(w.clerk),
    resend: Boolean(w.resend),
    ai_models: Boolean(w.ai_models),
    firebase: Boolean(w.firebase_project),
    cloudflare: Boolean(w.cloudflare_account || w.cloudflare_zone),
    netlify: Boolean(w.netlify_site),
    render: Boolean(w.render_service),
    railway: Boolean(w.railway_project),
    posthog: Boolean(w.posthog_project),
  };
  return PULLED_SOURCES.filter((s) => on[s]);
}
