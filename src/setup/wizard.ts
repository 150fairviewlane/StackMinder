// Setup wizard: a new person sees StackMinder save them from a repeat bug
// in under two minutes, before connecting anything.
//
//   1. Pick what you build with (tools and stack).
//   2. Sample run: StackMinder puts one real-looking past fix in a sample
//      project ("Sample: Recipe box"), then a different tool hits the same
//      error in a new project and StackMinder finds the fix. The search is
//      the real one, run on the person's own memory.
//   3. Starter playbooks that fit their stack, one tap each.
//   4. Connect their tool (or the Chrome extension for Lovable, Bolt, Replit).
//
// The sample project is marked is_sample: it does not use up a project on
// the free plan, is left out of stats and the weekly email, and goes away
// with one tap (or when the person deletes it).

import { z } from 'zod';
import type { Tx } from '../db.js';
import * as mem from '../core/memory.js';
import { MINUTES_PER_SAVE } from '../growth/savesCard.js';
import { recommendStarters, STARTER_PLAYBOOKS, WIZARD_STACK, WIZARD_TOOLS } from '../playbook/starters.js';

export const WizardProfile = z.object({
  tools: z.array(z.enum(WIZARD_TOOLS)).max(10).default([]),
  stack: z.array(z.enum(WIZARD_STACK)).max(12).default([]),
});

interface SampleCase {
  /** Which stack item it suits. */
  for: string | null;
  title: string;
  pastError: string;
  fix: string;
  tags: string[];
  /** The tool that "fixed it last time". */
  pastTool: string;
  /** The same error, a few weeks later, in another project and tool. */
  todayError: string;
  todayWhere: string;
}

const CASES: SampleCase[] = [
  {
    for: 'supabase',
    title: 'Supabase insert blocked by row-level security',
    pastError: 'new row violates row-level security policy for table "recipes"',
    fix: 'The table had RLS on but no insert policy. Added one: create policy "own rows" on recipes for insert with check (auth.uid() = user_id), and made the app send user_id. RLS stays on.',
    tags: ['supabase', 'rls'],
    pastTool: 'replit',
    todayError: 'new row violates row-level security policy for table "orders"\n    at saveOrder (src/lib/orders.ts:18)',
    todayWhere: 'Saving an order in your new shop app',
  },
  {
    for: 'stripe',
    title: 'Stripe webhook signature check fails',
    pastError: 'No signatures found matching the expected signature for payload. Are you passing the raw request body you received from Stripe?',
    fix: 'The JSON body parser ran before the webhook route, so the body was no longer raw. Registered the webhook route with express.raw({ type: "application/json" }) before app.use(express.json()). Also used the webhook signing secret (whsec_...), not the API key.',
    tags: ['stripe', 'webhook'],
    pastTool: 'claude-code',
    todayError: 'StripeSignatureVerificationError: No signatures found matching the expected signature for payload. Are you passing the raw request body you received from Stripe?',
    todayWhere: 'Your new app\'s Stripe webhook',
  },
  {
    for: 'firebase',
    title: 'Firestore permission denied after sign-in',
    pastError: 'FirebaseError: Missing or insufficient permissions.',
    fix: 'The security rules only allowed reads. Added a rule for the collection: allow read, write: if request.auth != null && request.auth.uid == resource.data.ownerId (and request.resource.data.ownerId for creates).',
    tags: ['firebase', 'firestore'],
    pastTool: 'lovable',
    todayError: 'FirebaseError: [code=permission-denied]: Missing or insufficient permissions.',
    todayWhere: 'Loading the dashboard in your new app',
  },
  {
    for: 'nextjs',
    title: 'Next.js build fails: page reads cookies',
    pastError: "Dynamic server usage: Route /dashboard couldn't be rendered statically because it used `cookies`.",
    fix: 'The page reads the sign-in cookie, so it cannot be built ahead of time. Added export const dynamic = "force-dynamic" to app/dashboard/page.tsx.',
    tags: ['nextjs', 'build'],
    pastTool: 'cursor',
    todayError: "Error: Dynamic server usage: Route /account couldn't be rendered statically because it used `cookies`.",
    todayWhere: 'The build of your new app',
  },
  {
    for: 'ai',
    title: 'OpenAI quota exceeded',
    pastError: '429 You exceeded your current quota, please check your plan and billing details.',
    fix: 'Not a code bug: the OpenAI account had no credit left. Added billing credit on platform.openai.com, and added a friendly "AI is busy, try again" message for 429 errors.',
    tags: ['openai', 'billing'],
    pastTool: 'replit',
    todayError: 'Error: 429 You exceeded your current quota, please check your plan and billing details.',
    todayWhere: 'The AI feature in your new app',
  },
  {
    for: 'clerk',
    title: 'Clerk publishable key missing',
    pastError: '@clerk/clerk-react: Missing publishableKey. You can get your key at https://dashboard.clerk.com/last-active?path=api-keys.',
    fix: 'The key was in the wrong variable name. Vite only exposes variables that start with VITE_, so renamed it to VITE_CLERK_PUBLISHABLE_KEY and restarted the preview.',
    tags: ['clerk', 'env'],
    pastTool: 'bolt',
    todayError: '@clerk/clerk-react: Missing publishableKey. You can get your key at https://dashboard.clerk.com/last-active?path=api-keys.',
    todayWhere: 'Opening your new app',
  },
  {
    for: null,
    title: 'Environment variable undefined in the browser',
    pastError: 'TypeError: Cannot read properties of undefined (reading \'VITE_API_URL\')',
    fix: 'Vite only gives browser code the variables that start with VITE_ and only from the .env file at the project root. Moved the variable there, named it VITE_API_URL, read it with import.meta.env.VITE_API_URL and restarted the preview.',
    tags: ['vite', 'env'],
    pastTool: 'lovable',
    todayError: "TypeError: Cannot read properties of undefined (reading 'VITE_API_URL')\n    at api (src/lib/api.ts:3)",
    todayWhere: 'Loading your new app',
  },
];

export const SAMPLE_PROJECT_NAME = 'Sample: Recipe box';

export function pickCase(stack: string[]): SampleCase {
  for (const c of CASES) if (c.for && stack.includes(c.for)) return c;
  return CASES[CASES.length - 1];
}

const TOOL_NAMES: Record<string, string> = {
  replit: 'Replit',
  lovable: 'Lovable',
  bolt: 'Bolt',
  cursor: 'Cursor',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  claude: 'Claude',
  chatgpt: 'ChatGPT',
  v0: 'v0',
};

export async function wizardState(tx: Tx, userId: string) {
  const p = (await tx.query('select builder_tools, builder_stack, wizard_done_at from profiles where id = $1', [userId])).rows[0] ?? {};
  const counts = (
    await tx.query(`select
      (select count(*) from projects where not archived and not is_sample)::int as projects,
      (select count(*) from lessons l where not exists (select 1 from projects s where s.id = l.project_id and s.is_sample))::int as lessons,
      exists (select 1 from projects where is_sample) as sample`)
  ).rows[0];
  const tools: string[] = p.builder_tools ?? [];
  const stack: string[] = p.builder_stack ?? [];
  return {
    tools,
    stack,
    done: !!p.wizard_done_at,
    sample: counts.sample as boolean,
    // New here: nothing of their own yet and the wizard never finished.
    show: !p.wizard_done_at && counts.projects === 0 && counts.lessons === 0,
    options: { tools: WIZARD_TOOLS, stack: WIZARD_STACK },
    recommended: starterCards(tools, stack),
  };
}

function starterCards(tools: string[], stack: string[]) {
  return recommendStarters(tools, stack, 4).map((id) => {
    const s = STARTER_PLAYBOOKS.find((x) => x.id === id)!;
    return { id: s.id, name: s.name, summary: s.summary, rule_count: s.rules.length, example: s.rules.slice(0, 2).map((r) => r.rule) };
  });
}

export async function saveWizardProfile(tx: Tx, userId: string, raw: unknown) {
  const { tools, stack } = WizardProfile.parse(raw ?? {});
  await tx.query('update profiles set builder_tools = $2, builder_stack = $3 where id = $1', [userId, tools, stack]);
  return { tools, stack, recommended: starterCards(tools, stack) };
}

export async function finishWizard(tx: Tx, userId: string) {
  await tx.query('update profiles set wizard_done_at = coalesce(wizard_done_at, now()) where id = $1', [userId]);
  return { ok: true };
}

/**
 * The sample run. Saves one past fix in the sample project (once), then looks
 * up today's error the same way an AI tool would, with the real search.
 */
export async function runSample(tx: Tx, userId: string) {
  const p = (await tx.query('select builder_tools, builder_stack from profiles where id = $1', [userId])).rows[0] ?? {};
  const stack: string[] = p.builder_stack ?? [];
  const tools: string[] = p.builder_tools ?? [];
  const c = pickCase(stack);

  let project = (await tx.query(`select id, name from projects where is_sample and not archived order by created_at limit 1`)).rows[0] as { id: string; name: string } | undefined;
  if (!project) {
    project = (
      await tx.query(
        `insert into projects (user_id, name, description, is_sample) values ($1, $2, $3, true) returning id, name`,
        [userId, SAMPLE_PROJECT_NAME, 'Made by the setup wizard to show how StackMinder works. Safe to delete.'],
      )
    ).rows[0] as { id: string; name: string };
  }
  const occurred = new Date(Date.now() - 23 * 86_400_000);
  const saved = await mem.saveLesson(tx, userId, {
    projectId: project.id,
    title: c.title,
    problem: 'Sample lesson from the setup wizard.',
    errorMessage: c.pastError,
    fix: c.fix,
    tags: c.tags,
    tool: c.pastTool,
    source: 'sample',
    sourceRef: `sample:${c.tags[0]}`,
    occurredAt: occurred,
  });

  // Today: another tool, another project, the same error.
  const todayTool = tools.find((t) => t !== c.pastTool && TOOL_NAMES[t]) ?? (c.pastTool === 'lovable' ? 'cursor' : 'lovable');
  const hits = await mem.findSimilar(tx, c.todayError, { limit: 3, semantic: false });
  const hit = hits.find((h) => h.id === saved.lesson.id) ?? hits[0] ?? null;
  const strong = hit ? await mem.isStrongMatch(tx, hit.id, c.todayError) : false;
  return {
    project,
    past: {
      title: c.title,
      error: c.pastError,
      fix: c.fix,
      tool: TOOL_NAMES[c.pastTool] ?? c.pastTool,
      when: occurred.toISOString(),
    },
    today: {
      error: c.todayError,
      where: c.todayWhere,
      tool: TOOL_NAMES[todayTool] ?? todayTool,
    },
    found: hit && strong
      ? {
          title: hit.title,
          fix: hit.fix,
          project_name: hit.project_name ?? project.name,
          // What the AI tool tells the person, word for word.
          agent_says: `StackMinder: this happened before in ${hit.project_name ?? project.name}. Applying the fix that worked: ${shorten(hit.fix, 220)}`,
        }
      : null,
    minutes_saved: MINUTES_PER_SAVE,
  };
}

/** Whole sentences up to about n characters. */
function shorten(text: string, n: number): string {
  if (text.length <= n) return text;
  const sentences = text.match(/[^.!?]+[.!?]+(\s|$)/g) ?? [text];
  let out = '';
  for (const x of sentences) {
    if ((out + x).length > n) break;
    out += x;
  }
  return (out || text.slice(0, n - 3) + '...').trim();
}

export async function removeSample(tx: Tx) {
  await tx.query(`delete from lessons where project_id in (select id from projects where is_sample)`);
  const r = await tx.query(`delete from projects where is_sample`);
  return { removed: r.rowCount ?? 0 };
}

/** For tests: every sample case. */
export const CASES_FOR_TEST = CASES;
