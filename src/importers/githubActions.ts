// GitHub Actions source: failed workflow runs (tests, builds, deploys) in the
// project's repository, using the GitHub token already connected. The token
// needs "Actions: Read" in addition to the existing permissions.
//
// GitHub REST API:
//   GET /repos/{repo}/actions/runs?status=failure&created=>=YYYY-MM-DD&per_page=20
//   GET /repos/{repo}/actions/runs/{run_id}/jobs?filter=latest
//   GET /repos/{repo}/actions/jobs/{job_id}/logs   (302 to a plain-text log)

import { config } from '../config.js';
import { GitHub } from '../integrations/github.js';
import { errorLines, type ProdError } from './production.js';

const MAX_RUNS = 8;
const MAX_LOG_BYTES = 400_000;

export async function fetchActionsFailures(opts: { repo: string; token: string; fetchImpl?: typeof fetch; now?: Date }): Promise<ProdError[]> {
  const f = opts.fetchImpl ?? fetch;
  const gh = new GitHub(opts.token, f);
  const now = opts.now ?? new Date();
  const since = new Date(now.getTime() - Math.min(config.importWindowDays, 30) * 86_400_000).toISOString().slice(0, 10);
  const runs = await gh.get(`/repos/${opts.repo}/actions/runs?status=failure&created=${encodeURIComponent(`>=${since}`)}&per_page=20`);
  const out: ProdError[] = [];
  for (const run of ((runs?.workflow_runs ?? []) as any[]).slice(0, MAX_RUNS)) {
    const jobs = await gh.get(`/repos/${opts.repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=30`);
    for (const job of ((jobs?.jobs ?? []) as any[]).filter((j) => j.conclusion === 'failure').slice(0, 2)) {
      const step = ((job.steps ?? []) as any[]).find((s) => s.conclusion === 'failure');
      let lines: string[] = [];
      try {
        const res = await f(`https://api.github.com/repos/${opts.repo}/actions/jobs/${job.id}/logs`, {
          headers: { Authorization: `Bearer ${opts.token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'StackMinder', 'X-GitHub-Api-Version': '2022-11-28' },
          redirect: 'follow',
        });
        if (res.ok) lines = errorLines((await res.text()).slice(-MAX_LOG_BYTES));
      } catch {
        /* logs expired or not allowed: use the step name */
      }
      // The last "Process completed with exit code 1" line says nothing; prefer a real one.
      const useful = lines.filter((l) => !/Process completed with exit code/.test(l));
      const main = useful[0] ?? lines[0] ?? `Step "${step?.name ?? job.name}" failed`;
      out.push({
        ref: `actions:${opts.repo}:${run.id}:${job.id}`,
        title: `${run.name ?? 'Workflow'} failed${step ? ` at "${String(step.name).slice(0, 60)}"` : ''}: ${main.slice(0, 120)}`,
        errorText: (useful.length ? useful : lines).slice(0, 6).join('\n') || main,
        body: `GitHub Actions run "${run.display_title ?? run.name}" on ${run.head_branch ?? 'a branch'} failed in job "${job.name}".`,
        occurredAt: run.updated_at ?? run.created_at ?? now.toISOString(),
        url: job.html_url ?? run.html_url,
      });
    }
  }
  return out;
}
