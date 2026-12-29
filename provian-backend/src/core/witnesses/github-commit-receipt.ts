import { createHash } from 'node:crypto';
import { Timestamp, type Firestore, type Transaction } from 'firebase-admin/firestore';
import type { MeterActKeyDoc } from '../meter/meter-act-key';
import { METER_DEMOTED_ACT_STATUSES } from '../meter/meter-store';
import type { MeterActOutcome } from '../meter/meter-seal';
import { attestationEnhancementWindowMsFor } from '../pvt/policy/monetary-accounting';
import { COMMIT_CROSS_WITNESS_CORROBORATION_STATUS } from '../pvt/commit-takeover';
import { accrualEndedAt } from '../pvt/accrual-end-line';

// One private, inert receipt per resolved author and commit. No task, author
// data, repository or commit text. The existing inbox TTL removes it.
const kind = 'github-receipt-v1';
const digest = (value: string): string => createHash('sha256').update(value).digest('hex');
function slot(db: Firestore, actor: string, sha: string) {
  const binding = digest(JSON.stringify([kind, actor, sha]));
  return { binding, ref: db.collection('github_webhook_inbox_v1').doc('signal_' + binding) };
}

/** Only the authenticated durable push worker supplies this evidence. Publish
 * before looking for a target so a racing device cannot miss both lookups. */
export async function rememberGitHubConfirmation(db: Firestore, actor: string, sha: string,
  delivery: string, received: number): Promise<void> {
  if (!actor || !delivery || !Number.isSafeInteger(received) || received <= 0 || accrualEndedAt(received)) return;
  const { ref, binding } = slot(db, actor, sha);
  await db.runTransaction(async tx => {
    const prior = (await tx.get(ref)).data();
    const observations = readObservations(prior, binding);
    const source = digest(delivery);
    if (observations.some(o => o.source === source || o.at === received)) return;
    // A push before the work cannot obscure a subsequent valid confirmation.
    const latest = Math.max(received, observations[observations.length - 1]?.at ?? 0);
    const expiry = latest + attestationEnhancementWindowMsFor(latest);
    const live = [...observations, {at: received, source}]
      .filter(o => o.at + attestationEnhancementWindowMsFor(o.at) > latest)
      .sort((a, b) => a.at - b.at);
    tx.set(ref, {status: 'done', kind, binding, observations: live, expire_at: Timestamp.fromMillis(expiry)});
  });
}

interface Observation { at: number; source: string }
function readObservations(doc: FirebaseFirestore.DocumentData | undefined, binding: string): Observation[] {
  if (!doc) return [];
  if (doc.kind !== kind || doc.binding !== binding || doc.status !== 'done' || !Array.isArray(doc.observations)
    || !doc.observations.every(o => o && Number.isSafeInteger(o.at) && o.at > 0
      && typeof o.source === 'string' && /^[a-f0-9]{64}$/.test(o.source))) throw Error('github_confirmation_invalid');
  return doc.observations;
}

export async function firstGitHubConfirmation(db: Firestore, tx: Transaction, key: MeterActKeyDoc): Promise<Observation | undefined> {
  if (!key.commit_sha || !key.actor_id || key.actor_id === 'github_app' || key.row.userId === 'github_app'
    || !key.pe_hash || (key.row.peHash && key.row.peHash !== key.pe_hash)
    || key.action_type.startsWith('service:github_') || METER_DEMOTED_ACT_STATUSES.has(String(key.row.mint_status))
    || !Number.isSafeInteger(key.timestamp) || key.timestamp !== key.row.timestamp) return;
  const {ref, binding} = slot(db, key.actor_id, key.commit_sha);
  const observations = readObservations((await tx.get(ref)).data(), binding);
  return observations.find(o => o.at >= key.timestamp && o.at < key.timestamp + attestationEnhancementWindowMsFor(key.timestamp)
    && !accrualEndedAt(o.at));
}

/** The receipt cannot create a base or make a rejected act payable. Only a
 * fresh device commit with the same verified actor can carry it. Rebuild
 * copies on each transaction attempt, including the held-payee snapshot. */
export async function withGitHubConfirmations(db: Firestore, tx: Transaction,
  acts: MeterActOutcome[]): Promise<MeterActOutcome[]> {
  return Promise.all(acts.map(async act => {
    const {key, row} = act;
    if (!key?.commit_sha || key.action_type !== 'coding_session' || act.replay || act.takeovers?.length
      || act.side.corroborateIncumbentPeId || act.home === 'page' || act.home === 'batch' || act.home === 'none'
      || (act.unit !== 'window' && !act.heldReason) || (row.corroboration_status && row.corroboration_status !== 'none')) return act;
    const prior = await firstGitHubConfirmation(db, tx, key);
    if (!prior) return act;
    const signal = {corroboration_status: COMMIT_CROSS_WITNESS_CORROBORATION_STATUS,
      corroboration_source: 'github:' + prior.source, corroboration_received_at: prior.at};
    return {...act, row: {...row, ...signal}, key: {...key, row: {...key.row, ...signal}},
      ...(act.retainedKey ? {retainedKey: {...act.retainedKey, row: {...act.retainedKey.row, ...signal}}} : {})};
  }));
}
