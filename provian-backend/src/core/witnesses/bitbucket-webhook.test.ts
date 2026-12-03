import { createProvenAuthorMapping } from './__test-helpers__/prove-identity';
import { createVerifiedAuthorMapping, normalizeAuthorKey } from '../agent-attribution/author-mappings';
/**
 * bitbucket-webhook handler tests. Mirrors gitlab-webhook.test.ts / the GitHub
 * suite: covers the status-code matrix and the security invariants -
 * verify-before-parse (a bad X-Hub-Signature returns 401 and never reaches the
 * install lookup), HMAC compare over the raw body, idempotency on retry,
 * synthesize-or-drop, and the cross-witness corroboration emission.
 */

import crypto from 'crypto';
import {
  handleBitbucketWebhook,
  verifyBitbucketSignature,
  synthesizeFromBitbucketPayload,
  checkAndMarkDelivery,
  normalizeRepoUuid,
} from './bitbucket-webhook';
import { makeCorroborationTargetDocs, makeMeterActKeyDoc } from '../../__test-helpers__/pe-doc-fixtures';
import type { BitbucketAppConfig } from './bitbucket-app-config';
import { createServiceInstall, revokeOwnedServiceInstalls } from './service-installs';
import { makeWitnessFakeDeps, type WitnessStagedAct } from './__test-helpers__/witness-fake-deps';
import * as forgeConfirmation from './forge-commit-confirmation';
import * as refHeads from './bitbucket-ref-heads';

// Every delivery now asks the provider whether its commit exists. These suites
// cover the receiver's other invariants, so the provider confirms by default;
// forge-commit-confirmation.test.ts drives every provider answer, with its RED
// controls, through the real confirmation code.
// Bitbucket's commit graph is never asked here (no network). Every repository has a
// recorded heads snapshot, and the graph answers that each push introduced exactly its
// tip, authored as `graphAuthors` says (default: the mapped fixture author).
// forge-commit-once.test.ts drives the real graph question and the heads record.
let confirmSpy: jest.SpiedFunction<typeof forgeConfirmation.confirmForgeCommits>;
let introducedSpy: jest.SpiedFunction<typeof forgeConfirmation.fetchBitbucketIntroducedCommits>;
let headsSpy: jest.SpiedFunction<typeof refHeads.readBitbucketRefHeads>;
const graphAuthors = new Map<string, Record<string, unknown>>();
beforeEach(() => {
  graphAuthors.clear();
  confirmSpy = jest.spyOn(forgeConfirmation, 'confirmForgeCommits')
    .mockResolvedValue({ status: 'confirmed', optionalConfirmed: [] });
  introducedSpy = jest.spyOn(forgeConfirmation, 'fetchBitbucketIntroducedCommits')
    .mockImplementation(async (_repo, query) => ({
      status: 'listed', complete: true, next: null,
      commits: [{ sha: query.newSha, body: { hash: query.newSha, author: graphAuthors.get(query.newSha) ?? { raw: 'Author <author@example.com>' } } }],
    }));
  headsSpy = jest.spyOn(refHeads, 'readBitbucketRefHeads').mockImplementation(async (_db, projectPath, repoUuid) => ({
    schema_version: 'bitbucket-ref-heads/v1', project_path: projectPath, repo_uuid: repoUuid,
    snapshot_heads: [], snapshot_at_ms: 0, snapshot_source: 'registration_ssh', heads: [], covered: {}, covered_direct: {}, updated_at_ms: 0,
  }));
});
afterEach(() => {
  confirmSpy.mockRestore();
  introducedSpy.mockRestore();
  headsSpy.mockRestore();
});

/** A registration that proved control of the project by deploy key (what the registration route records). */
const PROVEN = { method: 'deploy_key', key_fingerprint: 'SHA256:' + 'A'.repeat(43), verified_at: 1, project_path: 'workspace/repo' } as const;

// PE METER (2026-10-03): the shared forge-witness fake (see its header). `enqueued` lists the acts
// the relay STAGED in their chain-tip transaction (`meter_relay_acts_v1` intakes: identity + the
// PE's pricing projection) — the relay keeps no readable PE, and enqueueing one throws.
function makeFakeDeps(): {
  deps: any;
  store: Map<string, Map<string, Record<string, unknown>>>;
  enqueued: WitnessStagedAct[];
} {
  return makeWitnessFakeDeps();
}

function mapFixtureAuthor(db: Parameters<typeof createVerifiedAuthorMapping>[0],
  scope = 'workspace/repo', wallet = 'user_1') {
  return createProvenAuthorMapping(db, {
    provider: 'bitbucket', forgeAccountId: scope, sourceOwnerWalletId: wallet,
    agentWalletId: wallet, agentId: wallet, agentAddress: '0x1',
    authorKey: normalizeAuthorKey({ type: 'email', value: 'author@example.com' })!,
  });
}

const SECRET = 'bitbucket-webhook-secret-at-least-32-characters';
const CONFIG_ENABLED: BitbucketAppConfig = { enabled: true, webhookSecret: SECRET, baseUrl: null };
const CONFIG_DISABLED: BitbucketAppConfig = { enabled: false, webhookSecret: null, baseUrl: null };

const REPO_UUID_BRACED = '{9970a9b6-2d86-413f-8555-da8e1ac0e542}';
const REPO_UUID = normalizeRepoUuid(REPO_UUID_BRACED); // '9970a9b6-...'
const PUSH_SHA = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const MERGE_SHA = 'def456def456def456def456def456def456def4';

function sign(rawBody: string, secret: string = SECRET): string {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

function makePushPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    push: {
      changes: [
        {
          new: { type: 'branch', name: 'main', target: { hash: PUSH_SHA, author: { raw: 'Author <author@example.com>' } } },
          old: { type: 'branch', name: 'main' },
          commits: [{ hash: PUSH_SHA, message: 'do the thing' }],
          closed: false,
        },
      ],
    },
    repository: { uuid: REPO_UUID_BRACED, full_name: 'workspace/repo' },
    ...overrides,
  };
}

function makePrMergedPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pullrequest: {
      id: 7,
      state: 'MERGED',
      merge_commit: { hash: MERGE_SHA },
      destination: { branch: { name: 'main' } },
    },
    repository: { uuid: REPO_UUID_BRACED, full_name: 'workspace/repo' },
    ...overrides,
  };
}

// =============================================================================
// verifyBitbucketSignature
// =============================================================================

describe('verifyBitbucketSignature', () => {
  it('accepts a correct HMAC signature over the raw body', () => {
    const raw = JSON.stringify(makePushPayload());
    expect(verifyBitbucketSignature(raw, sign(raw), SECRET)).toBe(true);
  });
  it('rejects a tampered body', () => {
    const raw = JSON.stringify(makePushPayload());
    const sig = sign(raw);
    expect(verifyBitbucketSignature(raw + ' ', sig, SECRET)).toBe(false);
  });
  it('rejects a missing or malformed header', () => {
    const raw = JSON.stringify(makePushPayload());
    expect(verifyBitbucketSignature(raw, undefined, SECRET)).toBe(false);
    expect(verifyBitbucketSignature(raw, 'sha1=deadbeef', SECRET)).toBe(false);
    expect(verifyBitbucketSignature(raw, 'sha256=nothex!!', SECRET)).toBe(false);
  });
  it('does not throw on a length-mismatched digest (false uniformly)', () => {
    const raw = JSON.stringify(makePushPayload());
    expect(() => verifyBitbucketSignature(raw, 'sha256=abcd', SECRET)).not.toThrow();
    expect(verifyBitbucketSignature(raw, 'sha256=abcd', SECRET)).toBe(false);
  });
});

// =============================================================================
// synthesizeFromBitbucketPayload
// =============================================================================

describe('synthesizeFromBitbucketPayload', () => {
  it('synthesizes repo:push into service:bitbucket_push', () => {
    const out = synthesizeFromBitbucketPayload('repo:push', makePushPayload());
    expect(out).not.toBeNull();
    expect(out!.actionType).toBe('service:bitbucket_push');
    expect(out!.commitSha).toBe(PUSH_SHA);
    expect(out!.description).toContain('workspace/repo/main');
    expect(out!.metadata.commit_sha).toBe(PUSH_SHA);
    expect(out!.metadata.repo_uuid).toBe(REPO_UUID);
    expect(out!.metadata.branch).toBe('main');
  });

  it('synthesizes pullrequest:fulfilled into service:bitbucket_pr_merged', () => {
    const out = synthesizeFromBitbucketPayload('pullrequest:fulfilled', makePrMergedPayload());
    expect(out).not.toBeNull();
    expect(out!.actionType).toBe('service:bitbucket_pr_merged');
    expect(out!.commitSha).toBe(MERGE_SHA);
    expect(out!.description).toContain('PR #7');
    expect(out!.metadata.pr_id).toBe(7);
  });

  it('returns null for an unsupported event key', () => {
    expect(synthesizeFromBitbucketPayload('issue:created', makePushPayload())).toBeNull();
  });

  it('returns null for a branch-delete push (closed change, no new)', () => {
    const out = synthesizeFromBitbucketPayload('repo:push', {
      push: { changes: [{ new: null, old: { type: 'branch', name: 'main' }, closed: true }] },
      repository: { uuid: REPO_UUID_BRACED, full_name: 'workspace/repo' },
    });
    expect(out).toBeNull();
  });

  it('returns null for a PR that is not merged', () => {
    const out = synthesizeFromBitbucketPayload(
      'pullrequest:fulfilled',
      makePrMergedPayload({
        pullrequest: { id: 7, state: 'OPEN', destination: { branch: { name: 'main' } } },
      }),
    );
    expect(out).toBeNull();
  });

  it('is deterministic', () => {
    const a = synthesizeFromBitbucketPayload('repo:push', makePushPayload());
    const b = synthesizeFromBitbucketPayload('repo:push', makePushPayload());
    expect(a!.description).toBe(b!.description);
  });
});

// =============================================================================
// checkAndMarkDelivery
// =============================================================================

describe('checkAndMarkDelivery (bitbucket)', () => {
  it('returns false on first sight, true on retry', async () => {
    const { deps } = makeFakeDeps();
    const key = { userId: 'user_1', provider: 'bitbucket' as const, deliveryId: 'req-uuid-1' };
    expect(await checkAndMarkDelivery(deps, key)).toBe(false);
    expect(await checkAndMarkDelivery(deps, key)).toBe(true);
  });
});

// =============================================================================
// handleBitbucketWebhook - status matrix
// =============================================================================

describe('handleBitbucketWebhook - status code matrix', () => {
  it('returns 503 when disabled (no PE, no DB writes)', async () => {
    const { deps, enqueued } = makeFakeDeps();
    const raw = JSON.stringify(makePushPayload());
    const result = await handleBitbucketWebhook(deps, {
      rawBody: raw,
      signatureHeader: sign(raw),
      eventKey: 'repo:push',
      deliveryId: 'req-uuid-1',
      config: CONFIG_DISABLED,
    });
    expect(result.status).toBe(503);
    expect(enqueued).toHaveLength(0);
  });

  it('returns 401 on a bad signature BEFORE any DB lookup', async () => {
    const { deps, store, enqueued } = makeFakeDeps();
    const { doc: installRepo } = await createServiceInstall(deps.db, { user_id: 'user_1', provider: 'bitbucket', installation_id: REPO_UUID, control_proof: PROVEN });
    const raw = JSON.stringify(makePushPayload());
    const result = await handleBitbucketWebhook(deps, {
      rawBody: raw,
      signatureHeader: 'sha256=' + 'f'.repeat(64),
      eventKey: 'repo:push',
      deliveryId: 'req-uuid-1',
      config: CONFIG_ENABLED,
    });
    expect(result.status).toBe(401);
    expect(enqueued).toHaveLength(0);
    expect(store.get('witness_webhook_deliveries')?.size ?? 0).toBe(0);
  });

  it('returns 404 when the repo has no install row', async () => {
    const { deps, enqueued } = makeFakeDeps();
    const raw = JSON.stringify(makePushPayload());
    const result = await handleBitbucketWebhook(deps, {
      rawBody: raw,
      signatureHeader: sign(raw),
      eventKey: 'repo:push',
      deliveryId: 'req-uuid-1',
      config: CONFIG_ENABLED,
    });
    expect(result.status).toBe(404);
    expect(enqueued).toHaveLength(0);
  });

  it('returns 410 when the install is revoked', async () => {
    const { deps } = makeFakeDeps();
    const { doc: installRepo } = await createServiceInstall(deps.db, { user_id: 'user_1', provider: 'bitbucket', installation_id: REPO_UUID, control_proof: PROVEN });
    await revokeOwnedServiceInstalls(deps.db, 'user_1', 'bitbucket', REPO_UUID);
    const raw = JSON.stringify(makePushPayload());
    const result = await handleBitbucketWebhook(deps, {
      rawBody: raw,
      signatureHeader: sign(raw, installRepo.webhook_secret!),
      eventKey: 'repo:push',
      deliveryId: 'req-uuid-1',
      config: CONFIG_ENABLED,
    });
    expect(result.status).toBe(410);
  });

  it('submits a PE on a valid push and is idempotent on redelivery', async () => {
    const { deps, enqueued, store } = makeFakeDeps();
    const { doc: installRepo } = await createServiceInstall(deps.db, { user_id: 'user_1', provider: 'bitbucket', installation_id: REPO_UUID, control_proof: PROVEN });
    const raw = JSON.stringify(makePushPayload());
    await mapFixtureAuthor(deps.db);
    const input = {
      rawBody: raw,
      signatureHeader: sign(raw, installRepo.webhook_secret!),
      eventKey: 'repo:push',
      deliveryId: 'req-uuid-1',
      config: CONFIG_ENABLED,
    };
    const first = await handleBitbucketWebhook(deps, input);
    expect(first.status).toBe(200);
    expect(first.body.pe_id).toBeDefined();
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0].peId).toBe(first.body.pe_id);
    const tipsAfterFirst = JSON.stringify([...store.get('pe_chain_tips')!.entries()]);
    expect(tipsAfterFirst).not.toBe('[]'); // a real tip advanced (the comparison below is not over an empty population)
    const second = await handleBitbucketWebhook(deps, input);
    expect(second.status).toBe(200);
    expect(second.body.idempotent).toBe(true);
    // Exactly one staged act, and the chain tip did not move on redelivery.
    expect(enqueued).toHaveLength(1);
    expect(JSON.stringify([...store.get('pe_chain_tips')!.entries()])).toBe(tipsAfterFirst);
  });

  it('acknowledges 200 but emits no PE for an unsupported event', async () => {
    const { deps, enqueued } = makeFakeDeps();
    const { doc: installRepo } = await createServiceInstall(deps.db, { user_id: 'user_1', provider: 'bitbucket', installation_id: REPO_UUID, control_proof: PROVEN });
    const raw = JSON.stringify(makePushPayload());
    const result = await handleBitbucketWebhook(deps, {
      rawBody: raw,
      signatureHeader: sign(raw, installRepo.webhook_secret!),
      eventKey: 'issue:created',
      deliveryId: 'req-uuid-1',
      config: CONFIG_ENABLED,
    });
    expect(result.status).toBe(200);
    expect(result.body.dropped).toBe(true);
    expect(enqueued).toHaveLength(0);
  });

  it('emits a cross-witness corroboration for a prior PE with the same commit (PRE-METER row)', async () => {
    const { deps, store } = makeFakeDeps();
    const { doc: installRepo } = await createServiceInstall(deps.db, { user_id: 'user_1', provider: 'bitbucket', installation_id: REPO_UUID, control_proof: PROVEN });
    // Prior PE in REAL production shapes (built via the shared fixture builder):
    // envelope carries hash + metadata.commit_sha; pe_history mirror carries
    // peHash (== hash), NO hash/metadata.
    const prior = makeCorroborationTargetDocs({
      peId: 'pe_prior_dev', userId: 'user_1', hash: 'priorhash', commitSha: PUSH_SHA,
    });
    if (!store.has('provenance_envelopes')) store.set('provenance_envelopes', new Map());
    store.get('provenance_envelopes')!.set('pe_prior_dev', prior.envelope);
    if (!store.has('pe_history')) store.set('pe_history', new Map());
    store.get('pe_history')!.set('pe_prior_dev', prior.history);
    const raw = JSON.stringify(makePushPayload());
    const result = await handleBitbucketWebhook(deps, {
      rawBody: raw,
      signatureHeader: sign(raw, installRepo.webhook_secret!),
      eventKey: 'repo:push',
      deliveryId: 'req-uuid-1',
      config: CONFIG_ENABLED,
    });
    expect(result.status).toBe(200);
    const corroboration = store.get('pe_history')!.get('pe_prior_dev');
    expect((corroboration as any).corroboration_status).toBe('service_grant_attested');
  });

  // PE METER: a prior act recorded after the meter landed has no envelope and no pe_history row —
  // its priced row lives on its 31-day act key, which is where the commit lookup finds it.
  it('emits a cross-witness corroboration for a prior METERED act with the same commit (act key)', async () => {
    const { deps, store } = makeFakeDeps();
    const { doc: installRepo } = await createServiceInstall(deps.db, { user_id: 'user_1', provider: 'bitbucket', installation_id: REPO_UUID, control_proof: PROVEN });
    if (!store.has('meter_act_keys_v1')) store.set('meter_act_keys_v1', new Map());
    store.get('meter_act_keys_v1')!.set('pe_prior_dev', makeMeterActKeyDoc({
      peId: 'pe_prior_dev', actorId: 'user_1', peHash: 'priorhash', commitSha: PUSH_SHA,
    }));
    const raw = JSON.stringify(makePushPayload());
    const result = await handleBitbucketWebhook(deps, {
      rawBody: raw,
      signatureHeader: sign(raw, installRepo.webhook_secret!),
      eventKey: 'repo:push',
      deliveryId: 'req-uuid-1',
      config: CONFIG_ENABLED,
    });
    expect(result.status).toBe(200);
    const prior = store.get('meter_act_keys_v1')!.get('pe_prior_dev') as { row: Record<string, unknown> };
    expect(prior.row.corroboration_status).toBe('service_grant_attested');
  });
});

describe('B2 per-install secrets — bitbucket mirror controls', () => {
  it('[ RED] CROSS-INSTALL FORGERY: install A\'s secret cannot sign for install B; app-wide refused for per-install rows', async () => {
    const { deps } = makeFakeDeps();
    const { doc: installA } = await createServiceInstall(deps.db, {
      user_id: 'user_a', provider: 'bitbucket', installation_id: 'other-repo-uuid', control_proof: { ...PROVEN, project_path: 'workspace/other' },
    });
    const { doc: installB } = await createServiceInstall(deps.db, {
      user_id: 'user_b', provider: 'bitbucket', installation_id: REPO_UUID, control_proof: PROVEN,
    });
    const raw = JSON.stringify(makePushPayload());
    // Forgery: signed with A's secret, targets B's repo.
    const forged = await handleBitbucketWebhook(deps, {
      rawBody: raw,
      signatureHeader: sign(raw, installA.webhook_secret!),
      eventKey: 'repo:push', deliveryId: 'req-forge-1', config: CONFIG_ENABLED,
    });
    expect(forged.status).toBe(401);
    // App-wide secret refused for a per-install row (supersedes, not adds).
    const appWide = await handleBitbucketWebhook(deps, {
      rawBody: raw,
      signatureHeader: sign(raw),
      eventKey: 'repo:push', deliveryId: 'req-forge-2', config: CONFIG_ENABLED,
    });
    expect(appWide.status).toBe(401);
    // The install's own secret verifies.
    const own = await handleBitbucketWebhook(deps, {
      rawBody: raw,
      signatureHeader: sign(raw, installB.webhook_secret!),
      eventKey: 'repo:push', deliveryId: 'req-forge-3', config: CONFIG_ENABLED,
    });
    expect(own.status).toBe(200);
  });

  it('ENUMERATION-SAFE: unregistered repo uuid answers 401 without the operator secret, 404 with it', async () => {
    const { deps } = makeFakeDeps();
    const raw = JSON.stringify(makePushPayload());
    const probe = await handleBitbucketWebhook(deps, {
      rawBody: raw,
      signatureHeader: 'sha256=' + 'a'.repeat(64),
      eventKey: 'repo:push', deliveryId: 'req-probe-1', config: CONFIG_ENABLED,
    });
    expect(probe.status).toBe(401);
    const operator = await handleBitbucketWebhook(deps, {
      rawBody: raw,
      signatureHeader: sign(raw),
      eventKey: 'repo:push', deliveryId: 'req-probe-2', config: CONFIG_ENABLED,
    });
    expect(operator.status).toBe(404);
  });
});

describe('a registration without a control proof earns nothing', () => {
  it('RED: a correctly signed delivery for an install with no control proof is 403 and records nothing', async () => {
    const { deps, enqueued } = makeFakeDeps();
    await mapFixtureAuthor(deps.db);
    const { doc: unproven } = await createServiceInstall(deps.db, { user_id: 'user_1', provider: 'bitbucket', installation_id: REPO_UUID });
    const raw = JSON.stringify(makePushPayload());
    const input = {
      rawBody: raw, signatureHeader: sign(raw, unproven.webhook_secret!),
      eventKey: 'repo:push', deliveryId: 'req-unproven-1', config: CONFIG_ENABLED,
    };
    const refused = await handleBitbucketWebhook(deps, input);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe('control_proof_required');
    expect(enqueued).toHaveLength(0);

    // Registered again with proof: the proven path holds a new row with a new
    // secret; the earlier row's secret no longer verifies anything for it.
    const { doc: proven, secretIssued } = await createServiceInstall(deps.db, { user_id: 'user_1', provider: 'bitbucket', installation_id: REPO_UUID, control_proof: PROVEN });
    expect(secretIssued).toBe(true);
    expect(proven.webhook_secret).not.toBe(unproven.webhook_secret);
    expect((await handleBitbucketWebhook(deps, input)).status).toBe(401);
    // The refusal consumed no delivery id: the same delivery, signed with the new secret, lands.
    const accepted = await handleBitbucketWebhook(deps, { ...input, signatureHeader: sign(input.rawBody, proven.webhook_secret!) });
    expect(accepted.status).toBe(200);
    expect(enqueued).toHaveLength(1);
  });

  it('RED: a secret-less row signed with the app-wide secret is refused the same way; a bad signature is still 401', async () => {
    const { deps, enqueued } = makeFakeDeps();
    await deps.db.collection('service_installs').doc(`bitbucket_${REPO_UUID}`).set({
      user_id: 'user_1', provider: 'bitbucket', installation_id: REPO_UUID, installed_at: Date.now(), revoked_at: null,
    });
    const raw = JSON.stringify(makePushPayload());
    const refused = await handleBitbucketWebhook(deps, {
      rawBody: raw, signatureHeader: sign(raw, SECRET), eventKey: 'repo:push', deliveryId: 'req-legacy-1', config: CONFIG_ENABLED,
    });
    expect(refused.status).toBe(403);
    expect(enqueued).toHaveLength(0);
    const bad = await handleBitbucketWebhook(deps, {
      rawBody: raw, signatureHeader: 'sha256=' + 'f'.repeat(64), eventKey: 'repo:push', deliveryId: 'req-legacy-2', config: CONFIG_ENABLED,
    });
    expect(bad.status).toBe(401);
  });
});

describe('ids that cannot be document ids never reach a document reference', () => {
  /** Firestore refuses a document id containing "/"; this db does the same. */
  function strictDeps(): { deps: ReturnType<typeof makeFakeDeps>['deps'] } {
    const { deps } = makeFakeDeps();
    const collection = deps.db.collection.bind(deps.db);
    deps.db.collection = (name: string) => {
      const col = collection(name);
      const doc = col.doc.bind(col);
      col.doc = (id: string) => {
        if (typeof id !== 'string' || id.includes('/')) throw new Error('Value for argument "documentPath" must point to a document');
        return doc(id);
      };
      return col;
    };
    return { deps };
  }

  it('RED: a repository uuid containing "/" answers 401 unsigned and 404 to the operator — it never throws', async () => {
    const { deps } = strictDeps();
    const payload = makePushPayload();
    (payload.repository as Record<string, unknown>).uuid = '{a/b}';
    const raw = JSON.stringify(payload);
    const unsigned = await handleBitbucketWebhook(deps, {
      rawBody: raw, signatureHeader: 'sha256=' + 'f'.repeat(64), eventKey: 'repo:push', deliveryId: 'req-slash-1', config: CONFIG_ENABLED,
    });
    expect(unsigned.status).toBe(401);
    const operator = await handleBitbucketWebhook(deps, {
      rawBody: raw, signatureHeader: sign(raw, SECRET), eventKey: 'repo:push', deliveryId: 'req-slash-2', config: CONFIG_ENABLED,
    });
    expect(operator.status).toBe(404);
  });

  it('RED: a delivery id containing "/" is 400 after the signature verifies — it never throws', async () => {
    const { deps } = strictDeps();
    const { doc: install } = await createServiceInstall(deps.db, { user_id: 'user_1', provider: 'bitbucket', installation_id: REPO_UUID, control_proof: PROVEN });
    const raw = JSON.stringify(makePushPayload());
    const result = await handleBitbucketWebhook(deps, {
      rawBody: raw, signatureHeader: sign(raw, install.webhook_secret!), eventKey: 'repo:push', deliveryId: 'a/b', config: CONFIG_ENABLED,
    });
    expect(result.status).toBe(400);
    expect(result.body.error).toBe('invalid_delivery_id');
  });
});

describe('a delivery must name the repository path the registration proved', () => {
  it('RED: the proven repository uuid with a different full_name finds no registration and records nothing', async () => {
    const { deps, enqueued } = makeFakeDeps();
    const { doc: install } = await createServiceInstall(deps.db, { user_id: 'user_1', provider: 'bitbucket', installation_id: REPO_UUID, control_proof: PROVEN });
    const payload = makePushPayload();
    (payload.repository as Record<string, unknown>).full_name = 'workspace/other';
    const raw = JSON.stringify(payload);
    const refused = await handleBitbucketWebhook(deps, {
      rawBody: raw, signatureHeader: sign(raw, install.webhook_secret!), eventKey: 'repo:push', deliveryId: 'req-path-1', config: CONFIG_ENABLED,
    });
    // Resolution is by the delivered path: an unregistered path is answered
    // like any unregistered repository (401 unless the operator secret asks).
    expect(refused.status).toBe(401);
    expect(enqueued).toHaveLength(0);
  });

  it('the proven full_name matches whatever its case', async () => {
    const { deps, enqueued } = makeFakeDeps();
    await mapFixtureAuthor(deps.db);
    const { doc: install } = await createServiceInstall(deps.db, { user_id: 'user_1', provider: 'bitbucket', installation_id: REPO_UUID, control_proof: PROVEN });
    const payload = makePushPayload();
    (payload.repository as Record<string, unknown>).full_name = 'Workspace/Repo';
    const raw = JSON.stringify(payload);
    const ok = await handleBitbucketWebhook(deps, {
      rawBody: raw, signatureHeader: sign(raw, install.webhook_secret!), eventKey: 'repo:push', deliveryId: 'req-path-2', config: CONFIG_ENABLED,
    });
    expect(ok.status).toBe(200);
    expect(enqueued).toHaveLength(1);
  });
});

describe('a registration holds only the path it proved; the uuid it names holds nothing', () => {
  const victimPayload = () => {
    const payload = makePushPayload();
    (payload.repository as Record<string, unknown>).full_name = 'victim/repo';
    return payload;
  };

  it('RED: a registrant who proved attacker/x while naming the victim\'s repository uuid neither locks the victim out nor receives its deliveries', async () => {
    const { deps, enqueued } = makeFakeDeps();
    await mapFixtureAuthor(deps.db, 'victim/repo', 'victim');
    const attacker = await createServiceInstall(deps.db, {
      user_id: 'attacker', provider: 'bitbucket', installation_id: REPO_UUID, control_proof: { ...PROVEN, project_path: 'attacker/x' },
    });
    const victim = await createServiceInstall(deps.db, {
      user_id: 'victim', provider: 'bitbucket', installation_id: REPO_UUID, control_proof: { ...PROVEN, project_path: 'victim/repo' },
    });
    expect(victim.doc.user_id).toBe('victim');
    const raw = JSON.stringify(victimPayload());
    const ok = await handleBitbucketWebhook(deps, {
      rawBody: raw, signatureHeader: sign(raw, victim.doc.webhook_secret!), eventKey: 'repo:push', deliveryId: 'req-victim-1', config: CONFIG_ENABLED,
    });
    expect(ok.status).toBe(200);
    expect(enqueued).toHaveLength(1);
    const forged = await handleBitbucketWebhook(deps, {
      rawBody: raw, signatureHeader: sign(raw, attacker.doc.webhook_secret!), eventKey: 'repo:push', deliveryId: 'req-victim-2', config: CONFIG_ENABLED,
    });
    expect(forged.status).toBe(401);
    expect(enqueued).toHaveLength(1);
  });

  it('RED: a row keyed only by the repository uuid (an earlier registration) is refused even carrying a proof, mints nothing, and never blocks a proven registration', async () => {
    const { deps, enqueued } = makeFakeDeps();
    await mapFixtureAuthor(deps.db, 'victim/repo', 'victim');
    const legacySecret = 'e'.repeat(64);
    await deps.db.collection('service_installs').doc(`bitbucket_${REPO_UUID}`).set({
      user_id: 'squatter', provider: 'bitbucket', installation_id: REPO_UUID, installed_at: 1, revoked_at: null,
      webhook_secret: legacySecret, control_proof: { ...PROVEN, project_path: 'victim/repo' },
    });
    const raw = JSON.stringify(victimPayload());
    const legacy = await handleBitbucketWebhook(deps, {
      rawBody: raw, signatureHeader: sign(raw, legacySecret), eventKey: 'repo:push', deliveryId: 'req-legacy-row-1', config: CONFIG_ENABLED,
    });
    expect(legacy.status).toBe(403);
    expect(legacy.body.error).toBe('control_proof_required');
    expect(enqueued).toHaveLength(0);
    const victim = await createServiceInstall(deps.db, {
      user_id: 'victim', provider: 'bitbucket', installation_id: REPO_UUID, control_proof: { ...PROVEN, project_path: 'victim/repo' },
    });
    const ok = await handleBitbucketWebhook(deps, {
      rawBody: raw, signatureHeader: sign(raw, victim.doc.webhook_secret!), eventKey: 'repo:push', deliveryId: 'req-legacy-row-1', config: CONFIG_ENABLED,
    });
    expect(ok.status).toBe(200);
    expect(enqueued).toHaveLength(1);
  });

  it('RED: a delivery whose repository uuid differs from the uuid recorded at registration is refused and records nothing', async () => {
    const { deps, enqueued } = makeFakeDeps();
    const { doc: install } = await createServiceInstall(deps.db, {
      user_id: 'attacker', provider: 'bitbucket', installation_id: REPO_UUID, control_proof: { ...PROVEN, project_path: 'attacker/x' },
    });
    const payload = makePushPayload();
    (payload.repository as Record<string, unknown>).full_name = 'attacker/x';
    (payload.repository as Record<string, unknown>).uuid = '{11111111-2222-3333-4444-555555555555}';
    const raw = JSON.stringify(payload);
    const refused = await handleBitbucketWebhook(deps, {
      rawBody: raw, signatureHeader: sign(raw, install.webhook_secret!), eventKey: 'repo:push', deliveryId: 'req-idmm-1', config: CONFIG_ENABLED,
    });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe('project_id_mismatch');
    expect(enqueued).toHaveLength(0);
  });
});

it('credits a hosted commit only to the authenticated human actor', async () => {
  const { deps, enqueued } = makeFakeDeps();
  const { doc: install } = await createServiceInstall(deps.db, {
    user_id: 'owner-wallet', provider: 'bitbucket', installation_id: REPO_UUID, control_proof: PROVEN,
  });
  await createProvenAuthorMapping(deps.db, {
    provider: 'bitbucket', forgeAccountId: 'workspace/repo', sourceOwnerWalletId: 'owner-wallet',
    agentWalletId: 'pusher-wallet', agentId: 'pusher-id', agentAddress: '0x1',
    authorKey: normalizeAuthorKey({ type: 'account_id', value: '777' })!,
  });
  await createProvenAuthorMapping(deps.db, {
    provider: 'bitbucket', forgeAccountId: 'workspace/repo', sourceOwnerWalletId: 'owner-wallet',
    agentWalletId: 'owner-wallet', agentId: 'owner-id', agentAddress: '0x2',
    authorKey: normalizeAuthorKey({ type: 'email', value: 'owner@example.com' })!,
  });
  const deliver = (id: string, email: string, type: string) => {
    graphAuthors.set(PUSH_SHA, { raw: `Author <${email}>` });
    const rawBody = JSON.stringify(makePushPayload({
      actor: { type, account_id: '777', nickname: 'pusher' },
      push: { changes: [{ new: { type: 'branch', name: 'main', target: {
        hash: PUSH_SHA, author: { raw: `Author <${email}>` },
      } }, commits: [{ hash: PUSH_SHA }, { hash: 'f'.repeat(40), author: { raw: 'Stranger <stranger@example.com>' } }] }] },
    }));
    return handleBitbucketWebhook(deps, { rawBody, signatureHeader: sign(rawBody, install.webhook_secret!),
      eventKey: 'repo:push', deliveryId: id, config: CONFIG_ENABLED });
  };
  expect((await deliver('collaborator', 'collaborator@example.com', 'user')).body.reason).toBe('unmapped_author');
  expect((await deliver('hosted-bot', 'noreply@anthropic.com', 'app_user')).body.reason).toBe('unmapped_author');
  expect(enqueued).toHaveLength(0);
  expect((await deliver('hosted-human', 'noreply@anthropic.com', 'user')).body.pe_id).toBeDefined();
  expect(enqueued.map(act => act.intake.actor_id)).toEqual(['pusher-id']);
  // The confirmation asks Bitbucket about the commit and credits the person the signed delivery named.
  const subject = confirmSpy.mock.calls[confirmSpy.mock.calls.length - 1][1].author.subject;
  expect(subject).toMatchObject({ kind: 'push', deliveredPusher: { account_id: '777', uuid: null, nickname: 'pusher' } });
});

it('a held vendor-authored Bitbucket push keeps the delivered pusher for the hourly resolver; a bot actor keeps none', async () => {
  confirmSpy.mockResolvedValue({ status: 'unavailable', reason: 'commit_lookup_failed' });
  const { deps } = makeFakeDeps();
  const { doc: install } = await createServiceInstall(deps.db, {
    user_id: 'owner-wallet', provider: 'bitbucket', installation_id: REPO_UUID, control_proof: PROVEN,
  });
  await createProvenAuthorMapping(deps.db, {
    provider: 'bitbucket', forgeAccountId: 'workspace/repo', sourceOwnerWalletId: 'owner-wallet',
    agentWalletId: 'pusher-wallet', agentId: 'pusher-id', agentAddress: '0x1',
    authorKey: normalizeAuthorKey({ type: 'account_id', value: '777' })!,
  });
  graphAuthors.set(PUSH_SHA, { raw: 'Claude <noreply@anthropic.com>' });
  const rawBody = JSON.stringify(makePushPayload({
    actor: { type: 'user', account_id: '777', nickname: 'pusher' },
    push: { changes: [{ new: { type: 'branch', name: 'main', target: {
      hash: PUSH_SHA, author: { raw: 'Claude <noreply@anthropic.com>' },
    } }, commits: [{ hash: PUSH_SHA }] }] },
  }));
  const res = await handleBitbucketWebhook(deps, { rawBody, signatureHeader: sign(rawBody, install.webhook_secret!),
    eventKey: 'repo:push', deliveryId: 'held-1', config: CONFIG_ENABLED });
  expect(res.body.provider_confirmation).toBe('pending');
  const held = await forgeConfirmation.readForgeCommitConfirmation(deps.db as never, res.body.pe_id as string);
  expect(held?.delivered_pusher).toEqual({ account_id: '777', uuid: null, nickname: 'pusher' });
});
