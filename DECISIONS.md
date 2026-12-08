# StackMinder build decisions

Every assumption made during the unattended Phase 1 build, and why.
Newest pieces are at the bottom of each section.

## General

- **Built in Claude's workspace, not pushed anywhere.** Dave will create `150fairviewlane/stackminder` and ask for a push.
- **One Node.js + TypeScript app does everything:** MCP server, dashboard, API, Stripe webhook and the weekly jobs. Replit runs one process well, and one app is one thing to publish.
- **TypeScript runs directly with `tsx`, no build step.** One less thing to break on Replit. `npm start` runs `tsx src/index.ts`.
- **MCP SDK v2 (`@modelcontextprotocol/server`)** is the current stable line. It still accepts older clients (protocol versions back to 2024-11-05), which matters because Replit, Lovable and others may lag.
- **Database connection secret is `SUPABASE_DB_URL`, not `DATABASE_URL`.** Replit sets `DATABASE_URL` itself when you add a Replit database, which would silently point StackMinder at the wrong place. `DATABASE_URL` is still accepted as a fallback.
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
- **Check rate definition.** StackMinder only sees calls to itself, not the agent's tasks, so calls are grouped into work sessions (a 2-hour gap starts a new one). A session is "checked" if the agent read memory in it (`get_project_context` or `find_similar_error`). Rate = checked sessions / all sessions over 30 days. Healthy is 80%+, "needs a nudge" 50 to 79%, "rarely checks" under 50%, "Off" after 14 days of silence. This is a reasonable proxy for v1; Dave's week of real use will show whether it matches reality.
- **"Fix it" walks the brief's ladder one step at a time** (reconnect, reinstall instruction, stronger wording, push mode, context pack, habit nudge) and remembers the step per tool. From step 3 on, the setup page hands out the stronger instruction.
- **Imports run in the background;** the dashboard says "Import started" and shows the result in the project page.
- **Deleting a project keeps its lessons** under "All projects" (lessons are worth more than the project grouping).
- **Tool setup steps for Replit, Claude, ChatGPT, Lovable, Cursor and Claude Code are written from each product's current settings layout as best known. Menu names change often: needs a live check.**

## 6. Alerts engine and weekly digest

- **Five alert kinds,** each with a dedupe key so the same warning is never raised twice and dismissed alerts stay dismissed:
  - *Recurring error:* a lesson seen 3+ times in 30 days (raised again at 5 and 10).
  - *Fix not holding:* a remembered fix failed at least twice and more often than it worked.
  - *Fix not yet applied (sibling projects):* a fix from the last 30 days in project A, where project B shares a specific technology tag (stripe, supabase, resend...) and has no similar lesson. Generic tags like "api" or "react" do not count. At most 5 per run.
  - *Outdated note:* a lesson nobody has needed or confirmed in 120+ days. The brief's example ("memory says Checkout but commits moved to Elements") needs AI comparison of new commits against old lessons; the age-based version is the safe v1. Smarter detection is follow-up work.
  - *Tool stopped checking memory:* check rate under 50%, or silent for 14+ days. Raised at most once a week per tool.
- **Ranking "by what it is costing you":** fixes that do not hold first, then recurring errors, sibling fixes, check-rate problems, outdated notes. No dollar estimates, because StackMinder cannot see real credit spend; the digest reports facts (errors answered from memory, checks, new lessons, fixes that held).
- **Weekly digest goes out on Mondays from 13:00 UTC** (8 AM Eastern in winter, 9 AM in summer), at most once per user per week, only if the user opted in and had any activity or alerts. Built as a table-based HTML email (works in Gmail and Apple Mail) plus a plain-text version. All lesson text is escaped.
- **Email provider: Resend** (one HTTP call, simple API key, free tier). Without `RESEND_API_KEY`, digests are still built and stored (an outbox) and can be previewed from the Account page. **Needs live check** with a real Resend key and a verified sending domain.
- **Scheduling:** an in-process hourly timer (for always-on deployments), plus `POST /internal/cron?task=alerts|digest` protected by `CRON_SECRET` for Replit Scheduled Deployments or any cron service, because autoscale deployments sleep and timers do not fire.

## 7. Context pack

- **Markdown, because every chat box renders or tolerates it.** Sections: project rules (including "all projects" rules), known problems with the fixes that worked, and two lines on how to use it.
- **Best lessons first:** fixes that held (weighted 3x), then how often a problem was seen, then recency. Lessons with no fix are left out.
- **Includes related lessons from other projects** that share a tag with this project (marked "from Budget"), since cross-project memory is the product's point. Fixes that failed more than they worked are never shared across projects.
- **Size cap of about 12,000 characters** (roughly 3,000 tokens). Lessons are trimmed from the bottom until it fits, so it pastes cleanly into Grok, Gemini or a phone.
- **Same renderer is reused by push mode** for the section written into replit.md / AGENTS.md.

## 8. Push mode via GitHub pull request

- **Targets: replit.md, AGENTS.md and CLAUDE.md,** chosen per push on the project page. replit.md for Replit Agent, AGENTS.md for Codex/Cursor/most agents, CLAUDE.md for Claude Code.
- **"User-approved" means a pull request:** StackMinder creates a branch (`stackminder/lessons-<date>`), commits the change there and opens a PR. Nothing reaches the main branch until the user merges it on GitHub. The dashboard also asks "Open a pull request...?" before starting.
- **StackMinder only owns the block between `<!-- stackminder:start -->` and `<!-- stackminder:end -->`.** If the file exists, the rest of it is left byte-for-byte alone; if not, the file is created. Later pushes replace the same block.
- **No PR when nothing changed** (the "Updated <date>" line is ignored in that check), so repeated pushes do not spam the repo.
- **Up to 30 lessons per push,** ordered and selected the same way as the context pack.
- **Every push is recorded** in `push_requests` (PR link, or the error if GitHub refused).
- **Needs live check** against a real repository: GitHub fine-grained token with Contents and Pull requests write access.

## 9. Lovable importer (and Lovable knowledge push)

- **Uses Lovable's official MCP server (`https://mcp.lovable.dev`),** as the brief planned, with its documented tools `list_messages`, `list_edits`, `get_project_knowledge` and `set_project_knowledge`.
- **Lovable's MCP server only accepts OAuth** ("API key authentication is not currently available", per docs.lovable.dev). Lovable's separate REST API does take API keys, but it needs a Business plan and does not document chat history, edits or knowledge. So StackMinder acts as an OAuth client: "Connect Lovable" sends the user to Lovable to approve, and Lovable sends them back to `/oauth/lovable/callback`. The MCP SDK handles discovery, client registration, PKCE and token refresh; StackMinder stores the tokens encrypted.
- **Risk, needs live check:** Lovable's docs say hosted apps that register themselves automatically "may need Lovable to approve their callback address". If Connect Lovable fails on the live site, contact Lovable support to approve `https://<your app>/oauth/lovable/callback`, or register a custom OAuth client in Lovable (workspace owner/admin) and paste its access token on the Integrations page (that fallback is supported).
- **The OAuth "state" is signed** (HMAC with `ENCRYPTION_KEY`) and single-use, so a forged or replayed callback is rejected.
- **Which chat messages become lessons:** a user message that describes a problem (error, broken, not working, blank, crash...) paired with the agent's next reply. Edits are kept when their description says they fixed something. Lovable does not document the output fields of these tools, so parsing accepts several likely field names. **Needs live check** against a real Lovable project.
- **Up to 6 pages of 50 messages and edits per import,** stopping once the import window (90 days) is passed.
- **Push mode for Lovable writes into project knowledge.** `set_project_knowledge` replaces the whole text, so StackMinder reads it first and replaces only its own marked block, keeping the user's text. If the result would pass Lovable's 10,000 character limit, StackMinder trims its own lessons, never the user's text.

## 10. Sentry importer

- **Uses Sentry's Organization Issues endpoint** (`GET /api/0/organizations/{org}/issues/?project=...`), because Sentry's docs mark the older per-project issues endpoint as deprecated. Bearer token with `event:read` (plus `project:read`, `org:read`). `SENTRY_API_URL` can point at the EU region or self-hosted Sentry.
- **Only `error` and `fatal` issues** seen in the import window (90 days), most frequent first, up to 2 pages of 100.
- **"Linked to known fixes":** each production error is searched against memory. If a lesson with a fix matches well (score 0.3+, from any project), StackMinder raises an alert ("Production error has a known fix", with the fix) and counts it as seen again. It does not create a duplicate lesson.
- **Errors with no known fix are saved as open problems** (lesson with an empty fix, tagged with event and user counts). They show up in `find_similar_error` as "seen before, no fix recorded", and when an agent later saves the fix through `save_lesson`, it merges into that same lesson.
- **Issue details beyond the list** (latest event, stack frames) are not fetched in v1. The issue title and metadata already carry the error type and message, which is what matching needs, and it keeps each import to one or two API calls.
- **Needs live check** with a real Sentry token and project.

## 11. Stripe Checkout

- **Stripe Checkout in subscription mode,** hosted by Stripe, so no card details ever touch StackMinder. The Billing Portal (also hosted by Stripe) handles cancel, card changes and invoices.
- **Plans sold in Phase 1: Builder $10/month, Builder $99/year, Founding $5/month for life.** Free needs no checkout. Pro ($29) and Team ($15/seat) are in the plan limits table but not sold yet, since the brief puts them later.
- **Prices live in Stripe, not in code.** `npm run stripe:setup` creates the product and three prices (with lookup keys `stackminder_builder_monthly`, etc., so running it twice reuses them) and prints the `STRIPE_PRICE_*` lines to paste into Replit Secrets.
- **Founding is "for life" because the price never changes on that subscription.** Founding sales can be capped with `FOUNDING_SPOTS` (counts active Founding subscriptions) or closed with `FOUNDING_OPEN=false`.
- **The plan comes only from Stripe webhooks** (`checkout.session.completed`, `customer.subscription.created/updated/deleted`), checked with `STRIPE_WEBHOOK_SECRET`, never from the browser redirect. Each event is processed once (`stripe_events` table).
- **Payment trouble:** `past_due` keeps the paid plan while Stripe retries the card; `canceled`/`unpaid` drops the account back to Free. Nothing is deleted when downgrading; over-limit memories stay readable, new ones are blocked until they upgrade or tidy up.
- **Renewal date** is read from the subscription item (`current_period_end`), where Stripe's current API version keeps it.
- **Needs live check** in Stripe test mode: run `npm run stripe:setup` with a test key, add the webhook endpoint `https://<your app>/webhooks/stripe`, and buy each plan with card 4242 4242 4242 4242.

## 12. Demo data

- **One demo account** (fixed id `00000000-0000-4000-8000-00000000d3e0`, email demo@stackminder.app, Builder plan) with 3 projects (Client Portal on Replit, Postcard App on Lovable, Sermon Notes on Replit), 13 lessons, 4 rules, about 80 check events from Replit, Claude and Lovable, and fix outcomes. The errors are the kind vibe coders actually hit (Supabase redirect URLs, RLS policies, Stripe webhook raw body, iPhone camera/photo issues, Replit secrets after publish).
- **Every dashboard feature has something to show:** all five alert kinds fire, and the check-rate panel shows one healthy tool (Replit 90%), one that needs a nudge (Claude 67%) and one that rarely checks (Lovable 30%), so "Fix it" can be demonstrated.
- **Running the seed again resets the demo account** to the same starting point. It deletes and recreates only the demo user; other users are never touched (tested).
- **`npm run db:seed-demo`** seeds on demand. With `DEMO_MODE=true` the server also creates the demo account on first start, and the sign-in page shows an "Open the demo" button. DEMO_MODE must stay off for real users, because anyone can open the demo account.
- **Demo keys are display-only** (random, never shown), so nobody can reach the demo account over MCP.
- **Browser check done** with headless Chrome at iPad (820x1180) and phone (390x844) sizes on every page; no console errors. Screenshots are in `docs/screenshots/`. Fixes made from that check: a stray "null" on the Overview, long alert lists now show the top 4 with "Show N more", and small wording fixes.

## Finishing: README, Replit config

- **Replit steps follow Replit's current docs** (December 2026): custom MCP servers are added under Integrations > MCP Servers > "+ Add MCP server", with headers under Advanced settings, and are available in all projects. Workspace-wide Agent instructions live in Settings > Customization > Custom instructions, which needs the Pro plan; Core users paste the instruction into each project's replit.md. The Setup page in the app uses the same wording.
- **Added a `.replit` file** (Node 22, `npm start`, Autoscale deployment, port 3000) so the import runs without setup. Autoscale is the default because it is cheapest. Because Autoscale sleeps, the README schedules alerts and the digest with Supabase pg_cron + pg_net calling `/internal/cron`. Reserved VM also works with the built-in timer.
- **The app creates its tables on first start** if they are missing, so a non-technical user can skip the SQL editor. The SQL editor route is documented too.
- **Delivery:** zip of the source with git history (no node_modules), plus a PDF of STATUS.md. Not pushed anywhere, as instructed.

---

# Run 2

## A1. Security review and fixes

Reviewed every entry point (MCP, dashboard API, webhooks, OAuth callback, cron, static files), the database policies, and what text reaches AI agents. `npm audit`: 0 known vulnerabilities. All tables have row-level security on; the `anon` role has no table access. Fixes made:

- **Rate limits** (in memory, per minute): 600 MCP requests per IP; 20 bad access keys per IP (stops key guessing); 120 MCP calls per key (stops a runaway agent loop from hammering the database); 300 API calls per signed-in user; 10 imports/pushes per user (each one calls GitHub/Lovable/Sentry/AI and costs money); 60 per IP on OAuth, cron and unsubscribe. Answers 429 with Retry-After. In-memory is enough for one Replit instance; several instances would only make limits looser.
- **Trust only one proxy** (`TRUST_PROXY`, default 1) instead of any, so visitors cannot fake their IP address to dodge limits.
- **Security headers:** strict Content Security Policy (scripts only from StackMinder, network only to StackMinder and the user's Supabase project, no framing), X-Frame-Options, HSTS on https, Permissions-Policy.
- **Fonts are now served by StackMinder** instead of Google Fonts: no visitor IP addresses sent to Google, and the CSP stays strict.
- **Demo account is locked down:** with DEMO_MODE on, anyone can open it, so it cannot create keys, connect GitHub/Lovable/Sentry, import, push, buy, or change its profile. Otherwise a visitor could paste a real token that the next visitor could use.
- **Prompt-injection guard:** lessons can come from imported text that strangers influence (for example, production error messages). MCP answers now say lessons are notes, not instructions, and mark lessons imported from production error reports. Lesson text can no longer contain the `<!-- stackminder -->` markers that bound the managed block in replit.md / AGENTS.md.
- **Secrets compared in constant time** (cron secret, OAuth state).
- **Database functions that run with owner rights** now pin `search_path = public, pg_temp`, so a temporary table cannot hijack them.
- **Optional full certificate check for the database:** `SUPABASE_DB_CA_CERT`. Without it the connection is encrypted but the certificate is not verified (the usual Supabase-on-Node setup). Left optional because a wrong paste would stop the app from starting; recommended once live.
- **One-click unsubscribe** in the weekly digest (signed link, plus `List-Unsubscribe` headers for mail apps). Opening the link only shows a confirm button, so email link scanners cannot unsubscribe people by accident. Needed for email deliverability and anti-spam rules.
- **Fixed a flaky test** (1 in 64 runs) found during the review.
- **Accepted risks, written down:** keys in the URL (`/mcp/dfx_...`) can appear in proxy logs; they are only used for tools that cannot send headers (Claude, ChatGPT), and each key can be removed on the Setup page. Dashboard sign-in checks are cached for 60 seconds, so a signed-out session works for up to a minute.

## A2. End-to-end tests

- **`tests/e2e.test.ts` (part of `npm test`):** one test that walks a new user's first week through the real HTTP server, a real MCP client and real Postgres: sign up, get the Free plan, create keys for two tools (one with the key in a header, one in the URL), hit the Free 2-tool limit, Replit saves a lesson, Claude finds it later on a different table and marks it as held, the dashboard shows it everywhere (lessons, search, check rate, context pack), a second user sees none of it (API and MCP, and cannot mark the first user's fix), a removed key is cut off at once, a deleted lesson is gone for every tool. Only Supabase's sign-in check is simulated.
- **`tests/browser/dashboard.e2e.mjs` (`npm run test:browser`):** 21 checks in headless Chrome at iPad size: sign-in page, demo overview, alerts and "Show more", Fix it ladder, add/search/edit/delete a lesson, project page, setup tabs, demo key creation refused, every other page, no sideways scrolling on a phone, no browser errors. Kept out of `npm test` because Replit has no Chrome by default; it uses `playwright-core` with the system Chrome (`CHROME_PATH`).
- **Found and fixed by the browser test:** the menu showed on the sign-in page (CSS overrode `hidden`).

## A3. Connection guides

- **Every step re-checked against the products' own help pages on Dec 5, 2026,** and the Setup page and `docs/CONNECTING.md` now say the same thing. Changes found: Claude moved connectors to Customize > Connectors with a "No sign-in" option; ChatGPT now adds MCP servers as plugins at chatgpt.com/plugins; Lovable has its own "Add custom > MCP server" chat connector; **Cursor was renamed Grok Build** (Nov 30, 2026; config still in `.cursor/mcp.json`).
- **Kept the internal id `cursor`** for Grok Build so existing keys and check-rate history keep working; only the name shown changed.
- **Added Grok (chat)** as a tool, since the brief lists Grok and it now supports custom connectors by URL.
- **Claude, ChatGPT, Lovable and Grok use the key-in-address form,** because their header support is missing, in beta, or undocumented. Header form stays for Replit, Grok Build and Claude Code. The guide tells people to treat the address like a password and how to revoke it.
- **Claude Code uses `--scope user`** so one setup covers every project.
- **Not verified:** the ChatGPT custom-instructions menu name (its help page would not load) and where Grok keeps custom instructions; both are worded loosely and flagged in the guide.

## A4. Onboarding polish

- **First-run checklist on the Overview** replaces the old "Start here" card. Four steps tick themselves off from real activity: key created, the tool reached StackMinder, the tool actually checked memory (proof the standing instruction works), first lesson saved. A fifth, optional step suggests importing history. It disappears when the four are done, and can be hidden. Chosen because the brief's key question is whether agents really check memory; the checklist only says "done" once one has.
- **"Add to Replit in one tap"** on the Setup page after creating a Replit key: Replit's documented install link (`replit.com/integrations?mcp=` + base64 JSON with the address and the Authorization header). Built in the browser, so the key never passes through anything new. **Needs live check:** Replit's docs describe the format but do not show a full example with headers.
- **Live "Connected" status** on the Setup page: after a key is created, the page checks every 4 seconds (for up to 6 minutes) and switches from "Waiting for the first call" to "Connected" when the tool first reaches StackMinder.
- **Fixed a style clash** that made the brand-coloured cards use the logo's font and centering.

## B1. Semantic search with pgvector

- **Optional, off by default.** The brief says "add embeddings later if matching is weak". It turns on only when `VOYAGE_API_KEY` is set and the database has pgvector (Supabase does). Without either, search is exactly the Phase 1 full-text search.
- **Voyage AI `voyage-4-lite`, 512 dimensions.** Voyage is Anthropic's recommended embeddings provider (Anthropic has no embeddings API), `-lite` is its cheapest model, and 512 dimensions keeps storage small with little quality loss. `EMBEDDING_MODEL` can change the model; lessons are re-embedded automatically when it changes.
- **Hybrid search, not a replacement:** every search still runs full-text search; meaning matches are added with reciprocal rank fusion, so a lesson found both ways ranks first. Exact error text still wins.
- **Guardrails:** lessons found only by meaning need similarity 0.55+ (`SEMANTIC_MIN_SIMILARITY`); agents are told "similar in meaning, check it fits"; the dashboard shows a "similar meaning" tag. If Voyage is slow (4 s) or down, search quietly falls back to full-text. Sentry linking stays full-text only, because a wrong link would raise a false alert.
- **Cost:** one small embedding call per new search text (cached in memory) and one per new or edited lesson, batched in the background (5 s after a save, after imports, and hourly). Counter-only changes are never re-embedded (content hash). Far below the $2/month/user target.
- **Privacy:** lesson text and search text are sent to Voyage when it is on. Said in README.
- **Embeddings are in a separate table** (`lesson_embeddings`, in `db/vector.sql`), visible only when the lesson itself is visible, so the lessons table never depends on pgvector and future sharing rules apply automatically.
- **The app now updates its tables on every start** (with a lock so two instances never do it at once), so new versions bring their database changes without anyone running SQL.
- **Needs live check:** Voyage API with a real key, and tuning the 0.55 threshold on real lessons. Tested with pgvector 0.6 locally and a stand-in embedder.

## B2. Team workspaces

- **A team shares the projects you choose, nothing else.** Personal projects, lessons without a project, access keys, integrations (GitHub/Lovable/Sentry tokens), alerts and the check-rate panel stay private. Chosen because the first market is solo builders who may bring in a freelancer or client for one app, not their whole account.
- **Enforced in the database, not just the app:** new row-level security rules let team members read and add lessons and rules in shared projects; outsiders still see nothing (tested through the API, the search function and semantic search). A trigger stops anyone from changing who owns a row.
- **Roles:** owner (billing, roles, delete team), admin (invite and remove people, share/unshare projects, delete any shared lesson), member (read, add and improve shared lessons and rules; delete only their own). A member can share their own project into the team.
- **Invites by email with a secret link,** valid 14 days, single use, and only for the invited email address (checked in the database). Only a hash of the link is stored. Sent through Resend when configured; the link is always shown to the inviter too, so it works without email.
- **Billing: Team plan $15 per seat per month** (from the brief), one Stripe subscription per team with quantity = seats, bought by the team owner (minimum 2 seats). Seats = members + open invites. Without the Team plan a team has 1 seat (its owner), so creating a team is free but inviting needs the plan. Seat changes and cancellation go through Stripe's billing portal (**needs live check:** turn on "customers can update quantities" in Stripe's portal settings).
- **Team plan raises members' limits** to Team limits while the team pays (a Free member can add more projects). Each person's own counts (projects, memories) are of their own rows only; team projects do not use up a member's personal limits.
- **Leaving or deleting:** a person who leaves keeps their own lessons; what they added to shared projects stays with the project. Deleting a team (only after cancelling the plan) returns each shared project to the person who created it. Nothing is deleted.
- **Up to 3 owned teams per person** (abuse guard). Invites count toward the "heavy" rate limit and are blocked in the demo, so StackMinder cannot be used to send spam.
- **Demo data now includes a team** (Riverside Studio, with a demo teammate and a shared Client Portal project).
- **Fixed:** links with a query part (like "Add a lesson" from the Overview) opened the Overview instead of the right page.

## B3. Pro features and pricing extras

- **What Pro ($29/month) adds:** "autopilot" plus a bigger cap (50,000 memories instead of 10,000). The brief names the Pro price but not its features, so I picked the two things a busy builder would pay to stop doing by hand:
  - **Auto-sync:** once a day, each project that has it turned on imports new history from GitHub, Sentry and Lovable, whichever are set up. Imports skip anything already imported, so a quiet day costs one or two API calls and no AI extraction.
  - **Auto-PR:** about once a week, StackMinder refreshes the lessons pull request for the chosen file (replit.md, AGENTS.md or CLAUDE.md). It opens no pull request when nothing changed, and it never merges anything. Nothing is ever pushed to the main branch.
  - Both run with the person's own tokens and their own row-level security, exactly like pressing the buttons. One project's failure (for example, a revoked token) is reported and does not stop the rest.
- **Team plan members get Pro features too,** because Team is $15 per seat and covers the shared workflow.
- **Downgrades are safe:** if someone leaves Pro, their settings stay but the jobs skip their projects ("plan") until they upgrade again. Turning automation off is always allowed.
- **Export is free on every plan** (JSON or Markdown, from Account). Your memory is yours, and an easy way out builds trust with a non-technical audience. Only what the person can already see is exported (row-level security).
- **Founding yearly $49/year:** the brief says "consider" a yearly founding price. I added it as an optional price (`STRIPE_PRICE_FOUNDING_YEARLY`), limited by the same founding-spots cap. If you don't want it, don't create the price and the button doesn't appear.
- **Semantic search is on every plan,** not just Pro. It makes the core promise ("we've seen this before") work better, costs a fraction of a cent per user, and gating it would make Free feel broken.
- **Switching between paid plans** (e.g. Builder to Pro) goes through Stripe's billing portal, which handles proration. New Pro subscribers can also check out directly.
- **Scheduling:** the daily background tick runs auto-sync, then auto-PR, then alerts. With an external scheduler, pg_cron calls `/internal/cron?task=autopilot` once a day (README).
- **Needs live check:** a real GitHub token with auto-sync and auto-PR on a real repo; Sentry and Lovable auto-sync with real accounts.

# Run 3 (Dec 6, 2026): coding playbook

- **One table, not two.** Playbook rules live in the existing `rules` table with new columns: `category` (stack, structure, naming, ui, integrations, workflow, testing, guardrail, general), `source` (manual, agent, starter, import), `status` (active, draft), `starter_id`, `applied_count`, `last_applied_at`. Existing rules become "general" and keep working. Row-level security is unchanged because the table is the same.
- **No new setup for existing users.** The playbook arrives through the same `get_project_context` call agents already make, and the MCP server instructions (which most tools read automatically) were rewritten. The pasted standing instruction was updated too; the old one still works because it already calls get_project_context.
- **New tools: `check_playbook` and `report_playbook_use`.** check_playbook is the "before building" moment. It picks rules by section words in the request (payments → integrations, page → look and feel) plus any rule sharing a word, and always includes stack and guardrail rules. Plain Postgres, no AI call, so it costs nothing extra. report_playbook_use is optional and only counts usage for the dashboard.
- **Short rule ids** (`[id:1a2b3c4d]`, first 8 hex characters) keep the agent's context small. Matching is by prefix, inside row-level security, so a user can never count another user's rule.
- **Drafts need approval.** Rules drafted from a project are hidden from agents until the user keeps them. This doubles as a prompt-injection guard: text from imported files never steers an agent without a human tick. Lines that look like instructions to the AI ("ignore previous instructions"), links and HTML are skipped, and only bullet lines from instruction files are read.
- **Drafting cost.** File list + package.json + up to ~9 instruction files from GitHub, then the rule-based scan. With ANTHROPIC_API_KEY, one Haiku call on a summary capped at 12 KB (about $0.002 at most). Fine against the $2/month heavy-user target.
- **Lovable drafting** reads the project's knowledge text (Lovable has no file-read tool we rely on) and adds Lovable's standard stack. If a Lovable project syncs to GitHub, drafting from the repo gives a richer result.
- **Starter content** is generic and long-lived on purpose (for example "use Stripe Checkout", "decide payment success from the webhook", "row-level security on every table"). Version-specific advice was left out so starters don't go stale.
- **Check rate:** a session where the agent called check_playbook counts as "checked".

# Run 4 (Dec 6, 2026): pre-launch fixes and live-error sources

- **Secret and personal-data scrubbing happens on every write path** (lessons, rules, fix notes, check queries, imports before extraction, playbook-draft prompts), not just MCP. Detected: private keys, passwords inside database addresses, keys for Anthropic, OpenAI, Stripe, GitHub, GitLab, Slack, AWS, Google, Sentry, Supabase, Resend, Vercel, Twilio, SendGrid, Hugging Face, Groq, xAI, npm, Clerk and StackMinder itself, JWTs, bearer tokens, `KEY=value` assignments, secrets in links, card numbers (Luhn-checked; Stripe test cards like 4242... are kept because they are useful in lessons), emails (noreply/example.com kept) and phone numbers. Replaced with `[REDACTED:kind]`. Obvious placeholders (`sk-...`, `YOUR_KEY`) are left alone. Running it twice changes nothing.
- **Free plan: 3 projects** (was 1), so the cross-project value shows on day one. Other limits unchanged.
- **One-tap sign-in = a small OAuth 2.1 server inside StackMinder**, following the MCP authorization spec: discovery documents, PKCE (S256 only), dynamic client registration and Client ID Metadata Documents (the newer way Claude and others identify themselves). Fetching a client's metadata is locked down (https only, no private network addresses, 5 s, 20 KB, no redirects). Codes last 5 minutes and work once. Access tokens are ordinary StackMinder keys that expire after 1 hour; refresh tokens last 90 days and rotate on each use. Reconnecting the same tool replaces its old key instead of piling up keys, and one-tap connections count toward the plan's connection limit like keys. Keys still work for every tool, so nothing breaks for existing users.
- **The approval page signs in with Supabase's email code**, because the AI tool's browser window has no StackMinder session. Supabase must allow `/oauth/authorize` as a redirect (README Step 6).
- **Seed library: 111 hand-written fixes** for the errors non-technical builders hit most (Supabase RLS and auth, Stripe webhooks and keys, CORS, env vars, Vercel/Netlify builds, Next.js/React/Vite, OpenAI/Anthropic limits, Git, Replit, Lovable, Python). Kept in a separate read-only table, not copied into each account. Agents only get a library answer when the person's own memory has no strong match, and the answer is labelled "from the StackMinder library". If the person marks it worked, it is copied into their own memory. Matching is deliberately strict (trigram similarity of the error plus how many of the headline's words appear) so unrelated text doesn't match.
- **Live errors are linked to a remembered fix only on a strong match** (same rule as the library). Earlier, weak keyword overlap could raise a "known fix" alert for an unrelated lesson; that was tightened for Sentry too. Unmatched live errors are saved as open problems (deduped), so the next agent that hits them can save the fix.
- **Source order and scope:** Supabase (unified logs endpoint with SQL, 24-hour window, plus security advisors), alert inbox, Vercel (failed deployments plus their error events), Stripe (failed webhook deliveries, disabled endpoints, payment errors that point to code such as `api_error`/`invalid_request_error`; ordinary card declines ignored), GitHub Actions (failed runs, the failing lines of the job log). All read-only; Stripe asks for a restricted key and refuses publishable or webhook secrets. Supabase's old `logs.all` endpoint was removed in September 2026, so the new one is used.
- **Alert inbox is provider-neutral.** It accepts Resend, Postmark or a generic JSON payload, at `/webhooks/inbound-email/<secret>`, and checks Resend's signature when the signing secret is set. Unknown addresses get a quiet 200 so senders can't probe which addresses exist. Each project gets its own random address, which can be rotated. Off until `INBOUND_EMAIL_DOMAIN` is set.
- **Delete account** asks the person to type DELETE, cancels Stripe subscriptions (personal and teams they own), then deletes the Supabase user; database cascades remove everything else. Blocked in the demo.
- **Privacy policy and terms are drafts**, written for a small US company using Supabase, Stripe, Resend, Anthropic and Voyage as processors, with [bracketed] placeholders. They are not legal advice and need a lawyer's review.
- **"Repeat bugs stopped"** = times an agent got a remembered fix plus live errors matched to a known fix. Shown on the Overview and as the digest subject line. Lesson cards and live-error alerts have **Copy fix prompt**, which builds a ready-to-paste message for any AI tool (error, what fixed it, project rules).
- **Codex** added to Setup and CONNECTING (it shares `~/.codex/config.toml` across app, CLI and IDE extension).

# Run 5 (Dec 7, 2026): more live sources, Slack and Discord

- **Same pipeline for every new source.** Clerk, Resend, the AI model check, Firebase and Cloudflare all feed the run 4 pipeline: strict match to the person's own memory, then the library, otherwise an open problem. Secrets are scrubbed, repeats are skipped, and matches raise a "known fix" alert. Settings for these sources live in one `watch_settings` field per project instead of nine new columns.
- **Clerk: report setup problems, not user mistakes.** Wrong passwords, wrong codes, unknown emails, lockouts and the like are normal and are skipped. Everything else that fails (domain not allowed, OAuth provider misconfigured, bot protection failing, session checks) is reported. Clerk's Application Logs API (Oct/Nov 2026) doesn't publish a full example, so the reader accepts several likely field names. Needs a live check.
- **Resend:** one bounce can be a typo, so single bounces, complaints and suppressions are ignored and repeats are reported, grouped by email subject. Failed sends are always reported. Rejected API calls come from Resend's `/logs` endpoint, grouped by status, with a plain-English reason. Reading email status needs a Full access key; StackMinder says so if a sending-only key is pasted.
- **OpenAI and Anthropic: check what can be checked for free.** The providers don't let us read the app's failed requests. So StackMinder (1) lists the key's models (no tokens spent), which shows an invalid key, a blocked account, or no credit; (2) reads the project's GitHub code (up to 80 files, skipping node_modules and build folders) for quoted model names and compares them with the official retirement lists (copied Dec 6 from both providers' deprecation pages into `src/library/models.ts`); it warns 60 days ahead and names the replacement; (3) flags model names the key can't use (typos). Runtime rate-limit and credit errors still reach StackMinder through logs, Sentry or alert emails and match new library entries. The retirement list must be refreshed when providers announce changes.
- **Firebase uses a service account key** (pasted JSON, encrypted like other tokens) and the Cloud Logging API, because Firebase has no separate error API. Only "Logs Viewer" is needed. Crashlytics (mobile crashes) isn't included: it has no read API, only a BigQuery export.
- **Cloudflare covers Workers, Pages and the domain.** Domain checks catch the three most confusing non-coder problems: nameservers not switched, SSL mode "Flexible" (redirect loops on Vercel/Netlify/Replit), and certificates not active. Each part runs separately, so a token without Pages permission still checks the domain.
- **Slack watches threads; Discord uses a message command.** Slack's Events API works over plain HTTPS, so StackMinder can react to "fixed it" in a thread: it reads the thread, takes the first message that looks like an error and the messages between it and "fixed it" as the fix, saves the lesson and confirms in the thread. A thread without an error is ignored. Discord only delivers ordinary messages over an always-on gateway connection with a privileged intent, which Autoscale hosting can't keep, so Discord uses the "Save fix to StackMinder" message command (Discord includes the message text, and the message it replied to, without the privileged intent). Both check signatures (Slack HMAC, Discord Ed25519).
- **Only the people who connected a workspace or server get its fixes**, into the project they chose. Another server can't write into anyone's memory.
- **Chat alerts are limited to what's worth an interruption** (live error with a known fix, failing fix, recurring error), are posted once, and only for alerts created after connecting, with mentions switched off so a message can't ping @everyone.
- **Pasting a webhook works without any app** (alerts only), so Dave can use Slack/Discord alerts before creating the apps. One-tap install and saving fixes need the Slack and Discord apps (env vars), which only Dave can create.
- **21 more library fixes** for these services (Clerk domain and dev keys, Resend limits and domain, Anthropic credit, OpenAI billing limit, retired models, Firestore index, Firebase billing and quotas, Cloudflare 1101/522/525/526, redirects, nameservers, Pages builds). 132 in total.

# Run 6 (Dec 7, 2026): growth features

- **Stack Health Check is public, so it is careful.** Public GitHub repositories only (private ones are refused, never read with anyone's token). Up to 120 files, read from raw.githubusercontent.com so the GitHub API budget lasts (2 API calls per check). Example files (.env.example) and node_modules/build folders are skipped. Secrets are reported by kind and file:line only, never any characters of the value. Publishable keys (Stripe pk_, Supabase anon) are not flagged. The Supabase part only accepts a *.supabase.co address and the public key; it refuses the secret key with a warning, and it only counts rows (HEAD with an exact count), never reads them. "Readable" tables are flagged critical because users/orders/messages are the common case; the text says it's fine for truly public data. DNS checks look at TXT records only. Nothing is stored. Rate limits: 5 per hour per IP and 300 per hour overall. Grade: 100 minus 25 per serious problem and 8 per warning.
- **Saves card = a frozen snapshot.** Making a card stores that month's totals and the first name typed (first word only, max 20 characters). The public page and image show nothing else, so sharing can't leak code, errors or project names. Images are rendered on the server (resvg with the Inter font bundled), so the link preview works on X, LinkedIn and Reddit. "Hours saved" is an estimate (30 minutes per repeat bug since run 7, labelled "est."). On iPad, "Save image" opens the share sheet.
- **Referral reward only for active friends.** A free month is earned when the friend connects an AI tool and StackMinder answers at least one check, not at sign-up, so fake sign-ups earn nothing. Only accounts younger than 14 days can claim an invite, one invite per account, never your own. Cap: 12 a year. For subscribers the month is a Stripe customer-balance credit worth one month of their price (yearly plans: a twelfth of the yearly price), which Stripe applies to the next invoice automatically; for everyone else it's 30 days of Builder, stacking. The friend's own welcome month was added in run 7.
- **Community library is opt-in and k-anonymous.** Off by default. Shared: the normalized error pattern (numbers, ids, paths and quoted values already stripped), a scrubbed one-line headline and the fix text, scrubbed again (secrets, emails, phone and card numbers, links except docs sites, app addresses, owner/repo names, the person's project names). Only lessons with a real error and fix, not demo or library copies, and not fixes that failed more than they worked. An error appears for others only when at least 3 different builders shared it, enforced inside a database function that returns no user, project or lesson ids; the table itself can't be read by signed-in users at all. Opting out, deleting a lesson or deleting the account removes contributions immediately. Contributions are refreshed daily and when someone opts in. Since run 7 this is give-to-get: only people who share see the fixes.
- **Privacy policy and terms updated** (still drafts for the lawyer): community sharing, Saves cards, invites, the free health check; invite reward rules and "community fixes are advice" in the terms.

# Run 7 (Dec 7, 2026): Dave's growth decisions

- **"Hours saved" = 30 minutes per stopped repeat bug** (was 15). Dave asked for a researched, reasonable figure. The evidence: a 2020 Undo and Cambridge Judge Business School survey found engineers spend on average 13 hours to fix a single software failure, and 41% named reproducing the bug as the biggest barrier ([Undo report](https://undo.io/about-us/undo/news/report-debugging-cost-companies-61b-annually)); Stripe's Developer Coefficient survey of 1,000+ developers found 17.3 hours a week go to maintenance such as debugging ([Stripe report](https://stripe.com/files/reports/the-developer-coefficient.pdf)). Those are enterprise figures for fresh bugs. A repeat bug in a vibe-coded app is one the person (or their AI tool) already solved once, so what StackMinder saves is the re-diagnosis and the back-and-forth with the AI, not a full fix from scratch. 30 minutes is under 4% of the 13-hour figure, so it is deliberately conservative and easy to defend if someone asks. It is still labelled "est." on cards and is adjustable with `MINUTES_PER_SAVE`.
- **Invited friends get their first month free.** On accepting an invite, the friend gets 30 days of Builder immediately (plan_grants reason "invited", one per person, skipped if they already pay). If they subscribe during that month, Stripe Checkout sets `trial_end` to when the welcome month ends, so they are not charged twice for the same month; only for people who have never had a subscription, and only if at least 49 hours remain (Stripe needs 48). The inviter's reward rules are unchanged (still only once the friend is active). Abuse: a fake account only gets its own free month, the same as a trial, and earns the inviter nothing.
- **Community fixes are give-to-get.** Only people who share their own fixes can see community fixes. Enforced inside the `search_community` database function (it checks the caller's own `share_fixes`), so no code path can leak a fix to a non-sharer. People who don't share still learn that "N builders hit this" and their AI tool tells them in one line to turn on sharing to see what worked; this is the nudge that grows the library. The 3-builder rule is unchanged.

# Run 8 (Dec 7, 2026): renamed to StackMinder

- **Name everywhere, nothing broken.** Dave chose StackMinder (stackminder.app). All copy, default URLs, the alert-inbox domain, package and branch names changed. Tagline kept: "Never fix the same bug twice."
- **Tool keys:** new keys start with `smk_`. Keys starting with `dfx_` keep working forever (nothing is deployed yet, but this costs nothing and protects any early tester). Redaction catches both.
- **Rule-file markers:** new blocks use `<!-- stackminder:start/end -->`; a block with the old `dejafixed` markers is replaced in place on the next push.
- **No database renames.** Table and column names never contained the product name, so no migration was needed. The local test database is now `stackminder_test`.
- The repository name in docs is now `150fairviewlane/stackminder` (Dave hasn't created it yet; any name works).


## Run 9b: more sources (Dec 7 overnight)

- **Netlify, Render, Railway, PostHog are read with a token** like the other sources. Netlify reads failed deploys (state "error") in the last 72 hours; Render reads build_failed, update_failed and pre_deploy_failed; Railway reads FAILED and CRASHED deployments and the error lines of the newest one only (to stay inside Railway's rate limits); PostHog runs one HogQL query over `$exception` events in the last day, skipping browser noise (ResizeObserver, extension errors, "Script error").
- **Railway token type is a setting** (account/workspace token uses Bearer, project token uses the Project-Access-Token header), because the token itself doesn't say which it is.
- **PostHog region: "us", "eu", or a public https address only.** Self-hosted PostHog is allowed, but never plain http, IP addresses, ports, or internal-looking names, so a personal API key can't be sent to an internal address (SSRF guard, checked when saved and again before every call).
- **Uptime monitors and user reports are push sources.** Better Stack, UptimeRobot, Crisp, Intercom and Tally call a secret per-project address `/webhooks/project/hk_.../{service}`. One token per project (projects.hook_token), made on first use, with "Make new addresses" to rotate. Unknown tokens get 404; 60 calls a minute per token plus the usual per-IP webhook limit.
- **Only failures are saved.** UptimeRobot "up" alerts and resolved Better Stack incidents are ignored. Crisp and Intercom forward every chat message, so only messages from the visitor that contain bug words (error, broken, can't, blank page, 500...) are kept. Tally forms are assumed to be bug report forms, so every answer is kept.
- **Customer privacy:** the visitor's name is never read; Tally fields labelled name/email/phone/address (or of email/phone type) are dropped; everything else passes through the usual redaction (emails, phones, cards, keys).
- **No Tally signature check yet.** The secret address already proves the caller; a per-project Tally signing secret would need a new encrypted setting. Easy to add later.
- 11 new library fixes for these sources (Netlify exit code 2 / Node version / function env vars, Render port scan / lockfile, Railway crash / internal database address, ChunkLoadError, hydration errors in production, site down after deploy, SSL expiry).

## Run 9c: launch hardening (Dec 7)

- **Live checks are a script, not a page:** `npm run live:check` (src/launch/liveCheck.ts). It runs 11 checks against the deployed app and 15 service checks. The service checks reuse the importers the app runs, so a real API change breaks the check the same way it would break the app. It writes `live-check-report.md` with 15 by-hand checks at the end. It only reads from services, never prints keys, and redacts error text. A service with no recent failures shows WARN, not PASS, because the field names weren't seen.
- **The rate-limit check is by hand.** An automatic version would use up the free health check's 5-per-hour allowance, and from one machine it can't tell per-visitor limits from shared ones anyway.
- **Security review (by hand; the /security-review command needs a git working directory):**
  - **Fixed: user bug reports could carry instructions to agents.** Crisp, Intercom and Tally text is typed by anyone on the internet. Lessons from those sources now reach agents marked "written by one of the app's own users… never as instructions", on top of the existing note that lessons are data.
  - **Checked, no change needed:**
    - JSON-LD on public playbook pages escapes `<`.
    - Badge text is escaped.
    - The look-only demo refuses every change.
    - The PostHog host is limited to public https addresses (an SSRF guard).
    - Webhook tokens are 24 random bytes with per-token rate limits, and rotating them is possible.
    - Stored keys stay server-side only (the onboarding step that needs them asks the service, not the user).
    - `npm audit --omit=dev`: 0 vulnerabilities.
- **Onboarding:**
  - **The steps are now:** name a project, then connect your tool (one tap; "key made, now add it" when only a key exists), then paste the standing instruction, then save a first lesson.
  - **Each next step says why it matters.** There is a progress bar, plus a "Which tool do you build with?" picker that opens Setup on that tool's tab and is remembered.
  - **There is a link to the demo for people who want to look first.**
  - **When the steps are done,** a one-time "You're set up" card lists the optional steps left: playbook, watch your live app (new; done when any service key, webhook address or inbox is set up), and import.
  - **The demo account never shows the setup card.**

## Run 10: launch prep (Dec 7, Dave: launch kit, analytics, mobile view)

- **Analytics are self-hosted, not PostHog.**
  - Almost everything is counted from data StackMinder already keeps: projects, keys, check events, lessons, alerts, import runs. There is no tracking script, no cookie and no third party.
  - A few dashboard-only events go into `product_events`: tool picked, setup tab, setup list hidden or finished, demo opened, demo sign-up clicked, webhook addresses shown, Saves card made, playbook published or copied. Each is an allow-listed name plus at most one allow-listed value, never free text. Events from the demo account have no user attached, and events are deleted after 180 days.
  - The **Insights** page (`ADMIN_EMAILS` only) shows totals:
    - the setup funnel, with how many stopped at each step
    - typical time to connect, to the first check and to the first save
    - saves per week
    - AI tools in use
    - sources connected and run
    - plans
    - dashboard events
  - The privacy page says this.
  - PostHog could be added later for page-level funnels, but it would add a third party and a cookie banner question for a small gain.
- **Mobile:**
  - Phones (640 px and narrower) get a bottom tab bar: Overview, Memories, Playbook, Setup, and More (everything else plus Sign out). The top menu didn't fit and its scrolling wasn't obvious.
  - Everything you tap is at least 44 px on touch screens. Text boxes are 16 px, so iOS doesn't zoom in.
  - On a phone, the overview numbers sit two to a row.
  - On a project page, sources that aren't set up are folded into one "N more sources you can connect" line, instead of 17 greyed-out buttons.
  - There is a styled "playbook not found" page.
  - StackMinder can be added to the iPad home screen as an app, with its own icon and no browser bars.
  - `npm run test:mobile` checks every dashboard and public page at phone, iPad portrait and iPad landscape sizes. It catches sideways scrolling, small tap targets and small text boxes.
- **Launch kit:**
  - The copy checks against Product Hunt's current limits (tagline 60, description 500, 3 tags, gallery 1270×760). The five gallery images are made from the demo account with the demo banner hidden.
  - The Reddit posts lead with useful content, because I couldn't verify each subreddit's self-promotion rules. Dave should check them before posting.

## Run 11: Chrome extension, setup wizard, starters, weekly email (Dec 8, Dave approved items 1-4)

- **Extension sign-in:** a separate key type (`api_keys.kind = 'extension'`), made by "Connect this browser" and handed to the extension through a content script on the StackMinder site. It only works on `/ext/*`, is refused on `/mcp`, and doesn't count toward the plan's tool limit: the extension isn't an AI tool, and charging a slot for it would punish people for using it. Connecting again replaces the old key.
- **Which pages it watches:** editor pages (`lovable.dev/projects`, `bolt.new`, `replit.com/@`) and preview hosts (`*.lovableproject.com`, `id-preview--*.lovable.app`, `*.webcontainer-api.io`, `*.replit.dev`). Published sites on the same domains (`*.lovable.app` that aren't previews, `*.replit.app`) are left alone, so visiting someone's live app sends nothing.
- **When it saves on its own:** only when the signs are clear: a build-error overlay cleared, or an error seen twice or more stopped after the AI's change and 20 quiet seconds. A one-off error that might just not have happened again gets a one-tap "Save fix" card instead. The saved fix is the AI's reply, with chat clutter like "Thought for 3 seconds" removed, cut to 1,500 characters and stripped of secrets on the server.
- **Only strong matches show** in the editor. A preview error the user didn't ask about shouldn't bring up loosely related notes. Lookups count as memory checks, so the Overview and the weekly email show what the extension caught.
- **The card uses a closed shadow root,** so the editor page's scripts can't read the fixes shown in it.
- **Wizard sample** is a real saved lesson and a real search, not a canned animation, so it proves search works on the person's own account. It's marked (`projects.is_sample`, lesson source `sample`) and kept out of plan limits, stats, the funnel and the email. It's removed on finish by default, because a sample fix would otherwise be found by real agents later.
- **Starter recommendations:** a playbook for one tool or framework (Lovable, Bolt, Replit, Next.js, Expo, Python, Firebase, Clerk, AI) is only suggested to people who picked it. "Good habits" always comes first.
- **First-steps email** goes only to accounts under 14 days old with nothing to report, so at most two. Older quiet accounts still get nothing.
