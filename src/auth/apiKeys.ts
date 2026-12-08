import crypto from 'node:crypto';
import type { Db, Tx } from '../db.js';
import { effectivePlan, limitsFor, PlanLimitError } from '../plans.js';

/** New keys start with smk_. Keys made before the rename (dfx_, from the DejaFixed name) keep working. */
export const KEY_PREFIX = 'smk_';
export const LEGACY_KEY_PREFIXES = ['dfx_'];
export const isStackMinderKey = (k: string) => k.startsWith(KEY_PREFIX) || LEGACY_KEY_PREFIXES.some((p) => k.startsWith(p));

export interface KeyOwner {
  userId: string;
  keyId: string;
  tool: string;
  /** 'tool' for AI tools (MCP), 'extension' for the Chrome extension. */
  kind: 'tool' | 'extension';
}

export function hashKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex');
}

/** Normalize a tool label: "Replit Agent" -> "replit-agent". */
export function toolSlug(label: string): string {
  return label.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'unknown';
}

/**
 * Create an access key for one AI tool. Runs as the signed-in user.
 * Returns the full key; it is never stored and cannot be shown again.
 */
export async function createApiKey(tx: Tx, userId: string, label: string): Promise<{ id: string; key: string }> {
  const plan = await effectivePlan(tx, userId);
  const active = (await tx.query("select count(*)::int as n from api_keys where revoked_at is null and kind = 'tool'")).rows[0].n;
  const limit = limitsFor(plan).tools;
  if (active >= limit) {
    throw new PlanLimitError(`Your plan connects up to ${limit} tools. Remove a key or upgrade to add more.`);
  }
  const key = KEY_PREFIX + crypto.randomBytes(24).toString('base64url');
  const r = await tx.query(
    `insert into api_keys (user_id, label, key_prefix, key_hash) values ($1, $2, $3, $4) returning id`,
    [userId, label.slice(0, 60), key.slice(0, 10), hashKey(key)],
  );
  return { id: r.rows[0].id, key };
}

/** Look up who owns a key. Server-side only (runs with server privileges). */
export async function resolveApiKey(db: Db, key: string | undefined | null): Promise<KeyOwner | null> {
  if (!key || !isStackMinderKey(key) || key.length > 100) return null;
  const r = await db.query(
    `update api_keys set last_used_at = now()
      where key_hash = $1 and revoked_at is null and (expires_at is null or expires_at > now())
      returning id, user_id, label, kind`,
    [hashKey(key)],
  );
  const row = r.rows[0];
  return row ? { userId: row.user_id, keyId: row.id, tool: toolSlug(row.label), kind: row.kind === 'extension' ? 'extension' : 'tool' } : null;
}
