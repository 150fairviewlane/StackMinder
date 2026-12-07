// StackMinder entry point. Replit runs this with `npm start`.
import { createApp } from './app.js';
import { config } from './config.js';
import { applySchema, createPool, schemaInstalled } from './db.js';
import { startBackgroundJobs } from './jobs.js';
import { ensureDemoAccount } from './demo/seed.js';
import { demoModeFromEnv } from './api/demoGuard.js';
import { initSemantic } from './search/semantic.js';

const db = createPool();

// Create or update the tables on every start (safe to repeat), so new
// versions of StackMinder bring their database changes with them.
console.log((await schemaInstalled(db)) ? 'Checking database tables...' : 'First start: creating StackMinder tables...');
await applySchema(db);

const demoMode = demoModeFromEnv(process.env.DEMO_MODE);
if (demoMode === 'editable') console.warn('DEMO_MODE=true: anyone can open AND CHANGE the demo account. For the live site use DEMO_MODE=public (look-only).');
if (demoMode === 'public') console.log('Public demo is on (look-only, reset nightly): /demo');
if (demoMode) {
  if (await ensureDemoAccount(db)) console.log('Created the demo account.');
}

if (await initSemantic(db)) console.log('Semantic search is on (Voyage embeddings + pgvector).');

const app = createApp({ db, demoMode: demoMode || false });
if (config.runBackgroundJobs) startBackgroundJobs(db, { resetDemo: demoMode === 'public' });
app.listen(config.port, '0.0.0.0', () => {
  console.log(`StackMinder is running on port ${config.port}. Dashboard: ${config.appUrl}  MCP: ${config.appUrl}/mcp`);
});
