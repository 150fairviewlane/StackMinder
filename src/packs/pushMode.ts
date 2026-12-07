// Push mode: write a project's playbook and lessons into the repository's agent
// instruction file (replit.md, AGENTS.md or CLAUDE.md) through a GitHub pull
// request. Nothing changes until the user merges it.
//
// StackMinder owns only the block between its two markers, so the rest of the
// file is never touched and later pushes update the same block.

import { GitHub, GitHubError } from '../integrations/github.js';
import type { Lesson, Rule } from '../core/memory.js';
import { renderLessonsMarkdown, renderRulesMarkdown } from './contextPack.js';

export const START = '<!-- stackminder:start -->';
export const END = '<!-- stackminder:end -->';
// Files updated before the rename carry the old markers; they are replaced, not duplicated.
const LEGACY_START = '<!-- dejafixed:start -->';
const LEGACY_END = '<!-- dejafixed:end -->';
export const TARGET_FILES = ['replit.md', 'AGENTS.md', 'CLAUDE.md'] as const;
export type TargetFile = (typeof TARGET_FILES)[number];

export function renderManagedBlock(rules: Rule[], lessons: Lesson[], date: string): string {
  return [
    START,
    '## Lessons from StackMinder',
    `_Updated ${date}. This section is managed by StackMinder; edit the playbook and lessons in the StackMinder dashboard instead._`,
    '',
    'Follow the playbook below in everything you build, so this project stays consistent with my other projects.',
    'Before fixing an error, check whether it matches a known problem below and try that fix first.',
    'If the StackMinder MCP tools are available, call check_playbook before building something new and find_similar_error with the exact error text.',
    '',
    rules.length ? '### Playbook\n' + renderRulesMarkdown(rules) + '\n' : null,
    '### Known problems and fixes',
    lessons.length ? renderLessonsMarkdown(lessons) : '- (none yet)',
    END,
  ]
    .filter((x) => x !== null)
    .join('\n');
}

/** Insert or replace the managed block. Returns the new file text. */
export function mergeManagedBlock(existing: string | null, block: string): string {
  if (!existing || !existing.trim()) return block + '\n';
  for (const [a, b] of [[START, END], [LEGACY_START, LEGACY_END]]) {
    const s = existing.indexOf(a);
    const e = existing.indexOf(b);
    if (s !== -1 && e > s) return existing.slice(0, s) + block + existing.slice(e + b.length);
  }
  return existing.replace(/\s*$/, '') + '\n\n' + block + '\n';
}

export interface PushResult {
  unchanged: boolean;
  branch?: string;
  prNumber?: number;
  prUrl?: string;
}

export async function openLessonsPullRequest(opts: {
  token: string;
  repo: string;
  targetFile: TargetFile;
  block: string;
  projectName: string;
  lessonCount: number;
  fetchImpl?: typeof fetch;
  now?: Date;
}): Promise<PushResult> {
  const gh = new GitHub(opts.token, opts.fetchImpl);
  const now = opts.now ?? new Date();
  const info = await gh.get(`/repos/${opts.repo}`);
  const base: string = info.default_branch ?? 'main';

  const current = await gh.readFile(opts.repo, opts.targetFile, base);
  const next = mergeManagedBlock(current?.text ?? null, opts.block);
  // Ignore the date line when deciding whether anything changed.
  const strip = (t: string) => t.replace(/_Updated \d{4}-\d{2}-\d{2}\./, '');
  if (current && strip(current.text) === strip(next)) return { unchanged: true };

  const ref = await gh.get(`/repos/${opts.repo}/git/ref/heads/${encodeURIComponent(base)}`);
  const stamp = now.toISOString().replace(/[-:]/g, '').slice(0, 13).replace('T', '-');
  let branch = `stackminder/lessons-${stamp}`;
  try {
    await gh.request('POST', `/repos/${opts.repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: ref.object.sha });
  } catch (err) {
    if (!(err instanceof GitHubError && err.status === 422)) throw err;
    branch = `${branch}-${Math.random().toString(36).slice(2, 6)}`;
    await gh.request('POST', `/repos/${opts.repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: ref.object.sha });
  }

  await gh.request('PUT', `/repos/${opts.repo}/contents/${encodeURIComponent(opts.targetFile)}`, {
    message: `Update ${opts.targetFile} with lessons from StackMinder`,
    content: Buffer.from(next, 'utf8').toString('base64'),
    branch,
    ...(current ? { sha: current.sha } : {}),
  });

  const pr = await gh.request('POST', `/repos/${opts.repo}/pulls`, {
    title: `StackMinder: ${opts.lessonCount} lesson${opts.lessonCount === 1 ? '' : 's'} for ${opts.targetFile}`,
    head: branch,
    base,
    body: [
      `This pull request adds what StackMinder has learned about **${opts.projectName}** to \`${opts.targetFile}\`, so AI agents read it at the start of every task.`,
      '',
      `Only the section between the \`stackminder:start\` and \`stackminder:end\` markers changes. The rest of the file is untouched.`,
      '',
      'Review it, then merge if it looks right. Nothing changes until you merge.',
    ].join('\n'),
  });
  return { unchanged: false, branch, prNumber: pr.number, prUrl: pr.html_url };
}
