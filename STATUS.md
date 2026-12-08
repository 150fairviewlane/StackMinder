# StackMinder: build status

**Updated:** December 8, 2026 ("Run 11"): Chrome extension for Lovable, Bolt and Replit previews, a setup wizard with sample data, 7 more starter playbooks and a better weekly email. Before that, December 7, overnight build ("Run 9"): growth pack (public demo, shareable playbooks, badge), 9 more sources, and launch hardening (launch guide, `npm run live:check`, security review, clearer onboarding). Then launch prep ("Run 10"): launch kit, an Insights page, and a phone and iPad pass. Before that: renamed to **StackMinder** ("Run 8"), growth features ("Run 6") and your growth decisions ("Run 7").
**Earlier:** December 7 (Clerk, Resend, OpenAI/Anthropic, Firebase, Cloudflare, Slack, Discord), December 6 (pre-launch fixes and first live sources; coding playbook), December 5 (Phase 1 and hardening).
**Result:** Phase 1 is built and hardened, three Phase 2 features are built, StackMinder is a coding playbook as well as a bug memory, and the pre-launch gaps from the product audit are closed in code. **267 automated tests** (261 pass here; the 6 semantic-search tests need pgvector, which this run's machine could not install), **60 browser checks**, **151 touch and small-screen checks** and **12 extension checks in real Chromium** pass. The code is on GitHub (`150fairviewlane/StackMinder`); not deployed yet.

Where the code is: the attached `stackminder.zip` (also in the project files folder `stackminder/`). It includes the full git history (51 commits). Every judgment call is in `DECISIONS.md`.

## What's done and how it was tested

### Phase 1 (run 1)

| # | Piece | Tested how |
|---|-------|-----------|
| 1 | Database schema + row-level security | 10 tests on real Postgres: each user sees only their own data, users cannot change their own plan, search works |
| 2 | MCP server, 7 tools (9 since run 3), check logging | 10 tests with a real MCP client over HTTP |
| 3 | GitHub importer (commits, replit.md, .agents/memory) | 5 tests with a simulated GitHub API; re-importing creates no duplicates |
| 4 | Lesson extraction + rule-based fallback | 9 tests: rules for real, AI path with a simulated model, falls back if AI fails |
| 5 | Dashboard (iPad-friendly) | API tests plus browser checks (below) |
| 6 | Alerts engine + weekly digest | 10 tests: all 5 alert kinds, no repeat alerts, one email per week |
| 7 | Context pack | 3 tests |
| 8 | Push mode via GitHub pull request | 5 tests; only StackMinder's own block in the file is changed |
| 9 | Lovable importer (+ push to Lovable knowledge) | 6 tests with a simulated Lovable MCP server, including OAuth |
| 10 | Sentry importer | 3 tests; production errors with a known fix raise an alert |
| 11 | Stripe Checkout | 6 tests: real webhook signature checks, simulated Stripe API |
| 12 | Demo data | 5 tests |

### Run 2: hardening

| # | Piece | What it means for you | Tested how |
|---|-------|-----------------------|-----------|
| A1 | Security review and fixes | Rate limits (MCP, API, sign-in failures, imports), strict browser security headers, fonts served from the app (no Google tracking), constant-time secret checks, demo account can't change settings or send invites, one-click unsubscribe in digest emails, agents are told that memories are notes, not orders (prompt-injection guard). Full check that every table has row-level security. | 9 tests |
| A2 | End-to-end tests | A full journey test (sign up, create key, agent saves and finds a lesson over MCP, dashboard shows it) and real browser checks of every page | 1 journey test + 25 browser checks (`npm run test:browser`) |
| A3 | Connection guides | `docs/CONNECTING.md` and the Setup page cover Replit, Claude, ChatGPT, Lovable, Grok Build (formerly Cursor, renamed Nov 30), Claude Code and Grok, with a troubleshooting table. Steps checked against each product's docs on Dec 5. | Setup page in browser checks |
| A4 | Onboarding polish | First-run checklist that ticks itself off from real activity, "Add to Replit in one tap" button, live "Connected" status on the Setup page | 1 API test + browser checks |

### Run 2: Phase 2

| # | Piece | What it means for you | Tested how |
|---|-------|-----------------------|-----------|
| B1 | Semantic search (pgvector) | Optional. With a Voyage AI key, search also finds past fixes that mean the same thing in different words. Without the key, search is unchanged. | 8 tests on real pgvector with a stand-in embedder |
| B2 | Team workspaces | Teams share chosen projects. Owner, admin and member roles. Email invites. Team plan $15/seat billing. Enforced by the database. | 11 tests, including outsiders seeing nothing and Team billing webhooks |
| B3 | Pro features | Pro ($29) adds autopilot: daily import of new history, weekly lessons pull request. Export for everyone. Optional Founding $49/year price. | 8 tests with simulated GitHub and Stripe |

### Run 3: coding playbook (Dec 6)

| Piece | What it means for you | Tested how |
|-------|-----------------------|-----------|
| Playbook sections | Rules now have sections: stack, folder layout, naming, look and feel, integrations, how to work, testing, guardrails. Global or per project. | Tests on real Postgres |
| Agents check before building | New `check_playbook` tool: agents call it before a new feature, page, integration or project and get the matching rules plus past lessons. Agent instructions now describe StackMinder as "coding playbook and memory". | MCP tests with a real client |
| Self-growing playbook | When you correct an agent, it asks to save the correction with `save_rule`. | MCP tests |
| Making it visible | Agents tell you in one line when they follow a playbook rule or a remembered fix, and report which rules they used (`report_playbook_use`). The dashboard shows "followed 14 times". | MCP and browser tests |
| Starter playbooks | 5 ready-made playbooks, one tap each, removable. | API and browser tests |
| Draft from your best project | Reads a GitHub repo (or Lovable project knowledge) and suggests rules for you to keep, edit or drop. Drafts are hidden from agents until kept. | Tests with a simulated GitHub |
| Everywhere else | Context pack, push mode (replit.md / AGENTS.md / CLAUDE.md), Lovable knowledge and export now carry the playbook, grouped by section. Onboarding has an optional "set up your playbook" step. | Existing and new tests |

The MCP server has 9 tools (was 7).

### Run 4: pre-launch fixes and live-error sources (Dec 6)

| Piece | What it means for you | Tested how |
|-------|-----------------------|-----------|
| Secrets hidden before saving | API keys, passwords, tokens, card numbers, emails and phone numbers are replaced with `[REDACTED]` before anything is stored, from every tool and import. | 20+ tests with real-looking keys from 25 services |
| One-tap sign-in for AI tools | Add `https://YOUR-APP/mcp`, tap Allow, done. No key to copy, no key inside the address. Works for Replit, Claude, ChatGPT, Lovable, Grok Build, Claude Code and Codex. Keys still work as a fallback. | Full sign-in flow with a real MCP client: register, approve, token, refresh, revoke, expired and stolen-code cases |
| Built-in fixes library (111) | New accounts get answers on day one for common errors (Supabase RLS, Stripe webhooks, CORS, env vars, Vercel builds, OpenAI limits...). If a library fix works, it's saved to the person's own memory. | Tests that real errors match and unrelated text doesn't |
| Free plan: 3 projects | Was 1. | Plan tests |
| Codex | On the Setup page and in CONNECTING.md, one tap or key. | Setup tests |
| Privacy, terms, delete account | Draft privacy and terms pages (for a lawyer to review). Account > Delete my account (type DELETE) cancels billing and erases everything. | Tests that every row is gone and billing is cancelled; browser checks |
| Supabase errors | Reads the last 24 hours of API, database, auth and function errors plus security warnings. | Simulated Supabase API |
| Alert inbox | Each project gets an address; forward failure emails from any service there. No keys. | Simulated Resend/Postmark webhooks, signature check |
| Vercel errors | Failed builds and runtime errors. | Simulated Vercel API |
| Stripe problems | Failed webhook deliveries, disabled webhooks, payment errors caused by code. Restricted key only. | Simulated Stripe API |
| GitHub Actions | Failed workflow runs, with the failing log lines. Uses the existing GitHub connection. | Simulated GitHub API |
| Fix card and counter | Every lesson and every live-error alert has **Copy fix prompt** (paste into any AI tool). Overview shows "repeat bugs stopped", and the weekly email leads with it. | API and browser tests, iPad screenshots |

Live errors only link to a remembered fix on a strong match; anything new is saved as an open problem. Pro autopilot now checks the live sources daily.

### Run 5: more sources, Slack and Discord (Dec 7)

| Piece | What it means for you | Tested how |
|-------|-----------------------|-----------|
| Clerk | Sign-ins and sign-ups that fail because of setup (domain, social sign-in, bot protection). Wrong passwords are ignored. | Simulated Clerk logs API |
| Resend | Emails that bounce or fail (e.g. password resets), grouped by subject; send requests Resend rejected (unverified domain, limits). | Simulated Resend API |
| OpenAI and Anthropic | Key works and has credit (no tokens used). Finds retired or soon-retired model names in your GitHub code, with the official replacement, 60 days ahead. Flags model names your key can't use. | Simulated APIs and repo; retirement list from both providers' pages (Dec 6) |
| Firebase | Errors from Cloud Functions, Firestore, Auth and Hosting logs. | Simulated Google sign-in (real signed key) and Cloud Logging |
| Cloudflare | Worker errors, failed Pages builds, nameservers not switched, SSL "Flexible" (too many redirects), certificates not active. | Simulated Cloudflare API |
| Slack | Alerts posted to a channel. When someone says "fixed it" in a thread that started with an error, the fix is saved and StackMinder confirms in the thread. | Signed Slack events, simulated Slack API |
| Discord | Alerts posted to a channel. "Save fix to StackMinder" on any message saves the fix (Discord can't be watched message by message on Autoscale). | Signed Discord interactions (real Ed25519) |
| Library | 21 more fixes for these services (132 in total). | Matching tests |

Slack and Discord alerts work today by pasting a channel webhook address. One-tap "Add to Slack/Discord" and saving fixes from chat need the two apps you create (below).

### Run 6: growth features (Dec 7)

| Piece | What it means for you | Tested how |
|-------|-----------------------|-----------|
| Free Stack Health Check | Anyone can paste a public GitHub repo (plus optional domain and Supabase public key) at /check, no sign-up, and get an A to F report card in under a minute: exposed keys, retired AI models, unsafe database settings, broken email setup. A "Try StackMinder free" button at the end. Nothing stored, secrets never shown. | Simulated repo with 12 planted problems; secrets never in the output; rate limit |
| Saves card | Overview > "Make my Saves card": an image of the month for X/LinkedIn (wide) and Reddit (square) with your invite link, a public page with a big link preview, and Post on X / LinkedIn / Reddit buttons. Only totals and a first name are shown. | Image rendering, public page, no project names leak |
| Invites | Account > "Invite friends". One free month per friend who joins and connects an AI tool: a Stripe credit if you pay, 30 days of Builder if not. Up to 12 a year. | Claim rules, reward only after activity, Stripe credit amount, yearly cap |
| Community fix library | Opt-in on Account. Fixes are scrubbed and shown to others only once 3 different builders hit the same error ("3 builders hit this, 1 confirmed a fix worked"). Agents get them after your own memory and the built-in library. | Scrubbing, the 3-builder rule, opt-out removes, table unreadable |
| Privacy and terms | Drafts updated for all four. | Read-through |

![Saves card (wide)](docs/screenshots/saves-card-wide.png)

### Run 7: your growth decisions (Dec 7)

| Decision | What changed | Tested how |
|----------|--------------|-----------|
| Hours saved per repeat bug | Now **30 minutes** (was 15). Research: fixing a fresh software failure averages about 13 hours (Undo and Cambridge Judge Business School survey), and developers spend about 17 hours a week on debugging and maintenance (Stripe Developer Coefficient). A repeat bug is already solved once, so we only count the re-diagnosis: 30 minutes is under 4% of that, conservative and defensible. Still labelled "est.", adjustable. Sources in DECISIONS.md. | Card numbers |
| Invited friends get something | The friend's **first month of Builder is free** from the moment they accept. If they buy a paid plan during it, billing starts when the free month ends. One per person. | Welcome month given, plan is Builder, no trial after a past subscription |
| Give-to-get community | **Only people who share their fixes can see community fixes.** Others see "N builders hit this" and a nudge to turn on sharing. Enforced in the database. | Sharer sees the fix, non-sharer gets counts only |

### Run 8: renamed to StackMinder (Dec 7)

Everything now says **StackMinder**: the dashboard, sign-in page ("Never fix the same bug twice"), Setup instructions, the MCP server name and what agents announce ("Following your StackMinder playbook"), emails and digests, Saves cards, the free Health Check, privacy and terms, README and docs. The default addresses use **stackminder.app** (the alert inbox becomes `fix-…@in.stackminder.app`), and the package, test database and GitHub branch names use `stackminder`.

Nothing breaks for anything made under the old name: tool keys that start with `dfx_` still work (new keys start with `smk_`), and rule files in GitHub repos that carry the old DejaFixed markers are updated in place, not duplicated. No database changes were needed. Tested: 212 tests (new ones for old keys, old markers and redacting both key styles) and 50 browser checks.

The landing page demo and the pitch sheet (made earlier in the project chat) were renamed to StackMinder too.

### Run 9: overnight build (Dec 7)

**1. Growth pack**

| What | How it works | Tested how |
|------|--------------|-----------|
| Public demo | `DEMO_MODE=public` opens a look-only account full of sample saves at `/demo` (a banner says "You are looking at a demo account" with **Sign up free**). Any change is refused, and it resets every night with the alerts job. | Every kind of change refused, reset restores data, browser checks |
| Shareable playbooks | **Playbook > Share publicly** publishes a cleaned-up snapshot of your rules: names, keys, emails and project names are removed. You need at least 3 rules and can publish up to 5 playbooks. Each one gets a page at `/p/your-playbook` with a one-tap **Copy to my StackMinder** button, plus a gallery at `/p`. Pages are built for search engines: sitemap, robots.txt, link previews and structured data. | Publish, refresh, hide, copy (counted once per person), anonymizing, SEO tags |
| "Fixed by StackMinder" badge | **Account > Badge** gives a README or website snippet. It shows "never twice" by default, or your "N repeat bugs stopped" count if you turn that on. | Off by default, count only when on, light/dark |

**2. More sources (9)**

| Source | How it connects | What it reports |
|--------|-----------------|-----------------|
| Netlify | Personal access token + site name | Failed deploys with the error message |
| Render | API key (`rnd_`) + service ID | Build failed, start failed, pre-deploy failed |
| Railway | Account or project token + project ID | Failed and crashed deployments, with the last error lines from the log |
| PostHog | Personal API key (`phx_`, Query Read) + project ID + region | Browser exceptions users hit in the last day, with how many people hit each. Browser noise is skipped. |
| Better Stack, UptimeRobot | Paste the project's private address (project page > **Uptime alerts and user bug reports**) | Site down, SSL problems. "Back up" alerts are ignored. |
| Crisp, Intercom | Same card | Chat messages from your users that sound like a bug ("checkout is broken", "can't log in"). Sales questions are ignored. |
| Tally | Same card, on your bug report form | Every answer, except name, email and phone fields |

Nothing a customer types is stored with their name or contact details, and their words reach AI agents marked as a description, never as instructions. There are 11 new built-in fixes for these services (e.g. Render "no open port", Railway's internal database address, ChunkLoadError after a deploy). Tested: 14 tests with simulated responses for each service.

**3. Launch hardening**

- **Launch guide** in `docs/DEPLOY.md`. It covers what to do before deploying, every secret, what to set up after the first deploy, the live checks, a launch-day list and what to do if something goes wrong.
- **`npm run live:check`** runs 11 checks against your live app. These cover https, security headers, sign-in settings, a wrong `APP_URL` (which breaks one-tap sign-in), MCP with a real key, public pages, the look-only demo, webhooks and cron refusing strangers, and the database (schema version, pgvector, row-level security). For each service you give it a key for, it also runs the real reader, 15 services in all. It writes `live-check-report.md`, which ends with the 15 checks only you can do. Tested against a local copy of the app.
- **Security review** by hand. One fix: user bug reports are marked for agents (above). Checked with no change needed: page escaping, the demo lock, the PostHog address guard, webhook tokens, and key storage. `npm audit` finds 0 vulnerabilities. Details are in DECISIONS.md.
- **Onboarding**:
  - The setup steps are now: name a project, connect your tool, paste the instruction, then save a first lesson.
  - Each next step says why it matters, and a progress bar shows how far along you are.
  - "Which tool do you build with?" opens Setup on that tool.
  - There is a link to the demo for people who want to look first.
  - A one-time "You're set up" card lists the optional steps left.

Tests: 238 automated tests and 50 browser checks pass.

### Run 11: extension, setup wizard, starters, weekly email (Dec 8)

- **Chrome extension** (`extension/`, guide in `extension/README.md`):
  - It catches errors in Lovable, Bolt and Replit previews: crashes, failed API calls (for example Supabase refusing an insert) and build-error overlays.
  - If you fixed the same error before, a card in the editor shows the fix, with **Put fix in chat** and **Copy fix prompt**.
  - When the AI fixes something new and the error stays away, it saves what fixed it. It does this on its own when that's clear; otherwise it asks with one tap.
  - **Connect this browser** on the new Chrome extension page connects it with one tap. It has its own key, which works only for the extension and doesn't use up one of your connected tools.
  - Tested: 16 server tests, plus `npm run test:extension`, which runs it in real Chromium against fake Lovable pages (12 checks).
- **Setup wizard** (new accounts land on it):
  - First you pick your tools and stack.
  - Then you watch a real search find a sample past fix for a different tool and project, with about 30 minutes saved. This takes about 30 seconds.
  - Next it suggests starter playbooks that fit, one tap each.
  - Last, you connect your tool, or get the extension if you use Lovable, Bolt or Replit.
  - The sample project doesn't count toward the free plan or your stats, and it's removed when you finish unless you keep it.
- **Starter playbooks:** 7 new ones (12 in all):
  - Next.js + Supabase + Stripe
  - Bolt + Supabase
  - Expo + Supabase
  - Firebase
  - Clerk
  - FastAPI + Postgres
  - Ready to launch

  The ones that fit what you build with are suggested first in the wizard and on the Playbook page.
- **Weekly email:**
  - The subject now reads "StackMinder stopped 4 repeat bugs this week".
  - The email has a headline with hours saved and the total so far, a list of each bug it stopped (which tool and project), and fixes the extension saved.
  - New accounts with nothing yet get one "next step" email in their first two weeks instead of nothing.
  - The Account page has **Send me a test**, and the preview opens inside the page, which works on iPad.

### Run 10: launch prep (Dec 7)

- **Launch kit** (`StackMinder-Launch-Kit.pdf`, and `docs/LAUNCH-KIT.md` in the code):
  - The Product Hunt listing: 3 taglines, a description, tags, a maker comment and a launch-day plan, all within Product Hunt's limits. It comes with five ready-made 1270×760 gallery images.
  - A 75-second demo video script, shot by shot.
  - An X launch thread and five follow-up posts.
  - Reddit posts for r/SideProject and a helpful "5 bugs" post for the vibe-coding subreddits.
  - A before-launch checklist.
- **Insights page** (only for `ADMIN_EMAILS`):
  - It shows the setup funnel with where people stop, the typical time to the first save, saves per week, which AI tools and sources people use, and plans.
  - It's self-hosted, with no cookies and no third party, and shows totals only.
  - Tested: 3 tests (allow-listed events only, the funnel maths, admins only, the demo can't see it).
- **Phone and iPad:**
  - Phones get a bottom tab bar.
  - Everything you tap is at least 44 px. Text boxes don't zoom on iPhone.
  - The numbers sit two to a row on phones, and sources not set up yet are folded into one line.
  - The playbook "not found" page is styled.
  - StackMinder can be added to the iPad home screen as an app.
  - Tested: `npm run test:mobile`, 133 checks across 14 pages at three sizes.

## Needs a live check (could not be tested for real from here)

**New:** most of the checks below are now automated. Deploy, then run `npm run live:check` (see `docs/DEPLOY.md`). It does the app checks and the service checks for every key you give it, and lists the rest to do by hand.

These were built from each service's official docs and tested with simulated responses. Suggested order:

1. **Supabase for real:** the app creates its tables on first start; sign in with email. Confirm the `vector` extension turns on (Supabase has it).
2. **Replit:** import, publish, connect as an MCP server with the Authorization header; confirm Agent lists 9 tools and follows the standing instruction, including calling check_playbook before building something new. Try the "Add to Replit in one tap" button (Replit's docs don't show a full example with headers).
3. **Other tools:** connect Claude, ChatGPT, Lovable and Grok Build using the Setup page.
4. **GitHub importer, push mode and autopilot** with a real repository and fine-grained token.
5. **AI lesson extraction and playbook drafting:** one import and one "Draft my playbook" with a real `ANTHROPIC_API_KEY`.
6. **Lovable:** the "Connect Lovable" OAuth approval and the real shape of Lovable's chat history (manual token fallback exists).
7. **Sentry:** one import with a real token.
8. **Stripe test mode:** `npm run stripe:setup` (6 prices), webhook endpoint, buy each plan with card 4242..., Team checkout with 2+ seats, and the customer portal settings for switching plans and seat quantities (README).
9. **Resend:** the weekly digest and team invite emails from a verified domain; the unsubscribe link.
10. **Voyage AI:** one search with a real `VOYAGE_API_KEY`, and tune the 0.55 similarity threshold on real lessons.
11. **Scheduled jobs on Autoscale** via Supabase pg_cron: alerts, digest and autopilot (README).
12. **Rate limits behind Replit's proxy:** confirm visitors get separate limits (`TRUST_PROXY=1`).

New from run 4:

13. **One-tap sign-in with each tool:** Claude, ChatGPT, Replit, Lovable, Grok Build, Claude Code, Codex. Confirm each opens the StackMinder page, Allow works, and the tool keeps working after an hour (token refresh). Add `https://YOUR-APP/oauth/authorize**` to Supabase redirect URLs first.
14. **Supabase logs:** one import with a real access token; confirm the log column and source names match (the endpoint changed in September 2026).
15. **Vercel:** one import with a real token; confirm the shape of build error events.
16. **Stripe:** create a restricted key (read: Events, Webhook Endpoints, PaymentIntents) and run one check in test mode.
17. **GitHub Actions:** a fine-grained token with *Actions: Read* on a repo with a failed run.
18. **Alert inbox:** Resend Inbound on a subdomain (MX record), webhook URL and signing secret; forward one real failure email. Confirm the endpoint for fetching the email body.
19. **Delete account** on the real Supabase project with `SUPABASE_SERVICE_ROLE_KEY` set.

New from run 5:

20. **Clerk:** one check with a real secret key; confirm the field names in the logs response (Clerk's docs show no full example).
21. **Resend:** a Full access key; confirm bounced/failed emails and `/logs` appear.
22. **OpenAI and Anthropic:** one check with real keys on a repo that uses a model; confirm no false "can't use" warnings.
23. **Firebase:** a real service account with Logs Viewer; confirm Cloud Functions errors appear.
24. **Cloudflare:** a real token; confirm the Workers Observability response and permission names.
25. **Slack app** from `docs/slack-app-manifest.yml`: Add to Slack, test message, invite the bot, say "fixed it" in an error thread.
26. **Discord app:** Add to Discord, `npm run discord:register`, use "Save fix to StackMinder" on a reply.

New from run 6:

27. **Health check on real repos:** run /check on 3 or 4 real public vibe-coded repos (Lovable, Replit, Bolt exports) and tune what counts as a problem, so the grades feel fair.
28. **Link previews:** post a Saves card link on X, LinkedIn and Reddit and check the big image shows (each site caches previews).
29. **Invite reward in Stripe test mode:** a subscribed inviter, a friend who connects a tool; confirm the credit appears on the next invoice. Also have the friend buy a plan during their free month and confirm Checkout shows the trial ending when that month ends.

New from run 9:

30. **Netlify, Render, Railway, PostHog:** covered by `npm run live:check` with their keys. Break a deploy on purpose if it says WARN (no recent failures to read).
31. **Webhook sources:** send the test event from Better Stack, UptimeRobot, Crisp, Intercom and Tally to a project's addresses.
32. **Public playbooks and badge:** publish one, open `/p/...` on a phone, copy it into a second account, and paste the badge into a README on GitHub (GitHub caches images, so the count can lag up to an hour).
33. **Add to Home Screen on your iPad:** open StackMinder in Safari, tap Share, then "Add to Home Screen". It should open full screen with the StackMinder icon.
34. **Insights:** set `ADMIN_EMAILS` and check the numbers after your own test sign-up.

New from run 11:

35. **Extension on real editors:** load `extension/` unpacked in desktop Chrome, connect it, then break something in a Lovable, a Bolt and a Replit project. Check that the card shows and that the AI's reply is read correctly. Reading the chat is generic, so each editor's page layout needs a look.
36. **Weekly email from Resend:** tap **Send me a test** on the Account page once `RESEND_API_KEY` is set.

## Things only you can do

- Publish the Chrome extension: a Chrome Web Store developer account ($5 one-time), then upload `dist/stackminder-extension.zip` (`npm run extension:pack`), and set `EXTENSION_STORE_URL` to its store page. A privacy policy URL is required (use `/privacy`).

- Create the GitHub repo (suggested name: `150fairviewlane/stackminder`) and ask me to push.
- Buy `stackminder.app`, set `APP_URL` to it, and use `in.stackminder.app` for the alert inbox (`INBOUND_EMAIL_DOMAIN`).
- Deploy (follow `docs/DEPLOY.md`) and run `npm run live:check`, then the by-hand checks it lists.
- Have a lawyer review `/privacy` and `/terms` and fill in the [bracketed] company details.
- Pick an inbound email provider (Resend recommended), add the MX record for e.g. `inbox.stackminder.app`, and set `INBOUND_EMAIL_DOMAIN`, `INBOUND_WEBHOOK_SECRET`, `RESEND_INBOUND_SIGNING_SECRET`.
- Set `SUPABASE_SERVICE_ROLE_KEY` in Replit Secrets (for account deletion).
- No OAuth apps need registering for AI tools: they register themselves with StackMinder.
- Create the Slack app (paste `docs/slack-app-manifest.yml`, about 2 minutes) and the Discord application (README "Slack and Discord"), and add their 6 secrets. Until then, Slack and Discord work for alerts by pasting a webhook address.
- Optional: set `HEALTHCHECK_GITHUB_TOKEN` so the free check isn't limited to GitHub's 60 anonymous requests an hour (about 30 checks an hour without it).
- Have the lawyer also review the new community, Saves card, invite and health check sections of the privacy policy and terms.
- Refresh the AI model retirement list (`src/library/models.ts`) when OpenAI or Anthropic announce retirements (or ask me to).

## What's left / suggested next

- Do the live checks above, in the order of the README.
- Pre-launch checks from the brief: USPTO trademark search for StackMinder, buy stackminder.app (and stackminder.com later if wanted).
- Ideas not built yet: Lovable Cloud logs, Firebase Crashlytics; a Claude Code plugin with hooks; Copilot instructions; GitHub sign-in instead of pasted tokens; rate limits shared across instances (today they are per instance, fine for one Replit deployment); smarter "outdated lesson" detection; a team activity feed.

## How to resume or re-run the tests

Copy the project, run `npm install`, start a local Postgres 16 with pgvector, then `npm test`. Tests create their own database `stackminder_test`. `npm run test:browser` needs Chrome.

Resume rule for unattended runs: everything in this file is Done. Same rules as before: test offline, mark live checks, never push without asking.
