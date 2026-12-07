// Spot "it's fixed" messages in chat and turn the conversation into a
// lesson: the error from earlier in the thread, the fix from what people
// said they did.

import { errorLines } from '../importers/production.js';

/** "fixed it", "that worked", "solved", "works now", ✅ ... */
const FIXED_RE =
  /(^|\b)(fixed( it| now)?|that (fixed|did) it|(it|that|this) work(s|ed)( now)?|works now|working now|solved|resolved|sorted( it)?|all good now|problem gone)\b|✅|:white_check_mark:|:heavy_check_mark:/i;
const NOT_FIXED_RE = /\b(not|isn'?t|wasn'?t|still( not)?|never|didn'?t|doesn'?t|no longer|un)\s*(fixed|work|solved|resolved)|\?\s*$/i;

export function isFixedMessage(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 2000) return false;
  return FIXED_RE.test(t) && !NOT_FIXED_RE.test(t);
}

/** Does this text contain something that looks like an error? */
export function looksLikeError(text: string): boolean {
  return errorLines(text, 1).length > 0 || /\b[45]\d\d\b.*\b(error|forbidden|unauthori[sz]ed|not found)\b/i.test(text);
}

export interface ChatMessage {
  text: string;
  author?: string;
  isBot?: boolean;
}

export interface ThreadLesson {
  title: string;
  errorMessage: string;
  fix: string;
}

function clean(text: string): string {
  return text
    .replace(/<@[A-Z0-9]+>|<@!?\d+>/g, '') // mentions
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2 ($1)') // Slack links
    .replace(/```/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .trim();
}

/**
 * Build a lesson from a thread that ends (or contains) a "fixed" message.
 * messages: oldest first; the last one is the "fixed" message.
 * Returns null when no error can be found in the thread.
 */
export function lessonFromThread(messages: ChatMessage[]): ThreadLesson | null {
  const msgs = messages.filter((m) => !m.isBot && m.text?.trim()).map((m) => ({ ...m, text: clean(m.text) }));
  if (!msgs.length) return null;
  const fixedIdx = msgs.length - 1;
  const errIdx = msgs.findIndex((m, i) => i < fixedIdx && looksLikeError(m.text));
  const errorMsg = errIdx >= 0 ? msgs[errIdx] : looksLikeError(msgs[fixedIdx].text) ? msgs[fixedIdx] : null;
  if (!errorMsg) return null;
  const lines = errorLines(errorMsg.text, 6);
  const errorMessage = (lines.length ? lines.join('\n') : errorMsg.text).slice(0, 1500);

  // The fix: what was said between the error and "fixed", plus the fixed
  // message itself when it explains something ("fixed it by ...").
  const between = msgs.slice(errIdx + 1, fixedIdx).map((m) => m.text);
  const last = msgs[fixedIdx].text;
  const lastExplains = last.replace(FIXED_RE, '').replace(/[\s!.,]+/g, ' ').trim().split(' ').length >= 4;
  const parts = [...between.slice(-3), ...(lastExplains || !between.length ? [last] : [])];
  const fix = parts.join('\n').slice(0, 2000).trim();
  if (!fix) return null;
  const first = (lines[0] ?? errorMsg.text.split('\n')[0]).slice(0, 140);
  return { title: first, errorMessage, fix };
}
