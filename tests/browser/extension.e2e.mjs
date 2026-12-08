// Browser end-to-end check of the Chrome extension, loaded into a real
// Chromium. A small HTTPS server plays lovable.dev (editor with an AI chat),
// a *.lovableproject.com preview that throws errors, and stackminder.app
// (forwarded to a local StackMinder in demo mode).
//
//   npm run test:extension
//
// Needs Chromium (CHROME_PATH, default /usr/bin/google-chrome), openssl,
// a local Postgres, and permission to listen on port 443.

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import pg from 'pg';
import { chromium } from 'playwright-core';

const root = path.resolve(new URL('../..', import.meta.url).pathname);
const admin = (process.env.TEST_DATABASE_URL ?? 'postgresql://postgres@localhost:5432/stackminder_test').replace(/\/[^/]+$/, '/postgres');
const dbName = 'stackminder_extension';
const dbUrl = admin.replace(/\/postgres$/, `/${dbName}`);
const port = 3997;

const c = new pg.Client({ connectionString: admin });
await c.connect();
await c.query(`drop database if exists ${dbName} with (force)`);
await c.query(`create database ${dbName}`);
await c.end();
const shim = new pg.Client({ connectionString: dbUrl });
await shim.connect();
await shim.query(fs.readFileSync(path.join(root, 'db/local/supabase-shim.sql'), 'utf8'));
await shim.end();

const app = spawn('npx', ['tsx', 'src/index.ts'], {
  cwd: root,
  env: { ...process.env, SUPABASE_DB_URL: dbUrl, DEMO_MODE: 'true', PORT: String(port), APP_URL: 'https://stackminder.app', RUN_BACKGROUND_JOBS: 'false', SUPABASE_URL: 'https://example.supabase.co', SUPABASE_ANON_KEY: 'anon' },
  stdio: ['ignore', 'pipe', 'inherit'],
  detached: true,
});
const stopApp = () => { try { process.kill(-app.pid, 'SIGTERM'); } catch {} };
process.on('exit', stopApp);
let ready = false;
app.stdout.on('data', (d) => { if (String(d).includes('is running')) ready = true; });
for (let i = 0; i < 60 && !ready; i++) await wait(500);
if (!ready) throw new Error('StackMinder did not start');

// --- Fake Lovable --------------------------------------------------------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-ext-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', `${tmp}/key.pem`, '-out', `${tmp}/cert.pem`], { stdio: 'ignore' });

const RLS = 'new row violates row-level security policy for table \\"documents\\"';
const EDITOR = `<!doctype html><html><head><title>Recipe box - Lovable</title></head><body>
<div id="chat" style="height:300px;overflow:auto"><p>Welcome to your project. Ask me to build something and I will change the code for you.</p><p>Earlier: built the recipe list page with search and tags.</p><p>Earlier: added sign-in with Supabase.</p></div>
<form id="f" onsubmit="return false"><textarea placeholder="Ask Lovable..." id="ask"></textarea><button type="button" aria-label="Send" id="send">Send</button></form>
<iframe id="preview" src="https://abc123.lovableproject.com/" style="width:600px;height:300px"></iframe>
<script>
document.getElementById('send').onclick = () => {
  const t = document.getElementById('ask');
  const p = document.createElement('p'); p.textContent = t.value; chat.append(p);
  t.value = '';
  setTimeout(() => {
    const r = document.createElement('p');
    r.textContent = 'Thought for 2 seconds. I fixed the recipe card: the image list can be empty, so I now check for it before reading the first image. Edited src/components/RecipeCard.tsx';
    chat.append(r);
    document.getElementById('preview').src = 'https://abc123.lovableproject.com/?fixed=1';
  }, 800);
};
</script></body></html>`;
// Broken preview: a Supabase insert refused by RLS (known fix in the demo
// memory) and a crash nobody has seen before, thrown twice.
const PREVIEW = (fixed) => `<!doctype html><html><body><h1>Recipe box</h1><script>
${fixed ? '' : `fetch('/rest/v1/documents', { method: 'POST' });
setTimeout(() => { throw new TypeError('recipe.images is undefined (zorblax card)'); }, 300);
setTimeout(() => { throw new TypeError('recipe.images is undefined (zorblax card)'); }, 5600);`}
</script></body></html>`;

const server = https.createServer({ key: fs.readFileSync(`${tmp}/key.pem`), cert: fs.readFileSync(`${tmp}/cert.pem`) }, (req, res) => {
  const host = (req.headers.host || '').split(':')[0];
  if (host === 'lovable.dev') return void res.writeHead(200, { 'content-type': 'text/html' }).end(EDITOR);
  if (host.endsWith('.lovableproject.com')) {
    if (req.url.startsWith('/rest/v1/')) return void res.writeHead(403, { 'content-type': 'application/json' }).end(`{"code":"42501","message":"${RLS}"}`);
    return void res.writeHead(200, { 'content-type': 'text/html' }).end(PREVIEW(req.url.includes('fixed=1')));
  }
  if (host === 'stackminder.app') {
    const up = http.request({ host: '127.0.0.1', port, path: req.url, method: req.method, headers: { ...req.headers, host: `localhost:${port}` } }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    up.on('error', () => res.writeHead(502).end());
    return void req.pipe(up);
  }
  res.writeHead(404).end();
});
await new Promise((r) => server.listen(443, '127.0.0.1', r));


// The card lives in a closed shadow root (the page cannot read it), so the
// test reads it the way the browser does, through DevTools with pierce.
async function shadowText(pg) {
  const cdp = await pg.context().newCDPSession(pg);
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const out = [];
  const walk = (n) => { if (n.nodeType === 3) out.push(n.nodeValue); for (const k of [...(n.children || []), ...(n.shadowRoots || [])]) walk(k); };
  walk(root);
  await cdp.detach();
  return out.join(' ');
}
async function clickShadowButton(pg, label) {
  const cdp = await pg.context().newCDPSession(pg);
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  let target = null;
  const text = (n) => (n.nodeType === 3 ? n.nodeValue : [...(n.children || [])].map(text).join(''));
  const walk = (n) => { if (!target && n.nodeName === 'BUTTON' && text(n).trim() === label) target = n; for (const k of [...(n.children || []), ...(n.shadowRoots || [])]) walk(k); };
  walk(root);
  if (!target) { await cdp.detach(); return false; }
  const { model } = await cdp.send('DOM.getBoxModel', { backendNodeId: target.backendNodeId });
  const [x1, y1, , , x3, y3] = model.content;
  await cdp.detach();
  await pg.mouse.click((x1 + x3) / 2, (y1 + y3) / 2);
  return true;
}

const failures = [];
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what); };

const ext = path.join(root, 'extension');
const context = await chromium.launchPersistentContext(path.join(tmp, 'profile'), {
  executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome',
  headless: true,
  ignoreHTTPSErrors: true,
  args: [
    '--headless=new',
    `--disable-extensions-except=${ext}`,
    `--load-extension=${ext}`,
    '--host-resolver-rules=MAP lovable.dev 127.0.0.1, MAP *.lovableproject.com 127.0.0.1, MAP stackminder.app 127.0.0.1, MAP example.supabase.co 127.0.0.1',
    '--ignore-certificate-errors',
    '--no-proxy-server',
  ],
  viewport: { width: 1280, height: 900 },
});
try {
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 10000 });
  check(!!sw, 'extension service worker starts');
  await sw.evaluate(() => chrome.storage.local.set({ autoSave: true }));

  // 1. Connect from the dashboard, with one tap.
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('dialog', (d) => d.accept());
  page.on('console', (m) => { if (process.env.DEBUG) console.log('console:', m.text()); });
  page.on('requestfailed', (r) => { if (process.env.DEBUG) console.log('failed:', r.url(), r.failure()?.errorText); });
  page.on('response', (r) => { if (process.env.DEBUG && r.status() >= 300) console.log('status:', r.status(), r.url()); });
  await page.goto('https://stackminder.app/');
  await page.waitForTimeout(1500);
  if (process.env.DEBUG) console.log(await page.evaluate(async () => JSON.stringify({ cfg: await (await fetch('/api/config')).text(), body: document.body.innerText.slice(0, 400), scripts: [...document.scripts].map((s) => s.src) })));
  await page.getByRole('button', { name: 'Open the demo' }).click();
  await page.waitForTimeout(1200);
  await page.evaluate(() => (location.hash = '#/extension'));
  await page.waitForTimeout(1200);
  check(await page.getByText('Installed').first().isVisible().catch(() => false), 'dashboard sees the extension is installed');
  await page.getByRole('button', { name: 'Connect this browser' }).click();
  await page.waitForTimeout(1500);
  check(await page.getByText('Connected').first().isVisible().catch(() => false), 'dashboard shows Connected after one tap');
  const stored = await sw.evaluate(() => chrome.storage.local.get('key'));
  check(/^smk_/.test(stored.key || ''), 'extension stored its key');

  // 2. A known error in the preview: the fix card shows in the editor.
  const editor = await context.newPage();
  editor.setDefaultTimeout(8000);
  await editor.goto('https://lovable.dev/projects/abc123');
  const card = editor.locator('stackminder-notes');
  await editor.waitForTimeout(4000);
  check((await card.count()) === 1, 'StackMinder card appears in the editor');
  await editor.screenshot({ path: path.join(root, 'docs/screenshots/extension-known-fix.png') });

  check(/You fixed this before/.test(await shadowText(editor)), 'card says "You fixed this before"');
  if (await clickShadowButton(editor, 'Put fix in chat')) {
    await editor.waitForTimeout(300);
    const v = await editor.locator('#ask').inputValue();
    check(/Add an insert policy/.test(v), 'Put fix in chat fills the AI chat box with the fix');
  } else check(false, 'Put fix in chat button shown');

  await editor.waitForTimeout(3000); // the crash happens again meanwhile
  // 3. A new error: ask the AI, the preview reloads without it, the fix is saved.
  await editor.locator('#ask').fill('The recipe card crashes with recipe.images is undefined, please fix it');
  await editor.getByRole('button', { name: 'Send', exact: true }).click();
  let saved = false;
  for (let i = 0; i < 25 && !saved; i++) {
    await editor.waitForTimeout(2000);
    saved = /Fix saved to StackMinder/.test(await shadowText(editor));
  }
  if (process.env.DEBUG) console.log(await sw.evaluate(() => JSON.stringify([...tabs.values()].map((t) => ({ p: t.platform, n: t.projectName, ed: t.hasEditor, lp: t.tracker.lastPrompt, lr: t.tracker.lastReply, errs: [...t.tracker.errors.values()].map((e) => ({ ...e, lookup: undefined })) })), null, 1)), await shadowText(editor));
  check(saved, 'fix saved automatically after the error stayed away');
  await editor.screenshot({ path: path.join(root, 'docs/screenshots/extension-fix-saved.png') });
  const lessons = await page.evaluate(async () => (await (await fetch('/api/lessons?limit=50', { headers: { Authorization: 'Bearer demo' } })).json()).lessons);
  const browserLesson = lessons.find((l) => l.source === 'browser');
  check(!!browserLesson, 'lesson stored with source "browser"');
  check(/check for it before reading the first image/.test(browserLesson?.fix || ''), 'saved fix is the AI reply');
  check(browserLesson?.project_name === 'Recipe box', 'saved into the project named in the editor');

  const recent = await sw.evaluate(() => chrome.storage.local.get('recent'));
  check((recent.recent || []).some((r) => r.kind === 'saved' && r.automatic), 'popup history lists the automatic save');
} finally {
  await context.close();
  server.close();
  stopApp();
}

if (failures.length) {
  console.error(`\n${failures.length} extension check(s) failed`);
  process.exit(1);
}
console.log('\nAll extension checks passed');
process.exit(0);
