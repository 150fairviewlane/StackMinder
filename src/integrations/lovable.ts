// Lovable connection through Lovable's official MCP server
// (https://docs.lovable.dev/integrations/lovable-mcp-server).
//
// Lovable's MCP server only accepts OAuth ("API key authentication is not
// currently available"), so StackMinder acts as an OAuth client: the user
// clicks "Connect Lovable", signs in at Lovable, and comes back. Tokens are
// stored encrypted and refreshed automatically by the MCP SDK.

import crypto from 'node:crypto';
import {
  auth,
  Client,
  StreamableHTTPClientTransport,
  type OAuthClientProvider,
  type OAuthClientMetadata,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import { config } from '../config.js';
import type { Db } from '../db.js';
import { getSecret, saveSecret } from './secrets.js';

export const lovableMcpUrl = () => process.env.LOVABLE_MCP_URL || 'https://mcp.lovable.dev';
export const lovableRedirectUrl = () => `${config.appUrl}/oauth/lovable/callback`;

interface StoredLovable {
  client?: StoredOAuthClientInformation;
  tokens?: StoredOAuthTokens;
  verifier?: string;
  nonce?: string;
  /** A raw token pasted by hand (fallback, e.g. for a custom OAuth client). */
  accessToken?: string;
}

async function load(db: Db, userId: string): Promise<StoredLovable> {
  const raw = await getSecret(db, userId, 'lovable');
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return typeof v === 'object' && v ? v : { accessToken: raw };
  } catch {
    return { accessToken: raw };
  }
}

async function store(db: Db, userId: string, patch: Partial<StoredLovable>) {
  const cur = await load(db, userId);
  await saveSecret(db, userId, 'lovable', JSON.stringify({ ...cur, ...patch }));
}

function sign(value: string): string {
  const key = config.encryptionKey ?? '';
  return crypto.createHmac('sha256', key).update(value).digest('base64url').slice(0, 22);
}

/** OAuth client state kept in StackMinder's database, one per user. */
export class DbOAuthProvider implements OAuthClientProvider {
  authorizationUrl?: URL;
  private nonce = crypto.randomBytes(12).toString('base64url');

  constructor(
    private db: Db,
    private userId: string,
  ) {}

  get redirectUrl() {
    return lovableRedirectUrl();
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'StackMinder',
      redirect_uris: [lovableRedirectUrl()],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  async state() {
    await store(this.db, this.userId, { nonce: this.nonce });
    const payload = `${this.userId}.${this.nonce}`;
    return `${payload}.${sign(payload)}`;
  }

  async clientInformation() {
    return (await load(this.db, this.userId)).client;
  }
  async saveClientInformation(client: StoredOAuthClientInformation) {
    await store(this.db, this.userId, { client });
  }
  async tokens() {
    const s = await load(this.db, this.userId);
    if (s.tokens) return s.tokens;
    return s.accessToken ? ({ access_token: s.accessToken, token_type: 'Bearer' } as StoredOAuthTokens) : undefined;
  }
  async saveTokens(tokens: StoredOAuthTokens) {
    await store(this.db, this.userId, { tokens, verifier: undefined, nonce: undefined });
  }
  redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
  }
  async saveCodeVerifier(verifier: string) {
    await store(this.db, this.userId, { verifier });
  }
  async codeVerifier() {
    const v = (await load(this.db, this.userId)).verifier;
    if (!v) throw new Error('Lovable sign-in expired. Please click Connect Lovable again.');
    return v;
  }
}

/** Step 1: get the Lovable sign-in address for this user. */
export async function startLovableOAuth(db: Db, userId: string, fetchFn?: typeof fetch): Promise<string | null> {
  const provider = new DbOAuthProvider(db, userId);
  const result = await auth(provider, { serverUrl: lovableMcpUrl(), fetchFn });
  return result === 'REDIRECT' ? provider.authorizationUrl!.toString() : null;
}

/** Check the "state" Lovable sends back and return whose sign-in it is. */
export async function verifyOAuthState(db: Db, state: string): Promise<string | null> {
  const [userId, nonce, sig] = state.split('.');
  if (!userId || !nonce || !sig) return null;
  const expected = Buffer.from(sign(`${userId}.${nonce}`));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  const stored = await load(db, userId);
  return stored.nonce === nonce ? userId : null;
}

/** Step 2: Lovable redirected back with a code; exchange it for tokens. */
export async function finishLovableOAuth(db: Db, userId: string, code: string, iss?: string, fetchFn?: typeof fetch) {
  const provider = new DbOAuthProvider(db, userId);
  await auth(provider, { serverUrl: lovableMcpUrl(), authorizationCode: code, iss, fetchFn });
}

/** An MCP client connected to Lovable as this user. Close it when done. */
export async function connectLovable(db: Db, userId: string, fetchFn?: typeof fetch): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(lovableMcpUrl()), {
    authProvider: new DbOAuthProvider(db, userId),
    ...(fetchFn ? { fetch: fetchFn } : {}),
  } as ConstructorParameters<typeof StreamableHTTPClientTransport>[1]);
  const client = new Client({ name: 'stackminder', version: '0.1.0' });
  await client.connect(transport);
  return client;
}

// ---------------------------------------------------------------------------
// Reading Lovable tool results. Lovable does not document the exact output
// fields, so parsing is deliberately forgiving.
// ---------------------------------------------------------------------------

export function toolPayload(result: unknown): unknown {
  const r = result as { structuredContent?: unknown; content?: { type: string; text?: string }[]; isError?: boolean };
  if (r?.isError) {
    const msg = r.content?.map((c) => c.text).join(' ') || 'Lovable returned an error';
    throw new Error(msg);
  }
  if (r?.structuredContent !== undefined) return r.structuredContent;
  const text = (r?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n');
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function findArray(payload: unknown, keys: string[]): Record<string, unknown>[] {
  if (Array.isArray(payload)) return payload as Record<string, unknown>[];
  if (payload && typeof payload === 'object') {
    const o = payload as Record<string, unknown>;
    for (const k of keys) if (Array.isArray(o[k])) return o[k] as Record<string, unknown>[];
    for (const v of Object.values(o)) if (Array.isArray(v) && v.length && typeof v[0] === 'object') return v as Record<string, unknown>[];
  }
  return [];
}

export function nextCursor(payload: unknown): string | undefined {
  const o = payload as Record<string, any>;
  return o?.pagination?.next_cursor ?? o?.next_cursor ?? o?.nextCursor ?? undefined;
}

export function pick(o: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === 'string' && v.trim()) return v;
    if (typeof v === 'number') return String(v);
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const inner = (v as Record<string, unknown>).text ?? (v as Record<string, unknown>).content;
      if (typeof inner === 'string') return inner;
    }
    if (Array.isArray(v)) {
      const t = v.map((x) => (typeof x === 'string' ? x : (x as { text?: string })?.text ?? '')).join('\n').trim();
      if (t) return t;
    }
  }
  return '';
}
