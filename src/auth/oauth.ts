// One-tap sign-in for AI tools: StackMinder is an OAuth 2.1 authorization
// server for its own MCP endpoint, following the MCP authorization spec
// (2025-11-25 and 2026-07-28 revisions):
//
//   /.well-known/oauth-protected-resource[/mcp]  where to sign in (RFC 9728)
//   /.well-known/oauth-authorization-server      endpoints (RFC 8414)
//   /oauth/register                              dynamic client registration (RFC 7591)
//   /oauth/authorize                             approval page (PKCE S256 required)
//   /oauth/token                                 code and refresh token exchange
//   /oauth/revoke                                token revocation (RFC 7009)
//
// Clients may also identify themselves with a Client ID Metadata Document
// (client_id is an https URL that serves their metadata), which is what the
// newest MCP clients prefer.
//
// A tool that signs in this way gets an ordinary StackMinder access key that
// expires after an hour and is refreshed by the tool. It shows up on the
// Setup page like any other key and can be removed there.

import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import type { Db } from '../db.js';
import { withService, withUser } from '../db.js';
import { config } from '../config.js';
import { effectivePlan, limitsFor, PlanLimitError } from '../plans.js';
import { hashKey } from './apiKeys.js';
import { KEY_PREFIX } from './apiKeys.js';

export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_DAYS = 90;
const CODE_TTL_S = 300;
export const SCOPE = 'memory';

export const mcpResource = () => `${config.appUrl}/mcp`;

export function protectedResourceMetadata() {
  return {
    resource: mcpResource(),
    authorization_servers: [config.appUrl],
    bearer_methods_supported: ['header'],
    scopes_supported: [SCOPE],
    resource_name: 'StackMinder',
    resource_documentation: `${config.appUrl}/#/setup`,
  };
}

export function authorizationServerMetadata() {
  const base = config.appUrl;
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    revocation_endpoint: `${base}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    scopes_supported: [SCOPE],
    client_id_metadata_document_supported: true,
    service_documentation: `${base}/#/setup`,
  };
}

export class OAuthError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
  ) {
    super(message);
  }
  toJSON() {
    return { error: this.code, error_description: this.message };
  }
}

const sha = (v: string) => crypto.createHash('sha256').update(v).digest('hex');
const token = (prefix: string, bytes = 32) => prefix + crypto.randomBytes(bytes).toString('base64url');

// ---------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------

export interface OAuthClient {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  /** Set for clients registered with a secret. */
  client_secret_hash?: string | null;
}

/** https anywhere; http only to the user's own computer; app links (cursor://...) for desktop apps. */
export function redirectUriAllowed(uri: string): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash) return false;
  if (u.protocol === 'https:') return true;
  if (u.protocol === 'http:') return ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  // Private-use schemes for native apps (RFC 8252 section 7.1).
  return /^[a-z][a-z0-9+.-]*:$/.test(u.protocol) && !['javascript:', 'data:', 'file:', 'vbscript:', 'blob:', 'about:', 'ftp:', 'ws:', 'wss:'].includes(u.protocol);
}

/** Exact match; loopback addresses may use any port (RFC 8252 section 7.3). */
export function redirectUriMatches(registered: string[], uri: string): boolean {
  if (registered.includes(uri)) return true;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return false;
  return registered.some((r) => {
    try {
      const x = new URL(r);
      return x.protocol === 'http:' && x.hostname === u.hostname && x.pathname === u.pathname && x.search === u.search;
    } catch {
      return false;
    }
  });
}

function cleanName(name: unknown): string {
  const s = typeof name === 'string' ? name.replace(/[\u0000-\u001f<>]/g, '').trim() : '';
  return (s || 'AI tool').slice(0, 60);
}

/** RFC 7591 dynamic client registration. */
export async function registerClient(db: Db, body: Record<string, unknown>) {
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every((u) => typeof u === 'string' && u.length < 500 && redirectUriAllowed(u))) {
    throw new OAuthError('invalid_redirect_uri', 'redirect_uris must be https URLs, http://localhost URLs or app links.');
  }
  const method = typeof body.token_endpoint_auth_method === 'string' ? body.token_endpoint_auth_method : 'none';
  if (!['none', 'client_secret_post', 'client_secret_basic'].includes(method)) {
    throw new OAuthError('invalid_client_metadata', 'Unsupported token_endpoint_auth_method.');
  }
  const clientId = token('dfc_', 18);
  const secret = method === 'none' ? null : token('dfcs_', 32);
  const name = cleanName(body.client_name);
  await db.query(`insert into oauth_clients (client_id, client_secret_hash, client_name, redirect_uris) values ($1, $2, $3, $4)`, [
    clientId,
    secret ? sha(secret) : null,
    name,
    uris,
  ]);
  return {
    client_id: clientId,
    ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: name,
    redirect_uris: uris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: method,
    scope: SCOPE,
  };
}

// --- Client ID Metadata Documents ------------------------------------------

export type MetadataFetcher = (url: string) => Promise<unknown>;

function privateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return privateAddress(v.slice(7));
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80') || v.startsWith('ff');
}

/** Fetches a metadata document safely: https only, public addresses only, small, fast, no redirects. */
export const safeMetadataFetch: MetadataFetcher = async (url) => {
  const u = new URL(url);
  if (u.protocol !== 'https:') throw new Error('not https');
  const addrs = await dns.lookup(u.hostname, { all: true });
  if (!addrs.length || addrs.some((a) => privateAddress(a.address))) throw new Error('address not allowed');
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 5000);
  try {
    const res = await fetch(url, { redirect: 'error', signal: ctrl.signal, headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`status ${res.status}`);
    const text = await res.text();
    if (text.length > 20_000) throw new Error('too large');
    return JSON.parse(text);
  } finally {
    clearTimeout(t);
  }
};

const cimdCache = new Map<string, { client: OAuthClient; until: number }>();

export function isMetadataClientId(id: string): boolean {
  try {
    const u = new URL(id);
    return u.protocol === 'https:' && u.pathname.length > 1;
  } catch {
    return false;
  }
}

async function metadataClient(id: string, fetcher: MetadataFetcher): Promise<OAuthClient | null> {
  const hit = cimdCache.get(id);
  if (hit && hit.until > Date.now()) return hit.client;
  let doc: Record<string, unknown>;
  try {
    doc = (await fetcher(id)) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!doc || typeof doc !== 'object' || doc.client_id !== id) return null;
  const uris = doc.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || !uris.every((u) => typeof u === 'string' && redirectUriAllowed(u))) return null;
  // Only public clients this way (no shared secrets in a public document).
  const method = doc.token_endpoint_auth_method ?? 'none';
  if (method !== 'none') return null;
  const client: OAuthClient = { client_id: id, client_name: cleanName(doc.client_name), redirect_uris: uris as string[] };
  cimdCache.set(id, { client, until: Date.now() + 3_600_000 });
  if (cimdCache.size > 500) cimdCache.clear();
  return client;
}

export async function findClient(db: Db, clientId: string, fetcher: MetadataFetcher = safeMetadataFetch): Promise<OAuthClient | null> {
  if (!clientId || clientId.length > 500) return null;
  if (isMetadataClientId(clientId)) return metadataClient(clientId, fetcher);
  const r = await db.query(`select client_id, client_name, redirect_uris, client_secret_hash from oauth_clients where client_id = $1`, [clientId]);
  return r.rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// Authorization request
// ---------------------------------------------------------------------------

export interface AuthorizeParams {
  response_type?: string;
  client_id?: string;
  redirect_uri?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  state?: string;
  scope?: string;
  resource?: string;
}

export interface CheckedRequest {
  client: OAuthClient;
  redirectUri: string;
  params: AuthorizeParams;
}

/** An error the user should see on StackMinder's page (the tool cannot be told safely). */
export class AuthorizePageError extends Error {}

export function redirectWith(redirectUri: string, values: Record<string, string | undefined>): string {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(values)) if (v !== undefined) u.searchParams.set(k, v);
  return u.toString();
}

/**
 * Check an authorization request. Problems with the client or its redirect
 * address throw AuthorizePageError (shown on our page); other problems throw
 * an OAuthError whose redirect tells the tool what went wrong.
 */
export async function checkAuthorizeRequest(db: Db, p: AuthorizeParams, fetcher?: MetadataFetcher): Promise<CheckedRequest> {
  const client = p.client_id ? await findClient(db, p.client_id, fetcher) : null;
  if (!client) throw new AuthorizePageError('This AI tool is not registered with StackMinder. Try adding the connector again.');
  let redirectUri = p.redirect_uri;
  if (!redirectUri && client.redirect_uris.length === 1) redirectUri = client.redirect_uris[0];
  if (!redirectUri || !redirectUriMatches(client.redirect_uris, redirectUri)) {
    throw new AuthorizePageError('The tool asked to return to an address it did not register. Try adding the connector again.');
  }
  const fail = (code: string, msg: string) => {
    const e = new OAuthError(code, msg);
    (e as OAuthError & { redirect?: string }).redirect = redirectWith(redirectUri!, { error: code, error_description: msg, state: p.state, iss: config.appUrl });
    return e;
  };
  if (p.response_type !== 'code') throw fail('unsupported_response_type', 'Only response_type=code is supported.');
  if (!p.code_challenge || p.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(p.code_challenge)) {
    throw fail('invalid_request', 'PKCE with code_challenge_method=S256 is required.');
  }
  if (p.scope && !p.scope.split(' ').every((s) => s === SCOPE || s === '')) throw fail('invalid_scope', `Only the "${SCOPE}" scope exists.`);
  if (p.resource && !resourceOk(p.resource)) throw fail('invalid_target', 'Unknown resource.');
  return { client, redirectUri, params: p };
}

function resourceOk(resource: string): boolean {
  const norm = (s: string) => s.replace(/\/+$/, '');
  return [mcpResource(), config.appUrl].map(norm).includes(norm(resource));
}

/** Keys this tool already holds count once: signing in again replaces them. */
async function activeKeysExcluding(tx: import('../db.js').Tx, clientId: string): Promise<number> {
  return (
    await tx.query(
      `select count(*)::int as n from api_keys k
        where k.revoked_at is null and k.kind = 'tool'
          and k.oauth_client_id is distinct from $1`,
      [clientId],
    )
  ).rows[0].n;
}

/** The person tapped Allow: create a one-time code and return where to send the browser. */
export async function approve(db: Db, userId: string, p: AuthorizeParams, fetcher?: MetadataFetcher): Promise<string> {
  const req = await checkAuthorizeRequest(db, p, fetcher);
  await withUser(db, userId, async (tx) => {
    const plan = await effectivePlan(tx, userId);
    const limit = limitsFor(plan).tools;
    if ((await activeKeysExcluding(tx, req.client.client_id)) >= limit) {
      throw new PlanLimitError(`Your plan connects up to ${limit} tools. Remove one on the Setup page or upgrade to add ${req.client.client_name}.`);
    }
  });
  const code = token('dfo_', 32);
  await db.query(
    `insert into oauth_codes (code_hash, client_id, client_name, user_id, redirect_uri, code_challenge, scope, resource, expires_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(secs => $9))`,
    [sha(code), req.client.client_id, req.client.client_name, userId, req.redirectUri, p.code_challenge, SCOPE, p.resource ?? null, CODE_TTL_S],
  );
  return redirectWith(req.redirectUri, { code, state: p.state, iss: config.appUrl });
}

export async function deny(db: Db, p: AuthorizeParams, fetcher?: MetadataFetcher): Promise<string> {
  const req = await checkAuthorizeRequest(db, p, fetcher);
  return redirectWith(req.redirectUri, { error: 'access_denied', error_description: 'The user did not allow access.', state: p.state, iss: config.appUrl });
}

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

function clientAuth(headers: Record<string, string | string[] | undefined>, body: Record<string, string | undefined>) {
  const h = headers.authorization;
  if (typeof h === 'string' && h.toLowerCase().startsWith('basic ')) {
    const [id, secret] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':');
    return { clientId: decodeURIComponent(id ?? ''), secret: decodeURIComponent(secret ?? '') };
  }
  return { clientId: body.client_id ?? '', secret: body.client_secret };
}

async function checkClient(db: Db, clientId: string, secret: string | undefined, fetcher?: MetadataFetcher): Promise<OAuthClient> {
  const client = await findClient(db, clientId, fetcher);
  if (!client) throw new OAuthError('invalid_client', 'Unknown client.', 401);
  if (client.client_secret_hash) {
    const given = secret ? sha(secret) : '';
    const a = Buffer.from(given);
    const b = Buffer.from(client.client_secret_hash);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new OAuthError('invalid_client', 'Client authentication failed.', 401);
  }
  return client;
}

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

async function issue(db: Db, userId: string, client: { client_id: string; client_name: string }): Promise<TokenResponse> {
  const access = KEY_PREFIX + crypto.randomBytes(24).toString('base64url');
  const refresh = token('dfr_', 32);
  // Server privileges, one transaction: replace the tool's old key, check the
  // plan, create the key and its refresh grant together.
  await withService(db, async (tx) => {
    // Signing in again from the same tool replaces its old key.
    await tx.query(`update api_keys set revoked_at = now() where user_id = $1 and revoked_at is null and oauth_client_id = $2`, [
      userId,
      client.client_id,
    ]);
    const plan = await effectivePlan(tx, userId);
    const active = (await tx.query('select count(*)::int as n from api_keys where user_id = $1 and revoked_at is null and kind = \'tool\'', [userId])).rows[0].n;
    if (active >= limitsFor(plan).tools) throw new OAuthError('access_denied', 'Your StackMinder plan has no free tool slots. Remove a tool on the Setup page.');
    const k = await tx.query(
      `insert into api_keys (user_id, label, key_prefix, key_hash, expires_at, oauth_client_id)
       values ($1, $2, $3, $4, now() + make_interval(secs => $5), $6) returning id`,
      [userId, client.client_name, access.slice(0, 10), hashKey(access), ACCESS_TTL_S, client.client_id],
    );
    await tx.query(
      `insert into oauth_grants (user_id, client_id, api_key_id, refresh_hash, refresh_expires_at)
       values ($1, $2, $3, $4, now() + make_interval(days => $5))`,
      [userId, client.client_id, k.rows[0].id, sha(refresh), REFRESH_TTL_DAYS],
    );
  });
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: SCOPE };
}

function pkceOk(verifier: string | undefined, challenge: string): boolean {
  if (!verifier || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const computed = crypto.createHash('sha256').update(verifier).digest('base64url');
  const a = Buffer.from(computed);
  const b = Buffer.from(challenge);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function exchangeToken(
  db: Db,
  headers: Record<string, string | string[] | undefined>,
  body: Record<string, string | undefined>,
  fetcher?: MetadataFetcher,
): Promise<TokenResponse> {
  const { clientId, secret } = clientAuth(headers, body);
  const client = await checkClient(db, clientId, secret, fetcher);

  if (body.grant_type === 'authorization_code') {
    if (!body.code) throw new OAuthError('invalid_request', 'code is required.');
    // Single use: mark it used in the same statement that reads it.
    const r = await db.query(
      `update oauth_codes set used_at = now()
        where code_hash = $1 and used_at is null and expires_at > now()
        returning client_id, client_name, user_id, redirect_uri, code_challenge, resource`,
      [sha(body.code)],
    );
    const c = r.rows[0];
    if (!c || c.client_id !== client.client_id) throw new OAuthError('invalid_grant', 'The code is invalid, expired or already used.');
    if (body.redirect_uri && body.redirect_uri !== c.redirect_uri) throw new OAuthError('invalid_grant', 'redirect_uri does not match.');
    if (!pkceOk(body.code_verifier, c.code_challenge)) throw new OAuthError('invalid_grant', 'PKCE verification failed.');
    if (body.resource && !resourceOk(body.resource)) throw new OAuthError('invalid_target', 'Unknown resource.');
    return issue(db, c.user_id, { client_id: client.client_id, client_name: c.client_name });
  }

  if (body.grant_type === 'refresh_token') {
    if (!body.refresh_token) throw new OAuthError('invalid_request', 'refresh_token is required.');
    const g = (
      await db.query(
        `select g.id, g.user_id, g.client_id, g.api_key_id, k.label, k.revoked_at
           from oauth_grants g join api_keys k on k.id = g.api_key_id
          where g.refresh_hash = $1 and g.refresh_expires_at > now()`,
        [sha(body.refresh_token)],
      )
    ).rows[0];
    if (!g || g.client_id !== client.client_id || g.revoked_at) {
      throw new OAuthError('invalid_grant', 'The refresh token is invalid or the tool was removed from StackMinder.');
    }
    // Rotate: new access key value and new refresh token, same key row.
    const access = KEY_PREFIX + crypto.randomBytes(24).toString('base64url');
    const refresh = token('dfr_', 32);
    await withService(db, async (tx) => {
      await tx.query(`update api_keys set key_hash = $2, key_prefix = $3, expires_at = now() + make_interval(secs => $4) where id = $1`, [
        g.api_key_id,
        hashKey(access),
        access.slice(0, 10),
        ACCESS_TTL_S,
      ]);
      await tx.query(`update oauth_grants set refresh_hash = $2, refresh_expires_at = now() + make_interval(days => $3) where id = $1`, [
        g.id,
        sha(refresh),
        REFRESH_TTL_DAYS,
      ]);
    });
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: SCOPE };
  }

  throw new OAuthError('unsupported_grant_type', 'Use authorization_code or refresh_token.');
}

/** RFC 7009: revoking either token removes the tool's access. Always answers 200. */
export async function revokeToken(db: Db, value: string | undefined): Promise<void> {
  if (!value) return;
  await withService(db, async (tx) => {
    await tx.query(
      `update api_keys set revoked_at = now()
        where revoked_at is null and oauth_client_id is not null
          and (key_hash = $1 or id in (select api_key_id from oauth_grants where refresh_hash = $2))`,
      [hashKey(value), sha(value)],
    );
  });
}

export { PlanLimitError };
