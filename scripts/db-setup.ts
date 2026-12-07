// Creates or updates the StackMinder tables in your Supabase database.
// Usage (Replit Shell): npm run db:setup
import { applySchema, createPool } from '../src/db.js';

const db = createPool();
try {
  await applySchema(db);
  console.log('StackMinder database is ready.');
} catch (err) {
  console.error('Database setup failed:', (err as Error).message);
  process.exitCode = 1;
} finally {
  await db.end();
}
