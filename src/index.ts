// DejaFixed entry point. Replit runs this with `npm start`.
import { createApp } from './app.js';
import { config } from './config.js';
import { applySchema, createPool, schemaInstalled } from './db.js';
import { startBackgroundJobs } from './jobs.js';

const db = createPool();

if (!(await schemaInstalled(db))) {
  console.log('First start: creating DejaFixed tables...');
  await applySchema(db);
}

const demoMode = process.env.DEMO_MODE === 'true';
if (demoMode) console.warn('DEMO_MODE is on: anyone can open the dashboard as the demo user. Turn it off before real use.');

const app = createApp({ db, demoMode });
if (config.runBackgroundJobs) startBackgroundJobs(db);
app.listen(config.port, '0.0.0.0', () => {
  console.log(`DejaFixed is running on port ${config.port}. Dashboard: ${config.appUrl}  MCP: ${config.appUrl}/mcp`);
});
