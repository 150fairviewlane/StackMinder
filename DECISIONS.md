# DejaFixed build decisions

Every assumption made during the unattended Phase 1 build, and why.
Newest pieces are at the bottom of each section.

## General

- **Built in Claude's workspace, not pushed anywhere.** Dave will create `150fairviewlane/dejafixed` and ask for a push.
- **One Node.js + TypeScript app does everything:** MCP server, dashboard, API, Stripe webhook and the weekly jobs. Replit runs one process well, and one app is one thing to publish.
- **TypeScript runs directly with `tsx`, no build step.** One less thing to break on Replit. `npm start` runs `tsx src/index.ts`.
- **MCP SDK v2 (`@modelcontextprotocol/server`)** is the current stable line. It still accepts older clients (protocol versions back to 2024-11-05), which matters because Replit, Lovable and others may lag.
- **Database connection secret is `SUPABASE_DB_URL`, not `DATABASE_URL`.** Replit sets `DATABASE_URL` itself when you add a Replit database, which would silently point DejaFixed at the wrong place. `DATABASE_URL` is still accepted as a fallback.
- **Use Supabase's "Session pooler" connection string.** Supabase's direct connection is IPv6-only and Replit does not support IPv6.

## 1. Database schema and row-level security

- **One file, `db/schema.sql`, safe to run repeatedly.** It can be pasted into the Supabase SQL editor or run with `npm run db:setup`. The app also applies it on first start if the tables are missing.
- **The server enforces row-level security for itself.** For each request it switches to Supabase's `authenticated` role with the user's id (`set local role authenticated` + JWT claims). So the same policies protect the MCP server, the dashboard and Supabase's own API. A bug in app code still cannot leak one user's data to another.
- **Users cannot change their own plan.** Only `display_name`, `digest_opt_in` and `timezone` on `profiles` are writable by users; plans are written by the Stripe webhook.
- **Third-party tokens (GitHub, Lovable, Sentry) live in `integration_secrets`,** encrypted by the app with `ENCRYPTION_KEY`, and signed-in users have no access to that table at all.
- **API keys for AI tools are stored only as SHA-256 hashes.** The full key is shown once.
- **Lessons store a summary (title, problem, normalized error, fix), never raw logs,** as the brief's cost guardrails require.
- **Search v1 is Postgres full-text search plus trigram similarity** (`pg_trgm`, which Supabase includes) on the normalized error text. Any word may match (OR, not AND), because real error messages vary in small ways. Results are boosted for the current project and for fixes that held, and demoted when a fix failed more than it worked.
- **Local tests use a small "Supabase shim"** (`db/local/supabase-shim.sql`) that recreates `auth.users`, `auth.uid()` and the Supabase roles on plain Postgres. It must not be run on Supabase.

## 2. MCP server, tools and check logging

- **Seven tools:** the six in the brief (`save_lesson`, `find_similar_error`, `get_project_context`, `list_rules`, `save_rule`, `mark_fix_outcome`) plus `list_projects`, so an agent can find the right project name instead of creating near-duplicates like "recipe-app" and "Recipe App".
- **Tool descriptions carry the "when to check" instruction** (start of task, on an error, after a fix), and the server sends the same guidance as MCP server instructions.
- **Every tool call is logged in `check_events`** with the calling tool (replit, claude...), the moment (task_start / error / after_fix / other) and how many results came back. This feeds the check-rate panel.
- **Authentication: one personal access key per AI tool** (`dfx_...`), created on the Setup page. The key can go in an `Authorization: Bearer` header or in the URL (`/mcp/dfx_...`), because Claude and ChatGPT custom connectors only take a URL plus OAuth, and OAuth is a bigger job. The key in the URL is a trade-off: treat the URL like a password. A proper OAuth login is listed as follow-up work.
- **The tool name comes from the key's label** (a key named "Replit" logs as `replit`), optionally overridden with `?tool=` on the URL.
- **Stateless HTTP.** Each request builds a fresh MCP server instance. Nothing is held in memory between requests, which suits Replit (restarts, autoscale).
- **Near-duplicate lessons are merged** (same project, error signatures more than 85% similar): `times_seen` goes up and the newest fix is kept.
- **Projects are matched by name, ignoring case,** and created automatically the first time a lesson is saved for them (within plan limits).
- **Plan limits:** Free is exactly the brief (1 project, 2 tools, 500 memories). Paid limits were not in the brief, so I chose fair-use caps: Builder and Founding get unlimited projects and tools and 10,000 memories; Pro and Team get 50,000. Easy to change in `src/plans.ts`.
- **All features are on every plan;** plans differ only by limits. The brief did not say which features are paid-only.
- **Weak search matches are dropped** (score under 0.02) so agents are not distracted by noise. Up to 3 matches are returned for an error.

## 3. GitHub importer

- **A commit counts as a fix if its message says so** (fix, bug, error, crash, resolve, revert, failing...). Merge commits are skipped. Feature commits are ignored, so memory is not filled with "add dark mode".
- **Cost guardrails:** at most 300 commits are listed and at most 60 fix commits have their diff fetched per import. Diffs are cut to 2,500 characters and lockfiles, images and Replit config files are left out. Diffs are used only during extraction and never stored.
- **Import window is 90 days by default** (`IMPORT_WINDOW_DAYS`, 1 to 90), matching the brief's 60 to 90 day guardrail.
- **replit.md is split into sections and only "lesson-like" sections are kept** (headings mentioning known issues, gotchas, fixes, notes, decisions, preferences and similar). Sections like "Stack" or "Overview" are context, not lessons.
- **`.agents/memory/` files are read from the repository tree in one call** (`git/trees?recursive=1`), up to 100 files.
- **Commits by Replit Agent are tagged with tool `replit`,** everything else `github`.
- **GitHub access uses a fine-grained personal access token** pasted on the Integrations page, stored encrypted (AES-256-GCM, key from `ENCRYPTION_KEY`). A "Sign in with GitHub" OAuth app is easier for non-technical users but needs an app registered by Dave; listed as follow-up.
- **No new dependency for GitHub;** a small fetch-based client (`src/integrations/github.ts`) is enough and is easy to test against a fake GitHub (`tests/helpers/fake-github.ts`).
- **Each imported item has a stable reference** (repo@sha, file path + content hash), so running an import twice never creates duplicates.

## 4. Lesson extraction (AI with rule-based fallback)

- **Model: Claude Haiku 5.5 (`claude-haiku-5-5`),** the cheapest current Claude model ($0.10 / $0.50 per million tokens), as the brief asks for "the cheapest small model". Changeable with `EXTRACTION_MODEL`. Effort is set to `low`.
- **Official Anthropic SDK with structured outputs** (`messages.parse` + a Zod schema), so the model must return valid JSON in the expected shape. No hand-parsing of model text.
- **Batches of 20 items per model call,** never one call per message. A 90-day import of a busy repo is usually 1 to 4 calls, far under a cent.
- **Items already imported are skipped before extraction,** so re-running an import costs nothing.
- **Imported text is treated as data.** The model is told never to follow instructions inside commits, notes or chat logs.
- **If the model call fails or refuses, that batch falls back to the rule-based extractor,** so an import never fails because of the AI.
- **Rule-based extractor (no key needed):** commit messages become the title (with "fix:" prefixes removed), "Fix:" / "Solution:" lines and a short diff summary become the fix; notes with "Problem:" / "Fix:" labels become one lesson; note sections made of bullets become one lesson per bullet; tags are guessed from keywords (supabase, auth, stripe, vite...).
- **Feature commits, refactors and version bumps are dropped by the AI** (`is_lesson: false`). The rules extractor cannot judge this, so it relies on the importer's "looks like a fix" filter.
- **Known gap:** when an imported item merges into an existing near-duplicate lesson, its reference is not recorded, so that one item is re-read on the next import (merged again, no duplicate). Cheap with rules, a fraction of a cent with AI. Fine for v1.

## 5. Dashboard (iPad-friendly)

- **Plain HTML, CSS and JavaScript, no build step and no framework.** Fewer moving parts on Replit, loads fast on an iPad, and nothing to compile. The look follows the demo landing page (Inter + Space Grotesk, indigo `#4338CA`, slate text, rounded cards).
- **iPad first:** every button and field is at least 44px tall, layouts wrap to one column on narrow screens, the nav scrolls sideways, and "copy" falls back to the old copy method when Safari blocks the clipboard API.
- **Sign-in is Supabase email sign-in (magic link + 6-digit code).** No passwords to forget. The code option matters on iPad, where the email link can open in a different browser than the one you started in.
- **The Supabase browser library is served by the app itself** (`/vendor/supabase.js` from the installed npm package) rather than from a CDN, so the dashboard does not depend on a third-party script host.
- **The server checks each dashboard token with Supabase** (`/auth/v1/user`) and caches the answer for 60 seconds. This works with both old and new Supabase signing keys, with no JWT secret to copy.
- **Lesson text is always inserted as text, never as HTML,** because lessons can come from imported commits and chat logs (prevents script injection).
- **Demo mode (`DEMO_MODE=true`) lets anyone open the dashboard as the demo user** without signing in, so the dashboard can be seen with sample data before Supabase Auth is set up. Off by default; turn it off before inviting anyone.
- **Check rate definition.** DejaFixed only sees calls to itself, not the agent's tasks, so calls are grouped into work sessions (a 2-hour gap starts a new one). A session is "checked" if the agent read memory in it (`get_project_context` or `find_similar_error`). Rate = checked sessions / all sessions over 30 days. Healthy is 80%+, "needs a nudge" 50 to 79%, "rarely checks" under 50%, "Off" after 14 days of silence. This is a reasonable proxy for v1; Dave's week of real use will show whether it matches reality.
- **"Fix it" walks the brief's ladder one step at a time** (reconnect, reinstall instruction, stronger wording, push mode, context pack, habit nudge) and remembers the step per tool. From step 3 on, the setup page hands out the stronger instruction.
- **Imports run in the background;** the dashboard says "Import started" and shows the result in the project page.
- **Deleting a project keeps its lessons** under "All projects" (lessons are worth more than the project grouping).
- **Tool setup steps for Replit, Claude, ChatGPT, Lovable, Cursor and Claude Code are written from each product's current settings layout as best known. Menu names change often: needs a live check.**
