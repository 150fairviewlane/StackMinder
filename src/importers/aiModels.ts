// AI provider check (OpenAI and Anthropic). Most AI errors happen inside the
// person's own app, so StackMinder cannot read them from the provider. What it
// can do cheaply and reliably:
//
//  1. Key check: list the models the key can use (free, no tokens spent).
//     A rejected key, a disabled account or a billing/credit problem shows
//     up here as an error.
//  2. Retired-model scan: read the project's code on GitHub and find model
//     names that are retired (requests fail) or retire within 60 days, with
//     the provider's recommended replacement.
//  3. Unknown model names: a name in the code that the key cannot use
//     (typo, or a model the account has no access to).
//
// Rate limits and "out of credits" errors seen at runtime arrive through the
// other sources (Vercel, Supabase, Firebase, Cloudflare logs, Sentry, alert
// emails) and match the library entries for them.
//
// Built from the providers' API docs:
//   OpenAI:    GET https://api.openai.com/v1/models  (Authorization: Bearer sk-...)
//   Anthropic: GET https://api.anthropic.com/v1/models?limit=1000 (x-api-key, anthropic-version: 2023-06-01)

import { GitHub } from '../integrations/github.js';
import { findModelIds, providerOf, retirementFor } from '../library/models.js';
import type { ProdError } from './production.js';

export const openaiApiBase = () => (process.env.OPENAI_API_URL || 'https://api.openai.com').replace(/\/$/, '');
export const anthropicApiBase = () => (process.env.ANTHROPIC_API_URL || 'https://api.anthropic.com').replace(/\/$/, '');

const CODE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs|py|rb|go|java|kt|php|swift|dart|vue|svelte|astro|json|toml|ya?ml|env\.example)$/i;
const SKIP_PATH = /(^|\/)(node_modules|dist|build|\.next|out|vendor|coverage|\.git|__pycache__|\.venv)(\/|$)|(package-lock|pnpm-lock|yarn\.lock|bun\.lockb?)/i;
const MAX_FILES = 80;
const MAX_FILE_BYTES = 150_000;

type KeyResult = { models: Set<string> | null; problem: ProdError | null };

async function checkKey(
  provider: 'openai' | 'anthropic',
  key: string,
  f: typeof fetch,
  now: Date,
): Promise<KeyResult> {
  const name = provider === 'openai' ? 'OpenAI' : 'Anthropic';
  const res =
    provider === 'openai'
      ? await f(`${openaiApiBase()}/v1/models`, { headers: { Authorization: `Bearer ${key}` } })
      : await f(`${anthropicApiBase()}/v1/models?limit=1000`, { headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' } });
  if (res.ok) {
    const body = (await res.json().catch(() => ({}))) as any;
    return { models: new Set(((body?.data ?? []) as any[]).map((m) => String(m?.id ?? '')).filter(Boolean)), problem: null };
  }
  const text = await res.text().catch(() => '');
  let err: any = {};
  try {
    err = JSON.parse(text)?.error ?? {};
  } catch {
    /* not JSON */
  }
  const code = String(err.code ?? err.type ?? res.status);
  const message = String(err.message ?? text ?? '').slice(0, 300);
  let title: string;
  if (res.status === 401) title = `${name} key rejected (invalid or deleted)`;
  else if (res.status === 403) title = `${name} account blocked this key (permission or organization setting)`;
  else if (res.status === 429 || /quota|credit|billing/i.test(message)) title = `${name}: out of credits or over the usage limit`;
  else title = `${name} returned ${res.status}`;
  return {
    models: null,
    problem: {
      ref: `ai:${provider}:key:${res.status}:${code}`,
      title,
      errorText: `${name} API error ${res.status} ${code}: ${message}`,
      body: `StackMinder checked your ${name} key and it failed. Your app's AI features will fail the same way until this is fixed.`,
      occurredAt: now.toISOString(),
      url: provider === 'openai' ? 'https://platform.openai.com/settings/organization/billing' : 'https://platform.claude.com/settings/billing',
    },
  };
}

/** Read the code files of a GitHub repo and return model names with the files that use them. */
export async function scanRepoForModels(gh: GitHub, repo: string): Promise<Map<string, string[]>> {
  const tree = await gh.get(`/repos/${repo}/git/trees/HEAD?recursive=1`);
  const files = ((tree?.tree ?? []) as any[])
    .filter((t) => t.type === 'blob' && CODE_FILE.test(t.path) && !SKIP_PATH.test(t.path) && (t.size ?? 0) <= MAX_FILE_BYTES)
    // Likely places first: files whose path mentions AI.
    .sort((x, y) => Number(/ai|llm|openai|anthropic|claude|gpt|chat|prompt|model/i.test(y.path)) - Number(/ai|llm|openai|anthropic|claude|gpt|chat|prompt|model/i.test(x.path)))
    .slice(0, MAX_FILES);
  const found = new Map<string, string[]>();
  for (const file of files) {
    const f = await gh.readFile(repo, file.path).catch(() => null);
    if (!f) continue;
    for (const id of findModelIds(f.text)) {
      const list = found.get(id) ?? [];
      if (list.length < 5) list.push(file.path);
      found.set(id, list);
    }
  }
  return found;
}

export async function fetchAiModelProblems(opts: {
  openaiKey?: string | null;
  anthropicKey?: string | null;
  github?: { token: string; repo: string } | null;
  fetchImpl?: typeof fetch;
  now?: Date;
}): Promise<ProdError[]> {
  const f = opts.fetchImpl ?? fetch;
  const now = opts.now ?? new Date();
  const out: ProdError[] = [];
  const available: Partial<Record<'openai' | 'anthropic', Set<string> | null>> = {};

  for (const provider of ['openai', 'anthropic'] as const) {
    const key = provider === 'openai' ? opts.openaiKey : opts.anthropicKey;
    if (!key) continue;
    const r = await checkKey(provider, key, f, now);
    available[provider] = r.models;
    if (r.problem) out.push(r.problem);
  }

  if (opts.github) {
    const gh = new GitHub(opts.github.token, f);
    const used = await scanRepoForModels(gh, opts.github.repo);
    for (const [id, paths] of used) {
      const where = paths.join(', ');
      const ret = retirementFor(id);
      if (ret) {
        const date = new Date(`${ret.date}T00:00:00Z`);
        const days = Math.ceil((date.getTime() - now.getTime()) / 86_400_000);
        if (days <= 0) {
          out.push({
            ref: `ai:retired:${id}`,
            title: `Retired AI model still in your code: ${id}`,
            errorText: `model ${id} was retired on ${ret.date}; requests fail with model not found (404). Use ${ret.replacement}.`,
            body: `${id} was switched off on ${ret.date}, so these calls fail. Used in ${where}. Switch to ${ret.replacement}.`,
            occurredAt: now.toISOString(),
            url: `https://github.com/${opts.github.repo}`,
          });
        } else if (days <= 60) {
          out.push({
            ref: `ai:retiring:${id}:${ret.date}`,
            title: `AI model retires in ${days} day${days === 1 ? '' : 's'}: ${id}`,
            errorText: `model ${id} retires on ${ret.date}; switch to ${ret.replacement} before then.`,
            body: `${id} stops working on ${ret.date}. Used in ${where}. Switch to ${ret.replacement} and test before that date.`,
            occurredAt: now.toISOString(),
            url: `https://github.com/${opts.github.repo}`,
          });
        }
        continue;
      }
      const models = available[providerOf(id)];
      if (models && models.size && !models.has(id) && ![...models].some((m) => m.startsWith(`${id}-`))) {
        out.push({
          ref: `ai:unknown:${id}`,
          title: `Your code asks for an AI model your key can't use: ${id}`,
          errorText: `The model ${id} does not exist or you do not have access to it (model_not_found)`,
          body: `${id} (in ${where}) is not in the list of models your ${providerOf(id) === 'openai' ? 'OpenAI' : 'Anthropic'} key can use. It may be misspelled, or the account has no access to it.`,
          occurredAt: now.toISOString(),
          url: `https://github.com/${opts.github.repo}`,
        });
      }
    }
  }
  return out;
}
