// DejaFixed entry point. Replit runs this with `npm start`.
import { createApp } from './app.js';
import { config } from './config.js';
import { applySchema, createPool, schemaInstalled } from './db.js';

const db = createPool();

if (!(await schemaInstalled(db))) {
  console.log('First start: creating DejaFixed tables...');
  await applySchema(db);
}

const app = createApp({ db });
app.listen(config.port, '0.0.0.0', () => {
  console.log(`DejaFixed is running on port ${config.port}. MCP endpoint: ${config.appUrl}/mcp`);
});
