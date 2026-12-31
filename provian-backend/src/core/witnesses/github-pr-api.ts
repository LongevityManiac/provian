import crypto from 'crypto';
import dns from 'dns/promises';
import type { IncomingHttpHeaders } from 'http';
import { Agent, request } from 'https';
import { isPrivateIp } from '../net/private-ip';
import { pinnedLookup } from '../net/pinned-lookup';
import { raceDeadline, startDeadline } from '../net/bounded-fetch';

/** Provian's own repositories: fixed owner, fixed 50 PVT burn, merged by the App once approved. */
export const PR_GATE_REPOSITORIES = {
  provian: { id: 1447355401, ownerId: '229043875', ownerLogin: 'LongevityManiac', name: 'LongevityManiac/provian', branches: ['master', 'prod'] },
  'provian-reference-gate': { id: 1412438684, ownerId: '229043875', ownerLogin: 'LongevityManiac', name: 'LongevityManiac/provian-reference-gate', branches: ['main'] },
} as const;
export type OwnPrGateRepository = keyof typeof PR_GATE_REPOSITORIES;
/** Provian's own two repositories by short name; every other repository by GitHub's numeric id, never by a name. */
export type PrGateRepository = OwnPrGateRepository | `${number}`;
export function isOwnPrGateRepository(v: unknown): v is OwnPrGateRepository {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(PR_GATE_REPOSITORIES, v);
}
/** The key a GitHub repository id is gated under, or null when it is not an id. */
export function prGateKey(id: unknown): PrGateRepository | null {
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return null;
  const own = (Object.keys(PR_GATE_REPOSITORIES) as OwnPrGateRepository[]).find((name) => PR_GATE_REPOSITORIES[name].id === id);
  return own ?? `${id}`;
}
export function isPrGateRepository(v: unknown): v is PrGateRepository {
  return isOwnPrGateRepository(v) || (typeof v === 'string' && /^[1-9][0-9]{0,15}$/.test(v) && prGateKey(Number(v)) === v);
}
export function prGateRepoId(repo: PrGateRepository): number {
  return isOwnPrGateRepository(repo) ? PR_GATE_REPOSITORIES[repo].id : Number(repo);
}
export function objectOf(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
}
export const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38})$/;
export const GITHUB_REPO_RE = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
export class GitHubPrApiError extends Error {
  /** `retryAfterMs` is set only when GitHub refused for its rate limit, which passes; any other refusal does not. */
  constructor(public readonly status: number, public readonly retryAfterMs: number | null = null) { super(`github_pr_api_${status}`); }
}
const MAX_RATE_LIMIT_WAIT_MS = 3_600_000;
/** How long GitHub's rate limit asks us to wait; null when this answer is not about a rate limit. */
export function gitHubRateLimitWaitMs(status: number, headers: IncomingHttpHeaders, body: string, now = Date.now()): number | null {
  if (status !== 403 && status !== 429) return null;
  const after = Number(headers['retry-after'] ?? NaN); const reset = Number(headers['x-ratelimit-reset'] ?? NaN);
  const wait = Number.isFinite(after) ? after * 1000
    : headers['x-ratelimit-remaining'] === '0' && Number.isFinite(reset) ? reset * 1000 - now
    // GitHub's advice when it names no time is to wait at least a minute.
    : status === 429 || headers['x-ratelimit-remaining'] === '0' || /rate limit/i.test(body) ? 60_000 : null;
  return wait === null ? null : Math.max(1000, Math.min(MAX_RATE_LIMIT_WAIT_MS, wait));
}

/** Fixed HTTPS origin, all-address DNS validation, pinned socket, no redirects, bounded body. */
export async function githubPrRequest(method: string, path: string, token: string, body?: unknown, hostname: 'api.github.com' | 'github.com' = 'api.github.com'): Promise<unknown> {
  if (!path.startsWith('/') || path.startsWith('//') || /[\r\n]/.test(path)) throw new Error('invalid_github_api_path');
  const deadline = startDeadline(15_000);
  let agent: Agent | undefined;
  try {
    const addresses = await raceDeadline(dns.lookup(hostname, { all: true }), deadline);
    if (!addresses.length || addresses.some((a) => isPrivateIp(a.address))) throw new Error('github_dns_refused');
    agent = new Agent({ lookup: pinnedLookup(addresses[0].address) });
    const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    return await raceDeadline(new Promise<unknown>((resolve, reject) => {
      const req = request({ hostname, port: 443, path, method, agent,
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), accept: hostname === 'github.com' ? 'application/json' : 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28', 'user-agent': 'provian-pr-gate',
          ...(bytes ? { 'content-type': 'application/json', 'content-length': bytes.length } : {}) },
        signal: deadline.signal,
      }, (res) => {
        const chunks: Buffer[] = []; let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 4 * 1024 * 1024) { req.destroy(); reject(new Error('github_response_too_large')); return; }
          chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            reject(new GitHubPrApiError(status, gitHubRateLimitWaitMs(status, res.headers, Buffer.concat(chunks).toString('utf8')))); return;
          }
          try { resolve(size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown : null); }
          catch { reject(new Error('github_response_invalid')); }
        });
      });
      req.on('error', () => reject(new Error('github_request_failed')));
      req.end(bytes);
    }), deadline);
  } finally { deadline.clear(); agent?.destroy(); }
}

export interface PrGateApi {
  call(repo: PrGateRepository, method: string, suffix: string, body?: unknown): Promise<unknown>;
}
/** One repository the App is installed on, as GitHub describes it now. */
export interface PrGateInstallation { installationId: number; repoId: number; fullName: string; ownerId: number; private: boolean }
export interface PrGateSetupApi extends PrGateApi {
  installation(owner: string, name: string): Promise<PrGateInstallation | null>;
}
/** What the gate uses. Only Provian's own repositories are merged, so only they get write access to contents. */
const TOKEN_PERMISSIONS = { checks: 'write', pull_requests: 'write', metadata: 'read' } as const;
const MAX_CACHED_TOKENS = 500;

export class GitHubPrApi implements PrGateSetupApi {
  private readonly tokens = new Map<string, { value: string; until: number }>();
  /** Outside repositories GitHub is rate-limiting, and until when. Asking sooner would only extend it. */
  private readonly limited = new Map<string, number>();
  /** `installationOf` names the installation a maintainer turned an outside repository's gate on under. */
  constructor(private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly installationOf: (repoId: number) => Promise<number | null> = async () => null) {}
  private jwt(): string {
    const pem = this.env.GITHUB_APP_PRIVATE_KEY;
    const appId = this.env.GITHUB_APP_ID ?? '4570525';
    if (!pem || !/^[0-9]+$/.test(appId)) throw new Error('github_app_signing_unconfigured');
    const now = Math.floor(Date.now() / 1000);
    const data = [Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url'),
      Buffer.from(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId })).toString('base64url')].join('.');
    return `${data}.${crypto.sign('RSA-SHA256', Buffer.from(data), pem).toString('base64url')}`;
  }
  private async token(repo: PrGateRepository): Promise<string> {
    const cached = this.tokens.get(repo);
    if (cached && cached.until > Date.now() + 60_000) return cached.value;
    if (!isOwnPrGateRepository(repo)) {
      const installationId = await this.installationOf(prGateRepoId(repo));
      if (installationId === null) throw new Error('github_installation_missing');
      return (await this.outsideToken(installationId, { repository_ids: [prGateRepoId(repo)] })).token;
    }
    const target = PR_GATE_REPOSITORIES[repo];
    const installation = objectOf(await githubPrRequest('GET', `/repos/${target.name}/installation`, this.jwt()));
    if (!Number.isSafeInteger(installation.id) || objectOf(installation.account).id !== Number(target.ownerId)) {
      throw new Error('github_installation_mismatch');
    }
    const result = objectOf(await githubPrRequest('POST', `/app/installations/${installation.id}/access_tokens`, this.jwt(), {
      repository_ids: [target.id], permissions: { ...TOKEN_PERMISSIONS, contents: 'write' },
    }));
    if (typeof result.token !== 'string' || typeof result.expires_at !== 'string') throw new Error('github_token_unavailable');
    this.tokens.set(repo, { value: result.token, until: Date.parse(result.expires_at) });
    return result.token;
  }
  /** A token GitHub narrowed to exactly one repository; the repository it names is GitHub's answer, not ours. */
  private async outsideToken(installationId: number, only: { repository_ids: number[] } | { repositories: string[] }):
    Promise<{ token: string; repository: Record<string, unknown> }> {
    const result = objectOf(await githubPrRequest('POST', `/app/installations/${installationId}/access_tokens`, this.jwt(), {
      ...only, permissions: { ...TOKEN_PERMISSIONS, contents: 'read' },
    }));
    const repositories = Array.isArray(result.repositories) ? result.repositories.map(objectOf) : [];
    const key = repositories.length === 1 ? prGateKey(repositories[0].id) : null;
    if (typeof result.token !== 'string' || typeof result.expires_at !== 'string' || key === null ||
        ('repository_ids' in only && repositories[0].id !== only.repository_ids[0])) throw new Error('github_token_unavailable');
    if (!isOwnPrGateRepository(key)) {
      if (this.tokens.size >= MAX_CACHED_TOKENS) this.tokens.clear();
      this.tokens.set(key, { value: result.token, until: Date.parse(result.expires_at) });
    }
    return { token: result.token, repository: repositories[0] };
  }
  /** Whether the App is installed on `owner/name` with the permissions the gate uses. Null when it is not. */
  async installation(owner: string, name: string): Promise<PrGateInstallation | null> {
    if (!GITHUB_OWNER_RE.test(owner) || !GITHUB_REPO_RE.test(name)) return null;
    try {
      const found = objectOf(await githubPrRequest('GET', `/repos/${owner}/${name}/installation`, this.jwt()));
      if (!Number.isSafeInteger(found.id) || (found.suspended_at !== null && found.suspended_at !== undefined)) return null;
      const { repository } = await this.outsideToken(Number(found.id), { repositories: [name] });
      const ownerId = objectOf(repository.owner).id;
      if (typeof repository.full_name !== 'string' || repository.full_name.toLowerCase() !== `${owner}/${name}`.toLowerCase() ||
          !Number.isSafeInteger(ownerId)) return null;
      return { installationId: Number(found.id), repoId: Number(repository.id), fullName: repository.full_name,
        ownerId: Number(ownerId), private: repository.private !== false };
    } catch (e) {
      // 301: the repository was renamed. 404: no installation. 403/422: the App lacks a permission the gate needs.
      if (e instanceof GitHubPrApiError && e.retryAfterMs === null && [301, 403, 404, 422].includes(e.status)) return null;
      throw e;
    }
  }
  async call(repo: PrGateRepository, method: string, suffix: string, body?: unknown): Promise<unknown> {
    const allowed: Record<string, RegExp> = {
      GET: /^$|^\/(?:pulls(?:\/[1-9][0-9]*(?:\/reviews(?:\/[1-9][0-9]*)?)?)?|commits\/[a-f0-9]{40}\/check-runs|branches\/[A-Za-z0-9_%.-]+|issues\/(?:[1-9][0-9]*\/(?:comments|events)|comments\/[1-9][0-9]*)|collaborators\/[A-Za-z0-9_-]+\/permission)(?:\?[A-Za-z0-9_=%&-]+)?$/,
      POST: /^\/(?:check-runs|issues\/[1-9][0-9]*\/(?:comments|labels)|pulls\/[1-9][0-9]*\/requested_reviewers)$/,
      PATCH: /^\/(?:check-runs\/[1-9][0-9]*|issues\/comments\/[1-9][0-9]*|pulls\/[1-9][0-9]*)$/,
      DELETE: /^\/(?:issues\/[1-9][0-9]*\/labels\/presentation-required|pulls\/[1-9][0-9]*\/requested_reviewers)$/,
      PUT: /^\/pulls\/[1-9][0-9]*\/merge$/,
    };
    if (!isPrGateRepository(repo) || !allowed[method]?.test(suffix)) throw new Error('github_gate_path_refused');
    // An outside repository is addressed by id, so a rename or a new repository under its old name changes nothing.
    const base = isOwnPrGateRepository(repo) ? `/repos/${PR_GATE_REPOSITORIES[repo].name}` : `/repositories/${prGateRepoId(repo)}`;
    const wait = (this.limited.get(repo) ?? 0) - Date.now();
    if (wait > 0) throw new GitHubPrApiError(429, wait);
    this.limited.delete(repo);
    try { return await githubPrRequest(method, `${base}${suffix}`, await this.token(repo), body); }
    catch (e) {
      if (e instanceof GitHubPrApiError && e.retryAfterMs !== null && !isOwnPrGateRepository(repo)) {
        if (this.limited.size >= MAX_CACHED_TOKENS) this.limited.clear();
        this.limited.set(repo, Date.now() + e.retryAfterMs);
      }
      // GitHub revokes a token when the App is uninstalled; never keep using one it refused.
      if (e instanceof GitHubPrApiError && e.status === 401) this.tokens.delete(repo);
      throw e;
    }
  }
}
