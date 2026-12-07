// Minimal GitHub REST client (no extra dependency). Docs:
// https://docs.github.com/en/rest

export type FetchLike = typeof fetch;

export class GitHubError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = 'GitHubError';
  }
}

export class GitHub {
  constructor(
    private token: string,
    private fetchImpl: FetchLike = fetch,
    private base = 'https://api.github.com',
  ) {}

  async request<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(`${this.base}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'StackMinder',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    const data = text ? JSON.parse(text) : undefined;
    if (!res.ok) {
      const msg = data?.message ?? res.statusText;
      throw new GitHubError(res.status, `GitHub ${method} ${path} failed (${res.status}): ${msg}`);
    }
    return data as T;
  }

  get<T = any>(path: string) {
    return this.request<T>('GET', path);
  }

  /** Read a text file. Returns null if it does not exist. */
  async readFile(repo: string, path: string, ref?: string): Promise<{ text: string; sha: string } | null> {
    try {
      const q = ref ? `?ref=${encodeURIComponent(ref)}` : '';
      const f = await this.get(`/repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}${q}`);
      if (Array.isArray(f) || f.type !== 'file') return null;
      return { text: Buffer.from(f.content ?? '', 'base64').toString('utf8'), sha: f.sha };
    } catch (err) {
      if (err instanceof GitHubError && err.status === 404) return null;
      throw err;
    }
  }
}

/** Accepts "owner/name", "https://github.com/owner/name(.git)" and similar. */
export function parseRepo(input: string): string | null {
  const m = /(?:github\.com[/:])?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(input.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}
