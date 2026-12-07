// Secrets and personal details are removed before anything is saved.

import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { redactSecrets, redact } from '../src/security/redact.js';
import { withUser } from '../src/db.js';
import { saveLesson, saveRule, logCheck } from '../src/core/memory.js';
import { runImport } from '../src/importers/runner.js';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';

describe('redactSecrets', () => {
  const cases: [string, string, string][] = [
    ['OpenAI', 'Error: Incorrect API key provided: sk-proj-abcDEF1234567890abcDEF1234567890xyz', 'OpenAI key'],
    ['Anthropic', 'authentication_error with key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA-bbbb', 'Anthropic key'],
    ['Stripe', 'No such price; key used: sk_live_51Habcdefghijklmnopq', 'Stripe key'],
    ['Stripe restricted', 'rk_test_51Habcdefghijklmnopqrstuv failed', 'Stripe key'],
    ['webhook secret', 'STRIPE_WEBHOOK_SECRET=whsec_abcdefghijklmnopqrstuvwxyz012345', 'Stripe webhook secret'],
    ['GitHub', 'remote: Invalid username or token ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'GitHub token'],
    ['GitHub fine-grained', 'github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOP', 'GitHub token'],
    ['AWS', 'The security token AKIAIOSFODNN7EXAMPLE is invalid', 'AWS key'],
    ['Google', 'API key AIzaSyA-1234567890abcdefghijklmnopqrstu not valid', 'Google API key'],
    ['JWT', 'apikey: eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.abcdefghijklmnop', 'token'],
    ['database URL', 'connect ECONNREFUSED postgresql://postgres.abcd:SuperSecret123@aws-0-us-east-1.pooler.supabase.com:5432/postgres', 'password'],
    ['env assignment', 'RESEND_API_KEY="abcdefg1234567"', 'secret'],
    ['bearer header', 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456', 'token'],
    ['private key', '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----', 'private key'],
    ['query string', 'GET https://api.example.io/v1/data?api_key=abcdef123456&x=1 403', 'secret'],
    ['email', 'Payment failed for jane.doe@gmail.com', 'email'],
    ['card', 'card 4111 1111 1111 1111 declined', 'card number'],
    ['Supabase token', 'sbp_0123456789abcdef0123456789abcdef', 'Supabase token'],
    ['StackMinder key', 'smk_abcdefghijklmnopqrstuvwxyz0123', 'StackMinder key'],
    ['StackMinder key (old prefix)', 'dfx_abcdefghijklmnopqrstuvwxyz0123', 'StackMinder key'],
  ];
  for (const [name, input, label] of cases) {
    it(`removes ${name}`, () => {
      const r = redactSecrets(input);
      expect(r.found).toContain(label);
      expect(r.text).toContain(`[redacted ${label}]`);
    });
  }

  it('keeps the useful parts of an error', () => {
    const r = redact('Error: Incorrect API key provided: sk-proj-abcDEF1234567890abcDEF1234567890xyz. You can find your API key at https://platform.openai.com/account/api-keys.');
    expect(r).toMatch(/^Error: Incorrect API key provided: \[redacted OpenAI key\]\./);
    expect(r).toContain('platform.openai.com/account/api-keys');
  });

  it('leaves placeholders, test cards and no-reply addresses alone', () => {
    const t = 'Set STRIPE_SECRET_KEY=process.env.STRIPE_SECRET_KEY and api_key=YOUR_KEY. Test with 4242 4242 4242 4242. From noreply@vercel.com or you@example.com.';
    expect(redact(t)).toBe(t);
  });

  it('is safe to run twice', () => {
    const once = redact('token=abcdef1234567890 and sk_test_51Habcdefghijklmnopqrstuv');
    expect(redact(once)).toBe(once);
  });
});

describe('redaction on save', () => {
  const db = testDb();
  afterAll(closeTestDb);
  let u: string;
  beforeEach(async () => {
    await resetDb();
    u = await createUser('dave@example.com', 'builder');
  });

  it('never stores a key in a lesson, rule or check log', async () => {
    const key = 'sk_live_51Hzzzzzzzzzzzzzzzzz';
    await withUser(db, u, async (tx) => {
      await saveLesson(tx, u, {
        title: `Stripe rejected ${key}`,
        errorMessage: `StripeAuthenticationError: Invalid API Key provided: ${key}`,
        problem: `customer bob@company.io could not pay`,
        fix: `Replaced ${key} with the test key in Secrets`,
      });
      await saveRule(tx, u, { rule: `Never paste ${key} into code`, reason: `leaked ${key}` });
      await logCheck(tx, u, { tool: 'replit', mcpTool: 'find_similar_error', moment: 'error', query: `Invalid API Key ${key}` });
    });
    const dump = JSON.stringify((await db.query(`select l.*, r.rule, r.reason, c.query from lessons l, rules r, check_events c`)).rows);
    expect(dump).not.toContain(key);
    expect(dump).not.toContain('bob@company.io');
    expect(dump).toContain('[redacted Stripe key]');
  });

  it('cleans imported history before extraction', async () => {
    const seen: string[] = [];
    const pid = (await db.query(`insert into projects (user_id, name) values ($1, 'App') returning id`, [u])).rows[0].id;
    await runImport({
      db,
      userId: u,
      projectId: pid,
      source: 'github',
      fetchItems: async () => [
        { kind: 'commit', ref: 'c1', title: 'fix: rotate leaked key ghp_abcdefghijklmnopqrstuvwxyz0123456789', body: '', diff: '+OPENAI_API_KEY=sk-proj-abcDEF1234567890abcDEF1234567890xyz', occurredAt: new Date().toISOString() },
      ],
      extractor: async (items) => {
        seen.push(JSON.stringify(items));
        return [];
      },
    });
    expect(seen[0]).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    expect(seen[0]).not.toContain('sk-proj-abcDEF');
  });
});
