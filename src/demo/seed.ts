// Demo data: a realistic sample account so the dashboard has something to
// show (in DEMO_MODE, in screenshots, and while testing). Running it again
// resets the demo account to the same starting point. It only ever touches
// the demo user's rows.

import crypto from 'node:crypto';
import type { Db, Tx } from '../db.js';
import { withService, withUser } from '../db.js';
import { DEMO_USER_ID } from '../api/auth.js';
import { hashKey } from '../auth/apiKeys.js';
import { createProject, markFixOutcome, saveLesson, saveRule, type Moment, type RuleCategory, type RuleSource } from '../core/memory.js';
import { refreshAlerts } from '../alerts/engine.js';

const DAY = 86_400_000;
/** A second demo person, so the demo shows a team. */
export const DEMO_TEAMMATE_ID = '00000000-0000-4000-8000-00000000d3e1';

interface DemoLesson {
  project: string;
  title: string;
  problem: string;
  error?: string;
  fix: string;
  tags: string[];
  tool: string;
  source: 'mcp' | 'github' | 'replit_md' | 'replit_memory' | 'lovable' | 'sentry' | 'manual';
  daysAgo: number;
  lastSeenDaysAgo?: number;
  timesSeen?: number;
  worked?: number;
  failed?: number;
  extractedBy?: 'manual' | 'ai' | 'rules';
}

const PROJECTS = [
  { name: 'Client Portal', description: 'Login area where clients see invoices and upload files. Built on Replit.', github_repo: 'demo/client-portal' },
  { name: 'Postcard App', description: 'Make and mail a printed postcard from a phone photo. Built on Lovable.', github_repo: null },
  { name: 'Sermon Notes', description: 'Weekly sermon notes and a searchable archive for a small church. Built on Replit.', github_repo: 'demo/sermon-notes' },
];

const LESSONS: DemoLesson[] = [
  {
    project: 'Client Portal', title: 'Login works locally but fails after publishing',
    problem: 'Magic link emails opened the preview URL instead of the published site, so sign-in failed after deploy.',
    error: 'AuthApiError: Invalid Refresh Token: Refresh Token Not Found',
    fix: 'In Supabase > Authentication > URL Configuration, set Site URL to the published .replit.app address and add it to Redirect URLs. Keep the preview URL as an extra redirect.',
    tags: ['supabase', 'supabase-auth', 'deploy'], tool: 'replit', source: 'mcp', daysAgo: 12, lastSeenDaysAgo: 2, timesSeen: 4, worked: 3,
  },
  {
    project: 'Client Portal', title: 'Row-level security blocks inserts from the app',
    problem: 'Uploading a file record failed for signed-in clients.',
    error: 'new row violates row-level security policy for table "documents"',
    fix: 'Add an insert policy: with check (auth.uid() = owner_id), and make sure the app sends owner_id = the signed-in user id. Do not turn RLS off.',
    tags: ['supabase', 'rls', 'database'], tool: 'replit', source: 'github', daysAgo: 20, worked: 2, extractedBy: 'ai',
  },
  {
    project: 'Client Portal', title: 'Stripe webhook signature check fails',
    problem: 'Payments succeeded but invoices never showed as paid.',
    error: 'StripeSignatureVerificationError: No signatures found matching the expected signature for payload',
    fix: 'The webhook route must read the raw body (express.raw) before any JSON parser runs, and STRIPE_WEBHOOK_SECRET must be the secret of this exact endpoint (test and live differ).',
    tags: ['stripe', 'webhooks', 'express'], tool: 'claude', source: 'mcp', daysAgo: 6, worked: 1,
  },
  {
    project: 'Client Portal', title: 'File uploads over 5 MB time out',
    problem: 'Large PDF uploads hung and then failed.',
    error: 'PayloadTooLargeError: request entity too large',
    fix: 'Upload straight from the browser to Supabase Storage with a signed upload URL instead of sending the file through the server.',
    tags: ['supabase', 'storage', 'uploads'], tool: 'replit', source: 'mcp', daysAgo: 9, timesSeen: 3, worked: 0, failed: 3,
  },
  {
    project: 'Client Portal', title: 'Environment variable missing after publish',
    problem: 'App worked in the editor but crashed on the published site.',
    error: "TypeError: Cannot read properties of undefined (reading 'SUPABASE_URL')",
    fix: 'Secrets added in the editor must also be present in the deployment. Open Publishing > Secrets and sync them, then republish.',
    tags: ['env', 'deploy', 'replit'], tool: 'replit', source: 'replit_md', daysAgo: 25, worked: 2, extractedBy: 'rules',
  },
  {
    project: 'Postcard App', title: 'Blank white screen after adding the camera page',
    problem: 'The whole app went blank on iPhone after the camera feature was added.',
    error: "ReferenceError: navigator.mediaDevices is undefined",
    fix: 'Camera access only works on https and in a user gesture. Guard with if (navigator.mediaDevices) and fall back to a file input with accept="image/*" capture.',
    tags: ['camera', 'ios', 'react'], tool: 'lovable', source: 'lovable', daysAgo: 15, worked: 1, extractedBy: 'ai',
  },
  {
    project: 'Postcard App', title: 'Photos upload sideways from iPhone',
    problem: 'Portrait photos came out rotated on the printed postcard.',
    fix: 'Read EXIF orientation and rotate on a canvas before upload (or use createImageBitmap with imageOrientation: "from-image").',
    tags: ['images', 'ios'], tool: 'lovable', source: 'lovable', daysAgo: 18, worked: 1, extractedBy: 'ai',
  },
  {
    project: 'Postcard App', title: 'Supabase query returns nothing for signed-in user',
    problem: 'My postcards list was empty even though rows existed.',
    error: 'PGRST116: JSON object requested, multiple (or no) rows returned',
    fix: 'Use .maybeSingle() instead of .single() and add a select policy using (auth.uid() = user_id).',
    tags: ['supabase', 'rls', 'database'], tool: 'lovable', source: 'mcp', daysAgo: 3, worked: 1,
  },
  {
    project: 'Postcard App', title: 'Address autocomplete key exposed in the browser',
    problem: 'The maps API key was visible in the page source.',
    fix: 'Moved the lookup to a Supabase Edge Function and restricted the key by HTTP referrer.',
    tags: ['security', 'api'], tool: 'lovable', source: 'manual', daysAgo: 160, lastSeenDaysAgo: 160,
  },
  {
    project: 'Sermon Notes', title: 'Search ignores words with apostrophes',
    problem: "Searching for God's grace returned nothing.",
    error: 'syntax error in tsquery: "God\'s grace"',
    fix: 'Use websearch_to_tsquery (or plainto_tsquery) instead of to_tsquery for user-typed search text.',
    tags: ['postgres', 'search'], tool: 'replit', source: 'github', daysAgo: 30, worked: 1, extractedBy: 'rules',
  },
  {
    project: 'Sermon Notes', title: 'Audio player will not seek on Safari',
    problem: 'Skipping ahead in sermon audio restarted from 0 on iPad.',
    fix: 'Serve audio with HTTP range support (Accept-Ranges: bytes). Supabase Storage public URLs support this; the custom proxy route did not.',
    tags: ['audio', 'safari', 'ios'], tool: 'claude', source: 'mcp', daysAgo: 8, worked: 1,
  },
  {
    project: 'Sermon Notes', title: 'Out of memory on the Replit build step',
    problem: 'Deploy failed while building.',
    error: 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory',
    fix: 'Set NODE_OPTIONS=--max-old-space-size=1536 for the build command and remove the unused PDF library from dependencies.',
    tags: ['deploy', 'replit', 'build'], tool: 'replit', source: 'replit_memory', daysAgo: 140, lastSeenDaysAgo: 140, extractedBy: 'rules',
  },
  {
    project: 'Sermon Notes', title: 'TypeError reading sermon date in production',
    problem: 'Sermons without a date crashed the archive page for visitors.',
    error: "TypeError: Cannot read properties of null (reading 'toLocaleDateString')",
    fix: '',
    tags: ['production'], tool: 'sentry', source: 'sentry', daysAgo: 1, timesSeen: 7,
  },
];

const RULES: { rule: string; reason: string | null; project: string | null; category: RuleCategory; source?: RuleSource; tool?: string; applied?: number; draft?: boolean }[] = [
  { rule: 'Use TypeScript for all new code.', reason: null, project: null, category: 'stack', source: 'import', applied: 14 },
  { rule: 'Use Supabase for the database and sign-in. Do not add a second auth provider.', reason: null, project: null, category: 'stack', source: 'import', applied: 9 },
  { rule: 'Put API calls in src/services, one file per outside service.', reason: 'Easier to find and swap later.', project: null, category: 'structure', source: 'agent', tool: 'replit', applied: 6 },
  { rule: 'Name component files in PascalCase (for example UserCard.tsx).', reason: null, project: null, category: 'naming', source: 'import', applied: 5 },
  { rule: 'Use Tailwind with the indigo brand color, rounded cards and large tap targets.', reason: 'Matches the StackMinder look across apps.', project: null, category: 'ui', source: 'agent', tool: 'claude', applied: 11 },
  { rule: 'Use Stripe Checkout (the hosted page), not a custom card form.', reason: null, project: null, category: 'integrations', source: 'starter', applied: 3 },
  { rule: 'Decide whether a payment succeeded from the Stripe webhook, not from the success page.', reason: 'People close the tab before the success page loads.', project: null, category: 'integrations', source: 'starter', applied: 2 },
  { rule: 'Keep the Stripe webhook route above express.json().', reason: 'Signature checks need the raw body.', project: 'Client Portal', category: 'integrations', applied: 2 },
  { rule: 'Test every screen on an iPhone-sized viewport before saying it is done.', reason: 'Most users order postcards from their phone.', project: 'Postcard App', category: 'testing', applied: 4 },
  { rule: 'Never turn off row-level security to make an error go away. Write the missing policy instead.', reason: 'Turning RLS off exposed client data once.', project: null, category: 'guardrail', applied: 1 },
  { rule: 'Ask before changing the database schema or deleting tables.', reason: null, project: null, category: 'guardrail' },
  { rule: 'Send email with Resend from a server route.', reason: 'Found in package.json', project: null, category: 'integrations', source: 'import', draft: true },
  { rule: 'Validate input and API data with zod.', reason: 'Found in package.json', project: null, category: 'stack', source: 'import', draft: true },
];

/**
 * Check activity per tool over the last 30 days, as [days ago, checked?]
 * per work session. Replit checks almost always, Claude sometimes, Lovable
 * rarely (so the Overview shows one green, one amber and one red tool).
 */
const SESSIONS: Record<string, { label: string; project: string; sessions: number; checkEvery: number }> = {
  replit: { label: 'Replit', project: 'Client Portal', sessions: 20, checkEvery: 1.1 },
  claude: { label: 'Claude', project: 'Sermon Notes', sessions: 9, checkEvery: 1.5 },
  lovable: { label: 'Lovable', project: 'Postcard App', sessions: 10, checkEvery: 3.5 },
};

export interface SeedSummary {
  projects: number;
  lessons: number;
  rules: number;
  checkEvents: number;
  alerts: number;
}

/** Create (or reset) the demo account. */
export async function seedDemo(db: Db, userId = DEMO_USER_ID, now = new Date()): Promise<SeedSummary> {
  await withService(db, async (tx) => {
    await tx.query('delete from auth.users where id = $1', [userId]);
    await tx.query(`insert into auth.users (id, email) values ($1, 'demo@stackminder.app')`, [userId]);
    await tx.query(
      `update public.profiles set plan = 'builder', display_name = 'Demo builder', timezone = 'America/New_York' where id = $1`,
      [userId],
    );
  });

  // Fix outcomes are append-only for users, so their dates are set afterwards with service rights.
  const backdate: [string, Date][] = [];
  const summary = await withUser(db, userId, async (tx) => {
    const projectIds = new Map<string, string>();
    for (const p of PROJECTS) projectIds.set(p.name, (await createProject(tx, userId, p)).id);

    for (const [slug, s] of Object.entries(SESSIONS)) {
      // Display-only key rows: the demo account cannot be reached over MCP.
      const fake = `smk_demo_${slug}_${crypto.randomBytes(8).toString('hex')}`;
      await tx.query(
        `insert into api_keys (user_id, label, key_prefix, key_hash, last_used_at) values ($1, $2, $3, $4, $5)`,
        [userId, s.label, fake.slice(0, 12), hashKey(fake), new Date(now.getTime() - DAY)],
      );
    }

    let lessons = 0;
    for (const [i, l] of LESSONS.entries()) {
      const at = new Date(now.getTime() - l.daysAgo * DAY);
      const { lesson } = await saveLesson(tx, userId, {
        projectId: projectIds.get(l.project),
        title: l.title,
        problem: l.problem,
        errorMessage: l.error ?? null,
        fix: l.fix,
        tags: l.tags,
        tool: l.tool,
        source: l.source,
        sourceRef: `demo-${i}`,
        occurredAt: at,
        extractedBy: l.extractedBy ?? (l.source === 'mcp' || l.source === 'manual' ? 'manual' : 'rules'),
      });
      lessons++;
      for (let k = 0; k < (l.worked ?? 0); k++) await markFixOutcome(tx, userId, { lessonId: lesson.id, worked: true, tool: l.tool });
      for (let k = 0; k < (l.failed ?? 0); k++) {
        await markFixOutcome(tx, userId, { lessonId: lesson.id, worked: false, tool: l.tool, notes: 'Still timing out on a 12 MB file.' });
      }
      await tx.query(
        `update lessons set times_seen = $2, last_seen_at = $3, created_at = $4 where id = $1`,
        [lesson.id, l.timesSeen ?? 1, new Date(now.getTime() - (l.lastSeenDaysAgo ?? Math.min(l.daysAgo, 2)) * DAY), at],
      );
      backdate.push([lesson.id, new Date(now.getTime() - Math.max(0, l.daysAgo - 1) * DAY)]);
    }

    for (const r of RULES) {
      const saved = await saveRule(tx, userId, {
        rule: r.rule,
        reason: r.reason,
        projectId: r.project ? projectIds.get(r.project) : null,
        category: r.category,
        source: r.source ?? 'manual',
        tool: r.tool ?? null,
        status: r.draft ? 'draft' : 'active',
        starterId: r.source === 'starter' ? 'replit-supabase-stripe' : null,
      });
      if (r.applied) {
        await tx.query(`update rules set applied_count = $2, last_applied_at = $3 where id = $1`, [saved.id, r.applied, new Date(now.getTime() - 2 * 3_600_000)]);
      }
    }

    let checkEvents = 0;
    const log = async (tool: string, project: string, mcpTool: string, moment: Moment, at: Date, query: string | null, resultCount: number) => {
      await tx.query(
        `insert into check_events (user_id, project_id, tool, mcp_tool, moment, query, result_count, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [userId, projectIds.get(project), tool, mcpTool, moment, query, resultCount, at],
      );
      checkEvents++;
    };
    for (const [tool, s] of Object.entries(SESSIONS)) {
      let nextCheck = 0;
      for (let n = 0; n < s.sessions; n++) {
        // Spread sessions over the last 28 days, newest first, 5+ hours apart.
        const start = new Date(now.getTime() - (n * 28 * DAY) / s.sessions - 3 * 3_600_000);
        const minute = (m: number) => new Date(start.getTime() + m * 60_000);
        const checks = n >= nextCheck;
        if (checks) {
          nextCheck += s.checkEvery;
          await log(tool, s.project, 'get_project_context', 'task_start', minute(0), s.project, 6);
          if (n % 3 === 1) await log(tool, s.project, 'check_playbook', 'before_build', minute(3), 'new settings page', 4);
          if (n % 2 === 0) await log(tool, s.project, 'find_similar_error', 'error', minute(14), 'TypeError: Cannot read properties of undefined', n % 4 === 0 ? 2 : 0);
        }
        if (n % 3 === 0) await log(tool, s.project, 'save_lesson', 'after_fix', minute(40), null, 1);
        else if (!checks) await log(tool, s.project, 'list_rules', 'other', minute(5), null, 2);
      }
    }

    // "Saves": repeat bugs answered from memory and playbook rules followed,
    // spread over the last 4 weeks with a cluster in the last 5 days, so the
    // Overview counter and the Saves card always show a lived-in month.
    // (All through Replit, the demo's "healthy" tool, so Claude and Lovable
    // stay the examples of a tool that checks memory now and then, or rarely.)
    const SAVES: [tool: string, project: string, query: string][] = [
      ['replit', 'Client Portal', 'StripeSignatureVerificationError: No signatures found matching the expected signature'],
      ['replit', 'Postcard App', 'new row violates row-level security policy for table "orders"'],
      ['replit', 'Sermon Notes', 'TypeError: Cannot read properties of undefined (reading \'map\')'],
      ['replit', 'Client Portal', 'Error: Invalid API key provided: sk_test_****'],
      ['replit', 'Postcard App', 'Failed to fetch: CORS policy blocked the request'],
      ['replit', 'Sermon Notes', 'Hydration failed because the initial UI does not match'],
    ];
    for (let i = 0; i < 18; i++) {
      const [tool, project, query] = SAVES[i % SAVES.length];
      const daysAgo = i < 8 ? (i * 0.6) : 5 + (i - 8) * 2.2;
      const at = new Date(now.getTime() - daysAgo * DAY - (i + 1) * 3_600_000);
      await log(tool, project, 'find_similar_error', 'error', at, query, 1 + (i % 2));
      if (i % 2 === 0) await log(tool, project, 'report_playbook_use', 'before_build', new Date(at.getTime() - 20 * 60_000), 'followed playbook', 1);
    }

    return { projects: PROJECTS.length, lessons, rules: RULES.length, checkEvents };
  });
  await withService(db, async (tx) => {
    for (const [lessonId, at] of backdate) {
      await tx.query('update fix_outcomes set created_at = $2 where lesson_id = $1 and user_id = $3', [lessonId, at, userId]);
    }
  });
  // A small team: the demo builder shares Client Portal with one teammate.
  await withService(db, async (tx) => {
    await tx.query('delete from auth.users where id = $1', [DEMO_TEAMMATE_ID]);
    await tx.query(`insert into auth.users (id, email) values ($1, 'sam@demo.stackminder.app')`, [DEMO_TEAMMATE_ID]);
    await tx.query(`update profiles set display_name = 'Sam (demo teammate)' where id = $1`, [DEMO_TEAMMATE_ID]);
    const team = (
      await tx.query(
        `insert into teams (name, owner_id, plan, seats, subscription_status) values ('Riverside Studio', $1, 'team', 3, 'active') returning id`,
        [userId],
      )
    ).rows[0].id;
    await tx.query(`insert into team_members (team_id, user_id, role) values ($1, $2, 'owner'), ($1, $3, 'member')`, [team, userId, DEMO_TEAMMATE_ID]);
    const portal = (await tx.query(`update projects set team_id = $1 where user_id = $2 and name = 'Client Portal' returning id`, [team, userId])).rows[0].id;
    await tx.query(
      `insert into lessons (user_id, project_id, title, problem, fix, tags, tool, source, occurred_at, last_seen_at)
       values ($1, $2, 'Invoice PDF shows the wrong currency', 'Invoices for Canadian clients showed US dollars.',
               'Pass the client''s currency to Intl.NumberFormat instead of the default; store currency on the client record.',
               '{pdf,invoices,i18n}', 'claude', 'mcp', $3, $3)`,
      [DEMO_TEAMMATE_ID, portal, new Date(now.getTime() - 4 * DAY)],
    );
  });

  const alerts = await withUser(db, userId, (tx) => refreshAlerts(tx, userId, now));
  return { ...summary, alerts };
}

/** In DEMO_MODE, create the demo account on first start. */
export async function ensureDemoAccount(db: Db, tx?: Tx): Promise<boolean> {
  const q = tx ?? db;
  const r = await q.query('select 1 from public.projects where user_id = $1 limit 1', [DEMO_USER_ID]);
  if (r.rowCount) return false;
  await seedDemo(db);
  return true;
}
