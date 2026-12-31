import { Router, type Request, type Response } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import { BurnConsumptionError } from '../core/commons/burn-consumption';
import { GitHubPrApiError, GITHUB_OWNER_RE, GITHUB_REPO_RE, isOwnPrGateRepository, isPrGateRepository, objectOf, prGateRepoId, type PrGateRepository } from '../core/witnesses/github-pr-api';
import { findPrGateByName, prGateApiFor, readPrGateConfig } from '../core/witnesses/github-pr-gate-config';
import { pvtText } from '../core/witnesses/github-pr-gate-copy';
import { acceptPrGatePresentation, issuePrGateChallenge, prGateId, PrGateError, PR_GATES_COLLECTION,
  isPrGated, prGateExemption, prGatePriceAtomic, readGitHubPr, resolvePrAuthor, syncPrGate, type PrGateRow, type PrGateDeps } from '../core/witnesses/github-pr-gate';
import type { PresentRateLimiter } from './present';
import { enqueueGitHubTask, type GitHubTask } from '../core/witnesses/github-task-queue';
import { rateLimitIpKey } from '../rate-limit-bucket';

export function createGitHubPrGateRouter(db: Firestore, cache: PresentRateLimiter, overrides?: Partial<PrGateDeps>,
  enqueue: (task: GitHubTask) => Promise<void> = enqueueGitHubTask): Router {
  const router = Router();
  const deps: PrGateDeps = { db, api: prGateApiFor(db), ...overrides };
  router.use(async (req, res, next) => {
    if (process.env.GITHUB_PR_GATE_ENABLED !== 'true') { res.status(503).json({ error: 'pr_gate_unavailable' }); return; }
    try {
      const limit = await cache.checkRateLimit(`pr-gate:${rateLimitIpKey(req.ip || req.socket.remoteAddress || 'unknown')}`, 30, 60);
      if (!limit.allowed) { res.status(429).json({ error: 'rate_limited' }); return; }
      res.set('Cache-Control', 'no-store'); next();
    } catch { res.status(503).json({ error: 'pr_gate_unavailable' }); }
  });
  type Action = (repo: PrGateRepository, number: number, req: Request, res: Response) => Promise<void>;
  /** `/:repo/…` takes one of our short names or a numeric repository id; `/:owner/:name/…` takes any gated repository's current name. */
  const gateOf = async (req: Request): Promise<PrGateRepository | null> => {
    const { repo, owner, name } = req.params;
    if (repo !== undefined) return isPrGateRepository(repo) && (isOwnPrGateRepository(repo) || await readPrGateConfig(db, prGateRepoId(repo))) ? repo : null;
    return GITHUB_OWNER_RE.test(owner) && GITHUB_REPO_RE.test(name) ? findPrGateByName(db, `${owner}/${name}`) : null;
  };
  /** Our row may still hold a name GitHub has since given to another repository. */
  const nameIsCurrent = async (repo: PrGateRepository, req: Request): Promise<boolean> => {
    if (req.params.repo !== undefined || isOwnPrGateRepository(repo)) return true;
    const current = objectOf(await deps.api.call(repo, 'GET', ''));
    return current.id === prGateRepoId(repo) && String(current.full_name).toLowerCase() === `${req.params.owner}/${req.params.name}`.toLowerCase();
  };
  const run = (action: Action) =>
    async (req: Request, res: Response): Promise<void> => {
      const number = Number(req.params.number);
      if (!/^[1-9][0-9]{0,9}$/.test(req.params.number)) { res.status(404).json({ error: 'gate_not_found' }); return; }
      try {
        const repo = await gateOf(req);
        if (repo === null) { res.status(404).json({ error: 'gate_not_found' }); return; }
        // Everyone checking one outside repository shares its own GitHub allowance.
        if (!isOwnPrGateRepository(repo) && !(await cache.checkRateLimit(`pr-gate:repo:${repo}`, 60, 60)).allowed) {
          res.status(429).json({ error: 'rate_limited' }); return;
        }
        if (!await nameIsCurrent(repo, req)) { res.status(404).json({ error: 'gate_not_found' }); return; }
        await action(repo, number, req, res);
      } catch (error) {
        if (error instanceof PrGateError || error instanceof BurnConsumptionError) res.status(error.status).json({ error: error.message });
        else if (error instanceof GitHubPrApiError && error.status === 404) res.status(404).json({ error: 'pr_not_found' });
        else res.status(503).json({ error: 'pr_gate_unavailable_retry_same_token' });
      }
    };
  const status = run(async (repo, number, _req, res) => {
    const current = await readGitHubPr(deps, repo, number);
    const saved = async () => (await db.collection(PR_GATES_COLLECTION).doc(prGateId(repo, number)).get()).data() as PrGateRow | undefined;
    let row = await saved();
    if (!await isPrGated(deps, current, row)) { res.json({ gated: false, cleared: false }); return; }
    const exempt = row?.cleared && !isOwnPrGateRepository(repo) ? null : await prGateExemption(deps, current);
    if (exempt) { res.json({ exempt: true, reason: exempt, minimum_burn_atomic: '0', minimum_burn_pvt: '0' }); return; }
    // On an outside repository a look is only a look, unless a burn on file still has to be seen through.
    if (isOwnPrGateRepository(repo) || row?.pending || row?.reopen_due || (row?.cleared && current.state === 'closed')) {
      await syncPrGate(deps, repo, number);
      row = await saved();
    }
    const price = await prGatePriceAtomic(deps, repo, row);
    res.json({ cleared: !!row?.cleared && !!await resolvePrAuthor(deps, current, row.cleared.presenter_id), minimum_burn_atomic: price.toString(), minimum_burn_pvt: pvtText(price) });
  });
  const challenge = run(async (repo, number, req, res) => {
    const walletId = typeof req.query.wallet_id === 'string' ? req.query.wallet_id : undefined;
    res.json(await issuePrGateChallenge(deps, repo, number, walletId));
  });
  const present = run(async (repo, number, req, res) => {
    const token = objectOf(req.body).token;
    if (typeof token !== 'string') { res.status(400).json({ error: 'token_required' }); return; }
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
