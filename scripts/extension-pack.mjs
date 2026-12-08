// Builds the Chrome extension's icons and a zip ready for the Chrome Web
// Store: npm run extension:pack -> dist/stackminder-extension.zip
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Resvg } from '@resvg/resvg-js';

const dir = path.resolve('extension');
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
<rect width="128" height="128" rx="28" fill="#4338CA"/>
<path d="M38 84c6 8 16 12 27 12 15 0 25-7 25-19 0-11-8-16-24-20-11-3-14-5-14-9 0-4 4-7 11-7 8 0 13 3 16 8l12-8c-5-8-15-13-28-13-15 0-25 8-25 20 0 11 8 16 23 20 11 3 15 5 15 9 0 5-5 7-12 7-9 0-15-3-19-9z" fill="#fff"/>
<circle cx="98" cy="30" r="10" fill="#A5B4FC"/>
</svg>`;
fs.mkdirSync(path.join(dir, 'icons'), { recursive: true });
for (const size of [16, 32, 48, 128]) {
  const png = new Resvg(svg, { fitTo: { mode: 'width', value: size } }).render().asPng();
  fs.writeFileSync(path.join(dir, 'icons', `icon-${size}.png`), png);
}
fs.mkdirSync('dist', { recursive: true });
const out = path.resolve('dist/stackminder-extension.zip');
fs.rmSync(out, { force: true });
execFileSync('zip', ['-r', '-q', out, '.', '-x', 'README.md', '-x', '*.DS_Store'], { cwd: dir });
console.log(`Icons written. Extension zip: ${out}`);
