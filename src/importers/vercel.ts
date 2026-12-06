// Vercel source: failed deployments and the error lines from their build
// logs, through the Vercel REST API with an access token.
//
// Built from Vercel's REST API docs:
//   GET /v6/deployments?projectId=...&state=ERROR&since=<ms>&limit=20[&teamId=...|&slug=...]
//   GET /v3/deployments/{id}/events?builds=1&direction=backward&limit=300
//     events: { type: 'stdout' | 'stderr' | 'command' | ..., created, payload: { text } } (older: { text })
// NEEDS LIVE CHECK: build event shape and team parameter.

import { config } from '../config.js';
import { errorLines, type ProdError } from './production.js';

export const vercelApiBase = () => (process.env.VERCEL_API_URL || 'https://api.vercel.com').replace(/\/$/, '');
const MAX_DEPLOYMENTS = 10;

function teamParam(team?: string | null): string {
  if (!team) return '';
  return team.startsWith('team_') ? `&teamId=${encodeURIComponent(team)}` : `&slug=${encodeURIComponent(team)}`;
}

async function call(f: typeof fetch, token: string, path: string): Promise<any> {
  const res = await f(`${vercelApiBase()}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Vercel returned ${res.status}${body ? `: ${body.slice(0, 200)}` : ''}`);
  }
  return res.json();
}

export async function fetchVercelErrors(opts: { token: string; project: string; team?: string | null; fetchImpl?: typeof fetch; now?: Date }): Promise<ProdError[]> {
  const f = opts.fetchImpl ?? fetch;
  const now = opts.now ?? new Date();
  const since = now.getTime() - Math.min(config.importWindowDays, 30) * 86_400_000;
  const tp = teamParam(opts.team);
  const list = await call(f, opts.token, `/v6/deployments?projectId=${encodeURIComponent(opts.project)}&state=ERROR&since=${since}&limit=20${tp}`);
  const out: ProdError[] = [];
  for (const d of ((list?.deployments ?? []) as any[]).slice(0, MAX_DEPLOYMENTS)) {
    const id = d.uid ?? d.id;
    if (!id) continue;
    let lines: string[] = [];
    try {
      const events = (await call(f, opts.token, `/v3/deployments/${encodeURIComponent(id)}/events?builds=1&direction=backward&limit=300${tp}`)) as any[];
      const text = (Array.isArray(events) ? events : [])
        .slice()
        .sort((a, b) => (a.created ?? 0) - (b.created ?? 0))
        .map((e) => e?.payload?.text ?? e?.text ?? '')
        .join('\n');
      lines = errorLines(text);
    } catch (err) {
      lines = [`(build log unavailable: ${(err as Error).message.slice(0, 120)})`];
    }
    const main = lines.find((l) => !/^Error: Command .* exited with/.test(l) && !/^\(build log/.test(l)) ?? lines[0] ?? 'Deployment failed';
    const commit = d.meta?.githubCommitMessage ?? d.meta?.gitlabCommitMessage ?? '';
    const created = d.createdAt ?? d.created ?? now.getTime();
    out.push({
      ref: `vercel:${id}`,
      title: `Vercel build failed: ${main.slice(0, 140)}`,
      errorText: lines.slice(0, 6).join('\n') || main,
      body: `A ${d.target === 'production' ? 'production' : 'preview'} deployment of ${d.name ?? opts.project} failed${commit ? ` after the commit "${String(commit).split('\n')[0].slice(0, 100)}"` : ''}.`,
      occurredAt: new Date(created).toISOString(),
      url: d.inspectorUrl ?? (d.url ? `https://${d.url}` : undefined),
    });
  }
  return out;
}
