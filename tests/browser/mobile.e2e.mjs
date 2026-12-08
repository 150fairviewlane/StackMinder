// Touch and small-screen check: every page at phone, iPad portrait and iPad
// landscape sizes. Fails on sideways scrolling, tap targets under 44 px, and
// text boxes under 16 px (iOS zooms the page when you tap those).
//
//   npm run test:mobile   (SHOTS=dir to save screenshots)
//
// Needs Chrome or Chromium installed (set CHROME_PATH if it is not at
// /usr/bin/google-chrome) and a local Postgres (TEST_DATABASE_URL's server).
// Not part of `npm test`, because Replit does not have Chrome by default.

import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import pg from 'pg';
import { chromium } from 'playwright-core';

const admin = (process.env.TEST_DATABASE_URL ?? 'postgresql://postgres@localhost:5432/stackminder_test').replace(/\/[^/]+$/, '/postgres');
const dbName = 'stackminder_mobile';
const dbUrl = admin.replace(/\/postgres$/, `/${dbName}`);
const port = 3997;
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
const SIZES = [['phone', 390, 844], ['ipad', 820, 1180], ['ipad-landscape', 1180, 820]];
const shots = process.env.SHOTS;

// Things a finger can't hit easily, and inputs iOS will zoom into.
const audit = () => {
  const out = { small: [], fonts: [], overflow: document.documentElement.scrollWidth - window.innerWidth };
  const seen = new Set();
  for (const el of document.querySelectorAll('a, button, input, select, textarea, summary, [role=button], label.check')) {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    if (!r.width || !r.height || st.visibility === 'hidden' || el.closest('[hidden]')) continue;
    // Links inside running text are fine (the line is the target, as on any website).
    if (el.tagName === 'A' && !el.matches('.btn, nav a, .nav a, .brand') && getComputedStyle(el).display === 'inline') continue;
    if (el.matches('input[type=checkbox], input[type=radio]')) { if (el.closest('label')) continue; }
    if (r.height < 44 && r.width < 44 || r.height < 36) {
      const name = (el.innerText || el.value || el.getAttribute('aria-label') || el.placeholder || el.tagName).trim().slice(0, 30);
      const key = `${el.tagName}:${name}:${Math.round(r.height)}`;
      if (!seen.has(key)) { seen.add(key); out.small.push(`${el.tagName.toLowerCase()} "${name}" ${Math.round(r.width)}x${Math.round(r.height)}`); }
    }
    if (el.matches('input:not([type=checkbox]):not([type=radio]), select, textarea') && parseFloat(st.fontSize) < 16) out.fonts.push(`${el.tagName.toLowerCase()} ${el.placeholder || el.name || ''} ${st.fontSize}`);
  }
  return out;
};

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome' });
try {
  const ctx = await browser.newContext({ hasTouch: true, isMobile: false });
  const page = await ctx.newPage();
  page.setDefaultTimeout(5000);
  page.on('dialog', (d) => d.accept());
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  // Public pages first (signed out).
  const publicPages = [['sign-in', '/'], ['gallery', '/p'], ['playbook-page', '/p/starter-essentials'], ['not-found', '/p/not-a-real-playbook'], ['health-check', '/check'], ['privacy', '/privacy']];
  // Then the dashboard, inside the demo account.
  const appPages = [['overview', '#/'], ['memories', '#/memories'], ['playbook', '#/playbook'], ['setup', '#/setup'], ['integrations', '#/integrations'], ['team', '#/team'], ['account', '#/account'], ['extension', '#/extension'], ['welcome', '#/welcome'], ['project', 'PROJECT']];

  for (const [size, w, hgt] of SIZES) {
    await page.setViewportSize({ width: w, height: hgt });
    await page.goto(`${base}/`);
    await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
    for (const [name, path] of publicPages) {
      await page.goto(`${base}${path}`);
      await page.waitForTimeout(500);
      const a = await page.evaluate(audit);
      check(a.overflow <= 1, `${size} ${name}: no sideways scrolling (${a.overflow}px)`);
      check(!a.small.length, `${size} ${name}: tap targets 44px${a.small.length ? ': ' + a.small.join('; ') : ''}`);
      check(!a.fonts.length, `${size} ${name}: text boxes 16px+${a.fonts.length ? ': ' + a.fonts.join('; ') : ''}`);
      if (shots) await page.screenshot({ path: `${shots}/${size}-${name}.png`, fullPage: true });
    }
    await page.goto(`${base}/demo`);
    await page.waitForTimeout(1200);
    const projectHref = await page.locator('a[href^="#/project/"]').first().getAttribute('href').catch(() => '#/');
    for (const [name, hash] of appPages) {
      await page.evaluate((h) => (location.hash = h), hash === 'PROJECT' ? projectHref : hash);
      await page.waitForTimeout(800);
      const a = await page.evaluate(audit);
      check(a.overflow <= 1, `${size} ${name}: no sideways scrolling (${a.overflow}px)`);
      check(!a.small.length, `${size} ${name}: tap targets 44px${a.small.length ? ': ' + a.small.join('; ') : ''}`);
      check(!a.fonts.length, `${size} ${name}: text boxes 16px+${a.fonts.length ? ': ' + a.fonts.join('; ') : ''}`);
      if (shots) await page.screenshot({ path: `${shots}/${size}-${name}.png`, fullPage: true });
    }
    // A dialog on a small screen: fits, and its buttons can be reached.
    await page.evaluate(() => (location.hash = '#/memories?new=1'));
    await page.waitForTimeout(800);
    const dlg = await page.evaluate(() => { const d = document.querySelector('dialog[open], .dialog'); if (!d) return null; const r = d.getBoundingClientRect(); return { w: r.width, h: r.height, vw: innerWidth, vh: innerHeight }; });
    if (dlg) {
      check(dlg.w <= dlg.vw, `${size} dialog fits the width`);
      check(dlg.h <= dlg.vh, `${size} dialog fits the height (${Math.round(dlg.h)} of ${dlg.vh})`);
      if (shots) await page.screenshot({ path: `${shots}/${size}-dialog.png` });
    }
    await page.evaluate(() => { sessionStorage.clear(); localStorage.clear(); });
  }
  check(errors.length === 0, `no browser errors${errors.length ? ': ' + errors.join(' | ') : ''}`);
} finally {
  await browser.close();
  stopApp();
}
console.log(failures.length ? `\n${failures.length} check(s) failed` : '\nAll mobile checks passed');
process.exit(failures.length ? 1 : 0);
