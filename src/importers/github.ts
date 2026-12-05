// GitHub importer: pulls fix commits (with a short diff), replit.md and
// Replit's .agents/memory lesson files from one repository.

import { config } from '../config.js';
import { GitHub } from '../integrations/github.js';
import type { RawItem } from './types.js';

const FIX_WORDS =
  /\b(fix(e[sd])?|bug(fix)?|hotfix|error|crash(es|ed)?|broken|repair(ed)?|resolve[sd]?|patch(ed)?|issue|workaround|revert(ed)?|regression|fail(s|ed|ing|ure)?|exception|undefined|null)\b/i;

const MAX_COMMITS_LISTED = 300;
const MAX_FIX_COMMITS = 60; // cost guardrail: only this many diffs are fetched per import
const MAX_DIFF_CHARS = 2500;
const SKIP_FILES = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|\.replit|replit\.nix)$|\.(png|jpe?g|gif|svg|ico|webp|woff2?|ttf|map|min\.js)$/i;

export function looksLikeFix(message: string): boolean {
  const first = message.split('\n')[0];
  if (/^merge (pull request|branch)/i.test(first)) return false;
  return FIX_WORDS.test(message);
}

/** Split replit.md into its "## " sections; lessons tend to live in sections. */
export function splitMarkdownSections(md: string): { heading: string; body: string }[] {
  const out: { heading: string; body: string }[] = [];
  let heading = 'Overview';
  let buf: string[] = [];
  const flush = () => {
    const body = buf.join('\n').trim();
    if (body) out.push({ heading, body });
    buf = [];
  };
  for (const line of md.split(/\r?\n/)) {
    const m = /^#{1,3}\s+(.*)$/.exec(line);
    if (m) {
      flush();
      heading = m[1].trim();
    } else buf.push(line);
  }
  flush();
  return out;
}

const LESSONY_HEADING = /(lesson|gotcha|known issue|bug|fix|problem|troubleshoot|pitfall|learn|note|caveat|warning|decision|preference|rule)/i;

export interface GithubImportOptions {
  repo: string; // owner/name
  token: string;
  fetchImpl?: typeof fetch;
  since?: Date;
  now?: Date;
}

export async function fetchGithubHistory(opts: GithubImportOptions): Promise<RawItem[]> {
  const gh = new GitHub(opts.token, opts.fetchImpl);
  const now = opts.now ?? new Date();
  const since = opts.since ?? new Date(now.getTime() - config.importWindowDays * 86_400_000);
  const repoInfo = await gh.get(`/repos/${opts.repo}`);
  const branch: string = repoInfo.default_branch ?? 'main';
  const items: RawItem[] = [];

  // 1. Commits that look like fixes.
  const commits: any[] = [];
  for (let page = 1; commits.length < MAX_COMMITS_LISTED; page++) {
    const batch: any[] = await gh.get(
      `/repos/${opts.repo}/commits?sha=${encodeURIComponent(branch)}&since=${since.toISOString()}&per_page=100&page=${page}`,
    );
    commits.push(...batch);
    if (batch.length < 100) break;
  }
  const fixes = commits
    .filter((c) => (c.parents?.length ?? 1) <= 1 && looksLikeFix(c.commit?.message ?? ''))
    .slice(0, MAX_FIX_COMMITS);

  for (const c of fixes) {
    const detail = await gh.get(`/repos/${opts.repo}/commits/${c.sha}`);
    let diff = '';
    for (const f of detail.files ?? []) {
      if (SKIP_FILES.test(f.filename) || !f.patch) continue;
      diff += `--- ${f.filename}\n${f.patch}\n`;
      if (diff.length > MAX_DIFF_CHARS) break;
    }
    const message: string = c.commit.message;
    const [title, ...rest] = message.split('\n');
    items.push({
      kind: 'commit',
      ref: `${opts.repo}@${c.sha}`,
      title: title.trim(),
      body: rest.join('\n').trim(),
      diff: diff.slice(0, MAX_DIFF_CHARS),
      occurredAt: c.commit.author?.date ?? c.commit.committer?.date ?? now.toISOString(),
      tool: /replit/i.test(`${c.commit.author?.name} ${c.commit.author?.email}`) ? 'replit' : 'github',
      url: c.html_url,
    });
  }

  // 2. replit.md (Replit Agent's project notes).
  const replitMd = await gh.readFile(opts.repo, 'replit.md', branch);
  if (replitMd) {
    for (const s of splitMarkdownSections(replitMd.text)) {
      if (!LESSONY_HEADING.test(s.heading) || s.body.length < 20) continue;
      items.push({
        kind: 'replit_md',
        ref: `${opts.repo}:replit.md#${s.heading.toLowerCase().replace(/\W+/g, '-')}:${hash(s.body)}`,
        title: s.heading,
        body: s.body.slice(0, 4000),
        occurredAt: now.toISOString(),
        tool: 'replit',
      });
    }
  }

  // 3. .agents/memory lesson files.
  try {
    const tree = await gh.get(`/repos/${opts.repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
    const files = (tree.tree ?? []).filter(
      (t: any) => t.type === 'blob' && t.path.startsWith('.agents/memory/') && /\.(md|txt|json)$/i.test(t.path),
    );
    for (const f of files.slice(0, 100)) {
      const file = await gh.readFile(opts.repo, f.path, branch);
      if (!file || file.text.trim().length < 20) continue;
      items.push({
        kind: 'agent_memory',
        ref: `${opts.repo}:${f.path}:${f.sha}`,
        title: f.path.replace('.agents/memory/', '').replace(/\.(md|txt|json)$/i, '').replace(/[-_]/g, ' '),
        body: file.text.slice(0, 4000),
        occurredAt: now.toISOString(),
        tool: 'replit',
      });
    }
  } catch (err) {
    // An empty repository has no tree; that is fine.
    if (!(err instanceof Error && /\(409\)|\(404\)/.test(err.message))) throw err;
  }

  return items;
}

function hash(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}
