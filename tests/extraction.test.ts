import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { createAiExtractor, extractWithRules, findErrorText, guessTags } from '../src/extraction/extract.js';
import { fetchGithubHistory } from '../src/importers/github.js';
import { runImport } from '../src/importers/runner.js';
import type { RawItem } from '../src/importers/types.js';
import { withUser } from '../src/db.js';
import { createProject, findSimilar } from '../src/core/memory.js';
import { fakeGithub } from './helpers/fake-github.js';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';

const commit: RawItem = {
  kind: 'commit',
  ref: 'dave/recipes@a1',
  title: 'fix(auth): login redirected to localhost after publishing',
  body: 'Supabase sent users to http://localhost:3000 after sign in.\nFix: set Site URL to the replit.app domain.',
  diff: '--- src/auth.ts\n+  redirectTo: window.location.origin,\n+}\n',
  occurredAt: '2026-11-03T10:00:00Z',
  tool: 'replit',
};

const memoryFile: RawItem = {
  kind: 'agent_memory',
  ref: 'dave/recipes:.agents/memory/vite.md:abc',
  title: 'vite host',
  body: '# Blank webview\nProblem: the preview pane stayed blank.\nFix: run Vite with --host 0.0.0.0 so Replit can reach it.',
  occurredAt: '2026-11-04T10:00:00Z',
  tool: 'replit',
};

const bulletSection: RawItem = {
  kind: 'replit_md',
  ref: 'dave/recipes:replit.md#gotchas:1',
  title: 'Gotchas',
  body: '- Always restart the server after changing Secrets\n- Supabase RLS must allow insert for the signed-in user',
  occurredAt: '2026-11-05T10:00:00Z',
};

describe('rule-based extraction', () => {
  it('turns a fix commit into a lesson', () => {
    const [l] = extractWithRules([commit]);
    expect(l.title).toBe('Login redirected to localhost after publishing');
    expect(l.fix).toMatch(/Site URL/);
    expect(l.fix).toMatch(/Changed src\/auth.ts/);
    expect(l.tags).toEqual(expect.arrayContaining(['supabase', 'auth']));
    expect(l.extractedBy).toBe('rules');
  });

  it('reads Problem / Fix labels from memory files', () => {
    const [l] = extractWithRules([memoryFile]);
    expect(l.title).toBe('Blank webview');
    expect(l.problem).toMatch(/preview pane stayed blank/);
    expect(l.fix).toMatch(/--host 0.0.0.0/);
  });

  it('makes one lesson per bullet in note sections', () => {
    const ls = extractWithRules([bulletSection]);
    expect(ls).toHaveLength(2);
    expect(ls[1].ref).toBe('dave/recipes:replit.md#gotchas:1~1');
    expect(ls[1].tags).toContain('supabase');
  });

  it('finds error text and tags', () => {
    expect(findErrorText('it broke: TypeError: Cannot read properties of undefined')).toMatch(/^TypeError/);
    expect(guessTags('Stripe webhook 400 in Next.js')).toEqual(expect.arrayContaining(['stripe', 'nextjs']));
  });
});

describe('AI extraction', () => {
  function fakeClient(impl: (batch: any[]) => any) {
    const parse = vi.fn(async (req: any) => impl(JSON.parse(req.messages[0].content)));
    return { client: { messages: { parse } } as unknown as Anthropic, parse };
  }

  it('sends items in batches of 20 to the small model and keeps only real lessons', async () => {
    const items = Array.from({ length: 25 }, (_, i) => ({ ...commit, ref: `r${i}` }));
    const { client, parse } = fakeClient((batch) => ({
      stop_reason: 'end_turn',
      parsed_output: {
        lessons: batch.map((b: any, i: number) => ({
          ref: b.ref,
          is_lesson: i % 2 === 0,
          title: `Lesson ${b.ref}`,
          problem: 'p',
          error_message: '',
          fix: 'do the thing',
          tags: ['auth'],
        })),
      },
    }));
    const out = await createAiExtractor({ apiKey: 'x', client, model: 'claude-haiku-5-5' })(items);
    expect(parse).toHaveBeenCalledTimes(2);
    expect(parse.mock.calls[0][0].model).toBe('claude-haiku-5-5');
    expect(out).toHaveLength(13); // 10 of the first 20, 3 of the last 5
    expect(out[0]).toMatchObject({ ref: 'r0', extractedBy: 'ai', tool: 'replit' });
  });

  it('falls back to rules when the model call fails', async () => {
    const { client } = fakeClient(() => {
      throw new Error('overloaded');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = await createAiExtractor({ apiKey: 'x', client })([commit]);
    warn.mockRestore();
    expect(out).toHaveLength(1);
    expect(out[0].extractedBy).toBe('rules');
  });

  it('ignores refs the model invents', async () => {
    const { client } = fakeClient(() => ({
      stop_reason: 'end_turn',
      parsed_output: { lessons: [{ ref: 'made-up', is_lesson: true, title: 't', problem: '', error_message: '', fix: 'f', tags: [] }] },
    }));
    expect(await createAiExtractor({ apiKey: 'x', client })([commit])).toEqual([]);
  });
});

describe('import runner (GitHub -> rules -> memory)', () => {
  const db = testDb();
  let user: string;
  let projectId: string;
  beforeEach(async () => {
    await resetDb();
    user = await createUser('dave@example.com');
    projectId = (await withUser(db, user, (tx) => createProject(tx, user, { name: 'Recipes' }))).id;
  });
  afterAll(closeTestDb);

  const state = () => ({
    repo: 'dave/recipes',
    commits: [
      {
        sha: 'c1',
        message: 'Fix: new row violates row-level security policy for table "recipes"\n\nFix: add insert policy with check (user_id = auth.uid())',
        date: '2026-11-03T10:00:00Z',
        files: [{ filename: 'supabase/policies.sql', patch: '+create policy ins on recipes for insert with check (user_id = auth.uid());' }],
      },
      { sha: 'c2', message: 'Add search bar', date: '2026-11-04T10:00:00Z' },
    ],
    files: {
      '.agents/memory/vite.md': memoryFile.body,
      'replit.md': '## Known issues\n\n' + bulletSection.body,
    },
  });

  it('imports lessons once, searchable straight away, and never twice', async () => {
    const gh = fakeGithub(state());
    const fetchItems = () =>
      fetchGithubHistory({ repo: 'dave/recipes', token: 'test-token', fetchImpl: gh.fetchImpl, now: new Date('2026-12-01') });
    const extractor = vi.fn(async (items: RawItem[]) => extractWithRules(items));

    const first = await runImport({ db, userId: user, projectId, source: 'github', fetchItems, extractor });
    expect(first.itemsSeen).toBe(3);
    expect(first.lessonsCreated).toBe(4); // commit + memory file + 2 bullets

    const hits = await withUser(db, user, (tx) =>
      findSimilar(tx, 'new row violates row-level security policy for table "orders"', { projectId }),
    );
    expect(hits[0].title).toMatch(/row-level security/);
    expect(hits[0].source).toBe('github');

    const second = await runImport({ db, userId: user, projectId, source: 'github', fetchItems, extractor });
    expect(second.newItems).toBe(0);
    expect(second.lessonsCreated).toBe(0);
    expect(extractor).toHaveBeenCalledTimes(1);

    const runs = await db.query(`select status, items_seen, lessons_created from import_runs where user_id = $1 order by started_at`, [user]);
    expect(runs.rows).toEqual([
      { status: 'done', items_seen: 3, lessons_created: 4 },
      { status: 'done', items_seen: 3, lessons_created: 0 },
    ]);
  });

  it('records a failed run with the reason', async () => {
    const gh = fakeGithub(state());
    await expect(
      runImport({
        db,
        userId: user,
        projectId,
        source: 'github',
        fetchItems: () => fetchGithubHistory({ repo: 'dave/recipes', token: 'nope', fetchImpl: gh.fetchImpl }),
      }),
    ).rejects.toThrow();
    const r = await db.query(`select status, error from import_runs where user_id = $1`, [user]);
    expect(r.rows[0].status).toBe('failed');
    expect(r.rows[0].error).toMatch(/Bad credentials/);
  });
});
