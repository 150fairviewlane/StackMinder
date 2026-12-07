// Hosting sources for people who are not on Vercel: Netlify, Render and
// Railway. Each reads recent failed deploys (and, where the API allows it,
// the error lines of the latest failure) and turns them into live errors
// that are matched to fixes the person already knows.
//
// Built from each provider's public API docs (Dec 2026):
//   Netlify  GET https://api.netlify.com/api/v1/sites/{site_id}/deploys?per_page=30
//            (site_id may be the site's API ID or its domain, e.g. myapp.netlify.app)
//            Personal access token: Bearer. Failed deploys have state "error" and
//            an error_message.
//   Render   GET https://api.render.com/v1/services/{serviceId}/deploys?limit=20
//            API key: Bearer (rnd_...). Items are { deploy: {...}, cursor }.
//            Failed statuses: build_failed, update_failed, pre_deploy_failed.
//   Railway  POST https://backboard.railway.com/graphql/v2 (GraphQL)
//            Account or workspace token: Authorization: Bearer; project token:
//            Project-Access-Token header. Deployment statuses include FAILED and
//            CRASHED; deploymentLogs(deploymentId, limit) returns message and
//            severity.
// NEEDS LIVE CHECK: Render's item wrapper and Railway's exact field names
// (the docs show them only in interactive examples), so the readers accept
// a couple of likely shapes.

import type { ProdError } from './production.js';

const base = (env: string, dflt: string) => (process.env[env] || dflt).replace(/\/$/, '');
export const netlifyApi = () => base('NETLIFY_API_URL', 'https://api.netlify.com');
export const renderApi = () => base('RENDER_API_URL', 'https://api.render.com');
export const railwayApi = () => base('RAILWAY_API_URL', 'https://backboard.railway.com');

type Fetch = typeof fetch;
const within = (iso: string | null | undefined, sinceMs: number) => !iso || new Date(iso).getTime() >= sinceMs;
const firstLine = (s: string) => s.split('\n').map((l) => l.trim()).find(Boolean) ?? s;

async function getJson(f: Fetch, url: string, headers: Record<string, string>, who: string, keyHelp: string): Promise<any> {
  const res = await f(url, { headers: { Accept: 'application/json', ...headers } });
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) throw new Error(`${who} did not accept the token. ${keyHelp}`);
    if (res.status === 404) throw new Error(`${who} could not find that site or service. Check the name in this project's Settings.`);
    throw new Error(`${who} returned ${res.status}`);
  }
  return res.json();
}

// --- Netlify -------------------------------------------------------------------

/** "https://myapp.netlify.app/" → "myapp.netlify.app"; an API id stays as it is. */
export function netlifySiteId(v: string): string {
  return v.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();
}

export async function fetchNetlifyErrors(opts: { token: string; site: string; fetchImpl?: Fetch; now?: Date; hours?: number }): Promise<ProdError[]> {
  const f = opts.fetchImpl ?? fetch;
  const since = (opts.now ?? new Date()).getTime() - (opts.hours ?? 72) * 3600_000;
  const site = netlifySiteId(opts.site);
  const deploys: any[] = await getJson(f, `${netlifyApi()}/api/v1/sites/${encodeURIComponent(site)}/deploys?per_page=30`,
    { Authorization: `Bearer ${opts.token}` }, 'Netlify', 'Create a new personal access token under User settings > Applications.');
  const out: ProdError[] = [];
  for (const d of Array.isArray(deploys) ? deploys : []) {
    if (d?.state !== 'error' || !within(d.created_at, since)) continue;
    const msg = String(d.error_message || 'Deploy failed');
    out.push({
      ref: `netlify:${d.id}`,
      title: `Netlify deploy failed: ${firstLine(msg).slice(0, 140)}`,
      errorText: msg.slice(0, 2000),
      body: `A ${d.context || 'production'} deploy${d.branch ? ` of ${d.branch}` : ''} on Netlify failed.`,
      occurredAt: d.created_at ?? new Date().toISOString(),
      url: d.name && d.id ? `https://app.netlify.com/sites/${d.name}/deploys/${d.id}` : undefined,
    });
  }
  return out;
}

// --- Render --------------------------------------------------------------------

const RENDER_FAILED = new Set(['build_failed', 'update_failed', 'pre_deploy_failed']);

export async function fetchRenderErrors(opts: { key: string; service: string; fetchImpl?: Fetch; now?: Date; hours?: number }): Promise<ProdError[]> {
  const f = opts.fetchImpl ?? fetch;
  const since = (opts.now ?? new Date()).getTime() - (opts.hours ?? 72) * 3600_000;
  const service = opts.service.trim();
  const items: any[] = await getJson(f, `${renderApi()}/v1/services/${encodeURIComponent(service)}/deploys?limit=20`,
    { Authorization: `Bearer ${opts.key}` }, 'Render', 'Create a new API key under Account settings > API keys.');
  const out: ProdError[] = [];
  for (const it of Array.isArray(items) ? items : []) {
    const d = it?.deploy ?? it;
    if (!RENDER_FAILED.has(String(d?.status)) || !within(d.finishedAt ?? d.createdAt, since)) continue;
    const what = d.status === 'build_failed' ? 'build failed' : d.status === 'pre_deploy_failed' ? 'pre-deploy command failed' : 'deploy failed to start';
    const commit = d.commit?.message ? firstLine(String(d.commit.message)).slice(0, 80) : '';
    out.push({
      ref: `render:${d.id}`,
      title: `Render ${what}${commit ? ` (${commit})` : ''}`,
      errorText: `Render ${d.status}: ${what}${commit ? `. Commit: ${commit}` : ''}`,
      body: `A deploy of the Render service ${service} ended with "${d.status}". Open the deploy in Render to read the log lines just before it stopped.`,
      occurredAt: d.finishedAt ?? d.createdAt ?? new Date().toISOString(),
      url: `https://dashboard.render.com/web/${service}/deploys/${d.id}`,
    });
  }
  return out;
}

// --- Railway -------------------------------------------------------------------

const RAILWAY_DEPLOYS = `query StackMinderDeploys($input: DeploymentListInput!) {
  deployments(first: 20, input: $input) { edges { node { id status createdAt staticUrl } } }
}`;
const RAILWAY_LOGS = `query StackMinderLogs($id: String!) {
  deploymentLogs(deploymentId: $id, limit: 200) { message severity timestamp }
}`;

/** Railway tokens: a project token (UUID-looking, used with Project-Access-Token) or an account/workspace token (Bearer). */
function railwayHeaders(token: string, kind: 'project' | 'account'): Record<string, string> {
  return kind === 'project' ? { 'Project-Access-Token': token } : { Authorization: `Bearer ${token}` };
}

async function railwayQuery(f: Fetch, token: string, kind: 'project' | 'account', query: string, variables: object): Promise<any> {
  const res = await f(`${railwayApi()}/graphql/v2`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...railwayHeaders(token, kind) },
    body: JSON.stringify({ query, variables }),
  });
  if (res.status === 401 || res.status === 403) throw new Error('Railway did not accept the token. Create one under Account settings > Tokens (or a project token under the project\'s Settings > Tokens).');
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j?.errors?.length) throw new Error(`Railway: ${j?.errors?.[0]?.message ?? `returned ${res.status}`}`);
  return j.data;
}

export async function fetchRailwayErrors(opts: {
  token: string;
  tokenKind?: 'project' | 'account';
  projectId: string;
  serviceId?: string | null;
  fetchImpl?: Fetch;
  now?: Date;
  hours?: number;
}): Promise<ProdError[]> {
  const f = opts.fetchImpl ?? fetch;
  const kind = opts.tokenKind ?? 'account';
  const since = (opts.now ?? new Date()).getTime() - (opts.hours ?? 72) * 3600_000;
  const input: Record<string, string> = { projectId: opts.projectId };
  if (opts.serviceId) input.serviceId = opts.serviceId;
  const data = await railwayQuery(f, opts.token, kind, RAILWAY_DEPLOYS, { input });
  const nodes: any[] = (data?.deployments?.edges ?? []).map((e: any) => e?.node).filter(Boolean);
  const failed = nodes.filter((n) => (n.status === 'FAILED' || n.status === 'CRASHED') && within(n.createdAt, since));
  const out: ProdError[] = [];
  for (const [i, n] of failed.entries()) {
    let lines: string[] = [];
    if (i === 0) {
      // Error lines of the newest failure only, to keep within Railway's rate limits.
      const logs = await railwayQuery(f, opts.token, kind, RAILWAY_LOGS, { id: n.id }).catch(() => null);
      lines = ((logs?.deploymentLogs ?? []) as any[])
        .filter((l) => /error|fatal|crit/i.test(String(l?.severity ?? '')) || /\b(error|exception|failed|cannot|unhandled)\b/i.test(String(l?.message ?? '')))
        .map((l) => String(l.message).trim())
        .filter(Boolean)
        .slice(-8);
    }
    const what = n.status === 'CRASHED' ? 'crashed after starting' : 'failed to build or deploy';
    const errorText = lines.length ? lines.join('\n').slice(0, 2000) : `Railway deployment ${n.status}`;
    out.push({
      ref: `railway:${n.id}`,
      title: `Railway deployment ${what}${lines.length ? `: ${lines.at(-1)!.slice(0, 120)}` : ''}`,
      errorText,
      body: `A Railway deployment ${what}.${lines.length ? ' The last error lines from its log are included.' : ' Open it in Railway to read the logs.'}`,
      occurredAt: n.createdAt ?? new Date().toISOString(),
      url: `https://railway.com/project/${opts.projectId}`,
    });
  }
  return out;
}
