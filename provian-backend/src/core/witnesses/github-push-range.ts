/**
 * The rest of a GitHub push whose delivery hit GitHub's 2048-commit list limit:
 * read from GitHub's own compare of the push (`before...after`; a new branch,
 * against the repository's default branch), page by page.
 *
 * The relay holds the Git Witness GitHub App's private key (the PR gate signs
 * with it), so it mints a short-lived installation token for exactly the one
 * repository, with `contents: read` only, and asks with it; a public repository
 * is also readable without one. When neither works the range stays held (never
 * minted, never dropped) and is asked again later.
 */
import crypto from 'crypto';
import { githubPrRequest, objectOf } from './github-pr-api';

/** The one call shape this module makes (injected in tests). */
export type GitHubRequestFn = (method: string, path: string, token: string, body?: unknown) => Promise<unknown>;

const defaultRequest: GitHubRequestFn = (method, path, token, body) => githubPrRequest(method, path, token, body);

const FULL_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REPO_NAME_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,255}$/;

/** How many pages (100 commits each) a push's compare may take: a larger push is not read. */
export const COMPARE_MAX_PAGES = 30;

/** How many other branch and tag heads a distinctness check asks about, and how many calls it may make. */
export const DISTINCT_MAX_REFS = 50;
export const DISTINCT_MAX_CALLS = 120;

function appJwt(env: NodeJS.ProcessEnv): string | null {
  const pem = env.GITHUB_APP_PRIVATE_KEY;
  const appId = env.GITHUB_APP_ID ?? '4570525';
  if (!pem || !/^[0-9]+$/.test(appId)) return null;
  const now = Math.floor(Date.now() / 1000);
  const data = [Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url'),
    Buffer.from(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId })).toString('base64url')].join('.');
  return `${data}.${crypto.sign('RSA-SHA256', Buffer.from(data), pem).toString('base64url')}`;
}

/**
 * A read-only installation token for one repository of one installation, or null
 * (the App key is not configured, or GitHub refused).
 */
export async function mintGitHubRepoReadToken(
  installationId: string,
  repositoryId: number | null,
  options: { readonly env?: NodeJS.ProcessEnv; readonly request?: GitHubRequestFn } = {},
): Promise<string | null> {
  if (!/^[0-9]{1,20}$/.test(installationId) || repositoryId === null || !Number.isSafeInteger(repositoryId)) return null;
  const jwt = appJwt(options.env ?? process.env);
  if (jwt === null) return null;
  try {
    const result = objectOf(await (options.request ?? defaultRequest)('POST', `/app/installations/${installationId}/access_tokens`, jwt, {
      repository_ids: [repositoryId], permissions: { contents: 'read', metadata: 'read' },
    }));
    return typeof result.token === 'string' && result.token.length > 0 ? result.token : null;
  } catch {
    return null;
  }
}

/** One commit GitHub's compare lists, shaped as a push delivery lists a commit. */
export interface GitHubCompareCommit {
  readonly id: string;
  readonly author: { readonly email: string | null; readonly username: string | null };
}

export type GitHubCompareAnswer =
  | { readonly status: 'listed'; readonly commits: readonly GitHubCompareCommit[]; readonly complete: boolean; readonly nextPage: number | null }
  | { readonly status: 'unavailable'; readonly reason: string };

/** GitHub's compare of `base...head` (oldest first), from `startPage` on. */
export async function fetchGitHubCompareCommits(
  params: {
    readonly fullName: string;
    readonly base: string;
    readonly head: string;
    readonly token: string | null;
    readonly startPage?: number;
    readonly maxPages?: number;
  },
  request: GitHubRequestFn = defaultRequest,
): Promise<GitHubCompareAnswer> {
  const head = params.head.toLowerCase();
  if (!REPO_NAME_RE.test(params.fullName) || !FULL_SHA_RE.test(head)
    || !(FULL_SHA_RE.test(params.base.toLowerCase()) || BRANCH_RE.test(params.base))) {
    return { status: 'unavailable', reason: 'compare_reference_invalid' };
  }
  const commits: GitHubCompareCommit[] = [];
  let page = params.startPage ?? 1;
  const maxPages = params.maxPages ?? COMPARE_MAX_PAGES;
  try {
    for (let read = 0; read < maxPages; read += 1, page += 1) {
      const body = objectOf(await request('GET',
        `/repos/${params.fullName}/compare/${encodeURIComponent(params.base)}...${head}?per_page=100&page=${page}`,
        params.token ?? ''));
      const list = Array.isArray(body.commits) ? body.commits : null;
      if (list === null) return { status: 'unavailable', reason: 'compare_unreadable' };
      for (const raw of list) {
        const entry = objectOf(raw);
        const sha = typeof entry.sha === 'string' ? entry.sha.toLowerCase() : null;
        if (sha === null || !FULL_SHA_RE.test(sha) || commits.some((c) => c.id === sha)) continue;
        const gitAuthor = objectOf(objectOf(entry.commit).author);
        const account = objectOf(entry.author);
        commits.push({
          id: sha,
          author: {
            email: typeof gitAuthor.email === 'string' ? gitAuthor.email : null,
            username: typeof account.login === 'string' ? account.login : null,
          },
        });
      }
      if (list.length < 100) return { status: 'listed', commits, complete: true, nextPage: null };
    }
    return { status: 'listed', commits, complete: false, nextPage: page };
  } catch (err) {
    const status = typeof (err as { status?: unknown }).status === 'number' ? (err as { status: number }).status : 0;
    return { status: 'unavailable', reason: status > 0 ? `compare_http_${status}` : 'compare_lookup_failed' };
  }
}

/** Every branch and tag head of the repository (GitHub's matching-refs), or null when not read in full. */
async function listRefHeads(
  fullName: string,
  token: string | null,
  request: GitHubRequestFn,
  budget: { calls: number },
): Promise<Array<{ ref: string; sha: string }> | null> {
  const heads: Array<{ ref: string; sha: string }> = [];
  for (const kind of ['heads', 'tags']) {
    for (let page = 1; ; page += 1) {
      if (budget.calls <= 0) return null;
      budget.calls -= 1;
      const list = await request('GET', `/repos/${fullName}/git/matching-refs/${kind}?per_page=100&page=${page}`, token ?? '');
      if (!Array.isArray(list)) return null;
      for (const raw of list) {
        const entry = objectOf(raw);
        const sha = objectOf(entry.object).sha;
        if (typeof entry.ref === 'string' && typeof sha === 'string' && FULL_SHA_RE.test(sha.toLowerCase())) {
          heads.push({ ref: entry.ref, sha: sha.toLowerCase() });
        }
      }
      if (list.length < 100) break;
      if (heads.length > DISTINCT_MAX_REFS) return null;
    }
  }
  return heads.length > DISTINCT_MAX_REFS + 1 ? null : heads;
}

export type GitHubDistinctAnswer =
  | { readonly status: 'proven'; readonly distinct: ReadonlySet<string> }
  | { readonly status: 'unprovable'; readonly reason: string };

/**
 * Which of `candidates` (commits a push carried beyond what its delivery listed)
 * are reachable from no other branch or tag head of the repository: GitHub's
 * compare of each other head against the pushed tip lists exactly the commits
 * the tip has and that head does not. A commit any other head already has is not
 * new to the repository and is dropped. Bounded: a repository with too many
 * heads, or answers too long to read within the call budget, is `unprovable`.
 */
export async function provenDistinctCommits(
  params: {
    readonly fullName: string;
    readonly branch: string;
    readonly tip: string;
    readonly token: string | null;
    readonly candidates: readonly string[];
  },
  request: GitHubRequestFn = defaultRequest,
): Promise<GitHubDistinctAnswer> {
  if (!REPO_NAME_RE.test(params.fullName)) return { status: 'unprovable', reason: 'compare_reference_invalid' };
  const budget = { calls: DISTINCT_MAX_CALLS };
  let distinct = new Set(params.candidates.map((c) => c.toLowerCase()));
  if (distinct.size === 0) return { status: 'proven', distinct };
  try {
    const heads = await listRefHeads(params.fullName, params.token, request, budget);
    if (heads === null) return { status: 'unprovable', reason: 'too_many_refs' };
    const own = `refs/heads/${params.branch}`;
    const checked = new Set<string>();
    for (const head of heads) {
      if (head.ref === own || checked.has(head.sha)) continue;
      checked.add(head.sha);
      if (head.sha === params.tip.toLowerCase()) return { status: 'proven', distinct: new Set() };
      // The commits the tip has that this head does not; every other candidate is this head's already.
      const notInHead = new Set<string>();
      for (let page = 1; ; page += 1) {
        if (budget.calls <= 0) return { status: 'unprovable', reason: 'distinctness_budget_exhausted' };
        budget.calls -= 1;
        const body = objectOf(await request('GET',
          `/repos/${params.fullName}/compare/${head.sha}...${params.tip.toLowerCase()}?per_page=100&page=${page}`, params.token ?? ''));
        if (body.status === 'identical' || body.status === 'behind') return { status: 'proven', distinct: new Set() };
        const list = Array.isArray(body.commits) ? body.commits : null;
        if (list === null) return { status: 'unprovable', reason: 'compare_unreadable' };
        for (const raw of list) {
          const sha = objectOf(raw).sha;
          if (typeof sha === 'string') notInHead.add(sha.toLowerCase());
        }
        if (list.length < 100) break;
      }
      distinct = new Set([...distinct].filter((c) => notInHead.has(c)));
      if (distinct.size === 0) return { status: 'proven', distinct };
    }
    return { status: 'proven', distinct };
  } catch (err) {
    const status = typeof (err as { status?: unknown }).status === 'number' ? (err as { status: number }).status : 0;
    return { status: 'unprovable', reason: status > 0 ? `refs_http_${status}` : 'refs_lookup_failed' };
  }
}
