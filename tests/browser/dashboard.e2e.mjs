// Browser end-to-end check of the dashboard, the way a person uses it on an
// iPad. Starts StackMinder in demo mode on a scratch database, then clicks
// through every page in headless Chrome.
//
//   npm run test:browser
//
// Needs Chrome or Chromium installed (set CHROME_PATH if it is not at
// /usr/bin/google-chrome) and a local Postgres (TEST_DATABASE_URL's server).
// Not part of `npm test`, because Replit does not have Chrome by default.

import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import pg from 'pg';
import { chromium } from 'playwright-core';

const admin = (process.env.TEST_DATABASE_URL ?? 'postgresql://postgres@localhost:5432/stackminder_test').replace(/\/[^/]+$/, '/postgres');
const dbName = 'stackminder_browser';
const dbUrl = admin.replace(/\/postgres$/, `/${dbName}`);
const port = 3998;
const base = `http://localhost:${port}`;

const c = new pg.Client({ connectionString: admin });
await c.connect();
await c.query(`drop database if exists ${dbName} with (force)`);
await c.query(`create database ${dbName}`);
await c.end();
const shim = new pg.Client({ connectionString: dbUrl });
await shim.connect();
await shim.query((await import('node:fs')).readFileSync(new URL('../../db/local/supabase-shim.sql', import.meta.url), 'utf8'));
await shim.end();

const app = spawn('npx', ['tsx', 'src/index.ts'], {
  env: { ...process.env, SUPABASE_DB_URL: dbUrl, DEMO_MODE: 'true', PORT: String(port), APP_URL: base, RUN_BACKGROUND_JOBS: 'false', SUPABASE_URL: 'https://example.supabase.co', SUPABASE_ANON_KEY: 'anon' },
  stdio: ['ignore', 'pipe', 'inherit'],
  detached: true, // own process group, so the whole server stops at the end
});
const stopApp = () => { try { process.kill(-app.pid, 'SIGTERM'); } catch {} };
process.on('exit', stopApp);
let ready = false;
app.stdout.on('data', (d) => { if (String(d).includes('is running')) ready = true; });
for (let i = 0; i < 60 && !ready; i++) await wait(500);
if (!ready) throw new Error('StackMinder did not start');

const failures = [];
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what); };

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome' });
try {
  const page = await browser.newPage({ viewport: { width: 820, height: 1180 }, hasTouch: true });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource.*(403|example\.supabase)/.test(m.text())) errors.push(m.text()); });
  page.on('dialog', (d) => d.accept());
  const go = async (hash) => { await page.evaluate((h) => (location.hash = h), hash); await page.waitForTimeout(700); };
  const visible = async (text) => (await page.getByText(text, { exact: false }).first().isVisible().catch(() => false));

  await page.goto(base);
  await page.waitForTimeout(800);
  check(await visible('Sign in to StackMinder'), 'sign-in page shows');
  check(!(await page.locator('#nav').isVisible()), 'menu hidden before sign-in');

  await page.getByRole('button', { name: 'Open the demo' }).click();
  await page.waitForTimeout(1200);
  check(await visible('Hi Demo builder'), 'demo overview opens');
  check(await visible('Heads up'), 'alerts shown');
  const more = page.getByRole('button', { name: /Show \d+ more/ });
  if (await more.count()) { await more.click(); await page.waitForTimeout(200); }
  check(await visible('Possibly outdated'), 'all alerts listed after Show more');
  check(await visible('Memory check rate'), 'check-rate panel shown');

  // Fix it ladder
  await page.getByRole('button', { name: 'Fix it' }).first().click();
  await page.waitForTimeout(400);
  check(await visible('Step 1 of 6'), 'Fix it dialog step 1');
  await page.getByRole('button', { name: /Next step/ }).click();
  await page.waitForTimeout(600);
  check(await visible('Step 2 of 6'), 'Fix it moves to step 2');
  await page.getByRole('button', { name: 'Close' }).click();

  // Add, find, edit and delete a lesson
  await go('#/memories');
  await page.getByRole('button', { name: 'Add a lesson' }).click();
  await page.getByLabel('Title').fill('Browser test: Vite env var undefined');
  await page.getByLabel('What went wrong').fill('import.meta.env.VITE_KEY was undefined in production');
  await page.getByLabel('What fixed it').fill('Prefix the secret with VITE_ and rebuild');
  await page.getByLabel('Tags (comma separated)').fill('vite, env');
  await page.getByRole('button', { name: 'Save' }).click();
  await page.waitForTimeout(800);
  check(await visible('Browser test: Vite env var undefined'), 'new lesson appears');
  await page.getByPlaceholder('Search lessons').fill('Vite env');
  await page.waitForTimeout(900);
  check((await page.locator('.lesson, .card').filter({ hasText: 'Browser test' }).count()) >= 1, 'search finds the new lesson');
  const card = page.locator('article.lesson').filter({ hasText: 'Browser test: Vite env var undefined' }).first();
  await card.getByRole('button', { name: 'Edit' }).click();
  await page.getByLabel('Title').fill('Browser test: Vite env var missing');
  await page.getByRole('button', { name: 'Save' }).click();
  await page.waitForTimeout(800);
  check(await visible('Browser test: Vite env var missing'), 'edit saved');
  await page.locator('article.lesson').filter({ hasText: 'Browser test: Vite env var missing' }).first().getByRole('button', { name: 'Delete' }).click();
  await page.waitForTimeout(800);
  check(!(await visible('Browser test: Vite env var missing')), 'delete removes it');

  // Library: a common error with nothing in memory yet
  await go('#/memories');
  await page.getByPlaceholder(/Search lessons/).fill('Error: Hydration failed because the server rendered HTML didn\'t match the client');
  await page.waitForTimeout(1200);
  check(await visible('From the StackMinder library') && await visible('Next.js hydration mismatch'), 'search shows a library fix for a common error');

  // Project page
  await go('#/');
  check(await visible('repeat bugs stopped'), 'overview shows the repeat bugs stopped counter');
  await page.screenshot({ path: 'docs/screenshots/ipad-overview-counter.png', fullPage: false });
  check(await visible('Make my Saves card'), 'overview offers the shareable Saves card');
  await page.getByRole('button', { name: 'Make my Saves card' }).click();
  await page.waitForTimeout(400);
  check(await visible('Name on the card') && await page.getByRole('button', { name: 'Make the card' }).isVisible(), 'Saves card dialog opens');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  await page.locator('a.card', { hasText: 'Client Portal' }).click();
  await page.waitForTimeout(900);
  check(await visible('Import history') && await visible('Copy context pack'), 'project page shows imports and context pack');
  // Sources not set up yet are folded into one line; open it.
  await page.locator('details.not-ready summary').click();
  await page.waitForTimeout(200);
  check(await visible('Supabase logs') && await visible('Vercel builds') && await visible('Alert inbox'), 'project page offers live error sources and the alert inbox');
  check(await page.getByRole('button', { name: /Copy fix prompt|Copy prompt to fix it/ }).first().isVisible(), 'lessons have a copy-prompt button (fix card)');
  check(await visible('Clerk sign-ins') && await visible('Resend emails') && await visible('AI models and keys') && await visible('Firebase logs') && await visible('Cloudflare'), 'project page offers the newer sources');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.waitForTimeout(400);
  check(await visible('Watch Clerk sign-ins') && await visible('Cloudflare account ID') && await visible('Firebase project ID'), 'project settings have the newer source fields');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);

  // Setup: tabs and the standing instruction; demo cannot create keys
  await go('#/setup');
  check(await visible('Use StackMinder, my coding playbook and memory'), 'standing instruction shown');
  await page.getByRole('button', { name: 'Claude Code' }).click();
  await page.waitForTimeout(300);
  check(await visible('claude mcp add'), 'Claude Code tab shows its command');
  check(await visible('One tap, no key'), 'one-tap sign-in is the default way to connect');
  await page.screenshot({ path: 'docs/screenshots/ipad-setup-one-tap.png', fullPage: false });
  await page.getByRole('button', { name: 'Codex' }).click();
  await page.waitForTimeout(300);
  check(await visible('codex mcp add stackminder --url'), 'Codex tab shows its command');
  await page.getByRole('link', { name: /Use a key instead/ }).click();
  await page.waitForTimeout(300);
  check(await visible('bearer_token_env_var'), 'Codex key fallback shows the config file lines');
  await page.getByRole('button', { name: /Create .* key/ }).first().click();
  await page.waitForTimeout(600);
  check(await visible('Not available in the demo'), 'demo cannot create keys');

  // Playbook: suggested rules to review, sections, starters
  await go('#/playbook');
  check(await visible('Review 2 suggested rules') && await visible('Validate input and API data with zod.'), 'playbook shows suggested rules to review');
  check(await page.locator('h3', { hasText: 'Stack and tools' }).isVisible() && await page.locator('h3', { hasText: 'Guardrails (never do this)' }).isVisible(), 'playbook groups rules by section');
  check(await visible('followed 14 times'), 'playbook shows how often a rule was followed');
  await page.screenshot({ path: 'docs/screenshots/ipad-playbook.png', fullPage: false });
  await page.getByRole('button', { name: 'Keep the ticked rules' }).click();
  await page.waitForTimeout(900);
  check(!(await visible('Review 2 suggested rules')) && await visible('Send email with Resend from a server route.'), 'kept suggestions join the playbook');
  const aiCard = page.locator('.card', { hasText: 'Apps with AI features' });
  await aiCard.getByRole('button', { name: 'Use this' }).click();
  await page.waitForTimeout(900);
  check(await page.locator('.lesson', { hasText: 'Call AI model APIs only from the server' }).first().isVisible() && await aiCard.locator('.pill.ok').isVisible(), 'a starter playbook is added in one tap');
  await page.locator('.lesson', { hasText: 'Use TypeScript for all new code.' }).getByRole('button', { name: 'Edit' }).click();
  await page.waitForTimeout(300);
  check(await visible('Edit rule'), 'rules can be edited');
  await page.getByRole('button', { name: 'Close' }).click();

  // Team page (demo has a team with one teammate and a shared project)
  await go('#/team');
  check(await visible('Riverside Studio') && await visible('Sam (demo teammate)'), 'team page shows the team and its members');
  await go('#/');
  check(await visible('Team: Riverside Studio'), 'shared project is marked on the overview');

  // Links with a query part open the right page (Add a lesson from the overview)
  await go('#/memories?new=1');
  check(await page.getByLabel('What fixed it').isVisible().catch(() => false), '"Add a lesson" link opens the lesson form');
  await page.getByRole('button', { name: 'Close' }).click();

  const navFits = await page.evaluate(() => { const n = document.getElementById('nav'); return n.scrollWidth <= n.clientWidth + 1; });
  check(navFits, 'whole menu fits on an iPad');

  for (const [hash, text] of [['#/playbook', 'Your playbook'], ['#/integrations', 'GitHub'], ['#/account', 'Builder']]) {
    await go(hash);
    check(await visible(text), `${hash} opens`);
  }
  await go('#/integrations');
  check(await visible('Supabase') && await visible('Vercel') && await visible('Stripe (your own app') && await visible('Alert inbox (no setup)'), 'integrations lists the new sources');
  check(await visible('Team chat') && await visible('Saving fixes:') && await page.locator('h3', { hasText: 'Discord' }).isVisible(), 'integrations has Slack and Discord');
  check(await visible('Clerk (sign-in)') && await visible('Resend (email)') && await visible('Anthropic (Claude API)') && await page.locator('h3', { hasText: 'Firebase' }).isVisible() && await page.locator('h3', { hasText: 'Cloudflare' }).isVisible(), 'integrations lists Clerk, Resend, OpenAI/Anthropic, Firebase, Cloudflare');
  await page.screenshot({ path: 'docs/screenshots/ipad-integrations-chat.png', fullPage: false });
  await go('#/account');
  check(await visible('Delete my account') && await visible('Privacy policy'), 'account page has delete account and legal links');
  check(await visible('Invite friends, get free months') && await visible('Community fix library'), 'account page has invites and the community library');
  await page.getByRole('button', { name: "Preview this week's email" }).click();
  await page.waitForTimeout(700);
  const digestFrame = page.frameLocator('dialog iframe');
  check(await digestFrame.getByText('repeat bugs stopped').first().isVisible().catch(() => false), 'weekly email preview opens in the page (no pop-up)');
  await page.screenshot({ path: 'docs/screenshots/ipad-digest-preview.png', fullPage: false });
  await page.locator('dialog').getByRole('button', { name: 'Close' }).click();
  await page.locator('h2', { hasText: 'Invite friends' }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'docs/screenshots/ipad-invite-community.png', fullPage: false });
  // Setup wizard: pick tools, watch the sample save, add a starter, connect.
  await go('#/welcome');
  await page.waitForTimeout(500);
  check(await visible('Welcome to StackMinder'), 'wizard opens');
  await page.getByRole('button', { name: 'Lovable' }).click();
  await page.getByRole('button', { name: 'Supabase' }).click();
  check((await page.getByRole('button', { name: 'Lovable' }).getAttribute('aria-pressed')) === 'true', 'wizard: tool chip toggles on');
  await page.screenshot({ path: 'docs/screenshots/ipad-wizard-1.png', fullPage: false });
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.waitForTimeout(600);
  await page.getByRole('button', { name: 'Run the demo' }).click();
  await page.waitForTimeout(3500);
  check(await visible('Found it. Repeat bug stopped.') && await visible('this happened before in Sample: Recipe box'), 'wizard: sample run finds the past fix');
  await page.screenshot({ path: 'docs/screenshots/ipad-wizard-2.png', fullPage: true });
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.waitForTimeout(600);
  check(await visible('Lovable + Supabase'), 'wizard: recommends the Lovable + Supabase starter');
  await page.getByRole('button', { name: /^Add \d+ rules$/ }).last().click();
  await page.waitForTimeout(600);
  check(await visible('Added'), 'wizard: starter added with one tap');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.waitForTimeout(500);
  check(await visible('Get the Chrome extension') && await visible('Connect Lovable'), 'wizard: connect step offers the tool and the extension');
  await page.screenshot({ path: 'docs/screenshots/ipad-wizard-4.png', fullPage: false });
  await page.getByRole('button', { name: 'Go to my overview' }).click();
  await page.waitForTimeout(900);
  check(!(await visible('Sample: Recipe box')), 'wizard: sample project removed when finished');
  await go('#/extension');
  check(await visible('Chrome extension') && await visible('Connect this browser'), 'extension page opens');
  await go('#/playbook');
  const order = await page.locator('h3').allTextContents();
  check(order.indexOf('Lovable + Supabase') >= 0 && order.indexOf('Lovable + Supabase') < order.indexOf('Next.js on Vercel'), 'playbook page lists starters that fit first');
  await page.goto(`${base}/check`);
  await page.waitForTimeout(500);
  check(await page.getByRole('heading', { name: 'Free Stack Health Check' }).isVisible() && await page.getByRole('button', { name: 'Check my stack' }).isVisible(), 'free health check page opens without signing in');
  await page.screenshot({ path: 'docs/screenshots/ipad-health-check.png', fullPage: false });
  await page.goto(`${base}/privacy`);
  check(await page.getByRole('heading', { name: 'Privacy policy' }).isVisible(), 'privacy policy page opens');
  await page.goto(`${base}/terms`);
  check(await page.getByRole('heading', { name: 'Terms of service' }).isVisible(), 'terms page opens');
  await page.goto(`${base}/`);
  await page.waitForTimeout(800);

  // Phone size: nothing wider than the screen
  await page.setViewportSize({ width: 390, height: 844 });
  await go('#/');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check(overflow <= 1, `no sideways scrolling on a phone (overflow ${overflow}px)`);

  check(errors.length === 0, `no browser errors${errors.length ? ': ' + errors.join(' | ') : ''}`);
} finally {
  await browser.close();
  stopApp();
}
console.log(failures.length ? `\n${failures.length} check(s) failed` : '\nAll browser checks passed');
process.exit(failures.length ? 1 : 0);
