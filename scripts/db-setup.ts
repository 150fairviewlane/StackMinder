// Creates or updates the DejaFixed tables in your Supabase database.
// Usage (Replit Shell): npm run db:setup
import { applySchema, createPool } from '../src/db.js';

const db = createPool();
try {
  await applySchema(db);
  console.log('DejaFixed database is ready.');
} catch (err) {
  console.error('Database setup failed:', (err as Error).message);
  process.exitCode = 1;
} finally {
  await db.end();
}
