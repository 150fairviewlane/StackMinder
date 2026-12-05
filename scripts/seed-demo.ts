// Creates (or resets) the demo account with sample projects, lessons, rules,
// check activity and alerts. Only touches the demo user.
// Usage (Replit Shell): npm run db:seed-demo
import { createPool } from '../src/db.js';
import { seedDemo } from '../src/demo/seed.js';

const db = createPool();
try {
  const s = await seedDemo(db);
  console.log(
    `Demo account ready: ${s.projects} projects, ${s.lessons} lessons, ${s.rules} rules, ${s.checkEvents} check events, ${s.alerts} alerts.`,
  );
  console.log('Set DEMO_MODE=true to let visitors open it from the sign-in page.');
} catch (err) {
  console.error('Demo seed failed:', (err as Error).message);
  process.exitCode = 1;
} finally {
  await db.end();
}
