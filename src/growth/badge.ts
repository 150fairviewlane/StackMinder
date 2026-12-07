// "Fixed by StackMinder" badge for app footers and READMEs.
//
// /badge/<invite code>.svg draws a small two-part badge, like the ones on
// GitHub READMEs: "Fixed by StackMinder | 23 repeat bugs stopped". It links
// (in the snippet the person copies) to their invite link, so every badge is
// also a referral. The count is all-time repeat bugs stopped (memory answers
// plus live errors matched to a known fix).
//
// The badge is off until the person turns it on (Account page), because it
// shows a number publicly. Off, or an unknown code: a plain badge with no
// number, so a badge already pasted somewhere never breaks.

import type { Db } from '../db.js';
import { config } from '../config.js';
import { esc } from './publicPlaybooks.js';

export async function badgeCount(db: Db, code: string): Promise<number | null> {
  const p = (await db.query(`select id, badge_enabled from profiles where referral_code = $1`, [code])).rows[0];
  if (!p?.badge_enabled) return null;
  const r = await db.query(
    `select
       (select count(*) from check_events where user_id = $1 and mcp_tool = 'find_similar_error' and result_count > 0)::int
     + (select count(*) from alerts where user_id = $1 and kind = 'production_match' and lesson_id is not null)::int as n`,
    [p.id],
  );
  return r.rows[0].n;
}

// Rough text width for Verdana-ish 11px (what badges usually use).
function textWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += /[ilj.,:;|!' ]/.test(ch) ? 3.6 : /[mwMW]/.test(ch) ? 10 : /[A-Z0-9]/.test(ch) ? 7.6 : 6.6;
  return Math.ceil(w);
}

export function badgeSvg(count: number | null, style: 'light' | 'dark' = 'light'): string {
  const left = 'Fixed by StackMinder';
  const right = count == null ? 'never twice' : `${count.toLocaleString('en-US')} repeat bug${count === 1 ? '' : 's'} stopped`;
  const lw = textWidth(left) + 30; // room for the clock mark
  const rw = textWidth(right) + 16;
  const w = lw + rw;
  const leftBg = style === 'dark' ? '#0F172A' : '#1E1B4B';
  const rightBg = '#4338CA';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="20" role="img" aria-label="${esc(left)}: ${esc(right)}">
<title>${esc(left)}: ${esc(right)}</title>
<clipPath id="r"><rect width="${w}" height="20" rx="4"/></clipPath>
<g clip-path="url(#r)"><rect width="${lw}" height="20" fill="${leftBg}"/><rect x="${lw}" width="${rw}" height="20" fill="${rightBg}"/></g>
<g fill="none" stroke="#A5B4FC" stroke-width="1.5" stroke-linecap="round"><circle cx="11" cy="10" r="5.5"/><path d="M11 7v3l2 1.4"/></g>
<g fill="#fff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11"><text x="21" y="14">${esc(left)}</text><text x="${lw + 8}" y="14">${esc(right)}</text></g>
</svg>`;
}

export function badgeSnippets(code: string): { markdown: string; html: string; image: string; link: string } {
  const image = `${config.appUrl}/badge/${code}.svg`;
  const link = `${config.appUrl}/?ref=${code}`;
  return {
    image,
    link,
    markdown: `[![Fixed by StackMinder](${image})](${link})`,
    html: `<a href="${link}"><img src="${image}" alt="Fixed by StackMinder" height="20"></a>`,
  };
}
