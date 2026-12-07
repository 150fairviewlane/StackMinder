# Launch guide

The order to go from "code in a folder" to "live with paying users", with a script that checks the parts a person shouldn't have to check by hand. The click-by-click steps for each part are in the [README](../README.md); this page is the map and the checklist.

Allow about two evenings: one to deploy and connect, one to run the live checks and fix what they find.

---

## Part 1. Before you deploy (15 minutes)

- [ ] **GitHub repository** `150fairviewlane/stackminder` (private). Ask Claude to push the code.
- [ ] **Domain** `stackminder.app` bought, or decide to start on the free `*.replit.app` address and switch later. Switching later means updating `APP_URL`, Supabase's redirect addresses and any webhook addresses you've pasted into other services, so it's easier to start on the real domain.
- [ ] **Accounts:** Supabase, Replit (Core or Pro), and when you're ready to charge: Stripe, Resend.
- [ ] **Password manager entry** called "StackMinder secrets", to keep every value below. `ENCRYPTION_KEY` can never change once people connect services, so keep it safe.

## Part 2. Deploy (45 minutes)

Follow README steps 1 to 7. In short:

1. Supabase project. Copy the Project URL, the anon key and the **Session pooler** connection string.
2. Tables are created by the app on its first start (or run `db/schema.sql` in the SQL editor).
3. Import the repository into Replit.
4. Secrets. The required ones are below.
5. Publish on **Autoscale**. Put the live address in `APP_URL` and publish again.
6. Supabase **Authentication > URL Configuration**: the Site URL and Redirect URLs, including `https://YOUR-APP/oauth/authorize**`.
7. Sign in, then connect Replit (one tap, or with a key).

### Required secrets

| Secret | Value |
|---|---|
| `SUPABASE_DB_URL` | Session pooler string, with your database password in it |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY` | From Supabase Project Settings > API |
| `APP_URL` | `https://stackminder.app` (no slash at the end) |
| `ENCRYPTION_KEY` | 40+ random characters. **Never change it.** |
| `CRON_SECRET` | 40+ random characters |
| `SUPABASE_SERVICE_ROLE_KEY` | Needed for "Delete my account". Server-side only. |

### Recommended secrets for launch

| Secret | Why |
|---|---|
| `ANTHROPIC_API_KEY` | Better lessons from imports, and "Draft my playbook" |
| `VOYAGE_API_KEY` | Search by meaning (pgvector must be on: Database > Extensions > vector) |
| `RESEND_API_KEY`, `DIGEST_FROM_EMAIL` | Monday digest and team invites from your own domain |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_*` | Paid plans: run `npm run stripe:setup` in test mode first |
| `ADMIN_EMAILS` | Your email. Turns on the **Insights** page (setup funnel, sources, saves per week). Only these addresses can open it. |
| `DEMO_MODE=public` | The look-only demo at `/demo` for your landing page and posts. It resets every night. |
| `HEALTHCHECK_GITHUB_TOKEN` | The free Stack Health Check needs it to handle more than about 30 checks an hour |
| `INBOUND_EMAIL_DOMAIN`, `INBOUND_WEBHOOK_SECRET`, `RESEND_INBOUND_SIGNING_SECRET` | The alert inbox (`fix-…@in.stackminder.app`) |
| Slack and Discord (6 secrets) | One-tap "Add to Slack/Discord". Until they're set, people can still paste a webhook address. |

## Part 3. Right after the first deploy (30 minutes)

- [ ] **Scheduled jobs:** pg_cron and pg_net in Supabase, then the three `cron.schedule` calls in the README ("Daily alerts and the Monday digest on Autoscale"). The 11:00 UTC alerts job also resets the public demo.
- [ ] **Stripe webhook** to `https://YOUR-APP/webhooks/stripe`, using the events listed in the README. Set up the customer portal for switching plans and seats.
- [ ] **Alert inbox:** an MX record for `in.stackminder.app` pointing to Resend Inbound, and a webhook to `https://YOUR-APP/webhooks/inbound-email/YOUR_INBOUND_WEBHOOK_SECRET`.
- [ ] **Slack app** from `docs/slack-app-manifest.yml`, and a **Discord app**, then `npm run discord:register`.
- [ ] **Lawyer review** of `/privacy` and `/terms`. Fill in the [bracketed] company details.

## Part 4. Run the live checks (20 minutes, plus fixing)

The script calls your live app like a visitor and an AI tool would. For each service you give it a key for, it runs the same code StackMinder uses on the real service. That is how a changed field name or address shows up before a user finds it. It never changes anything in those services, and it never prints keys.

On your computer, or in the Replit Shell:

```bash
APP_URL=https://stackminder.app \
LIVE_API_KEY=smk_...            # a key from your own Setup page
DATABASE_URL=postgresql://...   # optional: same as SUPABASE_DB_URL, to check the schema and RLS
npm run live:check
```

It prints PASS, WARN, FAIL or skip for each check. It also writes `live-check-report.md`, which ends with a list of the checks only a person can do. The script exits with an error if anything failed, so it can also run after each deploy. `npm run live:check -- --list` shows every check, and `--only app` or `--only svc-stripe` runs just some of them.

### What the app checks cover

- The app is up, uses https, and sends its security headers.
- The Supabase settings reach the browser.
- The one-tap sign-in information and the MCP "please sign in" answer both point at `APP_URL`. A wrong `APP_URL` is the most common launch mistake, and it breaks one-tap sign-in for every tool.
- MCP works with a real key: 9 tools are listed and `list_projects` answers.
- These public pages load: health check, playbook gallery, privacy, terms, sitemap, robots and badge.
- The demo is look-only.
- The Stripe webhook, project webhooks, alert inbox and cron all refuse calls that are unsigned or carry the wrong secret.
- The database has schema version 7, pgvector on, and row-level security on for every private table.

### Service checks

Set the keys for the services you use. Use test-mode or read-only keys where the service offers them. A service with no keys is skipped.

| Service | Variables |
|---|---|
| Supabase logs | `LIVE_SUPABASE_TOKEN` (sbp_…), `LIVE_SUPABASE_REF` |
| Vercel | `LIVE_VERCEL_TOKEN`, `LIVE_VERCEL_PROJECT`, optional `LIVE_VERCEL_TEAM` |
| Stripe | `LIVE_STRIPE_KEY` (a test-mode restricted key `rk_test_…`) |
| GitHub Actions + model scan | `LIVE_GITHUB_TOKEN`, `LIVE_GITHUB_REPO` (owner/name) |
| Sentry | `LIVE_SENTRY_TOKEN`, `LIVE_SENTRY_ORG`, `LIVE_SENTRY_PROJECT` |
| Clerk | `LIVE_CLERK_KEY` (sk_test_…) |
| Resend | `LIVE_RESEND_KEY` |
| OpenAI / Anthropic | `LIVE_OPENAI_KEY` and/or `LIVE_ANTHROPIC_KEY` |
| Firebase | `LIVE_FIREBASE_SA_FILE` (path to the service account JSON), optional `LIVE_FIREBASE_PROJECT` |
| Cloudflare | `LIVE_CLOUDFLARE_TOKEN`, `LIVE_CLOUDFLARE_ACCOUNT` and/or `LIVE_CLOUDFLARE_ZONE`, optional `LIVE_CLOUDFLARE_PAGES`, `LIVE_CLOUDFLARE_WORKER` |
| Netlify | `LIVE_NETLIFY_TOKEN`, `LIVE_NETLIFY_SITE` |
| Render | `LIVE_RENDER_KEY` (rnd_…), `LIVE_RENDER_SERVICE` (srv-…) |
| Railway | `LIVE_RAILWAY_TOKEN`, `LIVE_RAILWAY_PROJECT`, optional `LIVE_RAILWAY_SERVICE`, `LIVE_RAILWAY_TOKEN_KIND=project` |
| PostHog | `LIVE_POSTHOG_KEY` (phx_…), `LIVE_POSTHOG_PROJECT`, optional `LIVE_POSTHOG_HOST` (us, eu or your own address) |
| Voyage AI | `VOYAGE_API_KEY` |

**WARN on a service** means the key works but nothing has failed there recently, so the error fields weren't seen. The easiest fix is to break something on purpose in a test project, then run it again:

- push a commit that fails to build on Vercel, Netlify, Render or Railway
- add a GitHub Actions step that runs `exit 1`
- call `throw new Error('test')` from a page that has PostHog

### What only you can do

The report lists these with steps:

- Replit Agent actually follows the playbook.
- One-tap sign-in works in each AI tool.
- Lovable import and AI extraction.
- Stripe test purchases and the customer portal.
- Emails arrive from your domain.
- The scheduled jobs ran the next morning.
- A real forwarded alert email arrives.
- Each webhook source works: Better Stack, UptimeRobot, Crisp, Intercom and Tally all have a "send test" button.
- The Slack and Discord apps.
- Delete account.
- Health check grades feel fair.
- Link previews show.
- The invite reward.
- Rate limits are per visitor.

## Part 5. Launch day

- [ ] `npm run live:check` with no FAIL lines.
- [ ] Stripe switched from test to live mode: new live keys, prices (`npm run stripe:setup` with the live key) and webhook. Buy the cheapest plan yourself with a real card, then refund it.
- [ ] `DEMO_MODE=public` (never `true`) if you link to the demo.
- [ ] Sign up with a fresh email on a phone and an iPad and walk through the welcome steps.
- [ ] Watch Replit's deployment logs for an hour after you post.

## If something goes wrong

- **The app won't start:** read the first red line in the Replit console. Database errors are almost always the pooler string or the password.
- **One-tap sign-in loops or says "redirect not allowed":** `APP_URL` doesn't match the real address, or `https://YOUR-APP/oauth/authorize**` is missing from Supabase's Redirect URLs.
- **Webhooks return 404 after a domain change:** the old addresses in Stripe, Resend, Slack and each project's uptime and bug-report services still point at the old domain. Update them.
- **Rolling back:** Replit > Deployments > pick the previous deployment > Redeploy. Database changes are additive only (new columns and tables), so an older version of the app runs fine on a newer database.
