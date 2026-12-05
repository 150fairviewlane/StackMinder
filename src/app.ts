import express, { type Express } from 'express';
import type { Db } from './db.js';
import { mountMcp } from './mcp/http.js';

export interface AppDeps {
  db: Db;
}

export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'dejafixed' });
  });

  app.use('/mcp', express.json({ limit: '1mb' }));
  mountMcp(app, deps.db);

  return app;
}
