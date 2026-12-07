// The public page behind a shared Saves card: big image, one line, and a
// "try it free" button carrying the sharer's invite code.

import { MINUTES_PER_SAVE, monthLabel, type CardStats } from './savesCard.js';

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function shareCardPage(card: { code: string; stats: CardStats; display_name: string | null; referral_code: string | null }, appUrl: string): string {
  const s = card.stats;
  const who = card.display_name ? `${card.display_name}'s` : 'My';
  const title = `${who} AI coding agents didn't repeat ${s.stopped} bug${s.stopped === 1 ? '' : 's'} in ${monthLabel(s.month)}`;
  const desc = `StackMinder remembers how every bug was fixed, so AI coding agents (Replit, Lovable, Claude, Cursor...) never fix the same thing twice. ~${s.hours_saved} hours of debugging saved.`;
  const img = `${appUrl}/s/${card.code}.png`;
  const join = `${appUrl}/${card.referral_code ? `?ref=${encodeURIComponent(card.referral_code)}` : ''}`;
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<meta property="og:type" content="website">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${esc(img)}">
<meta property="og:image:width" content="1200"><meta property="og:image:height" content="675">
<meta property="og:url" content="${esc(`${appUrl}/s/${card.code}`)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(desc)}">
<meta name="twitter:image" content="${esc(img)}">
<link rel="stylesheet" href="/app.css">
</head><body>
<main class="share-page">
  <img src="/s/${esc(card.code)}.png" alt="${esc(title)}" width="1200" height="675">
  <h1>${esc(title)}</h1>
  <p class="lead">${esc(desc)}</p>
  <p><a class="btn primary" href="${esc(join)}">Try StackMinder free</a> <a class="btn" href="/check">Free stack health check</a></p>
  <p class="tiny muted">Hours saved is an estimate (${MINUTES_PER_SAVE} minutes per repeat bug). This card shows only totals: no code, errors or projects.</p>
</main>
</body></html>`;
}
