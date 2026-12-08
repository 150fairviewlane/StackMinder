// Shareable "Saves" card: a month of StackMinder in one picture, sized for
// X and LinkedIn (1200x675) or square for Reddit and Instagram (1080x1080),
// with the person's invite link printed on it.
//
// The public page /s/<code> shows a frozen snapshot: only the numbers and
// the first name the person chose to show. No project names, errors or
// fixes are ever on a card.

import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { Resvg } from '@resvg/resvg-js';
import type { Db, Tx } from '../db.js';

const require = createRequire(import.meta.url);
const FONT_FILES = ['400Regular/Inter_400Regular.ttf', '600SemiBold/Inter_600SemiBold.ttf', '700Bold/Inter_700Bold.ttf', '800ExtraBold/Inter_800ExtraBold.ttf'].map((f) =>
  require.resolve(`@expo-google-fonts/inter/${f}`),
);

/** Minutes a repeat bug costs to re-debug, used for "hours saved" (an estimate, labelled as such). */
export const MINUTES_PER_SAVE = Number(process.env.MINUTES_PER_SAVE) || 30;

export interface CardStats {
  month: string; // YYYY-MM
  stopped: number; // repeat bugs stopped (answered from memory + live errors matched)
  answered: number;
  live: number;
  rules_followed: number;
  lessons_saved: number;
  hours_saved: number;
}

export function monthRange(month: string): { start: string; end: string } {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error('Month must look like 2026-12.');
  const [y, m] = month.split('-').map(Number);
  return { start: new Date(Date.UTC(y, m - 1, 1)).toISOString(), end: new Date(Date.UTC(y, m, 1)).toISOString() };
}

export const currentMonth = (now = new Date()) => now.toISOString().slice(0, 7);

/** Numbers for one month, as the signed-in person (row-level security). */
export async function monthStats(tx: Tx, month: string): Promise<CardStats> {
  const { start, end } = monthRange(month);
  const s = (
    await tx.query(
      `select
        (select count(*) from check_events where mcp_tool = 'find_similar_error' and result_count > 0 and created_at >= $1 and created_at < $2)::int as answered,
        (select count(*) from alerts where kind = 'production_match' and lesson_id is not null and created_at >= $1 and created_at < $2)::int as live,
        (select count(*) from lessons where created_at >= $1 and created_at < $2 and source not in ('demo', 'sample'))::int as lessons_saved,
        (select count(*) from check_events where mcp_tool = 'report_playbook_use' and created_at >= $1 and created_at < $2)::int as rules_reports`,
      [start, end],
    )
  ).rows[0];
  const stopped = s.answered + s.live;
  return {
    month,
    stopped,
    answered: s.answered,
    live: s.live,
    rules_followed: s.rules_reports,
    lessons_saved: s.lessons_saved,
    hours_saved: Math.round(((stopped * MINUTES_PER_SAVE) / 60) * 10) / 10,
  };
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function monthLabel(month: string): string {
  const { start } = monthRange(month);
  return new Date(start).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

export type CardSize = 'wide' | 'square';
export const CARD_SIZES: Record<CardSize, { w: number; h: number }> = { wide: { w: 1200, h: 675 }, square: { w: 1080, h: 1080 } };

export function cardSvg(stats: CardStats, opts: { size: CardSize; name?: string | null; link: string }): string {
  const { w, h } = CARD_SIZES[opts.size];
  const sq = opts.size === 'square';
  const who = opts.name ? `${esc(opts.name.slice(0, 30))}'s` : 'My';
  const hours = stats.hours_saved >= 10 ? Math.round(stats.hours_saved) : stats.hours_saved;
  const big = stats.stopped;
  const pad = 72;
  const statY = sq ? 700 : 470;
  const tiles: [string, string][] = [
    [`~${hours} h`, 'debugging saved (est.)'],
    [String(stats.rules_followed), sq ? 'playbook uses' : 'times your playbook was used'],
    [String(stats.lessons_saved), sq ? 'fixes remembered' : 'new fixes remembered'],
  ];
  const tileW = (w - pad * 2 - 2 * 24) / 3;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#14112b"/><stop offset="1" stop-color="#2b1f6b"/></linearGradient>
    <linearGradient id="hl" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#a78bfa"/><stop offset="1" stop-color="#5eead4"/></linearGradient>
  </defs>
  <rect width="${w}" height="${h}" fill="url(#bg)"/>
  <circle cx="${w - 120}" cy="120" r="260" fill="#7c3aed" opacity="0.18"/>
  <g font-family="Inter" fill="#ffffff">
    <circle cx="${pad + 18}" cy="${pad + 6}" r="18" fill="none" stroke="#c4b5fd" stroke-width="4"/>
    <path d="M${pad + 18} ${pad - 4} v11 l8 5" stroke="#c4b5fd" stroke-width="4" fill="none" stroke-linecap="round"/>
    <text x="${pad + 48}" y="${pad + 16}" font-size="30" font-weight="700">StackMinder</text>
    <text x="${w - pad}" y="${pad + 16}" font-size="26" font-weight="600" fill="#c4b5fd" text-anchor="end">${esc(monthLabel(stats.month))}</text>
    <text x="${pad}" y="${sq ? 250 : 190}" font-size="${sq ? 40 : 36}" font-weight="600" fill="#ddd6fe">${who} AI coding agents didn't repeat</text>
    <text x="${pad}" y="${sq ? 440 : 345}" font-size="${sq ? 210 : 170}" font-weight="800" fill="url(#hl)">${big}</text>
    <text x="${pad}" y="${sq ? 520 : 410}" font-size="${sq ? 46 : 40}" font-weight="700">bug${big === 1 ? '' : 's'} they'd already fixed once</text>
    ${tiles
      .map(
        ([v, l], i) => `<g transform="translate(${pad + i * (tileW + 24)}, ${statY})">
      <rect width="${tileW}" height="${sq ? 150 : 110}" rx="18" fill="#ffffff" opacity="0.08"/>
      <text x="24" y="${sq ? 70 : 52}" font-size="${sq ? 48 : 40}" font-weight="800">${esc(v)}</text>
      <text x="24" y="${sq ? 112 : 88}" font-size="${sq ? 22 : 19}" font-weight="400" fill="#ddd6fe">${esc(l)}</text>
    </g>`,
      )
      .join('\n    ')}
    <text x="${pad}" y="${h - pad + 10}" font-size="${sq ? 26 : 22}" font-weight="600" fill="#5eead4">Memory for your AI coding agents · try it free: ${esc(opts.link.replace(/^https?:\/\//, ''))}</text>
  </g>
</svg>`;
}

export function cardPng(svg: string): Buffer {
  return new Resvg(svg, { font: { fontFiles: FONT_FILES, loadSystemFonts: false, defaultFontFamily: 'Inter' } }).render().asPng();
}

export async function createShareCard(db: Db, userId: string, stats: CardStats, displayName: string | null): Promise<string> {
  const code = crypto.randomBytes(9).toString('base64url');
  await db.query(`insert into share_cards (code, user_id, month, stats, display_name) values ($1, $2, $3, $4, $5)`, [
    code,
    userId,
    stats.month,
    JSON.stringify(stats),
    displayName,
  ]);
  return code;
}

export async function getShareCard(db: Db, code: string) {
  if (!/^[A-Za-z0-9_-]{8,20}$/.test(code)) return null;
  const r = await db.query(
    `select c.code, c.month, c.stats, c.display_name, p.referral_code from share_cards c join profiles p on p.id = c.user_id where c.code = $1`,
    [code],
  );
  return r.rows[0] ?? null;
}
