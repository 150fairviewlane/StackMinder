// Mounts the MCP server on the Express app.
//
// Each AI tool connects with its own personal access key, sent either as
//   Authorization: Bearer smk_...        (Replit, Cursor, Claude Code)
// or inside the URL
//   https://<app>/mcp/smk_...             (tools that only accept a URL)

import type { Express, Request, Response } from 'express';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { resolveApiKey, toolSlug } from '../auth/apiKeys.js';
import type { Db } from '../db.js';
import { config } from '../config.js';
import { buildMcpServer } from './server.js';
import { LIMITS, RateLimiter, tooMany } from '../security/rateLimit.js';

interface AuthExtra {
  userId: string;
  tool: string;
}

export function mountMcp(app: Express, db: Db, limiter = new RateLimiter()) {
  const handler = createMcpHandler((reqCtx) => {
    const extra = reqCtx.authInfo?.extra as AuthExtra | undefined;
    if (!extra?.userId) throw new Error('unauthenticated MCP request reached the server factory');
    return buildMcpServer({ db, userId: extra.userId, tool: extra.tool });
  });
  const node = toNodeHandler(handler, {
    onerror: (err) => console.error('[mcp] transport error', err),
  });

  async function serve(req: Request, res: Response, key: string | undefined) {
    const ip = req.ip ?? 'unknown';
    // The Chrome extension's key only works for the extension's own endpoints.
    const found = await resolveApiKey(db, key).catch(() => null);
    const owner = found?.kind === 'extension' ? null : found;
    if (!owner) {
      // Count failed keys per address, so keys cannot be guessed.
      const wait = limiter.hit(`mcp-auth-fail:${ip}`, LIMITS.mcpAuthFailuresPerIp);
      if (wait) return tooMany(res, wait, 'Too many attempts with an invalid key. Please wait a minute.');
      res
        .status(401)
        // Tells AI tools where to sign in (MCP authorization, RFC 9728).
        .set('WWW-Authenticate', `Bearer realm="stackminder", resource_metadata="${config.appUrl}/.well-known/oauth-protected-resource/mcp", scope="memory"`)
        .json({ error: 'invalid_token', error_description: 'Missing, expired or invalid StackMinder access key. Sign in again or create a key on the Setup page.' });
      return;
    }
    const wait = limiter.hit(`mcp-key:${owner.keyId}`, LIMITS.mcpPerKey);
    if (wait) return tooMany(res, wait, 'This key is making too many StackMinder calls. Please slow down.');
    // A tool may say who it is with ?tool=..., otherwise the key's label is used.
    const toolOverride = typeof req.query.tool === 'string' ? toolSlug(req.query.tool) : undefined;
    (req as Request & { auth?: unknown }).auth = {
      token: 'redacted',
      clientId: owner.keyId,
      scopes: ['memory'],
      extra: { userId: owner.userId, tool: toolOverride ?? owner.tool } satisfies AuthExtra,
    };
    await node(req, res, req.body);
  }

  const bearer = (req: Request) => {
    const h = req.headers.authorization;
    return h?.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : undefined;
  };

  app.all('/mcp', (req, res) => serve(req, res, bearer(req)));
  app.all('/mcp/:key', (req, res) => serve(req, res, req.params.key));
}
