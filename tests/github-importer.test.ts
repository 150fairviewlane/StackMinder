import { describe, expect, it } from 'vitest';
import { fetchGithubHistory, looksLikeFix, splitMarkdownSections } from '../src/importers/github.js';
import { parseRepo } from '../src/integrations/github.js';
import { fakeGithub } from './helpers/fake-github.js';

const NOW = new Date('2026-12-01T00:00:00Z');

function repoState() {
  return {
    repo: 'dave/recipes',
    commits: [
      {
        sha: 'a1',
        message: 'Fix Supabase insert blocked by RLS\n\nAdded insert policy for recipes table.',
        date: '2026-11-03T10:00:00Z',
        author: 'Replit Agent',
        files: [
          { filename: 'supabase/policies.sql', patch: '+create policy "insert own" on recipes for insert with check (user_id = auth.uid());' },
          { filename: 'package-lock.json', patch: '+lots of noise' },
        ],
      },
      { sha: 'a2', message: 'Add dark mode toggle', date: '2026-11-04T10:00:00Z' },
      { sha: 'a3', message: 'Merge pull request #4 from dave/fix-thing', date: '2026-11-05T10:00:00Z', parents: 2 },
      { sha: 'a4', message: 'Resolve crash when image upload is empty', date: '2026-11-06T10:00:00Z', files: [{ filename: 'src/upload.ts', patch: '+if (!file) return;' }] },
      { sha: 'old', message: 'fix ancient bug', date: '2026-01-01T10:00:00Z' },
    ],
    files: {
      'replit.md': '# Recipes\n\nA recipe app.\n\n## Known issues\n\nVite dev server must bind 0.0.0.0 or the webview is blank.\n\n## Stack\n\nReact + Supabase.',
      '.agents/memory/supabase-auth-redirect.md': 'Problem: login redirect went to localhost.\nFix: set Site URL in Supabase Auth settings to the replit.app domain.',
      'src/index.ts': 'console.log(1)',
    },
  };
}

describe('GitHub importer', () => {
  it('spots fix commits and skips features and merges', () => {
    expect(looksLikeFix('Fix login bug')).toBe(true);
    expect(looksLikeFix('Resolve crash on upload')).toBe(true);
    expect(looksLikeFix('Add dark mode toggle')).toBe(false);
    expect(looksLikeFix('Merge pull request #4 from dave/fix-thing')).toBe(false);
  });

  it('splits markdown into sections', () => {
    const s = splitMarkdownSections('intro\n## A\none\n## B\ntwo');
    expect(s.map((x) => x.heading)).toEqual(['Overview', 'A', 'B']);
  });

  it('parses repository names from URLs', () => {
    expect(parseRepo('https://github.com/dave/recipes.git')).toBe('dave/recipes');
    expect(parseRepo('dave/recipes')).toBe('dave/recipes');
    expect(parseRepo('git@github.com:dave/recipes.git')).toBe('dave/recipes');
  });

  it('pulls fix commits, replit.md lessons and .agents/memory files within the import window', async () => {
    const gh = fakeGithub(repoState());
    const items = await fetchGithubHistory({ repo: 'dave/recipes', token: 'test-token', fetchImpl: gh.fetchImpl, now: NOW });
    const kinds = items.map((i) => `${i.kind}:${i.title}`);
    expect(kinds).toEqual([
      'commit:Fix Supabase insert blocked by RLS',
      'commit:Resolve crash when image upload is empty',
      'replit_md:Known issues',
      'agent_memory:supabase auth redirect',
    ]);
    const first = items[0];
    expect(first.diff).toMatch(/create policy/);
    expect(first.diff).not.toMatch(/package-lock/);
    expect(first.tool).toBe('replit');
    expect(first.ref).toBe('dave/recipes@a1');
    // Only fix commits get their diff fetched (cost guardrail).
    expect(gh.calls.filter((c) => /\/commits\/\w+$/.test(c.path)).length).toBe(2);
  });

  it('reports a bad token clearly', async () => {
    const gh = fakeGithub(repoState());
    await expect(
      fetchGithubHistory({ repo: 'dave/recipes', token: 'wrong', fetchImpl: gh.fetchImpl, now: NOW }),
    ).rejects.toThrow(/Bad credentials/);
  });
});
