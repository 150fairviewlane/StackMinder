// npm run live:check -- [--only app|service|svc-stripe,...] [--out live-check-report.md]
//
// Runs the launch checks against the deployed app (APP_URL) and, for every
// service whose LIVE_* keys are set, against the real service. Prints a table,
// writes a Markdown report, and exits with 1 if anything failed.
// See docs/DEPLOY.md for the list of variables.

import fs from 'node:fs';
import { CHECKS, reportMarkdown, runChecks } from '../src/launch/liveCheck.js';

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
if (args.includes('--list')) {
  for (const c of CHECKS) console.log(`${c.id.padEnd(22)} ${c.kind.padEnd(8)} ${c.name}${c.needs ? `  [${c.needs.join(', ')}]` : ''}`);
  process.exit(0);
}
const appUrl = (opt('url') ?? process.env.LIVE_APP_URL ?? process.env.APP_URL ?? '').trim();
if (!/^https?:\/\//.test(appUrl)) {
  console.error('Set APP_URL (or LIVE_APP_URL, or --url) to the deployed address, e.g. https://stackminder.app');
  process.exit(2);
}
const only = opt('only')?.split(',').map((s) => s.trim()).filter(Boolean);
const results = await runChecks({ appUrl, only });
for (const { check, outcome } of results) {
  if (!outcome) continue;
  console.log(`${outcome.status.toUpperCase().padEnd(5)} ${check.name}: ${outcome.detail}`);
}
const out = opt('out') ?? 'live-check-report.md';
fs.writeFileSync(out, reportMarkdown(appUrl, results));
const failed = results.filter((r) => r.outcome?.status === 'fail').length;
const manual = results.filter((r) => !r.outcome).length;
console.log(`\nReport written to ${out}${manual ? ` (with ${manual} checks to do by hand)` : ''}.`);
process.exit(failed ? 1 : 0);
