// A tiny in-memory imitation of the GitHub REST API, shaped like the
// official responses (https://docs.github.com/en/rest), for offline tests.

export interface FakeCommit {
  sha: string;
  message: string;
  date: string;
  author?: string;
  parents?: number;
  files?: { filename: string; patch?: string }[];
}

export interface FakeRepoState {
  repo: string;
  defaultBranch?: string;
  commits: FakeCommit[];
  files: Record<string, string>; // path -> text on default branch
}

export function fakeGithub(state: FakeRepoState) {
  const calls: { method: string; path: string; body?: any }[] = [];
  const branches: Record<string, Record<string, string>> = { [state.defaultBranch ?? 'main']: { ...state.files } };
  const pulls: any[] = [];
  const base = `/repos/${state.repo}`;
  const json = (status: number, data: unknown) =>
    new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  const sha = (s: string) => Buffer.from(s).toString('hex').slice(0, 40).padEnd(40, '0');

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const p = url.pathname;
    calls.push({ method, path: p + url.search, body });
    const auth = (init?.headers as Record<string, string>)?.Authorization;
    if (auth !== 'Bearer test-token') return json(401, { message: 'Bad credentials' });
    const branch = state.defaultBranch ?? 'main';

    if (method === 'GET' && p === base) return json(200, { full_name: state.repo, default_branch: branch });
    if (method === 'GET' && p === `${base}/commits`) {
      const since = url.searchParams.get('since');
      const page = Number(url.searchParams.get('page') ?? 1);
      const per = Number(url.searchParams.get('per_page') ?? 30);
      const list = state.commits
        .filter((c) => !since || c.date >= since)
        .slice((page - 1) * per, page * per)
        .map((c) => ({
          sha: c.sha,
          html_url: `https://github.com/${state.repo}/commit/${c.sha}`,
          parents: Array.from({ length: c.parents ?? 1 }, () => ({ sha: 'p' })),
          commit: { message: c.message, author: { name: c.author ?? 'Dev', email: 'dev@example.com', date: c.date } },
        }));
      return json(200, list);
    }
    const commitMatch = new RegExp(`^${base}/commits/(\\w+)$`).exec(p);
    if (method === 'GET' && commitMatch) {
      const c = state.commits.find((x) => x.sha === commitMatch[1]);
      return c ? json(200, { sha: c.sha, files: c.files ?? [] }) : json(404, { message: 'Not Found' });
    }
    const treeMatch = new RegExp(`^${base}/git/trees/(.+)$`).exec(p);
    if (method === 'GET' && treeMatch) {
      const files = branches[decodeURIComponent(treeMatch[1])] ?? {};
      return json(200, { tree: Object.keys(files).map((path) => ({ path, type: 'blob', sha: sha(files[path]) })) });
    }
    const contentMatch = new RegExp(`^${base}/contents/(.+)$`).exec(p);
    if (contentMatch) {
      const path = decodeURIComponent(contentMatch[1]);
      const ref = method === 'GET' ? url.searchParams.get('ref') ?? branch : body?.branch ?? branch;
      const files = branches[ref];
      if (!files) return json(404, { message: 'No commit found for the ref' });
      if (method === 'GET') {
        return path in files
          ? json(200, { type: 'file', path, sha: sha(files[path]), content: Buffer.from(files[path]).toString('base64') })
          : json(404, { message: 'Not Found' });
      }
      if (method === 'PUT') {
        if (path in files && body.sha !== sha(files[path])) return json(409, { message: 'sha mismatch' });
        if (!(path in files) && body.sha) return json(422, { message: 'sha given for new file' });
        files[path] = Buffer.from(body.content, 'base64').toString('utf8');
        return json(path in files ? 200 : 201, { content: { path, sha: sha(files[path]) } });
      }
    }
    const refMatch = new RegExp(`^${base}/git/ref/heads/(.+)$`).exec(p);
    if (method === 'GET' && refMatch) {
      const b = decodeURIComponent(refMatch[1]);
      return branches[b] ? json(200, { ref: `refs/heads/${b}`, object: { sha: sha(b) } }) : json(404, { message: 'Not Found' });
    }
    if (method === 'POST' && p === `${base}/git/refs`) {
      const name = String(body.ref).replace('refs/heads/', '');
      if (branches[name]) return json(422, { message: 'Reference already exists' });
      branches[name] = { ...branches[branch] };
      return json(201, { ref: body.ref });
    }
    if (method === 'POST' && p === `${base}/pulls`) {
      const pr = { number: pulls.length + 1, html_url: `https://github.com/${state.repo}/pull/${pulls.length + 1}`, ...body };
      pulls.push(pr);
      return json(201, pr);
    }
    return json(404, { message: `Fake GitHub has no route for ${method} ${p}` });
  }) as typeof fetch;

  return { fetchImpl, calls, branches, pulls };
}
