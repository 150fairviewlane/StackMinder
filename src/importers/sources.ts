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

export type PulledSource = Exclude<ProductionSource, 'email'>;
export const PULLED_SOURCES: PulledSource[] = ['supabase', 'vercel', 'stripe', 'github_actions'];

/** A function that reads the errors, or a sentence saying what is missing. */
export async function productionFetcher(
  db: Db,
  userId: string,
  project: Project,
  source: PulledSource,
  fetchImpl?: typeof fetch,
): Promise<(() => Promise<ProdError[]>) | string> {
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
  }
}

/** Sources this project is ready to read from (used by autopilot). */
export function configuredSources(project: Project): PulledSource[] {
  return PULLED_SOURCES.filter((s) =>
    s === 'supabase' ? Boolean(project.supabase_project_ref) : s === 'vercel' ? Boolean(project.vercel_project) : s === 'stripe' ? Boolean(project.stripe_watch) : Boolean(project.actions_watch && project.github_repo),
  );
}
