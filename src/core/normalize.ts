// Turns a raw error message into a stable "signature" so the same kind of
// error matches across projects, machines and runs. Paths, line numbers,
// ids, ports and quoted names change every time; the shape of the error
// does not.

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

export function normalizeError(raw: string | null | undefined): string {
  if (!raw) return '';
  let s = raw.replace(ANSI, '');
  // Keep the most informative part: the first few non-stack lines.
  const lines = s
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^at\s/.test(l) && !/^\^+$/.test(l) && !/^-+$/.test(l));
  s = lines.slice(0, 3).join(' ');
  s = s
    .replace(/https?:\/\/\S+/g, '<url>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
    .replace(/(?:[A-Za-z]:)?(?:[.~]?[\\/][\w@.\-]+)+(?:\.\w+)?(?::\d+)*(?::\d+)?/g, '<path>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
    .replace(/\b[0-9a-f]{12,}\b/gi, '<hash>')
    .replace(/(["'`])(?:(?!\1).){1,80}\1/g, '<name>')
    .replace(/:\d{2,5}\b/g, ' <port>')
    .replace(/\b\d+(\.\d+)*\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return s.slice(0, 400);
}

/** A short one-line title for an error, used when the agent gives none. */
export function errorTitle(raw: string): string {
  const first = (raw.replace(ANSI, '').split(/\r?\n/).find((l) => l.trim()) ?? raw).trim();
  return first.length > 120 ? first.slice(0, 117) + '...' : first;
}
