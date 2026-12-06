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
  rules: StarterRule[];
}

export const STARTER_PLAYBOOKS: StarterPlaybook[] = [
  {
    id: 'essentials',
    name: 'Good habits for any project',
    summary: 'Safety rails and working habits that suit every tool and stack.',
    fits: ['Any tool'],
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
    rules: [
      { category: 'integrations', rule: 'Call AI model APIs only from the server, never from browser code, so the API key stays secret.' },
      { category: 'integrations', rule: 'Use the cheapest model that does the job well, and keep the model name in one setting so it is easy to change.' },
      { category: 'integrations', rule: 'Set a maximum response length and a per-user limit on AI calls, so one user cannot run up the bill.' },
      { category: 'integrations', rule: 'When the AI service is slow or down, show a friendly message and let the user try again.' },
      { category: 'ui', rule: 'Stream long AI answers so text appears as it is written instead of after a long wait.' },
      { category: 'guardrail', rule: 'Never send passwords, payment details or other secrets to an AI model.' },
    ],
  },
];

export function findStarter(id: string): StarterPlaybook | undefined {
  return STARTER_PLAYBOOKS.find((s) => s.id === id);
}
