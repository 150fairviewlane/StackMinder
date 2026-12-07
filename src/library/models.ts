// AI model retirement dates, from the providers' own deprecation pages
// (checked Dec 6, 2026):
//   https://developers.openai.com/api/docs/deprecations
//   https://platform.claude.com/docs/en/about-claude/model-deprecations
// After the date, requests that name the model fail (Anthropic: 404
// not_found_error; OpenAI: model_not_found). Update this list when the
// providers announce new retirements.

export interface ModelRetirement {
  provider: 'openai' | 'anthropic';
  /** Exact API model ids, including undated aliases. */
  ids: string[];
  /** Shutdown date, YYYY-MM-DD. */
  date: string;
  replacement: string;
}

const o = (ids: string, date: string, replacement: string): ModelRetirement => ({ provider: 'openai', ids: ids.split(/\s+/), date, replacement });
const a = (ids: string, date: string, replacement: string): ModelRetirement => ({ provider: 'anthropic', ids: ids.split(/\s+/), date, replacement });

export const MODEL_RETIREMENTS: ModelRetirement[] = [
  // OpenAI
  o('text-davinci-003 text-davinci-002 text-davinci-001 code-davinci-002 text-ada-001 text-babbage-001 text-curie-001', '2024-01-04', 'gpt-5.6-terra'),
  o('gpt-3.5-turbo-0613 gpt-3.5-turbo-16k-0613 gpt-3.5-turbo-0301', '2024-09-13', 'gpt-5.6-terra'),
  o('gpt-4-vision-preview gpt-4-1106-vision-preview', '2024-12-06', 'gpt-5.6-sol'),
  o('gpt-4-32k gpt-4-32k-0613 gpt-4-32k-0314', '2025-06-06', 'gpt-5.6-sol'),
  o('gpt-4.5-preview', '2025-07-14', 'gpt-5.6-sol'),
  o('o1-preview', '2025-07-28', 'gpt-5.6-sol'),
  o('o1-mini', '2025-10-27', 'gpt-5.6-terra'),
  o('codex-mini-latest', '2026-02-12', 'gpt-5-codex-mini'),
  o('chatgpt-4o-latest', '2026-02-17', 'gpt-5.6-sol'),
  o('gpt-4-0314 gpt-4-0125-preview gpt-4-turbo-preview', '2026-03-26', 'gpt-5.6-sol'),
  o('gpt-4o-realtime-preview gpt-4o-mini-realtime-preview gpt-4o-audio-preview gpt-4o-mini-audio-preview', '2026-05-07', 'gpt-realtime-1.5'),
  o('dall-e-2 dall-e-3', '2026-05-12', 'gpt-image-2.6-flare'),
  o('computer-use-preview gpt-4o-search-preview gpt-4o-mini-search-preview', '2026-07-23', 'gpt-5.6-terra'),
  o('gpt-5-chat-latest gpt-5-codex gpt-5.1-chat-latest gpt-5.1-codex gpt-5.1-codex-max gpt-5.2-codex o3-deep-research o4-mini-deep-research', '2026-07-23', 'gpt-5.6-sol'),
  o('gpt-5.1-codex-mini', '2026-07-23', 'gpt-5.6-terra'),
  o('gpt-5.2-chat-latest gpt-5.3-chat-latest', '2026-08-10', 'gpt-5.6-sol'),
  o('sora-2 sora-2-pro', '2026-09-24', 'no direct replacement'),
  o('gpt-3.5-turbo-instruct babbage-002 davinci-002 gpt-3.5-turbo-1106', '2026-09-28', 'gpt-5.6-terra'),
  o('gpt-3.5-turbo gpt-3.5-turbo-0125 o4-mini o4-mini-2025-04-16', '2026-10-23', 'gpt-5.6-terra'),
  o('gpt-4 gpt-4-0613 gpt-4-1106-preview gpt-4-turbo gpt-4-turbo-2024-04-09 gpt-4o-2024-05-13 o1 o1-2024-12-17 o3-mini o3-mini-2025-01-31 o1-pro', '2026-10-23', 'gpt-5.6-sol'),
  o('gpt-4.1-nano gpt-4.1-nano-2025-04-14', '2026-10-23', 'gpt-5.6-luna'),
  o('gpt-image-1', '2026-10-23', 'gpt-image-2.5-flare'),
  o('gpt-image-1-mini gpt-image-1.5 chatgpt-image-latest', '2026-12-01', 'gpt-image-2.6-flare'),
  o('gpt-5 gpt-5-2025-08-07 o3 o3-2025-04-16 gpt-5-pro o3-pro', '2026-12-11', 'gpt-6.2-sol'),
  o('gpt-5-mini gpt-5-mini-2025-08-07', '2026-12-11', 'gpt-6.1-terra'),
  o('gpt-5-nano gpt-5-nano-2025-08-07', '2026-12-11', 'gpt-6-luna'),
  o('tts-1 tts-1-hd gpt-4o-mini-tts', '2027-01-06', 'gpt-realtime-2.1-mini'),
  o('gpt-4o-2024-08-06 gpt-4o-2024-11-20 gpt-4o-mini-2024-07-18 gpt-4.1-2025-04-14 gpt-4.1-mini-2025-04-14', '2027-01-14', 'gpt-6-luna'),
  o('gpt-realtime gpt-realtime-mini gpt-audio gpt-audio-mini', '2027-01-20', 'gpt-realtime-2.1'),
  o('whisper-1 gpt-4o-transcribe gpt-4o-mini-transcribe', '2027-02-26', 'gpt-transcribe'),
  o('gpt-image-2', '2027-02-10', 'gpt-image-2.6-flare'),
  o('gpt-5.3-codex gpt-5.1 gpt-5.1-2025-11-13', '2027-04-01', 'gpt-6.2-sol'),
  o('gpt-5.4-nano', '2027-04-01', 'gpt-6-luna'),
  // Anthropic
  a('claude-instant-1.2 claude-1.3 claude-2.0 claude-2.1', '2025-07-21', 'claude-sonnet-5-5'),
  a('claude-3-sonnet-20240229', '2025-07-21', 'claude-sonnet-5-5'),
  a('claude-3-5-sonnet-20240620 claude-3-5-sonnet-20241022 claude-3-5-sonnet-latest', '2025-10-28', 'claude-sonnet-5-5'),
  a('claude-3-opus-20240229 claude-3-opus-latest', '2026-01-05', 'claude-opus-5-5'),
  a('claude-3-7-sonnet-20250219 claude-3-7-sonnet-latest', '2026-02-19', 'claude-sonnet-5-5'),
  a('claude-3-5-haiku-20241022 claude-3-5-haiku-latest', '2026-02-19', 'claude-haiku-5-5'),
  a('claude-3-haiku-20240307', '2026-04-20', 'claude-haiku-5-5'),
  a('claude-sonnet-4-20250514 claude-sonnet-4-0', '2026-06-15', 'claude-sonnet-5-5'),
  a('claude-opus-4-20250514 claude-opus-4-0', '2026-06-15', 'claude-opus-5-5'),
  a('claude-opus-4-1-20250805 claude-opus-4-1', '2026-08-05', 'claude-opus-5-5'),
  a('claude-sonnet-4-5-20250929 claude-sonnet-4-5', '2026-11-30', 'claude-sonnet-5-5'),
  a('claude-opus-4-5-20251101 claude-opus-4-5', '2027-01-22', 'claude-opus-5-5'),
];

const BY_ID = new Map<string, ModelRetirement>();
for (const r of MODEL_RETIREMENTS) for (const id of r.ids) BY_ID.set(id, r);

export function retirementFor(id: string): ModelRetirement | null {
  return BY_ID.get(id) ?? null;
}

/**
 * Model names written in code as a string ("gpt-5-mini", 'claude-...').
 * Only quoted names count, so words in comments or prose don't.
 */
const MODEL_RE = /["'`]((?:gpt-[0-9][0-9a-z.\-]*|chatgpt-[0-9a-z.\-]+|o[1-4](?:-(?:mini|pro|preview|deep-research))*(?:-\d{4}-\d{2}-\d{2})?|text-(?:davinci|ada|babbage|curie)-\d{3}|code-davinci-\d{3}|(?:babbage|davinci)-002|dall-e-[23]|tts-1(?:-hd)?|whisper-1|sora-2[0-9a-z\-]*|codex-mini-latest|computer-use-preview[0-9\-]*|claude-[0-9a-z.\-]+))["'`]/g;

export function findModelIds(code: string): string[] {
  const out = new Set<string>();
  for (const m of code.matchAll(MODEL_RE)) out.add(m[1]);
  return [...out];
}

export function providerOf(id: string): 'openai' | 'anthropic' {
  return id.startsWith('claude-') ? 'anthropic' : 'openai';
}
