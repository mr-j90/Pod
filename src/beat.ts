export interface GithubIssue {
  sourceId: string;
  number: number;
  title: string;
  body?: string;
  labels?: string[];
  state: 'open' | 'closed';
  url: string;
  updatedAt: string;
}

export interface GithubPollOptions {
  owner: string;
  repo: string;
  token?: string;
  cursor?: string;
  fetch?: (input: URL, init: RequestInit) => Promise<Response>;
}

function labelNames(issue: GithubIssue) {
  return Array.isArray(issue.labels) ? issue.labels.filter(label => typeof label === "string").map(label => label.toLowerCase()).sort() : undefined;
}

export function sameIssueForTriage(before: GithubIssue, after: GithubIssue, compareBody = true) {
  return before.sourceId === after.sourceId && before.number === after.number && before.state === after.state &&
    before.title === after.title && (!compareBody || (before.body ?? "") === (after.body ?? "")) &&
    JSON.stringify(labelNames(before)) === JSON.stringify(labelNames(after));
}

function hasNextPage(header: string | null): boolean {
  if (header === null) return false;
  let next = false;
  for (const link of header.split(',')) {
    const match = /^\s*<[^>]+>\s*((?:;\s*[A-Za-z][A-Za-z0-9_-]*\s*=\s*(?:"[^"]*"|[^\s;,]+)\s*)+)$/u.exec(link);
    if (!match) throw new Error('Invalid GitHub pagination Link header');
    const relations = [...match[1].matchAll(/;\s*rel\s*=\s*(?:"([^"]*)"|([^\s;,]+))/giu)];
    if (relations.length !== 1) throw new Error('Invalid GitHub pagination Link relation');
    if ((relations[0][1] ?? relations[0][2]).split(/\s+/).includes('next')) next = true;
  }
  return next;
}

export function githubIssue(item: unknown): GithubIssue {
  if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid GitHub issue');
  const { id, number, title, body, labels, state, html_url, updated_at } = item as Record<string, unknown>;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || typeof number !== 'number' || !Number.isSafeInteger(number) ||
      typeof title !== 'string' || (state !== 'open' && state !== 'closed') || typeof html_url !== 'string' ||
      typeof updated_at !== 'string' || !Number.isFinite(Date.parse(updated_at))) throw new Error('Invalid GitHub issue fields');
  const names = Array.isArray(labels) ? labels.flatMap(label => {
    const name: unknown = typeof label === 'string' ? label : label?.name;
    return typeof name === 'string' ? [name] : [];
  }) : undefined;
  return { sourceId: String(id), number, title, ...(typeof body === 'string' ? { body } : {}),
    ...(names ? { labels: names } : {}), state, url: html_url, updatedAt: new Date(updated_at).toISOString() };
}

/** Poll one repository. Persist the returned cursor only after all issues have been ingested. */
export async function pollGithubIssues(options: GithubPollOptions): Promise<{ issues: GithubIssue[]; cursor?: string }> {
  const { owner, repo, token, cursor } = options;
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo) || repo === '.' || repo === '..') throw new Error('Invalid GitHub repository identity');
  if (cursor && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(cursor) || !Number.isFinite(Date.parse(cursor)))) throw new Error('Invalid GitHub issue cursor');
  const request = options.fetch ?? globalThis.fetch;
  const issues: GithubIssue[] = [];
  let latest = cursor ? Date.parse(cursor) : undefined;
  for (let page = 1; page <= 1000; page++) {
    const url = new URL(`https://api.github.com/repos/${encodeURIComponent(owner.toLowerCase())}/${encodeURIComponent(repo.toLowerCase())}/issues`);
    url.searchParams.set('state', 'all');
    url.searchParams.set('sort', 'updated');
    url.searchParams.set('direction', 'asc');
    url.searchParams.set('per_page', '100');
    url.searchParams.set('page', String(page));
    // GitHub's `since` is exclusive; overlap one second to retain equal timestamps.
    if (cursor) url.searchParams.set('since', new Date(Date.parse(cursor) - 1000).toISOString());
    const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await request(url, { headers, redirect: 'error', signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw new Error(`GitHub issue polling failed with HTTP ${response.status}`);
    const data: unknown = await response.json();
    if (!Array.isArray(data)) throw new Error('Invalid GitHub issues response');
    for (const item of data) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid GitHub issue');
      if ('pull_request' in item) continue;
      const issue = githubIssue(item);
      const updated = Date.parse(issue.updatedAt);
      latest = Math.max(latest ?? updated, updated);
      issues.push(issue);
    }
    const hasNext = hasNextPage(response.headers.get('link'));
    if (!hasNext) return { issues, cursor: latest === undefined ? undefined : new Date(latest).toISOString() };
  }
  throw new Error('GitHub issue polling exceeded 1000 pages; cursor not advanced');
}
