// Ready-made starter playbooks. A user picks one with a single tap and its
// rules join their playbook (for all projects, or for one project). Rules are
// plain sentences an AI agent can follow and a non-programmer can read.
// They can be edited or deleted afterwards like any other rule.

import type { RuleCategory } from '../core/memory.js';

export interface StarterRule {
  rule: string;
  category: RuleCategory;
  reason?: string;
}

export interface StarterPlaybook {
  id: string;
  name: string;
  /** One line for the dashboard card. */
  summary: string;
  /** Which tools it suits, shown as tags. */
  fits: string[];
  /**
   * What it is for, used to recommend it: tool ids (lovable, bolt, replit,
   * cursor, claude-code...) and stack ids (supabase, stripe, nextjs...).
   * 'any' suits everyone.
   */
  match: string[];
  rules: StarterRule[];
}

export const STARTER_PLAYBOOKS: StarterPlaybook[] = [
  {
    id: 'essentials',
    name: 'Good habits for any project',
    summary: 'Safety rails and working habits that suit every tool and stack.',
    fits: ['Any tool'],
    match: ['any'],
    rules: [
      { category: 'guardrail', rule: 'Never put API keys, passwords or tokens in the code. Keep them in the tool\'s Secrets or environment variables.', reason: 'Keys in code end up public and get abused.' },
      { category: 'guardrail', rule: 'Ask before deleting data, dropping tables or changing the database structure.' },
      { category: 'guardrail', rule: 'Never turn off a security check (row-level security, auth, CORS, webhook signatures) to make an error go away. Fix the cause instead.' },
      { category: 'workflow', rule: 'Before building anything bigger than a small fix, say in plain words what you plan to change and which files you will touch.' },
      { category: 'workflow', rule: 'Make one change at a time and check it works before starting the next.' },
      { category: 'workflow', rule: 'When you finish, explain what changed in plain language, without jargon.' },
      { category: 'ui', rule: 'Every screen must work on a phone and an iPad as well as a laptop.' },
      { category: 'ui', rule: 'Show a friendly message when something fails, never a raw error or a blank screen.' },
    ],
  },
  {
    id: 'replit-supabase-stripe',
    name: 'Replit + Supabase + Stripe',
    summary: 'A web app built in Replit, with Supabase for sign-in and data and Stripe for payments.',
    fits: ['Replit'],
    match: ['replit', 'supabase', 'stripe'],
    rules: [
      { category: 'stack', rule: 'Use TypeScript for all new code.' },
      { category: 'stack', rule: 'Use Supabase for the database, sign-in and file storage. Do not add a second database or auth provider.' },
      { category: 'stack', rule: 'Keep all keys in Replit Secrets and read them from environment variables.' },
      { category: 'stack', rule: 'The server must listen on 0.0.0.0 and on the port in the PORT environment variable, so Replit previews and deployments can reach it.' },
      { category: 'structure', rule: 'Keep server code and browser code in separate folders, and put shared types in one shared place.' },
      { category: 'structure', rule: 'Keep replit.md up to date with what the app does, how it is organized and any decisions that matter.' },
      { category: 'integrations', rule: 'Turn on row-level security for every Supabase table and add policies before storing user data.', reason: 'Without it, any signed-in user can read every row.' },
      { category: 'integrations', rule: 'Only the Supabase publishable (anon) key may be used in browser code. The secret (service_role) key stays on the server.' },
      { category: 'integrations', rule: 'Make database changes as SQL migration files saved in the project, not by hand in the Supabase dashboard.' },
      { category: 'integrations', rule: 'Use Stripe Checkout (Stripe\'s hosted payment page) rather than building a custom card form.' },
      { category: 'integrations', rule: 'Decide whether a payment succeeded from the Stripe webhook, not from the success page.', reason: 'People close the tab before the success page loads.' },
      { category: 'integrations', rule: 'Verify every Stripe webhook signature using the raw request body (register the webhook route before any JSON body parser).' },
      { category: 'integrations', rule: 'Use Stripe test mode keys until launch, and keep the Stripe secret key on the server only.' },
    ],
  },
  {
    id: 'lovable-supabase',
    name: 'Lovable + Supabase',
    summary: 'Lovable\'s usual stack: React, Tailwind and shadcn/ui on the front, Supabase behind it.',
    fits: ['Lovable'],
    match: ['lovable', 'supabase'],
    rules: [
      { category: 'stack', rule: 'Use React with TypeScript, Vite, Tailwind CSS and shadcn/ui components. Do not add another UI library.' },
      { category: 'stack', rule: 'Use Supabase for the database, sign-in, storage and server functions (Edge Functions).' },
      { category: 'structure', rule: 'Put pages in src/pages, reusable pieces in src/components, and hooks in src/hooks.' },
      { category: 'naming', rule: 'Name React components and their files in PascalCase (for example UserCard.tsx) and hooks starting with "use".' },
      { category: 'ui', rule: 'Use the existing shadcn/ui components and the theme colors from the Tailwind config instead of new one-off styles.' },
      { category: 'ui', rule: 'Design mobile first, then check the layout on tablet and desktop.' },
      { category: 'integrations', rule: 'Turn on row-level security for every Supabase table and add policies before storing user data.', reason: 'Without it, any signed-in user can read every row.' },
      { category: 'integrations', rule: 'Call paid or secret APIs (Stripe, OpenAI, email) from a Supabase Edge Function, never from browser code.' },
      { category: 'integrations', rule: 'Keep secret keys in Supabase secrets, never in the code or in Lovable chat.' },
    ],
  },
  {
    id: 'nextjs-vercel',
    name: 'Next.js on Vercel',
    summary: 'A Next.js app with the App Router and Tailwind, hosted on Vercel.',
    fits: ['Claude Code', 'Grok Build (Cursor)', 'ChatGPT', 'Claude'],
    match: ['nextjs', 'vercel', 'cursor', 'claude-code', 'codex'],
    rules: [
      { category: 'stack', rule: 'Use Next.js with the App Router, TypeScript and Tailwind CSS.' },
      { category: 'stack', rule: 'Use pnpm for packages and keep a single lockfile.' },
      { category: 'structure', rule: 'Put routes in app/, reusable components in components/, and server-only helpers in lib/.' },
      { category: 'structure', rule: 'Use Server Components by default. Add "use client" only to components that need the browser (state, effects, event handlers).' },
      { category: 'naming', rule: 'Name files and folders in kebab-case (for example user-card.tsx) and export components in PascalCase.' },
      { category: 'integrations', rule: 'Secret keys are read only in server code. Only values meant to be public may start with NEXT_PUBLIC_.' },
      { category: 'integrations', rule: 'Handle form submissions with Server Actions or route handlers, and validate every input on the server.' },
      { category: 'testing', rule: 'Run the type check and the build before saying a change is done.' },
    ],
  },
  {
    id: 'ai-features',
    name: 'Apps with AI features',
    summary: 'For apps that call OpenAI, Claude or another AI model.',
    fits: ['Any tool'],
    match: ['ai'],
    rules: [
      { category: 'integrations', rule: 'Call AI model APIs only from the server, never from browser code, so the API key stays secret.' },
      { category: 'integrations', rule: 'Use the cheapest model that does the job well, and keep the model name in one setting so it is easy to change.' },
      { category: 'integrations', rule: 'Set a maximum response length and a per-user limit on AI calls, so one user cannot run up the bill.' },
      { category: 'integrations', rule: 'When the AI service is slow or down, show a friendly message and let the user try again.' },
      { category: 'ui', rule: 'Stream long AI answers so text appears as it is written instead of after a long wait.' },
      { category: 'guardrail', rule: 'Never send passwords, payment details or other secrets to an AI model.' },
    ],
  },
  {
    id: 'nextjs-supabase-stripe',
    name: 'Next.js + Supabase + Stripe',
    summary: 'The classic SaaS stack: Next.js on Vercel, Supabase for sign-in and data, Stripe for subscriptions.',
    fits: ['Claude Code', 'Cursor', 'Codex', 'Bolt', 'v0'],
    match: ['nextjs', 'supabase', 'stripe', 'vercel'],
    rules: [
      { category: 'stack', rule: 'Use Next.js with the App Router and TypeScript, Supabase for the database and sign-in, and Stripe for payments. Do not add a second database, auth or payments provider.' },
      { category: 'structure', rule: 'Make two Supabase clients: one for the browser (publishable key) and one for the server that reads the user\'s session from cookies. Never import the server one into client components.' },
      { category: 'structure', rule: 'Keep the Stripe client and price ids in one server-only file (for example lib/stripe.ts), and refer to prices by name, not by pasting ids around the code.' },
      { category: 'integrations', rule: 'Turn on row-level security for every Supabase table and add policies before storing user data.', reason: 'Without it, any signed-in user can read every row.' },
      { category: 'integrations', rule: 'Check who is signed in on the server (in the route handler or Server Action) before reading or changing their data. Hiding a button is not security.' },
      { category: 'integrations', rule: 'Create Stripe Checkout and Customer Portal sessions in a server route, and save the Stripe customer id on the user\'s row in Supabase.' },
      { category: 'integrations', rule: 'Receive Stripe webhooks in a route handler that reads the raw body (await request.text()) and verifies the signature before doing anything.', reason: 'Parsing the body as JSON first breaks the signature check.' },
      { category: 'integrations', rule: 'Update the user\'s plan only from webhook events (checkout.session.completed, customer.subscription.updated and .deleted), and make the handler safe to run twice for the same event.' },
      { category: 'integrations', rule: 'Write the Supabase service_role key and Stripe secret key only in server code and Vercel environment variables, never with a NEXT_PUBLIC_ prefix.' },
      { category: 'integrations', rule: 'Make database changes as SQL migration files in the project (supabase/migrations), not by hand in the dashboard.' },
      { category: 'testing', rule: 'Test payments with Stripe test mode and the Stripe CLI (stripe listen) before switching to live keys.' },
    ],
  },
  {
    id: 'bolt-supabase',
    name: 'Bolt + Supabase',
    summary: 'Bolt\'s usual web stack: Vite, React and Tailwind, with Supabase behind it.',
    fits: ['Bolt'],
    match: ['bolt', 'supabase'],
    rules: [
      { category: 'stack', rule: 'Use React with TypeScript, Vite and Tailwind CSS. Do not switch frameworks in the middle of the project.' },
      { category: 'stack', rule: 'Use Supabase for the database and sign-in. Read its URL and publishable key from VITE_ environment variables in the .env file.' },
      { category: 'structure', rule: 'Put pages in src/pages, reusable pieces in src/components, and all Supabase calls in src/lib so they are easy to find.' },
      { category: 'integrations', rule: 'Turn on row-level security for every Supabase table and add policies before storing user data.', reason: 'Without it, any signed-in user can read every row.' },
      { category: 'integrations', rule: 'Anything that needs a secret key (payments, email, AI) runs in a Supabase Edge Function, never in the browser code.', reason: 'Everything in a Vite app is visible to visitors, including VITE_ variables.' },
      { category: 'integrations', rule: 'Make database changes as SQL migration files saved in the project, so the database can be rebuilt.' },
      { category: 'workflow', rule: 'Fix the first error in the terminal or preview before moving on, and do not rewrite files that are unrelated to the request.' },
      { category: 'ui', rule: 'Design mobile first and check every page on a phone-sized screen.' },
    ],
  },
  {
    id: 'expo-supabase',
    name: 'Mobile app: Expo + Supabase',
    summary: 'An iPhone and Android app built with Expo (React Native), with Supabase for sign-in and data.',
    fits: ['Bolt', 'Replit', 'Claude Code', 'Cursor'],
    match: ['expo', 'mobile', 'supabase'],
    rules: [
      { category: 'stack', rule: 'Use Expo with TypeScript and Expo Router for screens. Prefer Expo libraries over adding native code.' },
      { category: 'structure', rule: 'Put screens in app/, shared components in components/, and data calls in lib/.' },
      { category: 'integrations', rule: 'Keep the user\'s session in secure storage (expo-secure-store), not in plain AsyncStorage, when it holds tokens.' },
      { category: 'integrations', rule: 'Only the Supabase publishable key goes in the app. The app can be unpacked, so treat everything in it as public.' },
      { category: 'integrations', rule: 'Turn on row-level security for every Supabase table and add policies before storing user data.' },
      { category: 'integrations', rule: 'Put payments, email and AI calls behind a Supabase Edge Function. In-app purchases must use the App Store and Google Play billing rules.' },
      { category: 'ui', rule: 'Respect the safe area (notch and home bar) on every screen and keep tap targets at least 44 points.' },
      { category: 'testing', rule: 'Check each change on a real phone with Expo Go or a development build, not only in the web preview.' },
    ],
  },
  {
    id: 'firebase-web',
    name: 'Firebase app',
    summary: 'A web app on Firebase: Authentication, Firestore and Cloud Functions.',
    fits: ['Any tool'],
    match: ['firebase'],
    rules: [
      { category: 'stack', rule: 'Use Firebase Authentication, Firestore and Cloud Functions. Do not add a second database.' },
      { category: 'integrations', rule: 'Write Firestore security rules for every collection before launch. Never ship the "allow read, write: if true" test rules.', reason: 'Test-mode rules let anyone read and delete all data.' },
      { category: 'integrations', rule: 'Rules must check request.auth.uid against the owner of the document, not just that someone is signed in.' },
      { category: 'integrations', rule: 'Secret keys (Stripe, email, AI) live in Cloud Functions secrets, never in the web app config.' },
      { category: 'integrations', rule: 'Turn on App Check for Firestore and Functions once the app is live.' },
      { category: 'structure', rule: 'Keep Firestore reads and writes in one data folder, and keep the security rules file in the project with the code.' },
      { category: 'testing', rule: 'Test security rules with the Firebase emulator before deploying them.' },
    ],
  },
  {
    id: 'clerk-auth',
    name: 'Sign-in with Clerk',
    summary: 'Rules for apps that use Clerk for sign-up, sign-in and user accounts.',
    fits: ['Any tool'],
    match: ['clerk'],
    rules: [
      { category: 'integrations', rule: 'Use Clerk\'s ready-made sign-in and user components instead of building your own forms.' },
      { category: 'integrations', rule: 'Protect pages and API routes with Clerk\'s server-side helpers, and check the user id on the server before returning their data.' },
      { category: 'integrations', rule: 'Keep the Clerk secret key on the server only. Only the publishable key may appear in browser code.' },
      { category: 'integrations', rule: 'Store your own user data keyed by the Clerk user id, and keep it in sync with Clerk webhooks (verify the webhook signature).' },
      { category: 'integrations', rule: 'When using Clerk with Supabase, use Clerk\'s Supabase integration so row-level security policies can read the Clerk user id.' },
    ],
  },
  {
    id: 'python-fastapi',
    name: 'Python API: FastAPI + Postgres',
    summary: 'A Python back end with FastAPI and a Postgres database.',
    fits: ['Replit', 'Claude Code', 'Cursor', 'Codex'],
    match: ['python', 'fastapi'],
    rules: [
      { category: 'stack', rule: 'Use Python 3 with FastAPI, Pydantic models for every request and response, and Postgres for data.' },
      { category: 'stack', rule: 'Pin dependencies in one file (pyproject.toml or requirements.txt) and use a virtual environment.' },
      { category: 'structure', rule: 'Keep routes in app/routers, database models in app/models, and settings in one settings module that reads environment variables.' },
      { category: 'naming', rule: 'Use snake_case for files, functions and variables, and PascalCase for classes and Pydantic models.' },
      { category: 'integrations', rule: 'Change the database only through migrations (Alembic), never by editing tables by hand.' },
      { category: 'integrations', rule: 'Use parameterized queries or the ORM. Never build SQL by joining strings with user input.' },
      { category: 'testing', rule: 'Add a pytest test for each new endpoint and run the tests before saying a change is done.' },
    ],
  },
  {
    id: 'launch-ready',
    name: 'Ready to launch',
    summary: 'The things people forget before real users arrive: errors, backups, emails, legal pages and SEO.',
    fits: ['Any tool'],
    match: ['any', 'launch'],
    rules: [
      { category: 'workflow', rule: 'Before launch, make sure errors in the live app are reported somewhere (an error tracker or the host\'s logs) and someone gets an alert.' },
      { category: 'workflow', rule: 'Turn on daily database backups and check that one can be restored.' },
      { category: 'integrations', rule: 'Send emails (sign-up, password reset, receipts) from your own domain with SPF and DKIM set up, so they do not land in spam.' },
      { category: 'ui', rule: 'Every page has a real title and description, and the app has a favicon and a share image.' },
      { category: 'ui', rule: 'Add privacy policy and terms pages, linked from the footer and the sign-up form.' },
      { category: 'guardrail', rule: 'Use separate test and live keys (Stripe, email, database). Never test against live customer data.' },
      { category: 'guardrail', rule: 'Rate-limit sign-up, sign-in, password reset and anything that sends email or calls a paid API.' },
    ],
  },
];

export function findStarter(id: string): StarterPlaybook | undefined {
  return STARTER_PLAYBOOKS.find((s) => s.id === id);
}

/** Ids people pick in the setup wizard: tools they build with and what is in their stack. */
export const WIZARD_TOOLS = ['lovable', 'bolt', 'replit', 'cursor', 'claude-code', 'codex', 'claude', 'chatgpt', 'v0', 'other'] as const;
export const WIZARD_STACK = ['supabase', 'stripe', 'nextjs', 'firebase', 'clerk', 'ai', 'expo', 'python', 'vercel'] as const;

/**
 * Starter playbooks that fit what someone builds with, best first. "Good
 * habits for any project" always comes first; then the ones that match the
 * most of their tools and stack. Returns ids.
 */
const GATES = new Set(['lovable', 'bolt', 'replit', 'nextjs', 'expo', 'mobile', 'python', 'fastapi', 'firebase', 'clerk', 'ai']);

export function recommendStarters(tools: string[], stack: string[], limit = 3): string[] {
  const want = new Set([...tools, ...stack].map((x) => x.toLowerCase()));
  const scored = STARTER_PLAYBOOKS.filter((s) => s.id !== 'essentials' && s.id !== 'launch-ready')
    .map((s) => {
      const hits = s.match.filter((m) => want.has(m)).length;
      // A playbook for one tool or framework (Lovable, Next.js, Expo...) only fits people who use it.
      const gates = s.match.filter((m) => GATES.has(m));
      const fits = !gates.length || gates.some((g) => want.has(g));
      return { id: s.id, score: fits ? hits + hits / s.match.length : 0 };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  return ['essentials', ...scored.map((x) => x.id)].slice(0, limit);
}
