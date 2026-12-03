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
 * Best effort, at intake: the sha of every branch and tag head of the repository
 * other than `branch`, read with a read-only installation token. Null when no
 * token can be minted or the heads cannot be read in full; never throws.
 */
export async function snapshotGitHubRefHeads(
  params: {
    readonly installationId: string;
    readonly repositoryId: number | null;
    readonly fullName: string;
    readonly branch: string;
  },
  options: { readonly env?: NodeJS.ProcessEnv; readonly request?: GitHubRequestFn } = {},
): Promise<string[] | null> {
  if (!REPO_NAME_RE.test(params.fullName)) return null;
  try {
    const token = await mintGitHubRepoReadToken(params.installationId, params.repositoryId, options);
    if (token === null) return null;
    const heads = await listRefHeads(params.fullName, token, options.request ?? defaultRequest, { calls: DISTINCT_MAX_CALLS });
    if (heads === null) return null;
    const own = `refs/heads/${params.branch}`;
    return [...new Set(heads.filter((h) => h.ref !== own).map((h) => h.sha))].sort();
  } catch {
    return null;
  }
}

/**
 * Which of `candidates` (commits a push carried beyond what its delivery listed)
 * are new to the repository. A candidate is dropped when it is reachable from:
 * - any other branch or tag head of the repository now, or any head read when the
 *   push arrived (`extraHeads`; a branch deleted since still counts), or
 * - any commit the delivery itself listed as not new (`knownInRepo`, GitHub's own
 *   `distinct: false`): everything such a commit descends from is already in the
 *   repository too.
 * GitHub's compare of each base against the pushed tip lists exactly the commits
 * the tip has and that base does not. Bounded: a repository with too many heads,
 * or answers too long to read within the call budget, is `unprovable`.
 */
export async function provenDistinctCommits(
  params: {
    readonly fullName: string;
    readonly branch: string;
    readonly tip: string;
    readonly token: string | null;
    readonly candidates: readonly string[];
    readonly extraHeads?: readonly string[];
    readonly knownInRepo?: readonly string[];
  },
  request: GitHubRequestFn = defaultRequest,
): Promise<GitHubDistinctAnswer> {
  if (!REPO_NAME_RE.test(params.fullName)) return { status: 'unprovable', reason: 'compare_reference_invalid' };
  const tip = params.tip.toLowerCase();
  const budget = { calls: DISTINCT_MAX_CALLS };
  let distinct = new Set(params.candidates.map((c) => c.toLowerCase()));
  if (distinct.size === 0) return { status: 'proven', distinct };
  const known = [...new Set((params.knownInRepo ?? []).map((k) => k.toLowerCase()).filter((k) => FULL_SHA_RE.test(k)))];
  // The tip itself already in the repository: so is every commit of the push.
  if (known.includes(tip)) return { status: 'proven', distinct: new Set() };

  /** The commits the tip has that `base` does not; 'none' when the tip has nothing beyond it. */
  const beyond = async (base: string): Promise<Set<string> | 'none' | { unprovable: string }> => {
    const out = new Set<string>();
    for (let page = 1; ; page += 1) {
      if (budget.calls <= 0) return { unprovable: 'distinctness_budget_exhausted' };
      budget.calls -= 1;
      const body = objectOf(await request('GET',
        `/repos/${params.fullName}/compare/${base}...${tip}?per_page=100&page=${page}`, params.token ?? ''));
      if (body.status === 'identical' || body.status === 'behind') return 'none';
      const list = Array.isArray(body.commits) ? body.commits : null;
      if (list === null) return { unprovable: 'compare_unreadable' };
      for (const raw of list) {
        const sha = objectOf(raw).sha;
        if (typeof sha === 'string') out.add(sha.toLowerCase());
      }
      if (list.length < 100) return out;
    }
  };

  try {
    // The delivery's own evidence first, newest listed first: a listed commit another
    // already answered for (reachable from it) adds nothing and is not asked about.
    const answered = new Set<string>();
    for (const commit of [...known].reverse()) {
      if (answered.has(commit)) continue;
      answered.add(commit);
      const notIn = await beyond(commit);
      if (notIn === 'none') return { status: 'proven', distinct: new Set() };
      if (!(notIn instanceof Set)) return { status: 'unprovable', reason: notIn.unprovable };
      for (const other of known) if (!notIn.has(other)) answered.add(other);
      distinct = new Set([...distinct].filter((c) => notIn.has(c)));
      if (distinct.size === 0) return { status: 'proven', distinct };
    }

    const heads = await listRefHeads(params.fullName, params.token, request, budget);
    if (heads === null) return { status: 'unprovable', reason: 'too_many_refs' };
    const own = `refs/heads/${params.branch}`;
    const bases = [...new Set([
      ...heads.filter((h) => h.ref !== own).map((h) => h.sha),
      ...(params.extraHeads ?? []).map((h) => h.toLowerCase()).filter((h) => FULL_SHA_RE.test(h)),
    ])];
    for (const base of bases) {
      if (base === tip) return { status: 'proven', distinct: new Set() };
      const notIn = await beyond(base);
      if (notIn === 'none') return { status: 'proven', distinct: new Set() };
      if (!(notIn instanceof Set)) return { status: 'unprovable', reason: notIn.unprovable };
      distinct = new Set([...distinct].filter((c) => notIn.has(c)));
      if (distinct.size === 0) return { status: 'proven', distinct };
    }
    return { status: 'proven', distinct };
  } catch (err) {
    const status = typeof (err as { status?: unknown }).status === 'number' ? (err as { status: number }).status : 0;
    return { status: 'unprovable', reason: status > 0 ? `refs_http_${status}` : 'refs_lookup_failed' };
  }
}
