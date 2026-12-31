import crypto from 'crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { Timestamp } from 'firebase-admin/firestore';
import { assertBurnRowUsable, BURN_CONSUMPTIONS_COLLECTION, PVT_BURN_RECORDS_COLLECTION, resolvePresentationFloorAtomic } from '../commons/burn-consumption';
import { burnFinalityOf } from '../presentation/burn-finality-state';
import { signChallengeEnvelope, type ChallengeEnvelope } from '../presentation/challenge';
import { loadPresentationSigningKey } from '../presentation/signer';
import { loadCommerceAttestationKeys } from '../presentation/jws-key-material';
import { decodePresentationToken } from '../presentation/types';
import { isHalted, PRESENTER_HALTED } from '../agent-wallet/owner-halt';
import { verifyPresentation } from '../presentation/verify';
import { GITHUB_WALLET_LINKS } from './github-identity-link';
import { GitHubPrApiError, isOwnPrGateRepository, isPrGateRepository, objectOf, prGateRepoId, PR_GATE_REPOSITORIES,
  type OwnPrGateRepository, type PrGateApi, type PrGateRepository } from './github-pr-api';
import { PR_GATE_CONFIGS_COLLECTION, readPrGateConfig, recordPrGateFacts, type PrGateAccount, type PrGateConfig } from './github-pr-gate-config';
import { outsidePrGateCheck, outsidePrGateComment, outsidePrGateUrl, type OutsidePrGate, type PrGateCommentState } from './github-pr-gate-copy';
import { enqueueGitHubTask, type GitHubTask } from './github-task-queue';

export const PR_GATE_CHECK = 'Provian PR gate';
export const PR_GATE_LABEL = 'presentation-required';
/** The burn on Provian's own two repositories. Everywhere else the maintainers set it. */
export const PR_GATE_PRICE_ATOMIC = 50_000_000_000_000_000_000n;
export const PR_GATE_DOMAIN = 'provian.ai';
export const PR_GATES_COLLECTION = 'github_pr_gates_v1';
export const PR_GATE_SEEN_COLLECTION = 'github_pr_gate_presentations_v1';
export const PR_GATE_CHALLENGES_COLLECTION = 'github_pr_gate_challenges_v1';
const COMMENT_MARKER = '<!-- provian-pr-gate -->';
const SHA_RE = /^[a-f0-9]{40}$/;

export class PrGateError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}
export interface PrGateDeps {
  readonly db: Firestore;
  readonly api: PrGateApi;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly verify?: typeof verifyPresentation;
  /** How old an answer from `api` may be, where it keeps answers for a moment. */
  readonly answerAgeMs?: number;
}
export interface PrGateRow {
  repository: PrGateRepository;
  number: number;
  author_id: string;
  author_login: string;
  /** Outside repositories only: the author is a GitHub App's bot. */
  author_is_bot?: boolean;
  /** Outside repositories only: when GitHub says the PR was opened. */
  opened_at?: number;
  /** Outside repositories only: the burn fixed for this PR when its first challenge was issued. */
  price_atomic?: string;
  head_sha: string;
  check_sha?: string;
  base_ref?: string;
  base_sha?: string;
  merge_approval?: { review_id: number; head_sha: string; base_ref: string; base_sha: string; approved_at: number };
  state: string;
  merged?: boolean;
  draft?: boolean;
  /** GitHub currently lists the repository owner as a requested reviewer. */
  owner_review_requested?: boolean;
  /** The gate closed this PR because it has not cleared; only such a PR reopens on clearance. */
  gate_closed?: boolean;
  /** The owner's review is requested once, after clearance, on an open non-draft PR. */
  review_requested_at?: number;
  /** GitHub refused to reopen a cleared PR (for example, its branch changed while closed). */
  reopen_refused_at?: number | null;
  /** A burn was presented while the gate held this PR closed; the sweep retries until it reopens. */
  reopen_due?: boolean;
  /** Outside repositories only: when the sweep last tried this PR's burn. */
  due_tried_at?: number;
  head_ref?: string;
  /** null when the PR's head repository (for example, a fork) was deleted. */
  head_repo_id?: number | null;
  author_wallet?: { wallet_id: string; address: string; github_id: string };
  challenge?: ChallengeEnvelope;
  cleared?: PrGateReceipt;
  pending?: PrGateReceipt | null;
}
interface PrGateReceipt { burn_id: string; presenter_id: string; amount_atomic: string; at: number; token_sha256: string;
  /** The burn this PR's challenge asked for. Absent on Provian's own repositories, where it is always 50 PVT. */
  price_atomic?: string }
const challengeId = (nonce: string): string => crypto.createHash('sha256').update(nonce).digest('hex');
export function prGateId(repo: PrGateRepository, number: number): string {
  if (!Number.isSafeInteger(number) || number < 1) throw new PrGateError(400, 'invalid_pr_number');
  return `${prGateRepoId(repo)}_${number}`;
}
export function prGateUrl(repo: OwnPrGateRepository, number: number): string {
  return `https://provian.ai/gates/pr?repo=${repo}&pr=${number}`;
}
/** The burn a challenge or receipt was issued at. An outside record without one is never honored. */
function recordedPrice(repo: PrGateRepository, price: unknown): bigint {
  if (isOwnPrGateRepository(repo)) return PR_GATE_PRICE_ATOMIC;
  if (typeof price !== 'string' || !/^[1-9][0-9]*$/.test(price)) throw new PrGateError(403, 'challenge_price_missing');
  return BigInt(price);
}

/** The gate its maintainers set, or null on Provian's own repositories. Throws when there is none, or the App is gone. */
async function outsideGate(deps: PrGateDeps, repo: PrGateRepository): Promise<PrGateConfig | null> {
  if (isOwnPrGateRepository(repo)) return null;
  const config = await readPrGateConfig(deps.db, prGateRepoId(repo));
  if (!config || config.installation_id === null || config.private) throw new PrGateError(404, 'gate_not_found');
  return config;
}

/** What this PR burns: the price fixed by its first challenge, else the maintainers' current one, never under the reputation floor. */
export async function prGatePriceAtomic(deps: PrGateDeps, repo: PrGateRepository, saved?: Pick<PrGateRow, 'price_atomic'>): Promise<bigint> {
  const config = await outsideGate(deps, repo);
  if (!config) return PR_GATE_PRICE_ATOMIC;
  const [price, floor] = [BigInt(saved?.price_atomic ?? config.burn_atomic), await resolvePresentationFloorAtomic(deps.db, 'reputation')];
  return price > floor ? price : floor;
}

export interface GitHubAccess { account: PrGateAccount; write: boolean; maintain: boolean }
/** What GitHub says the account now holding this login may do on the repository; null when there is no such account. */
export async function readGitHubAccess(api: PrGateApi, repo: PrGateRepository, login: string): Promise<GitHubAccess | null> {
  let answer: Record<string, unknown>;
  try { answer = objectOf(await api.call(repo, 'GET', `/collaborators/${login}/permission`)); }
  catch (e) {
    if (e instanceof GitHubPrApiError && e.status === 404) return null;
    throw e;
  }
  const user = objectOf(answer.user); const can = objectOf(user.permissions);
  if (!Number.isSafeInteger(user.id) || typeof user.login !== 'string') return null;
  const maintain = answer.permission === 'admin' || answer.role_name === 'maintain' || can.admin === true || can.maintain === true;
  return { account: { id: String(user.id), login: user.login }, maintain, write: maintain || answer.permission === 'write' || can.push === true };
}

/** Whether an outside gate asks anything of this PR: it is held, or a burn for it is already on file. */
export async function isPrGated(deps: PrGateDeps, row: PrGateRow, saved: PrGateRow | undefined): Promise<boolean> {
  const config = await outsideGate(deps, row.repository);
  return !config || !!saved?.cleared || !!saved?.pending || (config.enabled && !!saved?.gate_closed) || gateHolds(config, row);
}

/** Why this PR needs no burn, or null when it does. */
export async function prGateExemption(deps: PrGateDeps, row: PrGateRow): Promise<'repository_owner' | 'write_access' | 'listed_bot' | null> {
  const config = await outsideGate(deps, row.repository);
  if (!config) return isPrGateOwner(row) ? 'repository_owner' : null;
  if (row.author_is_bot) return config.exempt_bots.includes(row.author_login.toLowerCase()) ? 'listed_bot' : null;
  const access = await readGitHubAccess(deps.api, row.repository, row.author_login);
  return access?.account.id === row.author_id && access.write ? 'write_access' : null;
}

/** An outside gate holds the PRs opened while it is on. Turning it on never reaches back to earlier ones. */
const gateHolds = (config: PrGateConfig, row: PrGateRow): boolean => config.enabled && (row.opened_at ?? 0) >= config.enabled_at;

/** What the gate comment says on Provian's own repositories: unpaid (closed), burn pending finality, accepted, accepted but GitHub refused the reopen, or paid but the author's wallet link no longer resolves. */
export function prGateComment(repo: OwnPrGateRepository, number: number, state: PrGateCommentState, reopenBlockedAt?: string): string {
  const endpoint = `https://api.provian.ai/v1/gates/github/${repo}/${number}`;

  return `${COMMENT_MARKER}\n## Provian PR gate · 50 PVT\n\n${state === 'pending'
    ? '**Burn received; waiting for Base finality.** Do not burn again. When the burn is final, the gate reopens this PR if it is closed and requests the repository owner’s review. If a retry is needed, resubmit the same token.'
    : state === 'relink'
    ? '**Burn on file, but the author’s wallet link no longer resolves.** The PR author’s GitHub account must be linked to exactly the one wallet that burned for this PR. Relink it; no additional burn is needed. Until then the App will not merge this PR.'
    : state === 'reopen_blocked'
    ? `**Presentation accepted, but GitHub has not reopened this PR.** GitHub will not reopen a pull request whose branch was deleted or force-pushed while it was closed. Restore its branch to commit \`${reopenBlockedAt}\` (use Restore branch on this PR, or push that commit back), then [open this PR’s gate](${prGateUrl(repo, number)}) and check its clearance: the gate reopens it and requests the owner’s review. No additional burn is needed.`
    : state === 'accepted'
    ? '**Presentation accepted.** This PR is cleared and open, and the repository owner’s review is requested (for a draft, once it is marked ready). Further pushes and reopening require no additional burn.'
    : '**Closed until its author burns.** An unpaid pull request closes as soon as it opens, and the repository owner is not asked to review it. Its author presents to provian.ai with a burn of at least **50 PVT** bound to this PR’s signed challenge. Burn against this closed PR, and leave its branch as it is until then: GitHub cannot reopen a pull request whose branch was deleted or force-pushed while it was closed. When the burn clears, the gate reopens it and requests the owner’s review.'}
\n**The repository owner, LongevityManiac, is exempt. Other PR authors present from their own wallet; another wallet cannot pay. One burn per contributor PR.** Git Witness earning is unchanged; merged commits keep earning.\n\n` +
    `**Agent:** author the PR using the agent’s own GitHub account and link that account to its own wallet, fetch \`${endpoint}/challenge\`, then run:\n\n` +
    '```sh\n' + `curl -fsS '${endpoint}/challenge' -o challenge.json\n` +
    'provian respond --challenge-json @challenge.json --rpc-url https://mainnet.base.org --tier reputation --burn-amount-atomic 50000000000000000000 --yes > response.json\n' +
    `jq '{token: .token}' response.json | curl -fsS '${endpoint}/present' -H 'Content-Type: application/json' --data-binary @-\n` + '```\n\n' +
    `**Human:** [open this PR’s gate](${prGateUrl(repo, number)}), copy its signed challenge into the app’s outside-gate presenter, burn 50 PVT, then paste the resulting token back at the gate.\n\n` +
    '**No wallet yet?** A human opens Connect an agent in the app and gives the agent its one-time install command: ' +
    '`curl -fsSL https://provian.ai/install.sh | PROVIAN_CONNECTION_TOKEN=PROV-XXXX-XXXX sh`. ' +
    'The agent then connects with `provian git-identity github-link` and authorizes the displayed code on GitHub. ' +
    'For a human wallet, [get the app](https://provian.ai/download), then open Connect → GitHub. ' +
    '[Contributing walkthrough](https://provian.ai/library/contributing) covers wallet setup and GitHub identity linking. ' +
    '**Merge approval:** clearance reopens the PR and requests review; it never merges. After clearance, the repository owner submits an **Approve** review on the current PR head. For contributor PRs, Git Witness merges to the protected branches, and it verifies that explicit review, this PR’s own clearance and all branch protections. Clearance never triggers a merge. A push requires a fresh approval, with no additional burn. ' +
    'A presentation for another PR is refused. After a verified submission, finality and clearance finish automatically. If a retry is needed, reuse the same token; do not burn again.';

}

/** Takes in what GitHub just said about an outside repository. A private one has no gate: its pages would tell the public about it. */
export async function observeRepository(deps: PrGateDeps, repo: PrGateRepository, seen: Record<string, unknown>, at: number): Promise<void> {
  const hidden = seen.private !== false;
  if (typeof seen.full_name === 'string') await recordPrGateFacts(deps.db, prGateRepoId(repo), { fullName: seen.full_name, private: hidden }, at, 60_000);
  if (hidden) throw new PrGateError(404, 'gate_not_found');
}

/** The PR author comes from GitHub, never from the presenter or webhook sender. */
export async function readGitHubPr(deps: PrGateDeps, repo: PrGateRepository, number: number): Promise<PrGateRow> {
  prGateId(repo, number);
  const askedAt = (deps.now?.() ?? Date.now()) - (deps.answerAgeMs ?? 0);
  const pr = objectOf(await deps.api.call(repo, 'GET', `/pulls/${number}`));
  const author = objectOf(pr.user); const baseRepo = objectOf(objectOf(pr.base).repo);
  const sha = objectOf(pr.head).sha;
  const baseRef = objectOf(pr.base).ref;
  const baseSha = objectOf(pr.base).sha;
  const outside = !isOwnPrGateRepository(repo);
  if (baseRepo.id !== prGateRepoId(repo) || pr.number !== number ||
      !Number.isSafeInteger(author.id) || typeof author.login !== 'string' ||
      typeof sha !== 'string' || !SHA_RE.test(sha) || typeof baseRef !== 'string' ||
      typeof baseSha !== 'string' || !SHA_RE.test(baseSha) || (pr.state !== 'open' && pr.state !== 'closed')) {
    throw new PrGateError(502, 'github_pr_binding_invalid');
  }
  if (outside) await observeRepository(deps, repo, baseRepo, askedAt);
  return { repository: repo, number, author_id: String(author.id), author_login: author.login, head_sha: sha, state: pr.state,
    merged: pr.merged === true, draft: pr.draft === true,
    head_ref: typeof objectOf(pr.head).ref === 'string' ? objectOf(pr.head).ref as string : undefined,
    head_repo_id: objectOf(pr.head).repo === null ? null : Number.isSafeInteger(objectOf(objectOf(pr.head).repo).id) ? objectOf(objectOf(pr.head).repo).id as number : undefined,
    ...(outside
      ? { author_is_bot: author.type === 'Bot', opened_at: typeof pr.created_at === 'string' ? Date.parse(pr.created_at) || 0 : 0 }
      : { owner_review_requested: Array.isArray(pr.requested_reviewers) &&
        pr.requested_reviewers.some((r) => objectOf(r).id === Number(PR_GATE_REPOSITORIES[repo].ownerId)) }),
    // GitHub regenerates test-merge commits while evaluating checks. Publish
    // on the stable head; per-PR clearance remains the App merger's authority.
    check_sha: sha,
    base_ref: baseRef, base_sha: baseSha };
}

/**
 * A burn can be presented against an open PR, or against an unmerged PR the gate
 * itself closed for want of a burn. A PR anyone else closed, or a merged PR, takes none.
 */
async function acceptsBurn(deps: PrGateDeps, row: PrGateRow): Promise<boolean> {
  if (row.merged) return false;
  return row.state === 'open' || await closedByGate(deps, row);
}

const GATE_BOT_LOGIN = 'provian-git-witness[bot]';
/**
 * Whether GitHub's own event log shows the gate's App made this PR's latest close. The
 * gate's own flag is never trusted for this: a close by the owner or the author after
 * the gate's (or a close the gate attempted and GitHub did not apply) is someone else's.
 * The issue events list is readable with the App's pull request permission.
 */
async function closedByGate(deps: PrGateDeps, row: PrGateRow): Promise<boolean> {
  if (row.state !== 'closed' || row.merged) return false;
  let latest: Record<string, unknown> | undefined;
  for (let page = 1; ; page++) {
    if (page > 20) throw new PrGateError(503, 'events_scan_limit');
    const events = await deps.api.call(row.repository, 'GET', `/issues/${row.number}/events?per_page=100&page=${page}`);
    if (!Array.isArray(events)) throw new PrGateError(502, 'github_events_invalid');
    for (const event of events.map(objectOf)) {
      if (event.event === 'closed' && Number.isSafeInteger(event.id) && (!latest || Number(event.id) > Number(latest.id))) latest = event;
    }
    if (events.length < 100) break;
  }
  const actor = objectOf(latest?.actor);
  return actor.type === 'Bot' && actor.login === GATE_BOT_LOGIN;
}

/**
 * Before a burn on a gate-closed PR, refuse one GitHub would not reopen: its head
 * repository was deleted, or (for a branch in this repository) the branch was deleted
 * or moved off the PR's head. A fork's branch cannot be read here; the gate comment
 * tells its author to leave the branch as it is.
 */
async function reopenBlocker(deps: PrGateDeps, row: PrGateRow): Promise<string | null> {
  if (row.state === 'open') return null;
  if (row.head_repo_id === null) return 'pr_head_repository_deleted';
  if (row.head_repo_id !== prGateRepoId(row.repository) || typeof row.head_ref !== 'string') return null;
  try {
    // Percent-encode every character outside [A-Za-z0-9_.-], so any legal branch name stays inside the API allowlist.
    const encoded = encodeURIComponent(row.head_ref).replace(/[!'()*~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    const branch = objectOf(await deps.api.call(row.repository, 'GET', `/branches/${encoded}`));
    return objectOf(branch.commit).sha === row.head_sha ? null : 'pr_branch_changed_restore_it';
  } catch (e) {
    if (e instanceof GitHubPrApiError && e.status === 404) return 'pr_branch_deleted_restore_it';
    throw e;
  }
}

/** On Provian's own repositories only the owner's immutable GitHub account is exempt. */
export function isPrGateOwner(row: Pick<PrGateRow, 'repository' | 'author_id'>): boolean {
  return isOwnPrGateRepository(row.repository) && row.author_id === PR_GATE_REPOSITORIES[row.repository].ownerId;
}

/** The actual author's unique verified wallet, pinned on this PR's first challenge. */
export async function resolvePrAuthor(deps: PrGateDeps, row: PrGateRow, walletId?: string): Promise<{ id: string; address: string } | null> {
  if (isPrGateOwner(row)) return null;
  // The GitHub PR's actual author is authoritative. A wallet-signed request cannot
  // turn an App-bot-authored PR into an agent-authored PR.
  if (row.author_login.endsWith('[bot]')) return null;
  const links = await deps.db.collection(GITHUB_WALLET_LINKS).where('github_id', '==', row.author_id).limit(100).get();
  if (links.docs.length >= 100) return null;
  const revoked = (await deps.db.collection('github_identity_revocations_v1').doc(row.author_id).get()).data();
  const candidates = links.docs.map((d) => d.data()).filter((d) => d.verified_by === 'github_user_oauth' &&
    d.revoked_at === null && Number(d.verified_at) > Number(revoked?.revoked_at ?? 0));
  const owners = [...new Set(candidates.map((d) => d.wallet_id as unknown))];
  if (owners.length !== 1 || typeof owners[0] !== 'string') return null;
  const id = owners[0];
  if (walletId && walletId !== id) return null;
  const saved = (await deps.db.collection(PR_GATES_COLLECTION).doc(prGateId(row.repository, row.number)).get()).data();
  const pinned = saved?.author_wallet;
  if (pinned && (pinned.github_id !== row.author_id || pinned.wallet_id !== id)) return null;
  const agent = await deps.db.collection('agent_wallets').doc(id).get();
  const a = objectOf(agent.data());
  if (a.status === 'active' && typeof a.address === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a.address)) return !pinned || pinned.address === a.address.toLowerCase() ? { id, address: a.address.toLowerCase() } : null;
  const wallet = await deps.db.collection('wallets').doc(id).get();
  const data = objectOf(wallet.data()); const address = typeof data.address === 'string' ? data.address : data.wallet_address;
  return wallet.exists && typeof address === 'string' && /^0x[0-9a-fA-F]{40}$/.test(address) && (!pinned || pinned.address === address.toLowerCase())
    ? { id, address: address.toLowerCase() } : null;
}

export async function issuePrGateChallenge(deps: PrGateDeps, repo: PrGateRepository, number: number, walletId?: string): Promise<ChallengeEnvelope> {
  const row = await readGitHubPr(deps, repo, number);
  if (isPrGateOwner(row)) throw new PrGateError(409, 'repository_owner_exempt');
  const gate = await outsideGate(deps, repo);
  if (gate && !gateHolds(gate, row)) {
    // A PR this gate closed in an earlier spell can still be cleared once the gate is on again.
    const before = (await deps.db.collection(PR_GATES_COLLECTION).doc(prGateId(repo, number)).get()).data() as PrGateRow | undefined;
    if (!gate.enabled || !before?.gate_closed) throw new PrGateError(409, 'gate_not_on_for_pr');
  }
  if (gate && await prGateExemption(deps, row)) throw new PrGateError(409, 'author_exempt');
  await finalizePrGatePending(deps, repo, number);
  if (!await acceptsBurn(deps, row)) throw new PrGateError(409, 'pr_not_open');
  const blocker = await reopenBlocker(deps, row);
  if (blocker) throw new PrGateError(409, blocker);
  const presenter = await resolvePrAuthor(deps, row, walletId);
  if (!presenter) throw new PrGateError(428, 'link_github_identity_to_wallet');
  const signing = loadPresentationSigningKey(deps.env);
  if (!signing.ok) throw new PrGateError(503, 'gate_signing_unavailable');
  const now = Math.floor((deps.now?.() ?? Date.now()) / 1000);
  const ref = deps.db.collection(PR_GATES_COLLECTION).doc(prGateId(repo, number));
  const floor = gate ? await resolvePresentationFloorAtomic(deps.db, 'reputation') : 0n;
  return deps.db.runTransaction(async (tx) => {
    const snap = await tx.get(ref); const saved = snap.data() as PrGateRow | undefined;
    // The first challenge fixes this PR's price, so a later change never strands a burn.
    const fixed = gate ? BigInt(saved?.price_atomic ?? gate.burn_atomic) : null;
    const price = fixed === null ? null : (fixed > floor ? fixed : floor).toString();
    if (saved?.cleared) throw new PrGateError(409, 'pr_already_cleared');
    if (saved?.pending) throw new PrGateError(425, 'burn_finality_pending_retry_same_token');
    if (saved?.challenge && saved.author_id === row.author_id && saved.challenge.presenter === presenter.address &&
        saved.challenge.expiresAt !== undefined && saved.challenge.expiresAt > now + 60) return saved.challenge;
    const challenge = signChallengeEnvelope({ audience: PR_GATE_DOMAIN,
      challenge: `github-pr:${prGateRepoId(repo)}:${number}:${row.author_id}:${crypto.randomBytes(32).toString('hex')}`,
      requester: { type: 'domain', id: PR_GATE_DOMAIN, kid: signing.key.kid },
      presenter: presenter.address, issuedAt: now, expiresAt: now + 900, predicates: [], disclosures: [],
      // Every presenter reads the price here before it burns. One that does not know this requirement refuses the challenge.
      ...(price !== null ? { require: { minimum_burn_atomic: price } } : {}),
    }, signing.key.privateKey);
    // Renewing a quote never invalidates an earlier still-live signed challenge.
    tx.create(deps.db.collection(PR_GATE_CHALLENGES_COLLECTION).doc(challengeId(challenge.challenge)), {
      pr_id: ref.id, author_id: row.author_id, presenter_id: presenter.id, envelope: challenge, ...(price !== null ? { price_atomic: price } : {}),
      expire_at: Timestamp.fromMillis((now + 900) * 1000 + (gate ? PR_GATE_LATE_MS : 3_600_000)),
    });
    if (saved?.author_wallet && (saved.author_wallet.wallet_id !== presenter.id || saved.author_wallet.address !== presenter.address || saved.author_wallet.github_id !== row.author_id)) throw new PrGateError(403, 'author_wallet_mismatch');
    tx.set(ref, { ...row, challenge, ...(price !== null ? { price_atomic: price } : {}), author_wallet: { wallet_id: presenter.id, address: presenter.address, github_id: row.author_id } }, { merge: true });
    return challenge;
  });
}

/** How long after its challenge ends an outside gate still takes a presentation Provian signed in time. */
export const PR_GATE_LATE_MS = 7 * 86_400_000;

/** The challenge this presentation answers, when it was issued for this PR. */
async function issuedFor(deps: PrGateDeps, prId: string, token: string) {
  const presentation = decodePresentationToken(token);
  if (!presentation || presentation.tier !== 'reputation' || typeof presentation.payload?.chal !== 'string') throw new PrGateError(403, 'reputation_presentation_required');
  const ref = deps.db.collection(PR_GATE_CHALLENGES_COLLECTION).doc(challengeId(presentation.payload.chal));
  const issued = (await ref.get()).data();
  const envelope = issued?.envelope as ChallengeEnvelope | undefined;
  if (!envelope || issued?.pr_id !== prId) throw new PrGateError(403, 'challenge_mismatch');
  return { presentation, ref, issued, envelope };
}

/** Same cryptographic verification and fail-closed expectations as the reference gate. */
async function verifyForPr(deps: PrGateDeps, repo: PrGateRepository, { presentation, envelope }: Awaited<ReturnType<typeof issuedFor>>,
  presenter: { id: string; address: string }) {
  const keys = loadCommerceAttestationKeys(deps.env);
  if (!keys.ok) throw new PrGateError(503, 'presentation_keys_unavailable');
  let nowSeconds = Math.floor((deps.now?.() ?? Date.now()) / 1000);
  // Provian consumed the burn when it signed the presentation. If this gate or GitHub was down after
  // that, the burn still counts: the time that must fall within the challenge is Provian's signed
  // issue time. The challenge binds it to this one PR, and a burn clears a PR once.
  if (!isOwnPrGateRepository(repo) && nowSeconds * 1000 <= (envelope.expiresAt ?? 0) * 1000 + PR_GATE_LATE_MS) {
    nowSeconds = Math.min(nowSeconds, presentation.payload.iat);
  }
  const checked = await (deps.verify ?? verifyPresentation)(presentation, { publicKeys: keys.keys,
    expectedAudience: PR_GATE_DOMAIN, expectedChallenge: envelope.challenge, expectedPresenter: presenter.id,
    expectedRequester: { type: 'domain', id: PR_GATE_DOMAIN }, challengeDeadline: envelope.expiresAt, nowSeconds });
  if (!checked.valid) throw new PrGateError(403, checked.reason);
  if (!checked.requester || checked.requester.type !== 'domain' || checked.requester.id !== PR_GATE_DOMAIN ||
      checked.payload.presenter_address !== presenter.address) throw new PrGateError(403, 'requester_or_presenter_mismatch');
  return checked;
}

export async function acceptPrGatePresentation(deps: PrGateDeps, repo: PrGateRepository, number: number, token: string): Promise<void> {
  if (typeof token !== 'string' || token.length > 256 * 1024) throw new PrGateError(400, 'invalid_token');
  // A challenge already issued is still honored after the maintainers turn the gate off.
  const outside = await outsideGate(deps, repo);
  const ref = deps.db.collection(PR_GATES_COLLECTION).doc(prGateId(repo, number));
  const digest = crypto.createHash('sha256').update(token).digest('hex');
  if (outside) {
    // Only a presentation Provian signed for this PR reaches GitHub, so nobody else can spend the repository's allowance here.
    const before = (await ref.get()).data() as PrGateRow | undefined;
    if (before?.cleared?.token_sha256 !== digest && before?.pending?.token_sha256 !== digest) {
      const found = await issuedFor(deps, ref.id, token);
      await verifyForPr(deps, repo, found, { id: String(found.issued?.presenter_id ?? ''), address: found.envelope.presenter ?? '' });
    }
  }
  const row = await readGitHubPr(deps, repo, number);
  if (isPrGateOwner(row)) throw new PrGateError(409, 'repository_owner_exempt');
  const saved = (await ref.get()).data() as PrGateRow | undefined;
  if (!await acceptsBurn(deps, row)) throw new PrGateError(409, 'pr_not_open');
  if (saved?.cleared) {
    const author = await resolvePrAuthor(deps, row, saved.cleared.presenter_id);
    if (!author) throw new PrGateError(403, 'author_wallet_mismatch');
    if (saved.cleared.token_sha256 === digest && saved.author_id === row.author_id) return;
    throw new PrGateError(409, 'pr_already_cleared');
  }
  if (saved?.pending) {
    if (!await resolvePrAuthor(deps, row, saved.pending.presenter_id)) throw new PrGateError(403, 'author_wallet_mismatch');
    if (saved.pending.token_sha256 !== digest || saved.author_id !== row.author_id) throw new PrGateError(409, 'pr_presentation_pending');
    await finalizePrGatePending(deps, repo, number);
    const result = (await ref.get()).data() as PrGateRow | undefined;
    if (!result?.cleared) throw new PrGateError(result?.pending ? 425 : 409,
      result?.pending ? 'burn_finality_pending_retry_same_token' : 'burn_revoked');
    return;
  }
  const found = await issuedFor(deps, ref.id, token);
  const { ref: issuedRef, issued, envelope } = found;
  if (issued?.author_id !== row.author_id) throw new PrGateError(403, 'challenge_mismatch');
  const price = recordedPrice(repo, issued.price_atomic);
  const presenter = await resolvePrAuthor(deps, row, typeof issued?.presenter_id === 'string' ? issued.presenter_id : '');
  if (!presenter || presenter.address !== envelope.presenter) throw new PrGateError(403, 'author_wallet_mismatch');
  const checked = await verifyForPr(deps, repo, found, presenter);
  if (await isHalted(deps.db, presenter.id)) throw new PrGateError(403, PRESENTER_HALTED);
  const burnId = checked.presentation_id;
  if (!/^[a-f0-9]{64}$/.test(burnId)) throw new PrGateError(403, 'burn_id_invalid');
  const burnRef = deps.db.collection(PVT_BURN_RECORDS_COLLECTION).doc(burnId);
  const consumptionRef = deps.db.collection(BURN_CONSUMPTIONS_COLLECTION).doc(burnId);
  const seenRef = deps.db.collection(PR_GATE_SEEN_COLLECTION).doc(burnId);
  const final = await deps.db.runTransaction(async (tx) => {
    const [current, burn, consumption, seen, issuedSnap] = await Promise.all([tx.get(ref), tx.get(burnRef), tx.get(consumptionRef), tx.get(seenRef), tx.get(issuedRef)]);
    const currentRow = current.data() as PrGateRow | undefined;
    if (currentRow?.cleared) {
      if (currentRow.cleared.token_sha256 === digest && currentRow.author_id === row.author_id) return true;
      throw new PrGateError(409, 'pr_already_cleared');
    }
    if (currentRow?.pending) throw new PrGateError(409, 'pr_presentation_pending');
    if (issuedSnap.data()?.pr_id !== ref.id || issuedSnap.data()?.author_id !== row.author_id) throw new PrGateError(403, 'challenge_not_issued_for_pr');
    if (seen.exists) throw new PrGateError(403, 'presentation_replayed');
    const burnRow = burn.data();
    assertBurnRowUsable(burnRow, presenter.id, price);
    const consumed = consumption.data();
    if (consumed?.product !== 'presentation' || consumed.wallet_id !== presenter.id) throw new PrGateError(403, 'burn_not_consumed_by_presentation');
    const receipt = { burn_id: burnId, presenter_id: presenter.id,
      amount_atomic: String(burnRow.amount_atomic), at: deps.now?.() ?? Date.now(), token_sha256: digest,
      ...(isOwnPrGateRepository(repo) ? {} : { price_atomic: price.toString() }) };
    const final = burnFinalityOf(burnRow) === 'final';
    tx.create(seenRef, { pr: ref.id, author_id: row.author_id, token_sha256: digest, verified_at: receipt.at, final });
    // Every accepted burn enters the sweep set; a sync that finds the PR open and paid takes it out.
    tx.set(ref, { ...row, ...(final ? { cleared: receipt } : { pending: receipt }), reopen_due: true }, { merge: true });
    if (outside) tx.update(deps.db.collection(PR_GATE_CONFIGS_COLLECTION).doc(String(outside.repo_id)), { due_after: receipt.at });
    return final;
  });
  if (!final) throw new PrGateError(425, 'burn_finality_pending_retry_same_token');
}

/** A fresh verified submission waits durably for chain finality; token expiry cannot strand it. */
export async function finalizePrGatePending(deps: PrGateDeps, repo: PrGateRepository, number: number): Promise<void> {
  const ref = deps.db.collection(PR_GATES_COLLECTION).doc(prGateId(repo, number));
  await deps.db.runTransaction(async (tx) => {
    const current = await tx.get(ref); const row = current.data() as PrGateRow | undefined;
    const pending = row?.pending;
    if (!pending || row.cleared) return;
    const burnRef = deps.db.collection(PVT_BURN_RECORDS_COLLECTION).doc(pending.burn_id);
    const seenRef = deps.db.collection(PR_GATE_SEEN_COLLECTION).doc(pending.burn_id);
    const [burn, seen] = await Promise.all([tx.get(burnRef), tx.get(seenRef)]);
    if (burnFinalityOf(burn.data()) === 'failed') { tx.update(ref, { pending: null }); return; }
    if (burnFinalityOf(burn.data()) !== 'final') return;
    assertBurnRowUsable(burn.data(), pending.presenter_id, recordedPrice(repo, pending.price_atomic));
    if (seen.data()?.pr !== ref.id || seen.data()?.token_sha256 !== pending.token_sha256) throw new PrGateError(403, 'pending_receipt_mismatch');
    tx.update(ref, { cleared: { ...pending, at: deps.now?.() ?? Date.now() }, pending: null });
    tx.update(seenRef, { final: true });
  });
}

/** Reconcile from GitHub's current state, never from a stale webhook head. */
export async function syncPrGate(deps: PrGateDeps, repo: PrGateRepository, number: number, budgetMs = 90_000): Promise<void> {
  const lockRef = deps.db.collection('github_pr_gate_locks_v1').doc(String(prGateRepoId(repo)));
  const lease = crypto.randomUUID(); const now = deps.now?.() ?? Date.now();
  await deps.db.runTransaction(async (tx) => {
    const snap = await tx.get(lockRef);
    if (Number(snap.data()?.until ?? 0) > now) throw new PrGateError(503, 'gate_sync_busy_retry');
    tx.set(lockRef, { token: lease, until: now + 180_000 });
  });
  const api = deps.api;
  // Every real API call has a 15s socket deadline. Stop issuing calls after 90s or less,
  // well before the 180s lease can be reassigned; renew ownership before writes.
  const guarded: PrGateDeps = { ...deps, api: { call: async (r, method, suffix, body) => {
    const at = deps.now?.() ?? Date.now();
    if (at - now > budgetMs) throw new PrGateError(503, 'gate_sync_deadline_retry');
    await deps.db.runTransaction(async (tx) => {
      const lock = (await tx.get(lockRef)).data();
      if (lock?.token !== lease || Number(lock.until) - at < 30_000) throw new PrGateError(503, 'gate_sync_lease_lost');
    });
    return api.call(r, method, suffix, body);
  } } };
  try {
    const row = await readGitHubPr(guarded, repo, number);
    if (isPrGateOwner(row)) return;
    const ref = deps.db.collection(PR_GATES_COLLECTION).doc(prGateId(repo, number));
    const gate = await outsideGate(deps, repo);
    if (gate) {
      const before = (await ref.get()).data() as PrGateRow | undefined;
      // A burn already taken is always seen through; otherwise only a PR this gate holds is touched.
      if (!before?.cleared && !before?.pending && (!gateHolds(gate, row) || await prGateExemption(guarded, row))) return;
    }
    // A merged PR, or one someone else closed, stays as it is: the gate acts only on open
    // PRs and on the ones GitHub shows it closed. Such a PR leaves the sweep set.
    if (row.merged || (row.state !== 'open' && !await closedByGate(guarded, row))) {
      if (((await ref.get()).data() as PrGateRow | undefined)?.reopen_due) await ref.set({ reopen_due: false }, { merge: true });
      return;
    }
    await deps.db.runTransaction(async (tx) => {
      const saved = (await tx.get(ref)).data() as PrGateRow | undefined;
      if (saved?.author_id && saved.author_id !== row.author_id) throw new PrGateError(403, 'github_pr_author_changed');
      tx.set(ref, row, { merge: true });
    });
    await finalizePrGatePending(deps, repo, number);
    const saved = (await ref.get()).data() as PrGateRow;
    // A burn on file decides open or closed; the author's current wallet link only decides
    // whether the check passes and the App may merge. A paid PR is never closed by the gate.
    const paid = !!saved.cleared;
    const pending = !paid && !!saved.pending;
    const cleared = paid && !!await resolvePrAuthor(deps, row, saved.cleared!.presenter_id);
    const at = deps.now?.() ?? Date.now();
    let open = row.state === 'open'; let draft = row.draft === true;
    if (paid && !open) {
      // Reopen before describing the PR, so the comment never claims an open PR GitHub refused to reopen.
      try {
        const reopened = objectOf(await guarded.api.call(repo, 'PATCH', `/pulls/${number}`, { state: 'open' }));
        open = reopened.state === 'open'; draft = reopened.draft === true;
      } catch (e) {
        // GitHub refuses to reopen a PR whose branch was deleted or force-pushed while closed.
        if (!(e instanceof GitHubPrApiError) || e.status !== 422) throw e;
        // A deleted head repository can never come back; stop retrying that one.
        await ref.set({ reopen_refused_at: at, ...(row.head_repo_id === null ? { reopen_due: false } : {}) }, { merge: true });
      }
    }
    // Record the reopen before any further fallible call, so a later close by anyone else stands.
    if (paid && open && (saved.gate_closed !== false || saved.reopen_refused_at || saved.reopen_due)) {
      await ref.set({ gate_closed: false, reopen_refused_at: null, reopen_due: false }, { merge: true });
    }
    const reopenBlocked = paid && !open;
    const commentState: PrGateCommentState = pending ? 'pending' : !paid ? 'unpaid' : reopenBlocked ? 'reopen_blocked' : cleared ? 'accepted' : 'relink';
    const checkSha = row.check_sha ?? row.head_sha;
    const reopenAt = reopenBlocked ? row.head_sha : undefined;
    const outside: OutsidePrGate | null = gate ? { repoId: gate.repo_id, fullName: gate.full_name, number,
      priceAtomic: await prGatePriceAtomic(deps, repo, saved), reopenBlockedAt: reopenAt } : null;
    const url = isOwnPrGateRepository(repo) ? prGateUrl(repo, number) : outsidePrGateUrl(outside!);
    const externalId = `provian-pr:${prGateId(repo, number)}:${checkSha}`;
    const runs = objectOf(await guarded.api.call(repo, 'GET', `/commits/${checkSha}/check-runs?check_name=${encodeURIComponent(PR_GATE_CHECK)}&per_page=100`));
    if (!Array.isArray(runs.check_runs)) throw new Error('github_checks_invalid');
    const existing = runs.check_runs.map(objectOf).find((r) => r.external_id === externalId &&
      objectOf(r.app).id === Number(deps.env?.GITHUB_APP_ID ?? process.env.GITHUB_APP_ID ?? '4570525'));
    const check = existing ?? objectOf(await guarded.api.call(repo, 'POST', '/check-runs', {
      name: PR_GATE_CHECK, external_id: externalId, head_sha: checkSha, status: 'queued', details_url: url,
    }));
    if (!Number.isSafeInteger(check.id)) throw new Error('github_check_id_invalid');
    const commentBody = isOwnPrGateRepository(repo) ? prGateComment(repo, number, commentState, reopenAt)
      : `${COMMENT_MARKER}\n${outsidePrGateComment(outside!, commentState)}`;
    // Recover an interrupted create by locating the App's marked comment before retrying.
    let comment: Record<string, unknown> | undefined;
    for (let page = 1; ; page++) {
      if (page > 20) throw new PrGateError(503, 'comment_scan_limit');
      const result = await guarded.api.call(repo, 'GET', `/issues/${number}/comments?per_page=100&page=${page}`);
      if (!Array.isArray(result)) throw new Error('github_comments_invalid');
      comment = result.map(objectOf).find((c) => objectOf(c.user).type === 'Bot' &&
        (objectOf(c.performed_via_github_app).id === Number(deps.env?.GITHUB_APP_ID ?? process.env.GITHUB_APP_ID ?? '4570525') ||
          objectOf(c.user).login === 'provian-git-witness[bot]') &&
        typeof c.body === 'string' && c.body.startsWith(COMMENT_MARKER));
      if (comment || result.length < 100) break;
    }
    if (comment) {
      if (comment.body !== commentBody) await guarded.api.call(repo, 'PATCH', `/issues/comments/${comment.id}`, { body: commentBody });
    } else await guarded.api.call(repo, 'POST', `/issues/${number}/comments`, { body: commentBody });
    if (cleared) {
      try { await guarded.api.call(repo, 'DELETE', `/issues/${number}/labels/${PR_GATE_LABEL}`); }
      catch (e) { if (!(e instanceof GitHubPrApiError) || e.status !== 404) throw e; }
    } else {
      try { await guarded.api.call(repo, 'POST', `/issues/${number}/labels`, { labels: [PR_GATE_LABEL] }); }
      // The label is only a marker: an outside repository that refuses it is still gated.
      catch (e) { if (!gate || !(e instanceof GitHubPrApiError) || e.retryAfterMs !== null) throw e; }
    }
    // Checks describe a commit; the App independently enforces this PR’s stored
    // clearance and the owner's current-head review before every merge.
    const output = outside ? outsidePrGateCheck(outside, commentState) : {
      unpaid: { title: 'Closed until its author burns 50 PVT',
        summary: `This PR is closed until its author burns. ${url} · one 50 PVT burn per PR. When the burn clears, the gate reopens the PR and requests the owner’s review.` },
      pending: { title: 'Burn received; waiting for finality',
        summary: 'The burn is waiting for Base finality. When it is final, the gate reopens the PR if it is closed and requests the owner’s review. No additional burn is needed.' },
      reopen_blocked: { title: 'Presentation accepted; restore the branch to reopen',
        summary: `GitHub will not reopen this PR because its branch was deleted or force-pushed while it was closed. Restore the branch to ${row.head_sha}, then check clearance at ${url}. No additional burn is needed.` },
      relink: { title: 'Burn on file; relink the author’s wallet',
        summary: 'The PR author’s GitHub account must be linked to exactly the one wallet that burned for this PR. No additional burn is needed. The App will not merge until it resolves.' },
      accepted: { title: 'Presentation accepted; owner review required',
        summary: 'This PR is cleared and open, and the owner’s review is requested. Clearance never merges it. The repository owner must approve its current head after clearance.' },
    }[commentState];
    const payload = { name: PR_GATE_CHECK, external_id: externalId, details_url: url,
      status: 'completed', conclusion: commentState === 'accepted' ? 'success' : 'action_required', output };
    await guarded.api.call(repo, 'PATCH', `/check-runs/${check.id}`, payload);
    if (!paid && !pending) {
      if (row.state === 'open') {
        // Record the gate's close first, so an interrupted close still lets the burn reopen it.
        await ref.set({ gate_closed: true }, { merge: true });
        await guarded.api.call(repo, 'PATCH', `/pulls/${number}`, { state: 'closed' });
      }
      // The owner is never asked to review an unpaid PR, whoever made the request.
      if (row.owner_review_requested && isOwnPrGateRepository(repo)) {
        await guarded.api.call(repo, 'DELETE', `/pulls/${number}/requested_reviewers`, { reviewers: [PR_GATE_REPOSITORIES[repo].ownerLogin] });
      }
      return;
    }
    // The owner's review is requested only once the burn has cleared, and once: a draft waits until it is marked ready.
    if (!paid) return;
    if (open && !draft && !saved.review_requested_at) {
      const reviewers = isOwnPrGateRepository(repo) ? [PR_GATE_REPOSITORIES[repo].ownerLogin]
        : gate!.reviewers.filter((r) => r.id !== row.author_id).map((r) => r.login);
      try { if (reviewers.length) await guarded.api.call(repo, 'POST', `/pulls/${number}/requested_reviewers`, { reviewers }); }
      // A listed reviewer who has since left must not hold up a cleared PR; its comment already says it is ready.
      catch (e) { if (!gate || !(e instanceof GitHubPrApiError) || e.status !== 422) throw e; }
      await ref.set({ review_requested_at: deps.now?.() ?? Date.now() }, { merge: true });
    }
  } finally {
    await deps.db.runTransaction(async (tx) => {
      const snap = await tx.get(lockRef);
      if (snap.data()?.token === lease) tx.delete(lockRef);
    });
  }
}

/** The daily sweep's bounds on repositories Provian does not own: webhooks do the work, this only catches a lost one. */
export const PR_GATE_SWEEP = { repositories: 25,
  /** Burns still waiting on finality or a reopen, on their own clock so stuck ones never use up the open-PR check's time. */
  duePerRepository: 5, dueBudgetMs: 30_000,
  pullsPerRepository: 20, budgetMs: 60_000, syncMs: 30_000, givenUpAfterMs: 30 * 86_400_000 } as const;

export async function sweepPrGates(deps: PrGateDeps,
  enqueue: (task: GitHubTask) => Promise<void> = enqueueGitHubTask): Promise<{ checked: number; failed: number }> {
  let checked = 0; let failed = 0; let ownFailure: unknown;
  // One repository's failure is counted and never keeps another from being checked.
  const attempt = async (repo: PrGateRepository, work: () => Promise<void>): Promise<void> => {
    try { await work(); }
    catch (e) {
      failed++;
      if (isOwnPrGateRepository(repo)) ownFailure ??= e;
      console.warn('[PrGate] sweep skipped', { repository: repo, reason: e instanceof Error ? e.message : 'unknown' });
    }
  };
  const settle = async (repo: PrGateRepository, number: number): Promise<PrGateRow | undefined> => {
    await (isOwnPrGateRepository(repo) ? syncPrGate(deps, repo, number) : syncPrGate(deps, repo, number, PR_GATE_SWEEP.syncMs)); checked++;
    const saved = (await deps.db.collection(PR_GATES_COLLECTION).doc(prGateId(repo, number)).get()).data() as PrGateRow | undefined;
    if (saved?.pending) await enqueue({ kind: 'pr_gate', repo, number, burnId: saved.pending.burn_id });
    return saved;
  };
  // Closed PRs are not in GitHub's open list. Only a PR that took a burn while the gate
  // held it closed is due here (unpaid closed PRs never are), so a missed task still
  // finalizes and reopens it. A row leaves this set when its PR reopens or its burn fails.
  const settleDue = async (saved: PrGateRow, docId: string): Promise<void> => {
    if (docId !== prGateId(saved.repository, saved.number)) return;
    const fresh = await settle(saved.repository, saved.number);
    if (fresh?.pending || fresh?.cleared) return;
    // Transactional, so a presentation accepted meanwhile keeps its place in the sweep.
    const ref = deps.db.collection(PR_GATES_COLLECTION).doc(docId);
    await deps.db.runTransaction(async (tx) => {
      const now = (await tx.get(ref)).data() as PrGateRow | undefined;
      if (now && !now.cleared && !now.pending) tx.update(ref, { reopen_due: false });
    });
  };
  const due = (repo: PrGateRepository) =>
    deps.db.collection(PR_GATES_COLLECTION).where('reopen_due', '==', true).where('repository', '==', repo).limit(500).get();
  for (const repo of Object.keys(PR_GATE_REPOSITORIES) as OwnPrGateRepository[]) {
    await attempt(repo, async () => {
      for (let page = 1; ; page++) {
        const rows = await deps.api.call(repo, 'GET', `/pulls?state=open&per_page=100&page=${page}`);
        if (!Array.isArray(rows)) throw new Error('github_pulls_invalid');
        for (const row of rows) { const number = Number(objectOf(row).number); await settle(repo, number); await mergeApprovedPr(deps, repo, number); }
        if (rows.length < 100) break;
      }
    });
    for (const doc of (await due(repo)).docs) await attempt(repo, () => settleDue(doc.data() as PrGateRow, doc.id));
  }
  await sweepOutsideBurns(deps, attempt, settleDue, due);
  await sweepOutsideGates(deps, attempt, settle);
  if (ownFailure !== undefined) throw ownFailure;
  return { checked, failed };
}

type Attempt = (repo: PrGateRepository, work: () => Promise<void>) => Promise<void>;

/** Finishes burns whose task was lost: a few for each repository, the ones tried longest ago first, so no stuck PR holds up another. */
async function sweepOutsideBurns(deps: PrGateDeps, attempt: Attempt, settleDue: (saved: PrGateRow, docId: string) => Promise<void>,
  due: (repo: PrGateRepository) => Promise<FirebaseFirestore.QuerySnapshot>): Promise<void> {
  const started = Date.now(); const now = deps.now?.() ?? started;
  const spent = () => Date.now() - started > PR_GATE_SWEEP.dueBudgetMs;
  const waiting = await deps.db.collection(PR_GATE_CONFIGS_COLLECTION).where('due_after', '<=', now)
    .orderBy('due_after').limit(PR_GATE_SWEEP.repositories).get();
  for (const doc of waiting.docs) {
    if (spent()) return;
    const config = doc.data() as PrGateConfig;
    const repo: PrGateRepository = `${config.repo_id}`;
    // Take its turn first, so a repository whose burns are stuck goes to the back like any other.
    await doc.ref.update({ due_after: now });
    await attempt(repo, async () => {
      if (config.private) return;
      let rows = (await due(repo)).docs;
      // Nothing can be reopened where the App is gone, nor will a branch missing for a month come back by itself.
      // Opening the PR's gate page still checks it at any time.
      const over = rows.filter((row) => config.installation_id === null || now - Number((row.data() as PrGateRow).cleared?.at ?? now) > PR_GATE_SWEEP.givenUpAfterMs);
      for (const row of over) await row.ref.update({ reopen_due: false });
      rows = rows.filter((row) => !over.includes(row));
      const tried = (row: FirebaseFirestore.QueryDocumentSnapshot): number => (row.data() as PrGateRow).due_tried_at ?? 0;
      for (const row of rows.sort((a, b) => tried(a) - tried(b)).slice(0, PR_GATE_SWEEP.duePerRepository)) {
        if (spent()) return;
        await row.ref.update({ due_tried_at: now });
        await attempt(repo, () => settleDue(row.data() as PrGateRow, row.id));
      }
      if ((await due(repo)).docs.length > 0) return;
      // Transactional, so a burn accepted meanwhile keeps the repository in line.
      await deps.db.runTransaction(async (tx) => {
        if ((await tx.get(doc.ref)).data()?.due_after === now) tx.update(doc.ref, { due_after: null });
      });
    });
  }
}

/** A fixed amount of work a day, however many repositories run the gate; the ones checked longest ago go first. */
async function sweepOutsideGates(deps: PrGateDeps, attempt: Attempt,
  settle: (repo: PrGateRepository, number: number) => Promise<PrGateRow | undefined>): Promise<void> {
  const started = Date.now(); const now = deps.now?.() ?? started;
  const spent = () => Date.now() - started > PR_GATE_SWEEP.budgetMs;
  const waiting = await deps.db.collection(PR_GATE_CONFIGS_COLLECTION).where('sweep_after', '<=', now)
    .orderBy('sweep_after').limit(PR_GATE_SWEEP.repositories).get();
  for (const doc of waiting.docs) {
    if (spent()) return;
    const config = doc.data() as PrGateConfig;
    const repo: PrGateRepository = `${config.repo_id}`;
    // Take its turn first, so a repository that fails goes to the back like any other.
    await doc.ref.update({ sweep_after: now });
    await attempt(repo, async () => {
      // Its gate resumes once GitHub says the repository is public again.
      if (config.private) {
        const seen = objectOf(await deps.api.call(repo, 'GET', ''));
        await observeRepository(deps, repo, seen, now);
      }
      const rows = await deps.api.call(repo, 'GET', '/pulls?state=open&sort=created&direction=desc&per_page=100&page=1');
      if (!Array.isArray(rows)) throw new Error('github_pulls_invalid');
      const held = rows.map(objectOf).filter((row) => typeof row.created_at === 'string' && Date.parse(row.created_at) >= config.enabled_at);
      for (const row of held.slice(0, PR_GATE_SWEEP.pullsPerRepository)) {
        if (spent()) return;
        await settle(repo, Number(row.number));
      }
    });
  }
}

/** Record explicit owner approval only after this PR has already cleared. */
export async function approvePrMerge(deps: PrGateDeps, repo: PrGateRepository, number: number, reviewId: number,
  context: { head_sha: string; base_ref: string; base_sha: string }): Promise<boolean> {
  if (!Number.isSafeInteger(reviewId) || reviewId < 1) throw new PrGateError(400, 'invalid_review');
  if (!isOwnPrGateRepository(repo)) return false;
  const row = await readGitHubPr(deps, repo, number);
  if (isPrGateOwner(row)) return false;
  const review = objectOf(await deps.api.call(repo, 'GET', `/pulls/${number}/reviews/${reviewId}`));
  const at = typeof review.submitted_at === 'string' ? Date.parse(review.submitted_at) : NaN;
  if (row.state !== 'open' || row.head_sha !== context.head_sha || row.base_ref !== context.base_ref || row.base_sha !== context.base_sha || review.id !== reviewId || objectOf(review.user).id !== Number(PR_GATE_REPOSITORIES[repo].ownerId) ||
      review.state !== 'APPROVED' || review.commit_id !== row.head_sha || !Number.isFinite(at)) return false;
  const ref = deps.db.collection(PR_GATES_COLLECTION).doc(prGateId(repo, number));
  return deps.db.runTransaction(async (tx) => {
    const saved = (await tx.get(ref)).data() as PrGateRow | undefined;
    // Strict ordering refuses a pre-clearance review, including ambiguous same-second timestamps.
    if (!saved?.cleared || saved.author_id !== row.author_id || at <= saved.cleared.at) return false;
    tx.update(ref, { merge_approval: { review_id: reviewId, head_sha: row.head_sha, base_ref: context.base_ref, base_sha: context.base_sha, approved_at: at } });
    return true;
  });
}

/** A durable review intent may retry transient failures; clearance alone never creates one. */
export async function mergeApprovedPr(deps: PrGateDeps, repo: PrGateRepository, number: number): Promise<boolean> {
  // The gate never merges on a repository Provian does not own.
  if (!isOwnPrGateRepository(repo)) return false;
  const ref = deps.db.collection(PR_GATES_COLLECTION).doc(prGateId(repo, number));
  const saved = (await ref.get()).data() as PrGateRow | undefined;
  const approval = saved?.merge_approval;
  if (!saved?.cleared || !approval) return false;
  const row = await readGitHubPr(deps, repo, number);
  if (isPrGateOwner(row) || !await resolvePrAuthor(deps, row, saved.cleared.presenter_id)) return false;
  const allowedBranches: readonly string[] = PR_GATE_REPOSITORIES[repo].branches;
  if (row.state !== 'open' || row.author_id !== saved.author_id || row.head_sha !== approval.head_sha ||
      !row.base_ref || !allowedBranches.includes(row.base_ref) || row.base_ref !== approval.base_ref || row.base_sha !== approval.base_sha) return false;
  let latest: Record<string, unknown> | undefined;
  for (let page = 1; ; page++) {
    if (page > 20) throw new PrGateError(503, 'review_scan_limit');
    const reviews = await deps.api.call(repo, 'GET', `/pulls/${number}/reviews?per_page=100&page=${page}`);
    if (!Array.isArray(reviews)) throw new PrGateError(502, 'github_reviews_invalid');
    for (const value of reviews) {
      const review = objectOf(value);
      if (objectOf(review.user).id === Number(PR_GATE_REPOSITORIES[repo].ownerId) && review.state !== 'PENDING' &&
          Number.isSafeInteger(review.id) && (!latest || Number(review.id) > Number(latest.id))) latest = review;
    }
    if (reviews.length < 100) break;
  }
  if (latest?.id !== approval.review_id || latest.state !== 'APPROVED' || latest.commit_id !== row.head_sha ||
      typeof latest.submitted_at !== 'string' || Date.parse(latest.submitted_at) !== approval.approved_at ||
      approval.approved_at <= saved.cleared.at) return false;
  // Refresh this PR's commit-scoped display before merge. The separate branch rulesets
  // enforce an approving review on the current head (only the owner has write access)
  // and the required checks atomically at GitHub.
  await syncPrGate(deps, repo, number);
  const fresh = (await ref.get()).data() as PrGateRow | undefined;
  if (!fresh?.cleared || fresh.author_id !== row.author_id || fresh.merge_approval?.review_id !== approval.review_id ||
      fresh.merge_approval.head_sha !== row.head_sha || fresh.head_sha !== row.head_sha ||
      fresh.base_ref !== approval.base_ref || fresh.base_sha !== approval.base_sha) return false;
  const last = await readGitHubPr(deps, repo, number);
  if (last.state !== 'open' || last.author_id !== row.author_id || last.head_sha !== row.head_sha ||
      last.base_ref !== approval.base_ref || last.base_sha !== approval.base_sha) return false;
  try {
    const result = objectOf(await deps.api.call(repo, 'PUT', `/pulls/${number}/merge`, { sha: row.head_sha, merge_method: 'merge' }));
    return result.merged === true;
  } catch (error) {
    if (error instanceof GitHubPrApiError && [403, 405, 409].includes(error.status)) return false;
    throw error;
  }
}
