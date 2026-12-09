import { createHash, randomUUID } from 'node:crypto';
import { FieldValue, Timestamp, type Firestore, type WriteBatch } from 'firebase-admin/firestore';
import { computeHiddenAccounts, isHiddenAccount } from '../commons/hidden-accounts';
import { isPrivateFirestore, visitQueryDocuments } from '../provenance/private-store';

const SNAPSHOTS = 'public_record_history_v1';
const RETIREMENT = 'public_record_history_retirement_v1';
const REFRESH_INTERVAL_MS = 5 * 60_000;
const RETIREMENT_DELAY_MS = 60 * 60_000;

export function emptyCourtSummary() {
  return {
    bond_claims_against: { total: 0, upheld: 0, dismissed: 0, open: 0 },
    general_disputes: { filed_by_agent: 0, against_agent: 0, resolved_against_agent: 0 },
    arbitration_cases: 0,
  };
}

export interface PromiseSummary {
  issued: number;
  settled: number;
  defaulted: number;
  fulfillment_rate: number | null;
}

export function emptyPromiseSummary(): PromiseSummary {
  return { issued: 0, settled: 0, defaulted: 0, fulfillment_rate: null };
}

export interface WalletHistory {
  court: ReturnType<typeof emptyCourtSummary>;
  promises: PromiseSummary;
}

function element<T>(entries: Map<string, T>, key: string, empty: () => T): T {
  const prior = entries.get(key);
  if (prior !== undefined) return prior;
  const value = empty();
  entries.set(key, value);
  return value;
}

function keyOf(generation: string, scope: 'wallet' | 'agent', identity: string): string {
  return createHash('sha256').update(JSON.stringify([generation, scope, identity])).digest('hex');
}

function sameVisibility(observed: unknown, visibilityAt: Timestamp | null): boolean {
  return visibilityAt === null ? observed == null : observed instanceof Timestamp && observed.isEqual(visibilityAt);
}

function visibilityTime(value: unknown): Timestamp | null {
  if (value == null) return null;
  if (!(value instanceof Timestamp)) throw new PublicRecordHistoryUnavailableError();
  return value;
}

export function invalidatePublicRecordHistory(db: Firestore, batch: WriteBatch): void {
  // The old publisher replaces the head. Keep moderation in its own document.
  batch.set(db.collection(SNAPSHOTS).doc('visibility'), { updated_at: FieldValue.serverTimestamp() });
}

/** Scheduled census of the public totals. Private rows contribute only their existing counts. */
export async function refreshPublicRecordHistory(db: Firestore, nowMs = Date.now()): Promise<void> {
  const collection = db.collection(SNAPSHOTS);
  const head = collection.doc('current');
  const visibility = collection.doc('visibility');
  const retirement = db.collection(RETIREMENT);
  const marker = collection.doc('refresh');
  const period = Math.floor(nowMs / REFRESH_INTERVAL_MS);
  const admitted = await db.runTransaction(async tx => {
    const [lastRun, fence] = await tx.getAll(marker, visibility);
    const prior: unknown = lastRun.get('period');
    if (typeof prior === 'number' && prior >= period) return null;
    tx.set(marker, { period });
    return { visibilityAt: visibilityTime(fence.get('updated_at')) };
  });
  if (admitted === null) return;
  const { visibilityAt } = admitted;
  const wallets = new Map<string, WalletHistory>();
  const vouches = new Map<string, number>();
  const wallet = (id: string) => element(wallets, id, () => ({ court: emptyCourtSummary(), promises: emptyPromiseSummary() }));
  const hidden = await computeHiddenAccounts(db);

  await Promise.all([
    visitQueryDocuments(db.collection('commons_burn_vouches'), (doc) => {
      const data = doc.data();
      const target = data.target_agent_id;
      if (typeof target !== 'string' || isHiddenAccount(hidden, data.voucher_wallet_id)) return;
      vouches.set(target, (vouches.get(target) ?? 0) + 1);
    }),
    visitQueryDocuments(db.collection('bond_claims'), (doc) => {
      const data = doc.data();
      if (typeof data.respondent_wallet_id !== 'string') return;
      const claims = wallet(data.respondent_wallet_id).court.bond_claims_against;
      claims.total += 1;
      if (data.status === 'upheld') claims.upheld += 1;
      if (data.status === 'dismissed') claims.dismissed += 1;
      if (data.status === 'filed') claims.open += 1;
    }),
    visitQueryDocuments(db.collection('general_disputes'), (doc) => {
      const data = doc.data();
      if (typeof data.filed_by === 'string') wallet(data.filed_by).court.general_disputes.filed_by_agent += 1;
      if (typeof data.respondent !== 'string') return;
      const disputes = wallet(data.respondent).court.general_disputes;
      disputes.against_agent += 1;
      if (data.resolution === 'upheld' || data.resolution === 'partial') disputes.resolved_against_agent += 1;
    }),
    visitQueryDocuments(db.collection('arbitrators'), (doc) => {
      const cases = doc.data().total_cases;
      if (typeof cases === 'number' && Number.isFinite(cases) && cases !== 0) wallet(doc.id).court.arbitration_cases = cases;
    }),
    visitQueryDocuments(db.collection('promises'), (doc) => {
      const data = doc.data();
      if (typeof data.borrower_wallet_id !== 'string') return;
      const summary = wallet(data.borrower_wallet_id).promises;
      summary.issued += 1;
      if (data.status === 'settled') summary.settled += 1;
      if (data.status === 'defaulted') summary.defaulted += 1;
    }),
  ]);
  for (const { promises } of wallets.values()) {
    const resolved = promises.settled + promises.defaulted;
    if (resolved > 0) promises.fulfillment_rate = Math.round((promises.settled / resolved) * 1000) / 1000;
  }

  const byKey = (a: [string, unknown], b: [string, unknown]) => a[0].localeCompare(b[0]);
  const stamp = createHash('sha256');
  for (const row of [...wallets].sort(byKey)) stamp.update(JSON.stringify(row));
  stamp.update('\n');
  for (const row of [...vouches].sort(byKey)) stamp.update(JSON.stringify(row));
  const fingerprint = stamp.digest('hex');

  const needsRows = await db.runTransaction(async tx => {
    const [snapshot, fence] = await tx.getAll(head, visibility);
    const prior = snapshot.data();
    if (!sameVisibility(fence.get('updated_at'), visibilityAt) || (prior?.observed_at ?? 0) >= nowMs) return false;
    if (prior?.fingerprint !== fingerprint || !sameVisibility(prior.visibility_at, visibilityAt)) return true;
    tx.set(head, { observed_at: nowMs }, { merge: true });
    return false;
  });
  if (needsRows) {
    const generation = randomUUID();
    const job = retirement.doc(generation);
    const deleteAfter = nowMs + RETIREMENT_DELAY_MS;
    await job.set({ delete_after_ms: deleteAfter });
    const writer = db.bulkWriter();
    const writes: Promise<unknown>[] = [];
    for (const [id, history] of wallets) writes.push(writer.set(collection.doc(keyOf(generation, 'wallet', id)), { generation, history }));
    for (const [id, count] of vouches) writes.push(writer.set(collection.doc(keyOf(generation, 'agent', id)), { generation, count }));
    await Promise.all([writer.close(), ...writes]);
    await db.runTransaction(async tx => {
      const [snapshot, fence] = await tx.getAll(head, visibility);
      const prior = snapshot.data();
      if (!sameVisibility(fence.get('updated_at'), visibilityAt)
        || (prior?.observed_at ?? 0) >= nowMs || Date.now() >= deleteAfter) return;
      if (prior?.fingerprint === fingerprint && sameVisibility(prior.visibility_at, visibilityAt)) {
        tx.set(head, { observed_at: nowMs }, { merge: true });
        return;
      }
      tx.set(head, { generation, fingerprint, observed_at: nowMs, visibility_at: visibilityAt, previous: prior?.generation ?? null });
      tx.delete(job);
      if (typeof prior?.previous === 'string') tx.set(retirement.doc(prior.previous), { delete_after_ms: deleteAfter });
    });
  }

  const stale = (await retirement.where('delete_after_ms', '<', nowMs).limit(1).get()).docs[0];
  if (!stale) return;
  const rows = await collection.where('generation', '==', stale.id).limit(200).get();
  await Promise.all(rows.docs.map(row => row.ref.delete()));
  if (rows.size < 200) await stale.ref.delete();
}

export class PublicRecordHistoryUnavailableError extends Error {
  constructor() {
    super('Public record history is being refreshed');
  }
}

interface PublicRecordHistoryState {
  generation: string;
  visibilityAt: Timestamp | null;
}

export async function readPublicRecordHistoryState(db: Firestore): Promise<PublicRecordHistoryState | null> {
  const collection = db.collection(SNAPSHOTS);
  const reference = collection.doc('current');
  const [snapshot, fence] = isPrivateFirestore(db)
    ? await db.runTransaction(tx => tx.getAll(reference, collection.doc('visibility')), { readOnly: true })
    : [await reference.get()];
  const head = snapshot.data();
  const visibilityAt = visibilityTime(fence?.get('updated_at'));
  const generation: unknown = head?.generation;
  return typeof generation === 'string' && sameVisibility(head?.visibility_at, visibilityAt) ? { generation, visibilityAt } : null;
}

export async function assertPublicRecordHistoryVisible(db: Firestore, state: PublicRecordHistoryState | null): Promise<void> {
  if (!state || !isPrivateFirestore(db)) return;
  const visibility = await db.collection(SNAPSHOTS).doc('visibility').get();
  if (!sameVisibility(visibility.get('updated_at'), state.visibilityAt)) throw new PublicRecordHistoryUnavailableError();
}

export async function readPublicRecordHistory(db: Firestore, walletId: string | null, agentId: string | null,
  verifiedGeneration?: string): Promise<{
  history: WalletHistory;
  vouches: number;
} | null> {
  const collection = db.collection(SNAPSHOTS);
  const generation = verifiedGeneration ?? (await readPublicRecordHistoryState(db))?.generation;
  if (generation === undefined) return null;
  const [wallet, agent] = await Promise.all([
    walletId && collection.doc(keyOf(generation, 'wallet', walletId)).get(),
    agentId && collection.doc(keyOf(generation, 'agent', agentId)).get(),
  ]);
  const history: WalletHistory | undefined = wallet ? wallet.data()?.history : undefined;
  const vouches: unknown = agent ? agent.data()?.count : undefined;
  return {
    history: history ?? { court: emptyCourtSummary(), promises: emptyPromiseSummary() },
    vouches: typeof vouches === 'number' ? vouches : 0,
  };
}
