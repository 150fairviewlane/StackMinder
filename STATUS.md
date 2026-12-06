# DejaFixed: build status

**Updated:** December 6, 2026: coding playbook added (see "Run 3" below).
**Earlier:** December 5, 2026, end of the second overnight run.
**Result:** Phase 1 is built and hardened, three Phase 2 features are built (semantic search, team workspaces, Pro autopilot), and DejaFixed is now a coding playbook as well as a bug memory. **133 automated tests** pass against a real Postgres database (with pgvector), and **31 browser checks** pass in headless Chrome at iPad and phone sizes. Nothing has been pushed to GitHub or deployed yet.

Where the code is: the attached `dejafixed.zip` (also in the project files folder `dejafixed/`). It includes the full git history (22 commits). Every judgment call is in `DECISIONS.md`.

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
| 8 | Push mode via GitHub pull request | 5 tests; only DejaFixed's own block in the file is changed |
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
| Agents check before building | New `check_playbook` tool: agents call it before a new feature, page, integration or project and get the matching rules plus past lessons. Agent instructions now describe DejaFixed as "coding playbook and memory". | MCP tests with a real client |
| Self-growing playbook | When you correct an agent, it asks to save the correction with `save_rule`. | MCP tests |
| Making it visible | Agents tell you in one line when they follow a playbook rule or a remembered fix, and report which rules they used (`report_playbook_use`). The dashboard shows "followed 14 times". | MCP and browser tests |
| Starter playbooks | 5 ready-made playbooks, one tap each, removable. | API and browser tests |
| Draft from your best project | Reads a GitHub repo (or Lovable project knowledge) and suggests rules for you to keep, edit or drop. Drafts are hidden from agents until kept. | Tests with a simulated GitHub |
| Everywhere else | Context pack, push mode (replit.md / AGENTS.md / CLAUDE.md), Lovable knowledge and export now carry the playbook, grouped by section. Onboarding has an optional "set up your playbook" step. | Existing and new tests |

Now **133 automated tests** and **31 browser checks** pass. The MCP server has 9 tools (was 7).

## Needs a live check (could not be tested for real from here)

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

## What's left / suggested next

- Push the code to `150fairviewlane/dejafixed` (waiting for you to create the repo).
- Do the live checks above, in the order of the README.
- Pre-launch checks from the brief: dejafix.com registration date, USPTO trademark search, buy dejafixed.com.
- Ideas not built yet: OAuth sign-in for MCP connectors instead of keys (Claude and ChatGPT both prefer it); GitHub sign-in instead of pasted tokens; rate limits shared across instances (today they are per instance, fine for one Replit deployment); smarter "outdated lesson" detection; a team activity feed.

## How to resume or re-run the tests

Copy the project, run `npm install`, start a local Postgres 16 with pgvector, then `npm test`. Tests create their own database `dejafixed_test`. `npm run test:browser` needs Chrome.

Resume rule for unattended runs: everything in this file is Done. Same rules as before: test offline, mark live checks, never push without asking.
