import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { END, mergeManagedBlock, openLessonsPullRequest, START } from '../src/packs/pushMode.js';
import { saveSecret } from '../src/integrations/secrets.js';
import { fakeGithub } from './helpers/fake-github.js';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';

process.env.ENCRYPTION_KEY = 'test-encryption-key-0123456789abcdef';
const db = testDb();
afterAll(closeTestDb);

describe('managed block', () => {
  const block = `${START}\nnew lessons\n${END}`;
  it('creates the file when missing', () => {
    expect(mergeManagedBlock(null, block)).toBe(block + '\n');
  });
  it('appends to an existing file without touching it', () => {
    expect(mergeManagedBlock('# My app\n\nNotes.\n', block)).toBe(`# My app\n\nNotes.\n\n${block}\n`);
  });
  it('replaces only its own block on later pushes', () => {
    const before = `# My app\n\n${START}\nold\n${END}\n\n## Footer\n`;
    expect(mergeManagedBlock(before, block)).toBe(`# My app\n\n${block}\n\n## Footer\n`);
  });
  it('replaces a block written before the rename (old DejaFixed markers)', () => {
    const before = `# My app\n\n<!-- dejafixed:start -->\nold\n<!-- dejafixed:end -->\n\n## Footer\n`;
    expect(mergeManagedBlock(before, block)).toBe(`# My app\n\n${block}\n\n## Footer\n`);
  });
});

describe('push mode pull request', () => {
  let u: string;
  let pid: string;
  beforeEach(async () => {
    await resetDb();
    u = await createUser('dave@example.com', 'builder');
    pid = (await db.query(`insert into projects (user_id, name, github_repo) values ($1, 'Recipes', 'dave/recipes') returning id`, [u])).rows[0].id;
    await db.query(`insert into lessons (user_id, project_id, title, fix, fix_worked_count) values ($1, $2, 'RLS blocks insert', 'Add an insert policy', 2)`, [u, pid]);
    await db.query(`insert into rules (user_id, project_id, rule) values ($1, $2, 'Always use pnpm')`, [u, pid]);
  });

  it('opens a PR that edits only the StackMinder section of replit.md', async () => {
    const gh = fakeGithub({ repo: 'dave/recipes', commits: [], files: { 'replit.md': '# Recipes\n\nUser notes stay.\n' } });
    const app = createApp({ db, verifyToken: async () => ({ id: u, email: null }), fetchImpl: gh.fetchImpl });
    const auth = { Authorization: 'Bearer t' };

    expect((await request(app).post(`/api/projects/${pid}/push`).set(auth).send({ target_file: 'replit.md' })).status).toBe(400);
    await saveSecret(db, u, 'github', 'test-token');
    expect((await request(app).post(`/api/projects/${pid}/push`).set(auth).send({ target_file: 'README.md' })).status).toBe(400);

    const r = await request(app).post(`/api/projects/${pid}/push`).set(auth).send({ target_file: 'replit.md' });
    expect(r.status).toBe(200);
    expect(r.body.pr_url).toBe('https://github.com/dave/recipes/pull/1');

    // main is untouched; the new branch has the merged file.
    expect(gh.branches.main['replit.md']).toBe('# Recipes\n\nUser notes stay.\n');
    const branch = Object.keys(gh.branches).find((b) => b.startsWith('stackminder/lessons-'))!;
    const file = gh.branches[branch]['replit.md'];
    expect(file.startsWith('# Recipes\n\nUser notes stay.\n\n<!-- stackminder:start -->')).toBe(true);
    expect(file).toContain('**RLS blocks insert** Fix held 2x.');
    expect(file).toContain('- Always use pnpm');
    expect(gh.pulls[0]).toMatchObject({ head: branch, base: 'main', title: 'StackMinder: 1 lesson for replit.md' });

    const rec = await db.query(`select target_file, pr_number, status from push_requests where user_id = $1`, [u]);
    expect(rec.rows).toEqual([{ target_file: 'replit.md', pr_number: 1, status: 'open' }]);
  });

  it('creates AGENTS.md when the repo has none, and skips the PR when nothing changed', async () => {
    const gh = fakeGithub({ repo: 'dave/recipes', commits: [], files: {} });
    const block = `${START}\n## Lessons from StackMinder\n_Updated 2026-12-01._\nx\n${END}`;
    const first = await openLessonsPullRequest({ token: 'test-token', repo: 'dave/recipes', targetFile: 'AGENTS.md', block, projectName: 'Recipes', lessonCount: 1, fetchImpl: gh.fetchImpl });
    expect(first.unchanged).toBe(false);
    const branch = first.branch!;
    expect(gh.branches[branch]['AGENTS.md']).toBe(block + '\n');

    // Simulate the PR being merged, then push the same lessons on a later day.
    gh.branches.main['AGENTS.md'] = gh.branches[branch]['AGENTS.md'];
    const again = await openLessonsPullRequest({
      token: 'test-token', repo: 'dave/recipes', targetFile: 'AGENTS.md',
      block: block.replace('2026-12-01', '2026-12-08'), projectName: 'Recipes', lessonCount: 1, fetchImpl: gh.fetchImpl,
    });
    expect(again).toEqual({ unchanged: true });
    expect(gh.pulls).toHaveLength(1);
  });
});
