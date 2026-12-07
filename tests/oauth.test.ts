// One-tap sign-in: a real MCP client (the official SDK, the same code many AI
// tools use) discovers StackMinder's sign-in, registers, gets the person's
// approval, receives tokens, and then uses the MCP tools. Also checks the
// security rules: PKCE, single-use codes, exact redirect addresses, refresh
// token rotation, removal from the Setup page, plan limits.

import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { auth, Client, StreamableHTTPClientTransport, type OAuthClientProvider, type StoredOAuthClientInformation, type StoredOAuthTokens } from '@modelcontextprotocol/client';
import { createApp } from '../src/app.js';
import { redirectUriAllowed, redirectUriMatches } from '../src/auth/oauth.js';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';

const db = testDb();
let server: Server;
let base: string;
let dave: string;
const users: Record<string, string> = {};
let app: ReturnType<typeof createApp>;

// Client ID Metadata Documents served by a pretend AI tool.
const CIMD_URL = 'https://tool.example/oauth/client.json';
const docs: Record<string, unknown> = {
  [CIMD_URL]: { client_id: CIMD_URL, client_name: 'Codex', redirect_uris: ['http://127.0.0.1/callback'], token_endpoint_auth_method: 'none' },
};
const metadataFetcher = async (url: string) => {
  if (!(url in docs)) throw new Error('404');
  return docs[url];
};

beforeAll(async () => {
  const verifyToken = async (t: string) => (users[t] ? { id: users[t], email: `${t}@example.com` } : null);
  app = createApp({ db, verifyToken, metadataFetcher });
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.APP_URL = base; // issuer and resource must match the address tools use
});
afterAll(async () => {
  server.close();
  delete process.env.APP_URL;
  await closeTestDb();
});
beforeEach(async () => {
  await resetDb();
  dave = await createUser('dave@example.com');
  users.dave = dave;
});

class TestProvider implements OAuthClientProvider {
  info?: StoredOAuthClientInformation;
  saved?: StoredOAuthTokens;
  verifier?: string;
  authUrl?: URL;
  constructor(
    private name = 'Claude',
    public clientMetadataUrl?: string,
  ) {}
  get redirectUrl() {
    return 'https://claude.example/api/mcp/auth_callback';
  }
  get clientMetadata() {
    return { client_name: this.name, redirect_uris: [this.redirectUrl], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' };
  }
  state() {
    return 'xyz-state';
  }
  clientInformation() {
    return this.info;
  }
  saveClientInformation(i: StoredOAuthClientInformation) {
    this.info = i;
  }
  tokens() {
    return this.saved;
  }
  saveTokens(t: StoredOAuthTokens) {
    this.saved = t;
  }
  redirectToAuthorization(url: URL) {
    this.authUrl = url;
  }
  saveCodeVerifier(v: string) {
    this.verifier = v;
  }
  codeVerifier() {
    return this.verifier!;
  }
}

/** What the approval page does when the person taps Allow. */
async function allow(authUrl: URL, as = 'dave') {
  const params = Object.fromEntries(authUrl.searchParams);
  // The page loads (no sign-in needed to see it)...
  const page = await request(app).get(authUrl.pathname + authUrl.search);
  expect(page.status).toBe(200);
  expect(page.text).toContain('authorize.js');
  // ...shows who is asking...
  const info = await request(app).get('/api/oauth/request').query(params).set('Authorization', `Bearer ${as}`);
  expect(info.status).toBe(200);
  // ...and the person allows it.
  const r = await request(app).post('/api/oauth/approve').set('Authorization', `Bearer ${as}`).send(params);
  return { info: info.body, res: r };
}

async function signIn(p: TestProvider, as = 'dave') {
  const serverUrl = `${base}/mcp`;
  expect(await auth(p, { serverUrl })).toBe('REDIRECT');
  const { info, res } = await allow(p.authUrl!, as);
  expect(res.status).toBe(200);
  const back = new URL(res.body.redirect_to);
  expect(back.searchParams.get('state')).toBe('xyz-state');
  expect(back.searchParams.get('iss')).toBe(base);
  expect(await auth(p, { serverUrl, authorizationCode: back.searchParams.get('code')!, iss: back.searchParams.get('iss')! })).toBe('AUTHORIZED');
  return info;
}

async function connect(p: OAuthClientProvider) {
  const c = new Client({ name: 'tool', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: p }));
  return c;
}

describe('one-tap sign-in (OAuth) for AI tools', () => {
  it('publishes discovery documents and asks unauthenticated tools to sign in', async () => {
    const prm = await request(app).get('/.well-known/oauth-protected-resource/mcp').expect(200);
    expect(prm.body).toMatchObject({ resource: `${base}/mcp`, authorization_servers: [base] });
    const as = await request(app).get('/.well-known/oauth-authorization-server').expect(200);
    expect(as.body).toMatchObject({ issuer: base, code_challenge_methods_supported: ['S256'], client_id_metadata_document_supported: true });
    expect(as.headers['access-control-allow-origin']).toBe('*');
    const unauth = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('www-authenticate')).toContain(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`);
  });

  it('full flow with dynamic registration: approve, tokens, tools, refresh', async () => {
    const p = new TestProvider('Claude');
    const info = await signIn(p);
    expect(info).toMatchObject({ client_name: 'Claude', returns_to: 'claude.example', email: 'dave@example.com' });
    expect(p.saved?.access_token).toMatch(/^smk_/);
    expect(p.saved?.refresh_token).toMatch(/^dfr_/);

    const c = await connect(p);
    expect((await c.listTools()).tools.length).toBeGreaterThanOrEqual(9);
    await c.callTool({ name: 'save_lesson', arguments: { project: 'Shop', title: 'Fixed it', fix: 'Did the thing' } });
    await c.close();
    const lesson = (await db.query(`select tool from lessons where user_id = $1`, [dave])).rows[0];
    expect(lesson.tool).toBe('claude'); // the tool is named after the client

    // The tool shows on the Setup page as a one-tap connection.
    const keys = (await request(app).get('/api/keys').set('Authorization', 'Bearer dave')).body.keys;
    expect(keys).toMatchObject([{ label: 'Claude', one_tap: true }]);

    // Refresh rotates both tokens; the old refresh token stops working.
    const old = p.saved!;
    const r = await request(app).post('/oauth/token').type('form').send({ grant_type: 'refresh_token', refresh_token: old.refresh_token!, client_id: p.info!.client_id });
    expect(r.status).toBe(200);
    expect(r.body.access_token).not.toBe(old.access_token);
    const again = await request(app).post('/oauth/token').type('form').send({ grant_type: 'refresh_token', refresh_token: old.refresh_token!, client_id: p.info!.client_id });
    expect(again.body.error).toBe('invalid_grant');
    // Old access token no longer works, the new one does.
    const call = (t: string) => fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) });
    expect((await call(old.access_token)).status).toBe(401);
    expect((await call(r.body.access_token)).status).not.toBe(401);

    // Expired access tokens are refused.
    await db.query(`update api_keys set expires_at = now() - interval '1 minute' where user_id = $1`, [dave]);
    expect((await call(r.body.access_token)).status).toBe(401);

    // Removing the tool on the Setup page ends the refresh too.
    await request(app).delete(`/api/keys/${keys[0].id}`).set('Authorization', 'Bearer dave').expect(200);
    const dead = await request(app).post('/oauth/token').type('form').send({ grant_type: 'refresh_token', refresh_token: r.body.refresh_token, client_id: p.info!.client_id });
    expect(dead.body.error).toBe('invalid_grant');
  });

  it('works with a Client ID Metadata Document instead of registration', async () => {
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const params = { response_type: 'code', client_id: CIMD_URL, redirect_uri: 'http://127.0.0.1:53111/callback', code_challenge: challenge, code_challenge_method: 'S256', state: 's1', resource: `${base}/mcp` };
    const { info, res } = await allow(new URL(`${base}/oauth/authorize?${new URLSearchParams(params)}`));
    expect(info.client_name).toBe('Codex');
    const code = new URL(res.body.redirect_to).searchParams.get('code')!;
    expect(new URL(res.body.redirect_to).port).toBe('53111'); // loopback: any port (RFC 8252)
    const bad = await request(app).post('/oauth/token').type('form').send({ grant_type: 'authorization_code', code, client_id: CIMD_URL, code_verifier: 'x'.repeat(43), redirect_uri: params.redirect_uri });
    expect(bad.body.error).toBe('invalid_grant'); // wrong PKCE verifier burns the code
    const used = await request(app).post('/oauth/token').type('form').send({ grant_type: 'authorization_code', code, client_id: CIMD_URL, code_verifier: verifier, redirect_uri: params.redirect_uri });
    expect(used.body.error).toBe('invalid_grant'); // single use

    // A fresh code with the right verifier works.
    const second = await allow(new URL(`${base}/oauth/authorize?${new URLSearchParams(params)}`));
    const code2 = new URL(second.res.body.redirect_to).searchParams.get('code')!;
    const ok = await request(app).post('/oauth/token').type('form').send({ grant_type: 'authorization_code', code: code2, client_id: CIMD_URL, code_verifier: verifier, redirect_uri: params.redirect_uri });
    expect(ok.status).toBe(200);
    expect(ok.body.token_type).toBe('Bearer');
  });

  it('refuses unknown tools, foreign redirect addresses and missing PKCE', async () => {
    const reg = (await request(app).post('/oauth/register').send({ client_name: 'Evil<script>', redirect_uris: ['https://good.example/cb'] }).expect(201)).body;
    expect(reg.client_name).toBe('Evilscript');
    const q = (o: Record<string, string>) => `/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: 'https://good.example/cb', code_challenge: 'a'.repeat(43), code_challenge_method: 'S256', ...o })}`;
    // Redirect address not registered: shown on our page, never redirected.
    const foreign = await request(app).get(q({ redirect_uri: 'https://evil.example/steal' }));
    expect(foreign.status).toBe(400);
    expect(foreign.text).toMatch(/did not register/);
    expect((await request(app).get(q({ client_id: 'dfc_nope' }))).status).toBe(400);
    // Missing PKCE: the tool is told (redirect with an error).
    const nopkce = await request(app).get(q({ code_challenge_method: 'plain' }));
    expect(nopkce.status).toBe(302);
    expect(nopkce.headers.location).toMatch(/^https:\/\/good\.example\/cb\?error=invalid_request/);
    // Approval needs a signed-in person.
    expect((await request(app).post('/api/oauth/approve').send({})).status).toBe(401);
    // Registration refuses unsafe redirect addresses.
    for (const uri of ['http://evil.example/cb', 'javascript:alert(1)', 'https://x.example/cb#frag']) {
      expect((await request(app).post('/oauth/register').send({ redirect_uris: [uri] })).status).toBe(400);
    }
    // Cancel sends the tool access_denied.
    const d = await request(app).post('/oauth/deny').send({ response_type: 'code', client_id: reg.client_id, redirect_uri: 'https://good.example/cb', code_challenge: 'a'.repeat(43), code_challenge_method: 'S256', state: 'z' });
    expect(d.body.redirect_to).toBe(`https://good.example/cb?error=access_denied&error_description=The+user+did+not+allow+access.&state=z&iss=${encodeURIComponent(base)}`);
  });

  it('counts a one-tap tool against the plan once, even after signing in again', async () => {
    // Free plan: 2 tools.
    const a = new TestProvider('Claude');
    await signIn(a);
    const a2 = new TestProvider('Claude');
    a2.info = a.info; // same registered tool signs in again
    await signIn(a2);
    expect((await db.query(`select count(*)::int as n from api_keys where user_id = $1 and revoked_at is null`, [dave])).rows[0].n).toBe(1);
    await signIn(new TestProvider('ChatGPT'));
    // A third tool hits the free limit on the approval page.
    const p = new TestProvider('Lovable');
    await auth(p, { serverUrl: `${base}/mcp` });
    const { res } = await allow(p.authUrl!);
    expect(res.status).toBe(402);
    expect(res.body.error).toMatch(/up to 2 tools/);
  });

  it('client secrets are checked when a tool registered with one', async () => {
    const reg = (await request(app).post('/oauth/register').send({ client_name: 'Server tool', redirect_uris: ['https://srv.example/cb'], token_endpoint_auth_method: 'client_secret_post' }).expect(201)).body;
    expect(reg.client_secret).toMatch(/^dfcs_/);
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const params = { response_type: 'code', client_id: reg.client_id, redirect_uri: 'https://srv.example/cb', code_challenge: challenge, code_challenge_method: 'S256' };
    const { res } = await allow(new URL(`${base}/oauth/authorize?${new URLSearchParams(params)}`));
    const code = new URL(res.body.redirect_to).searchParams.get('code')!;
    const noSecret = await request(app).post('/oauth/token').type('form').send({ grant_type: 'authorization_code', code, client_id: reg.client_id, code_verifier: verifier });
    expect(noSecret.status).toBe(401);
    const basic = Buffer.from(`${reg.client_id}:${reg.client_secret}`).toString('base64');
    const { res: res2 } = await allow(new URL(`${base}/oauth/authorize?${new URLSearchParams(params)}`));
    const code2 = new URL(res2.body.redirect_to).searchParams.get('code')!;
    const ok = await request(app).post('/oauth/token').set('Authorization', `Basic ${basic}`).type('form').send({ grant_type: 'authorization_code', code: code2, code_verifier: verifier });
    expect(ok.status).toBe(200);
  });

  it('redirect address rules', () => {
    expect(redirectUriAllowed('cursor://anysphere.cursor-mcp/oauth/callback')).toBe(true);
    expect(redirectUriAllowed('http://localhost:8080/cb')).toBe(true);
    expect(redirectUriAllowed('http://192.168.1.4/cb')).toBe(false);
    expect(redirectUriMatches(['http://localhost/cb'], 'http://localhost:4567/cb')).toBe(true);
    expect(redirectUriMatches(['https://a.example/cb'], 'https://a.example/cb2')).toBe(false);
  });
});
