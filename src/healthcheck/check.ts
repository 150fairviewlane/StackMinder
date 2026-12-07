// Free Stack Health Check (no sign-up). Paste a public GitHub repo, and
// optionally your domain and your Supabase project address + public key.
// In under a minute you get a report card:
//
//   Exposed keys       secrets committed in code or .env files
//   AI models          retired or soon-retiring OpenAI/Anthropic models
//   Database safety    tables without row-level security, open policies,
//                      the secret Supabase key in browser code, open Firebase rules,
//                      and (with the public key) tables anyone can read
//   Email setup        test-only senders, missing SPF/DMARC/DKIM records
//
// Nothing is stored. Secrets are never shown: only what kind of key it is
// and where (file and line). Supabase tables are counted, never read (HEAD
// requests with a row count), and only on *.supabase.co.

import dns from 'node:dns/promises';
import { findModelIds, retirementFor } from '../library/models.js';
import { parseRepo } from '../integrations/github.js';
import { redactSecrets } from '../security/redact.js';

export type Severity = 'critical' | 'warning' | 'ok' | 'info';
export type Category = 'keys' | 'ai' | 'database' | 'email';

export interface HealthItem {
  severity: Severity;
  category: Category;
  title: string;
  detail: string;
  fix?: string;
  where?: string[];
}

export interface HealthReport {
  grade: 'A' | 'B' | 'C' | 'D' | 'F';
  score: number;
  checked: { repo?: string; files: number; domain?: string; supabase?: boolean };
  items: HealthItem[];
  summary: Record<Category, { critical: number; warning: number }>;
}

export interface HealthInput {
  repo?: string | null;
  domain?: string | null;
  supabaseUrl?: string | null;
  supabaseKey?: string | null;
}

export interface HealthDeps {
  fetchImpl?: typeof fetch;
  resolveTxt?: (name: string) => Promise<string[][]>;
  githubToken?: string | null;
  now?: Date;
  /** Overall time budget (ms). */
  budgetMs?: number;
}

export class HealthInputError extends Error {}

const CODE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs|py|rb|go|php|vue|svelte|astro|json|toml|ya?ml|sql|rules|env)$|(^|\/)\.env(\.[a-z]+)?$|(^|\/)firestore\.rules$/i;
const SKIP_PATH = /(^|\/)(node_modules|dist|build|\.next|out|vendor|coverage|\.git|__pycache__|\.venv|public\/assets)(\/|$)|(package-lock|pnpm-lock|yarn\.lock|bun\.lockb?|\.min\.js$)|\.(example|sample|template)$|(^|\/)\.env\.(example|sample|template)$/i;
const MAX_FILES = 120;
const MAX_FILE_BYTES = 150_000;

/** Kinds of secret that are always serious when committed. */
const STRONG_KEYS = new Set([
  'private key', 'Anthropic key', 'OpenAI key', 'Stripe key', 'Stripe webhook secret', 'GitHub token', 'GitLab token', 'Slack token', 'Slack webhook',
  'AWS key', 'AWS secret', 'Google OAuth secret', 'Sentry token', 'Supabase token', 'Supabase key', 'Resend key', 'Vercel token', 'Twilio key',
  'SendGrid key', 'Hugging Face token', 'Groq key', 'xAI key', 'npm token', 'Clerk key', 'StackMinder key', 'Discord webhook', 'Mailgun key',
  'Replicate token', 'Shopify token', 'password',
]);
const IGNORE_KEYS = new Set(['email', 'phone', 'card number']);

const isClientPath = (p: string) => /(^|\/)(src\/(components|pages|app|views|hooks|lib\/client)|components|pages|app\/(?!api\/)|public|client|frontend)\//i.test(p) && !/(^|\/)(api|server|functions|supabase\/functions)\//i.test(p);

function lineOf(text: string, idx: number) {
  return text.slice(0, idx).split('\n').length;
}

/** Decode a JWT's payload without checking it (we only read its role). */
function jwtRole(token: string): string | null {
  try {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))?.role ?? null;
  } catch {
    return null;
  }
}

async function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<T>((r) => (t = setTimeout(() => r(fallback), ms)))]).finally(() => clearTimeout(t));
}

// --- Repo ----------------------------------------------------------------------

async function readRepo(repo: string, deps: HealthDeps): Promise<{ files: { path: string; text: string }[]; paths: string[] }> {
  const f = deps.fetchImpl ?? fetch;
  const gh = (path: string) =>
    f(`https://api.github.com${path}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'StackMinder-HealthCheck',
        ...(deps.githubToken ? { Authorization: `Bearer ${deps.githubToken}` } : {}),
      },
    });
  const info = await gh(`/repos/${repo}`);
  if (info.status === 404) throw new HealthInputError('That repository was not found. The free check only reads public repositories.');
  if (info.status === 403 || info.status === 429) throw new HealthInputError('GitHub is busy right now (rate limit). Try again in a few minutes.');
  if (!info.ok) throw new HealthInputError(`GitHub returned ${info.status}.`);
  const meta = (await info.json()) as any;
  if (meta.private) throw new HealthInputError('That repository is private. The free check only reads public repositories.');
  const branch = meta.default_branch || 'HEAD';
  const treeRes = await gh(`/repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
  if (!treeRes.ok) throw new HealthInputError(`Could not list the repository files (GitHub ${treeRes.status}).`);
  const tree = ((await treeRes.json()) as any).tree ?? [];
  const paths: string[] = tree.filter((t: any) => t.type === 'blob').map((t: any) => t.path);
  const wanted = (tree as any[])
    .filter((t) => t.type === 'blob' && CODE_FILE.test(t.path) && !SKIP_PATH.test(t.path) && (t.size ?? 0) <= MAX_FILE_BYTES)
    // Most telling first: env files, migrations, rules, then files about AI, auth, payments, email.
    .sort((a, b) => rank(b.path) - rank(a.path))
    .slice(0, MAX_FILES);
  const files: { path: string; text: string }[] = [];
  const queue = [...wanted];
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (let t = queue.shift(); t; t = queue.shift()) {
        try {
          const res = await f(`https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${t.path.split('/').map(encodeURIComponent).join('/')}`);
          if (res.ok) files.push({ path: t.path, text: (await res.text()).slice(0, MAX_FILE_BYTES) });
        } catch {
          /* skip unreadable files */
        }
      }
    }),
  );
  return { files, paths };
}

function rank(p: string): number {
  if (/(^|\/)\.env(\.[a-z]+)?$/i.test(p)) return 5;
  if (/supabase\/migrations\/.*\.sql$|\.sql$|firestore\.rules$|database\.rules\.json$/i.test(p)) return 4;
  if (/ai|llm|openai|anthropic|claude|gpt|chat|prompt|model|email|mail|resend|auth|stripe|supabase|firebase|config|env/i.test(p)) return 3;
  if (/^src\//.test(p)) return 2;
  return 1;
}

function checkKeys(files: { path: string; text: string }[], paths: string[], items: HealthItem[]) {
  const envFiles = paths.filter((p) => /(^|\/)\.env(\.(local|production|development|prod|dev))?$/i.test(p));
  if (envFiles.length) {
    items.push({
      severity: 'critical',
      category: 'keys',
      title: `.env file committed to the repository`,
      detail: 'Anyone can read a public repository, including your environment file.',
      fix: 'Delete it from the repo, add ".env*" to .gitignore, and rotate (replace) every key that was in it. Deleting the file is not enough: old commits still have it.',
      where: envFiles.slice(0, 5),
    });
  }
  const strong = new Map<string, string[]>();
  const weak = new Map<string, string[]>();
  let serviceRoleInClient: string[] = [];
  for (const f of files) {
    const lines = f.text.split('\n');
    lines.forEach((line, i) => {
      if (line.length > 2000) return;
      const { found } = redactSecrets(line);
      for (const kind of found) {
        if (IGNORE_KEYS.has(kind)) continue;
        // Public keys are fine in code.
        if (kind === 'Stripe key' && !/\b(sk|rk)_(live|test)_[A-Za-z0-9]{8,}/.test(line)) continue;
        if (kind === 'Supabase key' && !/sb_secret_/.test(line) && !(line.match(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g) ?? []).some((t) => jwtRole(t) === 'service_role')) continue;
        const map = STRONG_KEYS.has(kind) ? strong : weak;
        const list = map.get(kind) ?? [];
        if (list.length < 5) list.push(`${f.path}:${i + 1}`);
        map.set(kind, list);
      }
      if (/(NEXT_PUBLIC|VITE|EXPO_PUBLIC|REACT_APP|PUBLIC)_[A-Z_]*SERVICE_ROLE/.test(line) || (isClientPath(f.path) && /SERVICE_ROLE_KEY|sb_secret_/.test(line))) {
        serviceRoleInClient.push(`${f.path}:${i + 1}`);
      }
    });
  }
  for (const [kind, where] of strong) {
    items.push({
      severity: 'critical',
      category: 'keys',
      title: `${kind.charAt(0).toUpperCase()}${kind.slice(1)} written in the code`,
      detail: 'A real secret is committed where anyone can copy it. Bots scan GitHub for these within minutes.',
      fix: 'Rotate the key in the provider\'s dashboard now, move it to an environment variable (Replit Secrets, Vercel env vars...), and read it with process.env.',
      where,
    });
  }
  for (const [kind, where] of weak) {
    items.push({
      severity: 'warning',
      category: 'keys',
      title: `Possible ${kind} in the code`,
      detail: 'This looks like a secret value. If it is real, it is public.',
      fix: 'If it is a real value, rotate it and move it to an environment variable.',
      where,
    });
  }
  serviceRoleInClient = [...new Set(serviceRoleInClient)].slice(0, 5);
  if (serviceRoleInClient.length) {
    items.push({
      severity: 'critical',
      category: 'database',
      title: 'Secret Supabase key used in browser code',
      detail: 'The service role (secret) key skips row-level security. In browser code, every visitor gets full access to your database.',
      fix: 'Use the anon/publishable key in the browser. Keep the service role key only in server code or Edge Functions, and rotate it.',
      where: serviceRoleInClient,
    });
  }
  if (!strong.size && !weak.size && !envFiles.length) {
    items.push({ severity: 'ok', category: 'keys', title: 'No secrets found in the files checked', detail: 'Keep them in environment variables.' });
  }
}

function checkModels(files: { path: string; text: string }[], items: HealthItem[], now: Date) {
  const used = new Map<string, string[]>();
  for (const f of files) {
    for (const id of findModelIds(f.text)) {
      const list = used.get(id) ?? [];
      if (list.length < 5) list.push(f.path);
      used.set(id, list);
    }
  }
  let flagged = 0;
  for (const [id, where] of used) {
    const r = retirementFor(id);
    if (!r) continue;
    const days = Math.ceil((new Date(`${r.date}T00:00:00Z`).getTime() - now.getTime()) / 86_400_000);
    if (days <= 0) {
      flagged++;
      items.push({ severity: 'critical', category: 'ai', title: `Retired AI model: ${id}`, detail: `It was switched off on ${r.date}. Requests to it fail.`, fix: `Switch to ${r.replacement}.`, where });
    } else if (days <= 90) {
      flagged++;
      items.push({ severity: 'warning', category: 'ai', title: `AI model retiring in ${days} days: ${id}`, detail: `It stops working on ${r.date}.`, fix: `Switch to ${r.replacement} and test before then.`, where });
    }
  }
  if (used.size && !flagged) items.push({ severity: 'ok', category: 'ai', title: 'AI models are current', detail: `Checked: ${[...used.keys()].slice(0, 6).join(', ')}.` });
  if (!used.size) items.push({ severity: 'info', category: 'ai', title: 'No AI model names found', detail: 'Nothing to check here.' });
}

function checkDatabaseCode(files: { path: string; text: string }[], items: HealthItem[]) {
  const sql = files.filter((f) => /\.sql$/i.test(f.path)).map((f) => f.text).join('\n');
  if (sql) {
    const created = [...sql.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?(?:"?public"?\.)?"?([a-z_][a-z0-9_]*)"?/gi)].map((m) => m[1].toLowerCase());
    const rls = new Set([...sql.matchAll(/alter\s+table\s+(?:only\s+)?(?:"?public"?\.)?"?([a-z_][a-z0-9_]*)"?\s+enable\s+row\s+level\s+security/gi)].map((m) => m[1].toLowerCase()));
    const missing = [...new Set(created)].filter((t) => !rls.has(t));
    if (missing.length) {
      items.push({
        severity: 'critical',
        category: 'database',
        title: `${missing.length} table${missing.length === 1 ? '' : 's'} without row-level security`,
        detail: `In Supabase, tables without RLS can be read and changed by anyone with your public key: ${missing.slice(0, 8).join(', ')}.`,
        fix: 'Run "alter table <name> enable row level security;" for each, then add policies such as "using (auth.uid() = user_id)".',
      });
    } else if (created.length) {
      items.push({ severity: 'ok', category: 'database', title: 'Every table in your migrations has row-level security', detail: `${created.length} tables checked.` });
    }
    const open = [...sql.matchAll(/create\s+policy[^;]*?for\s+(insert|update|delete|all)[^;]*?(using|with\s+check)\s*\(\s*true\s*\)/gi)].length;
    if (open) {
      items.push({
        severity: 'warning',
        category: 'database',
        title: `${open} policy${open === 1 ? '' : 'ies'} let anyone write data`,
        detail: 'A policy with "using (true)" or "with check (true)" for insert, update or delete lets every visitor change those rows.',
        fix: 'Limit write policies to the row\'s owner, for example "with check (auth.uid() = user_id)".',
      });
    }
  }
  for (const f of files.filter((x) => /firestore\.rules$|database\.rules\.json$|storage\.rules$/i.test(x.path))) {
    if (/allow\s+read\s*,\s*write\s*:\s*if\s+true|allow\s+(read|write)\s*:\s*if\s+true|"\.(read|write)"\s*:\s*true/i.test(f.text)) {
      items.push({ severity: 'critical', category: 'database', title: 'Firebase rules allow anyone to read or write', detail: 'Your rules contain "if true", so the whole database is open.', fix: 'Require sign-in and ownership, e.g. "allow read, write: if request.auth != null && request.auth.uid == userId".', where: [f.path] });
    } else if (/request\.time\s*<\s*timestamp\.date/.test(f.text)) {
      items.push({ severity: 'warning', category: 'database', title: 'Firebase rules still in test mode', detail: 'Test-mode rules are open until a date, then lock everyone out.', fix: 'Replace them with real rules before the date passes.', where: [f.path] });
    }
  }
}

function checkEmailCode(files: { path: string; text: string }[], items: HealthItem[]): { usesResend: boolean } {
  const usesResend = files.some((f) => /from\s+['"]resend['"]|require\(['"]resend['"]\)|api\.resend\.com/.test(f.text));
  const testSender = files.filter((f) => /onboarding@resend\.dev/.test(f.text)).map((f) => f.path);
  if (testSender.length) {
    items.push({
      severity: 'warning',
      category: 'email',
      title: 'Emails sent from Resend\'s test address',
      detail: 'onboarding@resend.dev can only send to your own email. Your users never get password resets or receipts.',
      fix: 'Verify your domain in Resend and send from an address on it, e.g. hello@yourdomain.com.',
      where: testSender.slice(0, 5),
    });
  }
  return { usesResend };
}

// --- Domain email records -------------------------------------------------------

async function checkDomain(domain: string, items: HealthItem[], deps: HealthDeps, usesResend: boolean) {
  const resolve = deps.resolveTxt ?? ((n: string) => dns.resolveTxt(n));
  const txt = async (n: string) => (await withTimeout(resolve(n).catch(() => [] as string[][]), 4000, [] as string[][])).map((r) => r.join(''));
  const [root, dmarc, resendDkim] = await Promise.all([txt(domain), txt(`_dmarc.${domain}`), txt(`resend._domainkey.${domain}`)]);
  const spf = root.find((r) => /^v=spf1/i.test(r));
  if (!spf) {
    items.push({ severity: 'warning', category: 'email', title: `No SPF record on ${domain}`, detail: 'Without SPF, emails from your domain often land in spam or get rejected.', fix: 'Add the SPF TXT record your email provider gives you (Resend > Domains shows it).' });
  } else items.push({ severity: 'ok', category: 'email', title: 'SPF record found', detail: spf.slice(0, 120) });
  if (!dmarc.some((r) => /^v=DMARC1/i.test(r))) {
    items.push({ severity: 'warning', category: 'email', title: `No DMARC record on ${domain}`, detail: 'Gmail and Yahoo require DMARC for bulk senders; without it more mail goes to spam.', fix: `Add a TXT record at _dmarc.${domain} with "v=DMARC1; p=none;" to start.` });
  } else items.push({ severity: 'ok', category: 'email', title: 'DMARC record found', detail: 'Good.' });
  if (usesResend && !resendDkim.length) {
    items.push({ severity: 'warning', category: 'email', title: 'Resend DKIM record not found', detail: `Your code uses Resend, but resend._domainkey.${domain} has no record, so the domain is probably not verified.`, fix: 'Add the DNS records shown in Resend > Domains and click Verify.' });
  }
}

// --- Supabase (public key only) ----------------------------------------------------

export const SUPABASE_URL_RE = /^https:\/\/([a-z0-9]{20})\.supabase\.co\/?$/;

async function checkSupabase(url: string, key: string, items: HealthItem[], deps: HealthDeps) {
  const f = deps.fetchImpl ?? fetch;
  const base = url.replace(/\/$/, '');
  const h = { apikey: key, Authorization: `Bearer ${key}` };
  const spec = await f(`${base}/rest/v1/`, { headers: { ...h, Accept: 'application/openapi+json' } });
  if (spec.status === 401) {
    items.push({ severity: 'info', category: 'database', title: 'Supabase did not accept that public key', detail: 'Copy the anon/publishable key from Supabase > Project Settings > API keys.' });
    return;
  }
  const body = (await spec.json().catch(() => ({}))) as any;
  const tables = Object.keys(body?.paths ?? {})
    .map((p) => p.replace(/^\//, ''))
    .filter((p) => p && !p.includes('/') && !p.startsWith('rpc'))
    .slice(0, 30);
  const readable: string[] = [];
  await Promise.all(
    tables.map(async (t) => {
      // HEAD with an exact count: Supabase returns how many rows are visible, never the rows.
      const r = await f(`${base}/rest/v1/${encodeURIComponent(t)}?select=*`, { method: 'HEAD', headers: { ...h, Prefer: 'count=exact', Range: '0-0' } }).catch(() => null);
      const total = Number(r?.headers.get('content-range')?.split('/')[1]);
      if (r && r.status < 300 && total > 0) readable.push(`${t} (${total} row${total === 1 ? '' : 's'})`);
    }),
  );
  if (readable.length) {
    items.push({
      severity: 'critical',
      category: 'database',
      title: `${readable.length} table${readable.length === 1 ? '' : 's'} anyone can read`,
      detail: `With only the public key that ships in your website, anyone can read: ${readable.sort().join(', ')}. Fine for truly public data (like a product list), dangerous for users, orders or messages.`,
      fix: 'Enable row-level security on these tables and add policies that limit reads to the row owner.',
    });
  } else {
    items.push({ severity: 'ok', category: 'database', title: 'No tables readable with the public key', detail: `${tables.length} tables checked, none exposed rows.` });
  }
}

// --- Report ------------------------------------------------------------------------

const PENALTY: Record<Severity, number> = { critical: 25, warning: 8, ok: 0, info: 0 };

export function grade(items: HealthItem[]): { grade: HealthReport['grade']; score: number } {
  const score = Math.max(0, 100 - items.reduce((s, i) => s + PENALTY[i.severity], 0));
  const g = score >= 90 ? 'A' : score >= 75 ? 'B' : score >= 60 ? 'C' : score >= 40 ? 'D' : 'F';
  return { grade: g, score };
}

export function validateInput(input: HealthInput): { repo: string | null; domain: string | null; supabaseUrl: string | null; supabaseKey: string | null } {
  const repo = input.repo?.trim() ? parseRepo(input.repo.trim()) : null;
  if (input.repo?.trim() && !repo) throw new HealthInputError('Paste a GitHub address like https://github.com/you/your-app.');
  let domain = input.domain?.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '') || null;
  if (domain && !/^(?!-)[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(domain)) throw new HealthInputError('The domain should look like myapp.com.');
  if (domain?.startsWith('www.')) domain = domain.slice(4);
  const supabaseUrl = input.supabaseUrl?.trim() || null;
  const supabaseKey = input.supabaseKey?.trim() || null;
  if (supabaseUrl && !SUPABASE_URL_RE.test(supabaseUrl)) throw new HealthInputError('The Supabase address should look like https://abcdefghijklmnopqrst.supabase.co');
  if (supabaseUrl && !supabaseKey) throw new HealthInputError('Add the public (anon) key too, or leave the Supabase address empty.');
  if (supabaseKey) {
    if (/^sb_secret_/.test(supabaseKey) || jwtRole(supabaseKey) === 'service_role') {
      throw new HealthInputError('That is your SECRET Supabase key. Never paste it anywhere or put it in your website. Use the anon/publishable key, and rotate the secret one if it was shared.');
    }
    if (!/^sb_publishable_[A-Za-z0-9_-]+$/.test(supabaseKey) && jwtRole(supabaseKey) !== 'anon') throw new HealthInputError('That does not look like a Supabase public key (sb_publishable_... or the anon key).');
  }
  if (!repo && !domain && !supabaseUrl) throw new HealthInputError('Paste a GitHub repository, a domain, or a Supabase address to check.');
  return { repo, domain, supabaseUrl, supabaseKey };
}

export async function runHealthCheck(input: HealthInput, deps: HealthDeps = {}): Promise<HealthReport> {
  const v = validateInput(input);
  const now = deps.now ?? new Date();
  const items: HealthItem[] = [];
  let files: { path: string; text: string }[] = [];
  let usesResend = false;
  const budget = deps.budgetMs ?? 50_000;
  if (v.repo) {
    const read = await withTimeout(readRepo(v.repo, deps), budget, null);
    if (!read) throw new HealthInputError('That repository took too long to read. Try again, or check a smaller repository.');
    files = read.files;
    checkKeys(files, read.paths, items);
    checkModels(files, items, now);
    checkDatabaseCode(files, items);
    usesResend = checkEmailCode(files, items).usesResend;
  }
  if (v.domain) await checkDomain(v.domain, items, deps, usesResend);
  if (v.supabaseUrl && v.supabaseKey) await withTimeout(checkSupabase(v.supabaseUrl, v.supabaseKey, items, deps), 15_000, undefined);
  const order: Record<Severity, number> = { critical: 0, warning: 1, info: 2, ok: 3 };
  items.sort((a, b) => order[a.severity] - order[b.severity]);
  const summary = { keys: { critical: 0, warning: 0 }, ai: { critical: 0, warning: 0 }, database: { critical: 0, warning: 0 }, email: { critical: 0, warning: 0 } };
  for (const i of items) if (i.severity === 'critical' || i.severity === 'warning') summary[i.category][i.severity]++;
  return { ...grade(items), checked: { repo: v.repo ?? undefined, files: files.length, domain: v.domain ?? undefined, supabase: Boolean(v.supabaseUrl) }, items, summary };
}
