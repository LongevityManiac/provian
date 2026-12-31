import { PHONE_DEVICE_KEYS_COLLECTION } from '../presentation/phone-device-keys';
import { GATE_STAFF_COLLECTION } from '../gates/presenter-domains';
import { eraseApproverFromGateRequests } from '../pe/gate-approval-request-store';
import { GATE_OUTCOMES_COLLECTION, GATE_OUTCOME_PAIRS_COLLECTION } from '../gates/outcome';
import { GATE_OUTCOME_STATS_COLLECTION } from '../gates/outcome-stats';
import { CONTINUITY_APPROVALS_COLLECTION } from '../presentation/continuity-approvals';
import { randomUUID } from 'node:crypto';
import { FieldValue, type Firestore, type Transaction } from 'firebase-admin/firestore';
import { FORGE_IDENTITY_LINKS_COLLECTION, GITHUB_WALLET_LINKS_COLLECTION } from '../agent-attribution/author-mappings';
import { pendingApprovalRef } from '../commons/agent-delivery';
import { COMMONS_COLLECTIONS } from '../commons/types';
import { HUMAN_PROVEN_ADDRESSES_COLLECTION } from '../external-address/link';
import { SOLANA_PROVEN_ADDRESSES_COLLECTION } from '../external-address/solana-link';
import { beginLocationErasure, eraseActorLocationCopyPage } from '../jurisdiction/location-copy-erasure';
import { deleteWalletLocation } from '../jurisdiction/location-retention';
import { SESSION_COLLECTION } from '../jurisdiction/mint-compliance';
import { COUNTERPARTY_PAIRS_COLLECTION } from '../meter/counterparty-pairs';
import { IDENTITY_ACTS_COLLECTION } from '../meter/identity-acts';
import { METER_BATCH_ACTS_COLLECTION } from '../meter/meter-act-pages';
import { deleteMailboxIndexPage, PE_AGENT_MAILBOX_COLLECTION } from '../meter/pe-mailbox';
import { METER_ACT_KEYS_COLLECTION, METER_HELD_ACTS_COLLECTION, PE_MAILBOX_COLLECTION } from '../meter/meter-store';
import { rowHasUnmintedEarnings } from '../meter/owner-reads';
import { HUMAN_APPROVAL_REQUESTS_COLLECTION } from '../pe/human-approval-request';
import { approvalSignalRef } from '../pe/human-approval-request-store';
import { PRESENTATION_REQUESTS_COLLECTION } from '../pe/presentation-request';
import { decodePrivateRecord, encodePrivateRecord } from '../provenance/private-store';
import { OWNER_EMAIL_HASHES_COLLECTION } from '../receipts/owner-emails';
import { deleteReceiptPage } from '../receipts/store';
import { APP_OUTPUT_KEYS_COLLECTION } from '../pvt/output-signing-keys';
import { GITHUB_IDENTITY_SESSIONS_COLLECTION } from '../witnesses/github-identity-link';
import { SERVICE_INSTALLS_COLLECTION } from '../witnesses/service-installs';
import {
  ACCOUNT_DELETION_FENCE, ACCOUNT_DELETION_JOBS, accountDeletionJobId, accountDeletionSubject,
} from './account-deletion-state';
import { applyAccountErasurePage, readAccountWalletPage, type ErasureSpec } from './account-erasure-pages';
import { COMMONS_PROFILE_PERSONAL_FIELDS, USER_DATA_LEGACY_COLLECTIONS, type DeleteUserDataDeps } from './delete-user-data';
import { DEVICE_AUTH_SECRETS_COLLECTION } from './device-auth-secrets';
import { PASSKEY_BACKUPS_COLLECTION } from './passkey-backup';

const LEASE_MS = 3 * 60_000;
const COMMAND_DRAIN_MS = 3 * 60_000;
const WORK_MS = 12_000;
const MAX_STEPS = 8;

type Phase = 'revoke_devices' | 'revoke_installs' | 'release_wallets' | 'unlink' | 'records'
  | 'location_fence' | 'location_copies' | 'wallet_records' | 'meter_records' | 'mailbox_index' | 'final';

interface Progress {
  userId: string;
  generation: string;
  phase: Phase;
  after: string | null;
  substep?: number;
  retentionUntil?: number;
  walletId?: string;
  walletSeek?: string | null;
}

type WorkerDeps = Omit<DeleteUserDataDeps, 'endBeneficiaryLinks' | 'leaveCommons'> & {
  endBeneficiaryLinkPage(userId: string, guard: (tx: Transaction) => Promise<void>): Promise<boolean>;
};

const ownerForgeCollections: ReadonlyArray<readonly [string, string]> = [
  [GITHUB_WALLET_LINKS_COLLECTION, 'wallet_id'], [FORGE_IDENTITY_LINKS_COLLECTION, 'wallet_id'],
  [GITHUB_IDENTITY_SESSIONS_COLLECTION, 'wallet_id'],
  // Gate outcome records about the person (the gate's signed record and any contest they wrote).
  [GATE_OUTCOMES_COLLECTION, 'presenter_wallet_id'], [GATE_OUTCOME_PAIRS_COLLECTION, 'wallet_id'],
  [GATE_OUTCOME_STATS_COLLECTION, 'wallet_id'],
];

function move(progress: Progress, phase: Phase): Progress {
  return { userId: progress.userId, generation: progress.generation, phase, after: null, retentionUntil: progress.retentionUntil ?? 0 };
}

function owned(collection: string, field: string, id: string, extra: Omit<ErasureSpec, 'collection' | 'equals'> = {}): ErasureSpec {
  return { collection, equals: { [field]: id }, ...extra };
}

function accountRecords(userId: string): ErasureSpec[] {
  return [
    owned('setup_tokens', 'user_id', userId, { keep: row => row.type !== 'device_registration' }),
    owned(HUMAN_PROVEN_ADDRESSES_COLLECTION, 'user_id', userId),
    owned(SOLANA_PROVEN_ADDRESSES_COLLECTION, 'user_id', userId, { keep: row => row.owner_type !== 'human' }),
    owned(APP_OUTPUT_KEYS_COLLECTION, 'owner_user_id', userId),
    owned(PHONE_DEVICE_KEYS_COLLECTION, 'owner_user_id', userId),
    owned(CONTINUITY_APPROVALS_COLLECTION, 'human_user_id', userId),
    owned(HUMAN_APPROVAL_REQUESTS_COLLECTION, 'human_user_id', userId, {
      deleteWith: (db, row, id) => typeof row.agent_wallet_id === 'string' && /^[A-Za-z0-9_-]+$/.test(row.agent_wallet_id)
        ? pendingApprovalRef(db, row.agent_wallet_id, id) : null,
    }),
    owned(PRESENTATION_REQUESTS_COLLECTION, 'human_user_id', userId),
    owned(OWNER_EMAIL_HASHES_COLLECTION, 'owner_id', userId),
    owned(GATE_STAFF_COLLECTION, 'user_id', userId),
    ...[...USER_DATA_LEGACY_COLLECTIONS, PASSKEY_BACKUPS_COLLECTION, DEVICE_AUTH_SECRETS_COLLECTION]
      .map(name => owned(name, 'user_id', userId)),
  ];
}

function meterRecords(userId: string): ErasureSpec[] {
  return [
    owned(METER_ACT_KEYS_COLLECTION, 'actor_id', userId, { keep: row => rowHasUnmintedEarnings(row.row) }),
    owned(METER_BATCH_ACTS_COLLECTION, 'actor_id', userId, {
      keep: row => Object.values((row.acts ?? {}) as Record<string, { row?: unknown }>).some(act => rowHasUnmintedEarnings(act.row)),
    }),
    owned(METER_HELD_ACTS_COLLECTION, 'actor_id', userId, { keep: row => rowHasUnmintedEarnings(row.key?.row) }),
    ...[PE_MAILBOX_COLLECTION, PE_AGENT_MAILBOX_COLLECTION].flatMap(collection => [
      owned(collection, 'to', `human:${userId}`), owned(collection, 'from_actor', userId),
    ]),
    owned(IDENTITY_ACTS_COLLECTION, 'actor_id', userId),
    owned(COUNTERPARTY_PAIRS_COLLECTION, 'actor_id', userId),
  ];
}

async function runStep(deps: WorkerDeps, progress: Progress, started: number, guard: (tx: Transaction) => Promise<void>): Promise<Progress> {
  const { db } = deps;
  const { userId, after, phase } = progress;
  const erase = (spec: ErasureSpec) => applyAccountErasurePage(db, spec, after, guard);
  if (phase === 'revoke_devices') {
    const page = await erase({ collection: 'devices', equals: { owner_user_id: userId, owner_type: 'human' },
      patch: row => row.status === 'revoked' ? null : { status: 'revoked' } });
    for (const row of page.rows) await deps.invalidateDeviceCache(db, row.id);
    return page.next ? { ...progress, after: page.next } : move(progress, 'revoke_installs');
  }
  if (phase === 'revoke_installs') {
    const page = await erase(owned(SERVICE_INSTALLS_COLLECTION, 'user_id', userId, {
      patch: row => row.revoked_at != null && row.read_token_sealed == null ? null
        : { revoked_at: row.revoked_at ?? started, read_token_sealed: null, read_token_set_at: null },
    }));
    return page.next ? { ...progress, after: page.next } : move(progress, 'release_wallets');
  }
  if (phase === 'release_wallets') {
    const page = await erase({ collection: 'wallets', equals: { user_id: userId, type: 'human' },
      patch: row => typeof row.released_at_ms === 'number' ? null : { released_at_ms: started } });
    let retentionUntil = progress.retentionUntil ?? 0;
    for (const { data } of page.rows) {
      if (typeof data.address !== 'string' || !/^0x[0-9a-f]{40}$/i.test(data.address)) continue;
      const stored: unknown = (await db.collection(SESSION_COLLECTION).doc(data.address.toLowerCase()).get()).get('retention_until_ms');
      if (typeof stored === 'number') retentionUntil = Math.max(retentionUntil, stored);
    }
    return page.next ? { ...progress, retentionUntil, after: page.next } : move({ ...progress, retentionUntil }, 'unlink');
  }
  if (phase === 'unlink') {
    return await deps.endBeneficiaryLinkPage(userId, guard) ? progress : move(progress, 'records');
  }
  if (phase === 'records' || phase === 'meter_records') {
    const specs = phase === 'records' ? accountRecords(userId) : meterRecords(userId);
    const index = progress.substep ?? 0;
    // Before the person's approval slots go, strip them from the gate-written requests others hold.
    if (phase === 'records' && index === 0 && after === null) await eraseApproverFromGateRequests(db, userId, guard);
    if (!specs[index]) return move(progress, phase === 'records' ? 'location_fence' : 'mailbox_index');
    const page = await erase(specs[index]);
    return page.next ? { ...progress, after: page.next } : { ...progress, after: null, substep: index + 1 };
  }
  if (phase === 'location_fence') {
    const until = await beginLocationErasure(db, userId, progress.retentionUntil ?? 0, started, guard);
    return move({ ...progress, retentionUntil: until }, until > started ? 'wallet_records' : 'location_copies');
  }
  if (phase === 'location_copies') {
    const next = await eraseActorLocationCopyPage(db, userId, started, { collection: progress.substep ?? 0, after }, guard);
    return next ? { ...progress, substep: next.collection, after: next.after } : move(progress, 'wallet_records');
  }
  if (phase === 'wallet_records') {
    const target = progress.walletId ?? userId;
    const substep = progress.substep ?? 0;
    const entry = ownerForgeCollections[substep];
    if (entry) {
      const page = await erase(owned(entry[0], entry[1], target));
      return page.next ? { ...progress, after: page.next } : { ...progress, after: null, substep: substep + 1 };
    }
    const profile = db.collection(COMMONS_COLLECTIONS.PROFILES).doc(target);
    if (substep === ownerForgeCollections.length) {
      const human = await db.runTransaction(async tx => {
        await guard(tx);
        const snapshot = await tx.get(profile);
        tx.delete(db.collection(COMMONS_COLLECTIONS.MESSAGE_KEYS).doc(target));
        if (snapshot.get('participant_type') !== 'human') return false;
        tx.update(profile, {
          status: 'inactive', left_at: started, updated_at: started, display_name: '',
          ...Object.fromEntries(COMMONS_PROFILE_PERSONAL_FIELDS.map(field => [field, FieldValue.delete()])),
        });
        return true;
      });
      return { ...progress, substep: substep + (human ? 1 : 2) };
    }
    if (substep === ownerForgeCollections.length + 1) {
      const page = await erase(owned(COMMONS_COLLECTIONS.PUBLISHED_PES, 'published_by', target, {
        patch: () => ({ profile_inactive: true, profile_left_at: started }),
      }));
      return page.next ? { ...progress, after: page.next } : { ...progress, after: null, substep: substep + 1 };
    }
    if (substep === ownerForgeCollections.length + 2) {
      return await deleteReceiptPage(db, target, guard) ? progress : { ...progress, after: null, substep: substep + 1 };
    }
    if (progress.walletId) {
      const address: unknown = (await db.collection('wallets').doc(target).get()).get('address');
      if (typeof address === 'string') await deleteWalletLocation(db, address, started, guard);
      if (progress.walletSeek === null) return move(progress, 'meter_records');
    }
    const next = await readAccountWalletPage(db, userId, progress.walletSeek ?? null);
    return next.rows[0] ? { ...progress, after: null, substep: 0, walletId: next.rows[0].id, walletSeek: next.next }
      : next.next ? { ...progress, after: null, substep: 0, walletId: undefined, walletSeek: next.next } : move(progress, 'meter_records');
  }
  if (phase === 'mailbox_index') {
    return await deleteMailboxIndexPage(db, `human:${userId}`, guard) ? progress : move(progress, 'final');
  }
  throw new Error('Unknown account deletion phase');
}

/** Process a bounded number of resumable pages. A stale job can never erase a later generation. */
export async function drainAccountDeletion(deps: WorkerDeps): Promise<'idle' | 'progress' | 'deleted' | 'retry'> {
  const { db } = deps;
  const now = deps.nowMs ?? Date.now;
  const at = now();
  const jobs = db.collection(ACCOUNT_DELETION_JOBS);
  const result = await jobs.where('due_at_ms', '<=', at).orderBy('due_at_ms').limit(1).get();
  const job = result.docs[0]?.ref;
  if (!job) return 'idle';
  const lease = randomUUID();
  const claim = await db.runTransaction(async tx => {
    const current = (await tx.get(job)).data();
    if (current?.state !== 'pending' || typeof current.due_at_ms !== 'number' || current.due_at_ms > at) return null;
    tx.update(job, { lease, due_at_ms: at + LEASE_MS });
    return current;
  });
  if (!claim) return 'idle';
  const started: number = claim.created_at_ms;
  let progress = decodePrivateRecord(ACCOUNT_DELETION_JOBS, job.id, claim.subject, db).data as Progress;
  if (typeof progress.userId !== 'string' || typeof progress.generation !== 'string' || accountDeletionJobId(progress) !== job.id) {
    throw new Error('Invalid account deletion binding');
  }
  const user = db.collection('users').doc(progress.userId);
  const auth = db.collection('auth_secrets').doc(progress.userId);
  const guard = async (tx: Transaction) => {
    const [owner, credentials, state] = await tx.getAll(user, auth, job);
    const account = accountDeletionSubject(owner);
    if (!account || accountDeletionJobId(account) !== job.id || owner.get(ACCOUNT_DELETION_FENCE) !== true
        || credentials.get(ACCOUNT_DELETION_FENCE) !== true || state.get('lease') !== lease || state.get('due_at_ms') <= now()) {
      throw new Error('Account deletion fence or lease changed');
    }
  };
  try {
    await db.runTransaction(guard);
    // Let operations admitted before the fence finish before altering any of their state.
    for (let step = 0; step < MAX_STEPS && now() >= started + COMMAND_DRAIN_MS && now() - at < WORK_MS; step++) {
      if (progress.phase === 'final') {
        await db.runTransaction(async tx => {
          await guard(tx);
          tx.delete(db.collection('user_preferences').doc(progress.userId));
          tx.delete(approvalSignalRef(db, progress.userId));
          tx.delete(auth);
          tx.delete(user);
          tx.set(job, { state: 'deleted', completed_at_ms: now() });
        });
        await deps.invalidateAuthSecret?.(progress.userId).catch(() => undefined);
        return 'deleted';
      }
      progress = await runStep(deps, progress, started, guard);
      await db.runTransaction(async tx => {
        await guard(tx);
        tx.update(job, { subject: encodePrivateRecord(ACCOUNT_DELETION_JOBS, job.id, progress) });
      });
    }
    await db.runTransaction(async tx => { await guard(tx); tx.update(job, { due_at_ms: Math.max(now(), started + COMMAND_DRAIN_MS) }); });
    return 'progress';
  } catch (error) {
    await db.runTransaction(async tx => {
      const current = (await tx.get(job)).data();
      if (current?.state === 'pending' && current.lease === lease) tx.update(job, { due_at_ms: now() + LEASE_MS });
    });
    console.error('[Account deletion] worker step failed', progress.phase, error instanceof Error ? error.name : 'unknown');
    return 'retry';
  }
}
