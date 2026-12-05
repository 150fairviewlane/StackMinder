// A tiny stand-in for a real embedding model: words with the same meaning
// (from a small synonym list) land on the same dimension, so "white page
// after publishing" and "blank screen after deploy" come out similar.
import { EMBEDDING_DIMENSIONS, type Embedder } from '../../src/search/semantic.js';

const SYN: Record<string, string> = {
  white: 'blank', empty: 'blank', blank: 'blank',
  page: 'screen', screen: 'screen', display: 'screen',
  publishing: 'deploy', published: 'deploy', publish: 'deploy', deploy: 'deploy', deployed: 'deploy', live: 'deploy',
  login: 'signin', signin: 'signin', sign: 'signin', auth: 'signin',
  broken: 'fail', fails: 'fail', failing: 'fail', failed: 'fail', crash: 'fail',
};
const STOP = new Set(['the', 'a', 'an', 'after', 'on', 'in', 'my', 'is', 'to', 'of', 'fix', 'and', 'it', 'with', 'tags']);

function vec(text: string): number[] {
  const v = new Array(EMBEDDING_DIMENSIONS).fill(0);
  for (const raw of text.toLowerCase().match(/[a-z]+/g) ?? []) {
    if (STOP.has(raw)) continue;
    const w = SYN[raw] ?? raw;
    let h = 0;
    for (const ch of w) h = (h * 31 + ch.charCodeAt(0)) % EMBEDDING_DIMENSIONS;
    v[h] += 1;
  }
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
}

export function fakeEmbedder(opts: { fail?: boolean } = {}): Embedder & { calls: number; texts: number } {
  const e = {
    model: 'fake-embed-1',
    calls: 0,
    texts: 0,
    async embed(texts: string[]) {
      e.calls++;
      e.texts += texts.length;
      if (opts.fail) throw new Error('embedding service down');
      return texts.map(vec);
    },
  };
  return e;
}
