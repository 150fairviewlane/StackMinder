// Encrypts third-party tokens (GitHub, Lovable, Sentry) before they are
// stored, using AES-256-GCM with a key derived from ENCRYPTION_KEY.

import crypto from 'node:crypto';
import { config } from '../config.js';
import type { Db } from '../db.js';

export type Provider =
  | 'github'
  | 'lovable'
  | 'sentry'
  | 'supabase'
  | 'vercel'
  | 'stripe'
  | 'clerk'
  | 'resend'
  | 'openai'
  | 'anthropic'
  | 'firebase'
  | 'cloudflare'
  | 'netlify'
  | 'render'
  | 'railway'
  | 'posthog';

function key(): Buffer {
  const secret = config.encryptionKey;
  if (!secret || secret.length < 16) {
    throw new Error('ENCRYPTION_KEY is missing or too short (use 32+ random characters). Add it in Replit Secrets.');
  }
  return crypto.createHash('sha256').update(secret).digest();
}

export function encrypt(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), body.toString('base64url')].join('.');
}

export function decrypt(blob: string): string {
  const [v, iv, tag, body] = blob.split('.');
  if (v !== 'v1' || !iv || !tag || !body) throw new Error('Unrecognized secret format');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64url'));
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(body, 'base64url')), d.final()]).toString('utf8');
}

/** Server-side only: integration_secrets is closed to signed-in users. */
export async function saveSecret(db: Db, userId: string, provider: Provider, value: string): Promise<void> {
  await db.query(
    `insert into integration_secrets (user_id, provider, ciphertext) values ($1, $2, $3)
     on conflict (user_id, provider) do update set ciphertext = excluded.ciphertext, updated_at = now()`,
    [userId, provider, encrypt(value)],
  );
}

export async function getSecret(db: Db, userId: string, provider: Provider): Promise<string | null> {
  const r = await db.query(`select ciphertext from integration_secrets where user_id = $1 and provider = $2`, [userId, provider]);
  return r.rows[0] ? decrypt(r.rows[0].ciphertext) : null;
}

export async function deleteSecret(db: Db, userId: string, provider: Provider): Promise<void> {
  await db.query(`delete from integration_secrets where user_id = $1 and provider = $2`, [userId, provider]);
}

export async function connectedProviders(db: Db, userId: string): Promise<Provider[]> {
  const r = await db.query(`select provider from integration_secrets where user_id = $1 order by provider`, [userId]);
  return r.rows.map((x) => x.provider);
}
