import crypto from 'crypto';
import { Router, type Request, type Response } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import { BurnConsumptionError } from '../core/commons/burn-consumption';
import { GitHubPrApiError, GITHUB_OWNER_RE, GITHUB_REPO_RE, isOwnPrGateRepository, isPrGateRepository, objectOf, prGateRepoId, type PrGateApi, type PrGateRepository } from '../core/witnesses/github-pr-api';
import { findPrGateByName, prGateApiFor, readPrGateConfig } from '../core/witnesses/github-pr-gate-config';
import { pvtText } from '../core/witnesses/github-pr-gate-copy';
import { acceptPrGatePresentation, issuePrGateChallenge, prGateId, PrGateError, PR_GATES_COLLECTION,
  isPrGated, prGateExemption, observeRepository, prGatePriceAtomic, readGitHubPr, resolvePrAuthor, syncPrGate, type PrGateRow, type PrGateDeps } from '../core/witnesses/github-pr-gate';
import type { PresentRateLimiter } from './present';
import { enqueueGitHubTask, type GitHubTask } from '../core/witnesses/github-task-queue';
import { rateLimitIpKey } from '../rate-limit-bucket';

/** How long one answer from GitHub serves everyone looking at the same PR. */
const LOOK_AGE_MS = 20_000;
const MAX_KEPT_ANSWERS = 1000;
/** GitHub calls an hour that people without a credential may cost one installation, out of the 5,000 it has. */
const LOOK_CALLS = { status: 500, challenge: 1000 } as const;
const LOOK_CALLS_PER_IP = 120;

export function createGitHubPrGateRouter(db: Firestore, cache: PresentRateLimiter, overrides?: Partial<PrGateDeps>,
  enqueue: (task: GitHubTask) => Promise<void> = enqueueGitHubTask): Router {
  const router = Router();
  const deps: PrGateDeps = { db, api: prGateApiFor(db), ...overrides };
  const ipOf = (req: Request): string => rateLimitIpKey(req.ip || req.socket.remoteAddress || 'unknown');
  router.use(async (req, res, next) => {
    if (process.env.GITHUB_PR_GATE_ENABLED !== 'true') { res.status(503).json({ error: 'pr_gate_unavailable' }); return; }
    try {
      // Presenting has its own count: looking at a gate never uses up the chance to present a burn to it.
      const limit = await cache.checkRateLimit(`${req.method === 'POST' ? 'pr-gate-present' : 'pr-gate'}:${ipOf(req)}`, 30, 60);
      if (!limit.allowed) { res.status(429).json({ error: 'rate_limited' }); return; }
      res.set('Cache-Control', 'no-store'); next();
    } catch { res.status(503).json({ error: 'pr_gate_unavailable' }); }
  });
  type Action = (repo: PrGateRepository, number: number, req: Request, res: Response, looking: PrGateDeps) => Promise<void>;
  /** `/:repo/…` takes one of our short names or a numeric repository id; `/:owner/:name/…` takes any gated repository's current name. */
  const gateOf = async (req: Request): Promise<PrGateRepository | null> => {
    const { repo, owner, name } = req.params;
    if (repo !== undefined) return isPrGateRepository(repo) ? repo : null;
    return GITHUB_OWNER_RE.test(owner) && GITHUB_REPO_RE.test(name) ? findPrGateByName(db, `${owner}/${name}`) : null;
  };
  const answers = new Map<string, { until: number; answer: Promise<unknown> }>();
  /** GitHub as an anonymous look sees it: an answer is kept for a moment, and a new one is counted before it is asked for. */
  const lookingApi = (kind: keyof typeof LOOK_CALLS, installation: number, req: Request): PrGateApi => ({ call: async (repo, method, suffix, body) => {
    if (method !== 'GET') return deps.api.call(repo, method, suffix, body);
    const key = `${repo} ${suffix}`; const now = Date.now(); const kept = answers.get(key);
    if (kept && kept.until > now) return kept.answer;
    const ask = async (): Promise<unknown> => {
      for (const [bucket, most] of [[`${installation}:ip:${ipOf(req)}`, LOOK_CALLS_PER_IP], [`${kind}:${installation}`, LOOK_CALLS[kind]]] as const) {
        if (!(await cache.checkRateLimit(`pr-gate-calls:${bucket}`, most, 3600)).allowed) throw new PrGateError(429, 'rate_limited');
      }
      return deps.api.call(repo, method, suffix);
    };
    if (answers.size >= MAX_KEPT_ANSWERS) answers.clear();
    const answer = ask();
    answers.set(key, { until: now + LOOK_AGE_MS, answer });
    // A failure is told to those already waiting for it, and never kept.
    answer.catch(() => { if (answers.get(key)?.answer === answer) answers.delete(key); });
    return answer;
  } });
  /** What GitHub says of the PR and its repository now, before anything about either is answered. */
  const look = async (looking: PrGateDeps, repo: PrGateRepository, number: number, req: Request): Promise<void> => {
    try { await readGitHubPr(looking, repo, number); }
    catch (error) {
      if (!(error instanceof GitHubPrApiError) || error.status !== 404) throw error;
      // No such PR, which must not be said of a repository that is now private.
      await observeRepository(looking, repo, objectOf(await looking.api.call(repo, 'GET', '')), Date.now() - LOOK_AGE_MS);
      throw error;
    }
    // Our row may have held a name GitHub has since given to another repository.
    if (req.params.repo === undefined &&
        (await readPrGateConfig(db, prGateRepoId(repo)))?.name_key !== `${req.params.owner}/${req.params.name}`.toLowerCase()) throw new PrGateError(404, 'gate_not_found');
  };
  const run = (kind: keyof typeof LOOK_CALLS | 'present', action: Action) =>
    async (req: Request, res: Response): Promise<void> => {
      const number = Number(req.params.number);
      if (!/^[1-9][0-9]{0,9}$/.test(req.params.number)) { res.status(404).json({ error: 'gate_not_found' }); return; }
      try {
        const repo = await gateOf(req);
        if (repo === null) { res.status(404).json({ error: 'gate_not_found' }); return; }
        if (isOwnPrGateRepository(repo)) { await action(repo, number, req, res, deps); return; }
        const gate = await readPrGateConfig(db, prGateRepoId(repo));
        if (!gate || gate.installation_id === null || gate.private) { res.status(404).json({ error: 'gate_not_found' }); return; }
        if (kind === 'present') { await action(repo, number, req, res, deps); return; }
        const looking: PrGateDeps = { ...deps, api: lookingApi(kind, gate.installation_id, req), answerAgeMs: LOOK_AGE_MS };
        await look(looking, repo, number, req);
        await action(repo, number, req, res, looking);
      } catch (error) {
        if (error instanceof PrGateError || error instanceof BurnConsumptionError) res.status(error.status).json({ error: error.message });
        else if (error instanceof GitHubPrApiError && error.status === 404) res.status(404).json({ error: 'pr_not_found' });
        else res.status(503).json({ error: 'pr_gate_unavailable_retry_same_token' });
      }
    };
  /** On an outside repository a look only prompts a sync while a burn on file still has to be seen through, and not often. */
  const lookMaySync = async (repo: PrGateRepository, number: number): Promise<boolean> =>
    (await cache.checkRateLimit(`pr-gate-look-sync:${repo}:${number}`, 1, 60)).allowed &&
    (await cache.checkRateLimit(`pr-gate-look-sync:${repo}`, 60, 3600)).allowed;
  const status = run('status', async (repo, number, _req, res, looking) => {
    const current = await readGitHubPr(looking, repo, number);
    const saved = async () => (await db.collection(PR_GATES_COLLECTION).doc(prGateId(repo, number)).get()).data() as PrGateRow | undefined;
    let row = await saved();
    if (!await isPrGated(deps, current, row)) { res.json({ gated: false, cleared: false }); return; }
    const exempt = row?.cleared && !isOwnPrGateRepository(repo) ? null : await prGateExemption(looking, current);
    if (exempt) { res.json({ exempt: true, reason: exempt, minimum_burn_atomic: '0', minimum_burn_pvt: '0' }); return; }
    if (isOwnPrGateRepository(repo) ||
        ((row?.pending || row?.reopen_due || (row?.cleared && current.state === 'closed')) && await lookMaySync(repo, number))) {
      await syncPrGate(deps, repo, number);
      row = await saved();
    }
    const price = await prGatePriceAtomic(deps, repo, row);
    res.json({ cleared: !!row?.cleared && !!await resolvePrAuthor(deps, current, row.cleared.presenter_id), minimum_burn_atomic: price.toString(), minimum_burn_pvt: pvtText(price) });
  });
  const challenge = run('challenge', async (repo, number, req, res, looking) => {
    const walletId = typeof req.query.wallet_id === 'string' ? req.query.wallet_id : undefined;
    res.json(await issuePrGateChallenge(looking, repo, number, walletId));
  });
  const present = run('present', async (repo, number, req, res) => {
    const token = objectOf(req.body).token;
    if (typeof token !== 'string') { res.status(400).json({ error: 'token_required' }); return; }
    // Each token has its own count, so no one but its holder can use it up.
    if (!isOwnPrGateRepository(repo) && !(await cache.checkRateLimit(
      `pr-gate-present:${repo}:${number}:${crypto.createHash('sha256').update(token).digest('hex')}`, 10, 60)).allowed) {
      res.status(429).json({ error: 'rate_limited' }); return;
    }
    try { await acceptPrGatePresentation(deps, repo, number, token); }
    catch (error) {
      if (error instanceof PrGateError && error.status === 425) {
        const row = (await db.collection(PR_GATES_COLLECTION).doc(prGateId(repo, number)).get()).data() as PrGateRow | undefined;
        if (row?.pending) await enqueue({ kind: 'pr_gate', repo, number, burnId: row.pending.burn_id });
      }
      throw error;
    }
    const accepted = (await db.collection(PR_GATES_COLLECTION).doc(prGateId(repo, number)).get()).data() as PrGateRow | undefined;
    if (accepted?.cleared) await enqueue({ kind: 'pr_gate', repo, number, burnId: accepted.cleared.burn_id });
    // Acceptance is durable before GitHub writes. Retrying this same token never burns again.
    await syncPrGate(deps, repo, number);
    res.json({ cleared: true });
  });
  // Spelled out one by one: the public-route check reads literal paths. `/:repo/:number/challenge` comes
  // before the three-part status path, which would otherwise take it.
  router.get('/:repo/:number', status);
  router.get('/:repo/:number/challenge', challenge);
  router.get('/:owner/:name/:number', status);
  router.get('/:owner/:name/:number/challenge', challenge);
  router.post('/:repo/:number/present', present);
  router.post('/:owner/:name/:number/present', present);
  return router;
}
