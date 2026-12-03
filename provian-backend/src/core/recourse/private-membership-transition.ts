import { prepareMembershipJournalAppend } from './private-membership-journal';
import { createHash, randomUUID } from 'crypto';
import type { Firestore, Transaction } from 'firebase-admin/firestore';
import { RECOURSE_COLLECTIONS as R } from './ownership';
import { PRIVATE_MEMBERSHIP_COLLECTIONS as C, type PrivateMembershipAccount } from './private-membership-reservation';
import { joinPrivateMembership, leavePrivateMembership, privateMembershipStatus, privateRejoinPayments, creditPrivateRejoin } from './private-membership-calendar';
import { readHistoricalRecoursePoolState } from './pool-state';
import { readPrivateCalendarRules } from './private-calendar-rules';
import { MEMBERSHIP_RECEIPT_ABI, assertMembershipReceipt, type VerifiedMembershipReceipt } from './membership-receipt';
import { type RejoinPayment, type AddressMembershipConsent } from './membership-authorization';
import { utcCalendarMonth } from './calendar-month';
import { createRecourseChainPort } from './chain-ledger';
import { MEMBERSHIP_CONSENT_OPERATIONS } from './membership-operation-identifiers';

export const PRIVATE_MEMBERSHIP_TRANSITIONS = 'recourse_private_membership_transitions_v1';
export const MEMBERSHIP_BINDING_AWAITING_FINALITY = 'recourse_membership_binding_awaiting_finality';
interface Position { readonly block: number; readonly blockHash: string; readonly logIndex: number; readonly timestamp: number }
interface RequiredConsent {
  readonly binding: string; readonly address: string; readonly nonce: string; readonly generation: string;
  readonly initiallyJoined: boolean;
  readonly recoveryGeneration: number;
  readonly departure: Position | null; readonly admission: Position | null;
}
export interface PrivateMembershipTransition {
  readonly id: string; readonly ownerIdentity: string; readonly kind: 'join' | 'leave' | 'renew';
  readonly status: 'preparing' | 'consenting' | 'complete' | 'superseded';
  readonly bindingSetVersion: number; readonly portfolioHash: string;
  readonly pool: string; readonly kernel: string; readonly checkpoint: Position;
  readonly bindings: readonly RequiredConsent[];
  /** Private, stable billing choice. Never included in a public portfolio digest. */
  readonly fixedDebitBinding?: string;
  readonly admissionMonth?: number;
  readonly rejoinPayments?: readonly RejoinPayment[];
  readonly departureRequested?: boolean;
  readonly departureCredentials?: readonly unknown[];
  readonly closure: Position | null;
  /** Relay time the transition was begun or its consents last opened (absent on older rows). */
  readonly openedAtMs?: number;
  /**
   * Relay time until which a consent challenge handed out for this transition may still be signed
   * and queued: the latest challenge's expiry, or its issue time plus the signing window, whichever
   * is later. Moved forward every time a challenge is issued.
   */
  readonly signableUntilMs?: number;
  /** Set when a join or renewal that nothing signed lapsed (its status is then `superseded`). */
  readonly lapsedUnsigned?: true;
}
/** How long a consent payload the relay hands out stays signable, in seconds. */
export const MEMBERSHIP_CONSENT_SIGNING_WINDOW_SECONDS = 300;
const fail = (reason: string): never => { throw Error(`recourse_membership_transition_${reason}`); };
const digest = (value: unknown): string => `0x${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
function portfolio(rows: readonly { data(): FirebaseFirestore.DocumentData | undefined }[]): readonly unknown[] {
  return rows.map(row => {
    const r = row.data();
    if (!r || !/^0x[0-9a-f]{64}$/.test(r.identity) || !/^0x[0-9a-f]{40}$/.test(r.address)
      || !Number.isSafeInteger(r.recoveryGeneration)) return fail('portfolio');
    return [r.address, r.identity, r.kernel, r.recoveryGeneration, r.chainBindingStatus];
  }).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
}
function version(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return fail('version');
  return value;
}
async function checkedPortfolio(tx: Transaction, db: Firestore, operation: PrivateMembershipTransition,
  historicalReceipt = false): Promise<void> {
  const owner = await tx.get(db.collection(R.owners).doc(operation.ownerIdentity));
  const rows = await tx.get(db.collection(R.addresses).where('ownerIdentity', '==', operation.ownerIdentity));
  if (!owner.exists || owner.get('membershipTransition') !== operation.id) return fail('portfolio_changed');
  const ids = [...new Set(rows.docs.map(r => String(r.get('identity'))))].sort();
  if (JSON.stringify(ids) !== JSON.stringify(operation.bindings.map(b => b.binding).sort())) return fail('portfolio_changed');
  const identities = await Promise.all(operation.bindings.map(b => tx.get(db.collection(R.identities).doc(b.binding))));
  let recovered = false;
  for (let i = 0; i < identities.length; i++) {
    const r = identities[i], generation: unknown = r.get('recoveryGeneration');
    if (!r.exists || r.get('ownerIdentity') !== operation.ownerIdentity || typeof generation !== 'number'
      || !Number.isSafeInteger(generation) || generation < operation.bindings[i].recoveryGeneration) return fail('recovery_changed');
    if (generation > operation.bindings[i].recoveryGeneration) recovered = true;
  }
  // A finalized historical consent remains attributable to the same private
  // owner after key recovery. Record it before refreshing current signing
  // addresses; otherwise an executed-but-unrecorded consent would deadlock both.
  if (!(historicalReceipt && recovered) && (recovered
    || version(owner.get('bindingSetVersion')) !== operation.bindingSetVersion
    || digest(portfolio(rows.docs)) !== operation.portfolioHash)) return fail('portfolio_changed');
}

/** Authentication is resolved by the route before calling this private method.
 * No operation ID or sibling list is put in an address consent or transaction.
 * Existing signed money operations remain reserved; the new transition freezes
 * new signatures immediately while those old operations are reconciled. */
export async function beginPrivateMembershipTransition(db: Firestore, ownerIdentity: string,
  kind: 'join' | 'leave' | 'renew'): Promise<PrivateMembershipTransition> {
  if (!/^0x[0-9a-f]{64}$/.test(ownerIdentity) || (kind !== 'join' && kind !== 'leave' && kind !== 'renew')) return fail('input');
  const ownerRef = db.collection(R.owners).doc(ownerIdentity), owner = await ownerRef.get();
  if (!owner.exists) return fail('owner');
  const existing: unknown = owner.get('membershipTransition');
  if (typeof existing === 'string') {
    const row = await db.collection(PRIVATE_MEMBERSHIP_TRANSITIONS).doc(existing).get();
    const operation = row.data() as PrivateMembershipTransition;
    if (!row.exists || operation.ownerIdentity !== ownerIdentity || operation.status === 'complete' || operation.status === 'superseded') return fail('busy');
    if (kind === 'leave' && operation.kind !== 'leave') {
      await db.runTransaction(async tx => {
        const current = await tx.get(db.collection(PRIVATE_MEMBERSHIP_TRANSITIONS).doc(existing)), currentOwner = await tx.get(ownerRef);
        if (digest(current.data()) !== digest(operation) || currentOwner.get('membershipTransition') !== operation.id) return fail('concurrent');
        tx.update(db.collection(PRIVATE_MEMBERSHIP_TRANSITIONS).doc(existing), { departureRequested: true });
      });
      return { ...operation, departureRequested: true };
    }
    if (operation.kind !== kind || (operation.departureRequested && kind !== 'leave')) return fail('busy');
    return operation;
  }
  const rows = await db.collection(R.addresses).where('ownerIdentity', '==', ownerIdentity).get();
  const rawPortfolio = portfolio(rows.docs), ids = [...new Set(rows.docs.map(row => String(row.get('identity'))))];
  if (ids.length === 0) return fail('empty_portfolio');
  const chain = createRecourseChainPort(), block = await chain.finalizedBlock(), blockHash = await chain.blockHash(block);
  if (!blockHash) return fail('checkpoint');
  if (kind === 'join' && rows.docs.some(row => {
    const boundBlock: unknown = row.get('boundBlock');
    return row.get('chainBindingStatus') === 'confirmed'
      && typeof boundBlock === 'number' && Number.isSafeInteger(boundBlock) && boundBlock > block;
  })) throw Error(MEMBERSHIP_BINDING_AWAITING_FINALITY);
  const publicStates = await Promise.all(ids.map(id => readHistoricalRecoursePoolState(id, { block, blockHash })));
  const first = publicStates[0];
  const priorRow = await db.collection(C.owners).doc(ownerIdentity).get();
  const prior = priorRow.exists ? priorRow.data() as PrivateMembershipAccount : null;
  if (kind === 'join' && prior && privateMembershipStatus(prior.episode, utcCalendarMonth(first.timestamp),
    await readPrivateCalendarRules(db, { pool: first.pool, block: first.block, blockHash: first.blockHash })).protectedNow) return fail('already_joined');

  if (kind === 'renew' && (!prior || !privateMembershipStatus(prior.episode,utcCalendarMonth(first.timestamp),
    await readPrivateCalendarRules(db,{pool:first.pool,block:first.block,blockHash:first.blockHash})).protectedNow))return fail('join_required');
  const selected: RequiredConsent[] = [];
  for (let i = 0; i < ids.length; i++) {
    const state = publicStates[i];
    if (state.pool !== first.pool || state.kernel !== first.kernel || state.blockHash !== first.blockHash || state.block !== first.block) return fail('checkpoint_changed');
    const row = rows.docs.find(r => r.get('address') === state.currentAddress);
    if (!row || row.get('identity') !== ids[i] || row.get('kernel') !== state.kernel || row.get('chainBindingStatus') !== 'confirmed') return fail('binding_pending');
    const identity = await db.collection(R.identities).doc(ids[i]).get();
    if (!identity.exists || identity.get('ownerIdentity') !== ownerIdentity || identity.get('recoveryGeneration') !== row.get('recoveryGeneration')) return fail('binding_pending');
    if(kind === 'renew' && !state.addressConsent)return fail('join_required');
    selected.push({ binding: ids[i], address: state.currentAddress, nonce: state.consentNonce,
      generation: state.consentGeneration, recoveryGeneration: Number(row.get('recoveryGeneration')),
      initiallyJoined: state.addressConsent, departure: null, admission: null });
  }
  // The public reader independently authenticates this canonical block. The
  // timestamp is used only for the private calendar, never the local clock.
  const retainedPayer: unknown = owner.get('membershipFixedDebitBinding');
  const primary: unknown = owner.get('primaryBinding');
  const fixedDebitBinding = kind === 'leave' ? undefined : retainedPayer ?? (typeof primary === 'string' && ids.includes(primary) ? primary : [...ids].sort()[0]);
  if (kind !== 'leave' && (typeof fixedDebitBinding !== 'string' || !ids.includes(fixedDebitBinding))) return fail('payer_changed');
  const operation: PrivateMembershipTransition = { ...(kind === 'leave' ? {departureRequested:true} : {}), ...(typeof fixedDebitBinding === 'string' ? { fixedDebitBinding } : {}), id: digest([ownerIdentity, randomUUID()]), ownerIdentity, kind,
    status: 'preparing', openedAtMs: Date.now(), bindingSetVersion: version(owner.get('bindingSetVersion')), portfolioHash: digest(rawPortfolio),
    pool: first.pool, kernel: first.kernel, checkpoint: { block: first.block, blockHash: first.blockHash, logIndex: -1,
      timestamp: first.timestamp }, bindings: selected, closure: null };
  await db.runTransaction(async tx => {
    const [currentOwner, account, currentRows] = await Promise.all([tx.get(ownerRef), tx.get(db.collection(C.owners).doc(ownerIdentity)),
      tx.get(db.collection(R.addresses).where('ownerIdentity', '==', ownerIdentity))]);
    if (!currentOwner.exists || currentOwner.get('membershipTransition') != null
      || version(currentOwner.get('bindingSetVersion')) !== operation.bindingSetVersion || digest(portfolio(currentRows.docs)) !== operation.portfolioHash) return fail('concurrent');
    if (currentOwner.get('membershipFixedDebitBinding') !== owner.get('membershipFixedDebitBinding')) return fail('concurrent');
    if (account.exists !== priorRow.exists || (account.exists && account.get('version') !== prior?.version)) return fail('concurrent');
    if (kind === 'leave' && !account.exists) return fail('not_joined');
    tx.create(db.collection(PRIVATE_MEMBERSHIP_TRANSITIONS).doc(operation.id), operation);
    tx.update(ownerRef, { membershipTransition: operation.id, ...(operation.fixedDebitBinding ? { membershipFixedDebitBinding: operation.fixedDebitBinding } : {}) });
  });
  return operation;
}

/** Called after the reservation worker has settled or permanently cancelled
 * every retained debit/issuance and a complete scan has caught up. Closing the
 * private episode precedes public departures, so no half-left portfolio can
 * receive a new eligibility or issuance signature. */
export async function openPrivateMembershipConsents(db: Firestore, id: string): Promise<PrivateMembershipTransition> {
  const ref = db.collection(PRIVATE_MEMBERSHIP_TRANSITIONS).doc(id), initial = await ref.get();
  if (!initial.exists) return fail('missing');
  const op = initial.data() as PrivateMembershipTransition;
  if (op.status !== 'preparing') return op;
  const accountRow = await db.collection(C.owners).doc(op.ownerIdentity).get();
  const initialAccount = accountRow.exists ? accountRow.data() as PrivateMembershipAccount : null;
  const checkpoint = initialAccount?.checkpoint ?? { pool: op.pool, block: op.checkpoint.block, blockHash: op.checkpoint.blockHash };
  const rules = await readPrivateCalendarRules(db, checkpoint);
  // Read a canonical timestamp for the exact checkpoint, not scanner arrival.
  const pool = await readHistoricalRecoursePoolState(op.bindings[0].binding, checkpoint);
  if (pool.pool !== op.pool || pool.kernel !== op.kernel) return fail('retired');
  const month = utcCalendarMonth(pool.timestamp);
  return db.runTransaction(async tx => {
    const [row, accountRow] = await Promise.all([tx.get(ref), tx.get(db.collection(C.owners).doc(op.ownerIdentity))]);
    const operation = row.data() as PrivateMembershipTransition;
    if (!row.exists || operation.status !== 'preparing') return fail('concurrent');
    await assertNoPendingAddressIssuance(db, tx, operation.bindings.map(b => b.address));
    await checkedPortfolio(tx, db, operation);
    const account = accountRow.exists ? accountRow.data() as PrivateMembershipAccount : null;
    if (account && (account.pendingReservation !== null || account.needsScan || account.checkpoint.pool !== op.pool
      || account.checkpoint.block < operation.checkpoint.block
      || (account.checkpoint.block === operation.checkpoint.block && account.checkpoint.blockHash !== operation.checkpoint.blockHash)
      || account.version !== initialAccount?.version || account.checkpoint.block !== pool.block || account.checkpoint.blockHash !== pool.blockHash)) return fail('reconciliation_pending');
    const rejoinPayments = operation.kind === 'join' ? privateRejoinPayments(account?.episode ?? null, month, rules) : [];
    const closure = operation.kind === 'leave' ? { block: pool.block, blockHash: pool.blockHash, logIndex: Number.MAX_SAFE_INTEGER, timestamp: pool.timestamp } : null;
    const complete = operation.kind === 'leave' && operation.bindings.every(b => !b.initiallyJoined || b.departure !== null);
    const openedAtMs = Date.now();
    const next: PrivateMembershipTransition = { ...operation, closure, admissionMonth: month, rejoinPayments, openedAtMs, status: complete ? 'complete' : 'consenting' };
    if (account && operation.kind === 'leave') {
      const episode = leavePrivateMembership(account.episode, month, rules);
      const journal = await prepareMembershipJournalAppend(db, tx, { ownerIdentity: op.ownerIdentity, account, episode,
        kind: 'closure', evidenceId: digest([id, 'private-closure']), position: { chainId: '8453', kernel: op.kernel, pool: op.pool, ...closure! } });
      journal.write();
      tx.create(db.collection(C.receipts).doc(digest([id, 'private-closure'])), { ownerIdentity: op.ownerIdentity, transitionId: id,
        status: 'closed', position: closure, previousEpisode: account.episode, episode, previousVersion: account.version });
      tx.update(db.collection(C.owners).doc(op.ownerIdentity), { episode, closure, journalHead: journal.head, version: account.version + 1 });
    }
    tx.update(ref, { status: next.status, closure, admissionMonth: month, rejoinPayments, openedAtMs });
    if (complete) tx.update(db.collection(R.owners).doc(operation.ownerIdentity), { membershipTransition: null });
    return next;
  });
}

/** Individual signing payload. Owner keys never authorize an opaque portfolio
 * digest. A previous episode's public consent is closed before fresh admission. */
export function nextPrivateAddressConsent(operation: PrivateMembershipTransition, binding: string,
  current: { readonly revision: string; readonly ruleHash: string; readonly timestamp: number }): AddressMembershipConsent | null {
  if (operation.status !== 'consenting' && !(operation.kind === 'leave' && operation.status === 'preparing')) return fail('not_ready');
  const row = operation.bindings.find(r => r.binding === binding);
  if (!row) return fail('binding');
  if(operation.kind === 'renew')return row.admission ? null : {binding,account:row.address,nonce:row.nonce,joined:true,
    revision:current.revision,ruleHash:current.ruleHash,expiresAt:String(current.timestamp+MEMBERSHIP_CONSENT_SIGNING_WINDOW_SECONDS)};
  if (row.initiallyJoined && !row.departure) return { binding, account: row.address, nonce: row.nonce, joined: false,
    revision: current.revision, ruleHash: current.ruleHash, expiresAt: String(current.timestamp + MEMBERSHIP_CONSENT_SIGNING_WINDOW_SECONDS) };
  if (operation.kind === 'leave' || row.admission) return null;
  if (operation.rejoinPayments?.length && binding !== operation.fixedDebitBinding
    && !operation.bindings.find(b => b.binding === operation.fixedDebitBinding)?.admission) return null;
  return { binding, account: row.address, nonce: String(BigInt(row.nonce) + (row.initiallyJoined ? 1n : 0n)), joined: true,
    revision: current.revision, ruleHash: current.ruleHash, expiresAt: String(current.timestamp + MEMBERSHIP_CONSENT_SIGNING_WINDOW_SECONDS) };
}

/** Receipts, not signatures, advance an operation. Admission is the LAST
 * required consent's canonical position. Every receipt is retained privately
 * and every public effect is consumed globally exactly once. */
export async function recordPrivateMembershipConsent(db: Firestore, id: string, receipt: VerifiedMembershipReceipt): Promise<PrivateMembershipTransition> {
  assertMembershipReceipt(receipt);
  const ref = db.collection(PRIVATE_MEMBERSHIP_TRANSITIONS).doc(id), initial = await ref.get();
  if (!initial.exists) return fail('missing');
  const initialOp = initial.data() as PrivateMembershipTransition;
  const latest = [ { block: receipt.block, blockHash: receipt.blockHash }, ...initialOp.bindings.flatMap(b => b.admission ? [b.admission] : []) ]
    .sort((a, b) => b.block - a.block)[0];
  const rules = await readPrivateCalendarRules(db, { pool: initialOp.pool, block: latest.block, blockHash: latest.blockHash });
  return db.runTransaction(async tx => {
    const [row, accountRow] = await Promise.all([tx.get(ref), tx.get(db.collection(C.owners).doc(initialOp.ownerIdentity))]);
    if (!row.exists) return fail('missing');
    const operation = row.data() as PrivateMembershipTransition;
    const receiptRef = db.collection(C.receipts).doc(digest([id, receipt.transactionHash]));
    const existing = await tx.get(receiptRef);
    if (existing.exists) {
      if (existing.get('receiptHash') !== digest(receipt)) return fail('receipt_conflict');
      return operation;
    }
    if (digest(operation.bindings) !== digest(initialOp.bindings)) return fail('concurrent');
    const earlyLeave = operation.kind === 'leave' && operation.status === 'preparing';
    if ((!earlyLeave && operation.status !== 'consenting') || receipt.block <= operation.checkpoint.block) return fail('not_ready');
    await checkedPortfolio(tx, db, operation, true);
    const bindings = operation.bindings.map(r => ({ ...r }));
    const consumed: number[] = [];
    for (const event of receipt.events) {
      if (event.pool !== operation.pool || event.kernel !== operation.kernel) return fail('domain');
      if (event.name !== (operation.kind === 'renew' ? 'AddressConsentRenewed' : 'AddressConsentChanged')) continue;
      const decoded = MEMBERSHIP_RECEIPT_ABI.parseLog({ topics: [...event.topics], data: event.data })!;
      const i = bindings.findIndex(r => r.binding === decoded.args.binding);
      if (i < 0) continue;
      const b = bindings[i], departure = operation.kind !== 'renew' && b.initiallyJoined && !b.departure;
      if (!departure && (operation.kind === 'leave' || b.admission)) return fail('duplicate');
      const expectedNonce = BigInt(b.nonce) + (!departure && b.initiallyJoined && operation.kind !== 'renew' ? 1n : 0n);
      if (BigInt(decoded.args.nonce) !== expectedNonce || (operation.kind !== 'renew' && (decoded.args.joined !== !departure
        || BigInt(decoded.args.generation) !== BigInt(b.generation) + (departure ? 0n : 1n)))) return fail('consent_mismatch');
      const position = { block: receipt.block, blockHash: receipt.blockHash, logIndex: event.logIndex, timestamp: receipt.timestamp };
      bindings[i] = { ...b, [departure ? 'departure' : 'admission']: position }; consumed.push(event.logIndex);
    }
    if (consumed.length === 0) return fail('missing_consent');
    const complete = !earlyLeave && !(operation.departureRequested && operation.kind !== 'leave') && bindings.every(b => operation.kind !== 'leave' ? b.admission !== null : !b.initiallyJoined || b.departure !== null);
    const next: PrivateMembershipTransition = { ...operation, bindings, status: earlyLeave ? 'preparing' : complete ? 'complete' : 'consenting' };
    const account = accountRow.exists ? accountRow.data() as PrivateMembershipAccount : null;
    if (account?.pendingReservation != null && !earlyLeave) return fail('reconciliation_pending');
    let episode = account?.episode;
    const payer = operation.bindings.find(b => b.binding === operation.fixedDebitBinding);
    const payerAfter = bindings.find(b => b.binding === operation.fixedDebitBinding);
    const paysRejoin = operation.kind === 'join' && operation.rejoinPayments?.length
      && !payer?.admission && payerAfter?.admission?.block === receipt.block;
    let paymentPosition: Position | null = null;
    if (paysRejoin) {
      if (!episode || !payerAfter?.admission) return fail('rejoin_account');
      const payments = operation.rejoinPayments!;
      const debits = receipt.events.filter(e => e.name === 'MembershipDebitExecuted').map(e => ({ e,
        log: MEMBERSHIP_RECEIPT_ABI.parseLog({ topics: [...e.topics], data: e.data })! }));
      if (debits.length !== payments.length) return fail('rejoin_receipt');
      const cancellation = receipt.events.filter(e => e.name === 'MembershipDebitCancelled')
        .map(e => MEMBERSHIP_RECEIPT_ABI.parseLog({ topics: [...e.topics], data: e.data })!)
        .find(log => log.args.binding === operation.fixedDebitBinding);
      if (!cancellation) return fail('rejoin_receipt');
      for (let i = 0; i < payments.length; ++i) {
        const { e, log } = debits[i], payment = payments[i];
        if (e.pool !== operation.pool || e.kernel !== operation.kernel || log.args.binding !== payerAfter.binding
          || String(log.args.payer).toLowerCase() !== payerAfter.address || String(log.args.month) !== payment.month
          || String(log.args.burn) !== payment.burn || String(log.args.reserve) !== payment.reserve
          || BigInt(log.args.nonce) + BigInt(payments.length - i) !== BigInt(cancellation.args.nonce)
          || e.logIndex >= payerAfter.admission.logIndex || (i > 0 && e.logIndex <= debits[i - 1].e.logIndex)) return fail('rejoin_receipt');
        consumed.push(e.logIndex);
        paymentPosition = { block: receipt.block, blockHash: receipt.blockHash, timestamp: receipt.timestamp, logIndex: e.logIndex };
      }
      episode = creditPrivateRejoin(episode, utcCalendarMonth(receipt.timestamp), payments, rules);
    }
    const effects = consumed.map(logIndex => db.collection(C.effects).doc(digest([operation.kernel, operation.pool, receipt.transactionHash, logIndex])));
    if ((await Promise.all(effects.map(r => tx.get(r)))).some(r => r.exists)) return fail('effect_replay');
    let admission = account?.admission ?? null;
    if (complete && operation.kind === 'join') {
      const last = bindings.map(b => b.admission!).sort((a, b) => b.block - a.block || b.logIndex - a.logIndex)[0];
      episode = joinPrivateMembership(episode ?? null, utcCalendarMonth(last.timestamp), rules);
      admission = last;
    }
    const journal = complete && operation.kind === 'join' && episode && admission
      ? await prepareMembershipJournalAppend(db, tx, { ownerIdentity: operation.ownerIdentity, account, episode,
        kind: 'admission', evidenceId: digest([id, receipt.transactionHash]),
        position: { chainId: '8453', kernel: operation.kernel, pool: operation.pool, ...admission } })
      : paymentPosition && account && episode ? await prepareMembershipJournalAppend(db, tx, { ownerIdentity: operation.ownerIdentity, account, episode,
        kind: 'debit', evidenceId: digest([id, receipt.transactionHash]),
        position: { chainId: '8453', kernel: operation.kernel, pool: operation.pool, ...paymentPosition } }) : null;
    if (journal) journal.write();
    tx.create(receiptRef, { ownerIdentity: operation.ownerIdentity, transitionId: id, receiptHash: digest(receipt), receipt,
      previousEpisode: account?.episode ?? null, episode: episode ?? null, previousVersion: account?.version ?? null,
      previousAdmission: account?.admission ?? null, previousClosure: account?.closure ?? null, admission });
    effects.forEach((ref, i) => tx.create(ref, { ownerIdentity: operation.ownerIdentity, transitionId: id,
      transactionHash: receipt.transactionHash, logIndex: consumed[i], block: receipt.block, blockHash: receipt.blockHash }));
    tx.update(ref, { bindings, status: next.status });
    if (!complete && paymentPosition && account && episode && journal) {
      tx.update(db.collection(C.owners).doc(operation.ownerIdentity), { episode, journalHead: journal.head, version: account.version + 1, needsScan: true });
    }
    if (complete) {
      tx.update(db.collection(R.owners).doc(operation.ownerIdentity), { membershipTransition: null });
      if (episode) {
        const state: PrivateMembershipAccount = { ownerIdentity: operation.ownerIdentity, version: (account?.version ?? -1) + 1,
          episode, checkpoint: account?.checkpoint ?? { pool: operation.pool, block: operation.checkpoint.block, blockHash: operation.checkpoint.blockHash },
          ...(journal ? { journalHead: journal.head } : account?.journalHead ? { journalHead: account.journalHead } : {}),
          pendingReservation: null, needsScan: true, admission, closure: operation.kind === 'join' ? null : operation.closure };
        tx.set(db.collection(C.owners).doc(operation.ownerIdentity), state);
      }
    }
    return next;
  });
}

/** Recovery invalidates the old account's signatures without changing private
 * ownership. Resume the same operation with its independently recovered
 * replacement, after proving the consent nonce has not advanced unseen. */
export async function refreshRecoveredMembershipTransition(db: Firestore, id: string): Promise<PrivateMembershipTransition> {
  const ref = db.collection(PRIVATE_MEMBERSHIP_TRANSITIONS).doc(id), row = await ref.get();
  if (!row.exists) return fail('missing');
  const operation = row.data() as PrivateMembershipTransition;
  if (operation.status === 'complete') return operation;
  const rows = await db.collection(R.addresses).where('ownerIdentity', '==', operation.ownerIdentity).get();
  const owner = await db.collection(R.owners).doc(operation.ownerIdentity).get();
  const ids = [...new Set(rows.docs.map(r => String(r.get('identity'))))].sort();
  if (JSON.stringify(ids) !== JSON.stringify(operation.bindings.map(b => b.binding).sort())) return fail('portfolio_changed');
  const chain = createRecourseChainPort(), block = await chain.finalizedBlock(), blockHash = await chain.blockHash(block);
  if (!blockHash || block < operation.checkpoint.block) return fail('checkpoint');
  const refreshed: RequiredConsent[] = [];
  for (const b of operation.bindings) {
    const current = await readHistoricalRecoursePoolState(b.binding, { block, blockHash });
    const addressRow = rows.docs.find(r => r.get('address') === current.currentAddress);
    const identity = await db.collection(R.identities).doc(b.binding).get();
    const expectedNonce = BigInt(b.nonce) + (b.departure ? 1n : 0n) + (b.admission ? 1n : 0n);
    if (current.pool !== operation.pool || current.kernel !== operation.kernel || BigInt(current.consentNonce) !== expectedNonce
      || current.addressConsent !== (b.admission ? true : b.departure ? false : b.initiallyJoined)
      || BigInt(current.consentGeneration) !== BigInt(b.generation) + (b.admission && operation.kind !== 'renew' ? 1n : 0n)) return fail('reconciliation_pending');
    const generation = identity.get('recoveryGeneration');
    if (!addressRow || !identity.exists || identity.get('ownerIdentity') !== operation.ownerIdentity
      || addressRow.get('identity') !== b.binding || addressRow.get('kernel') !== current.kernel
      || addressRow.get('chainBindingStatus') !== 'confirmed' || addressRow.get('recoveryGeneration') !== generation
      || !Number.isSafeInteger(generation) || generation < b.recoveryGeneration
      || (current.currentAddress !== b.address && generation <= b.recoveryGeneration)) return fail('recovery_unconfirmed');
    refreshed.push({ ...b, address: current.currentAddress, recoveryGeneration: generation });
  }
  const next: PrivateMembershipTransition = { ...operation, bindings: refreshed, portfolioHash: digest(portfolio(rows.docs)),
    bindingSetVersion: version(owner.get('bindingSetVersion')) };
  await db.runTransaction(async tx => {
    const [latest, currentOwner, currentRows] = await Promise.all([tx.get(ref), tx.get(db.collection(R.owners).doc(operation.ownerIdentity)),
      tx.get(db.collection(R.addresses).where('ownerIdentity', '==', operation.ownerIdentity))]);
    const identities = await Promise.all(next.bindings.map(b => tx.get(db.collection(R.identities).doc(b.binding))));
    if (!latest.exists || digest(latest.data()) !== digest(operation) || currentOwner.get('membershipTransition') !== id
      || version(currentOwner.get('bindingSetVersion')) !== next.bindingSetVersion || digest(portfolio(currentRows.docs)) !== next.portfolioHash
      || identities.some((r, i) => r.get('ownerIdentity') !== operation.ownerIdentity || r.get('recoveryGeneration') !== next.bindings[i].recoveryGeneration)) return fail('concurrent');
    tx.update(ref, { bindings: next.bindings, portfolioHash: next.portfolioHash, bindingSetVersion: next.bindingSetVersion });
  });
  return next;
}

/** Retain the original transition and every signed operation. Only after all
 * queued operations have reached a canonical terminal outcome can departure
 * snapshot the resulting consent nonces. A late admission never opens a private
 * episode once departure has been requested. */
export async function replaceAdmissionWithDeparture(db: Firestore, id: string): Promise<PrivateMembershipTransition> {
  const operation = await refreshRecoveredMembershipTransition(db, id);
  if (!operation.departureRequested || operation.kind === 'leave') return fail('departure_not_requested');
  const chain = createRecourseChainPort(), block = await chain.finalizedBlock(), blockHash = await chain.blockHash(block);
  if (!blockHash) return fail('checkpoint');
  const bindings: RequiredConsent[] = [];
  let timestamp = 0;
  for (const prior of operation.bindings) {
    const state = await readHistoricalRecoursePoolState(prior.binding, { block, blockHash });
    if (state.pool !== operation.pool || state.kernel !== operation.kernel || state.currentAddress !== prior.address
      || state.consentNonce !== String(BigInt(prior.nonce) + (prior.departure ? 1n : 0n) + (prior.admission ? 1n : 0n))) return fail('reconciliation_pending');
    timestamp = state.timestamp;
    bindings.push({ ...prior, nonce: state.consentNonce, generation: state.consentGeneration,
      initiallyJoined: state.addressConsent, departure: null, admission: null });
  }
  const departure: PrivateMembershipTransition = { ...operation, kind: 'leave',
    departureRequested: true, status: 'preparing', bindings,
    checkpoint: { block, blockHash, timestamp, logIndex: -1 }, closure: null };
  await db.runTransaction(async tx => {
    const ref = db.collection(PRIVATE_MEMBERSHIP_TRANSITIONS).doc(id), current = await tx.get(ref);
    const pending = await tx.get(db.collection(MEMBERSHIP_CONSENT_OPERATIONS).where('request.transitionId', '==', id).where('status', 'in', ['queued', 'submitted']));
    if (digest(current.data()) !== digest(operation) || !pending.empty) return fail('reconciliation_pending');
    await checkedPortfolio(tx, db, operation);
    tx.create(db.collection(PRIVATE_MEMBERSHIP_TRANSITIONS).doc(digest([id, 'superseded-admission'])),
      { ...operation, status: 'superseded', continuedBy: id });
    tx.set(ref, departure);
  });
  return departure;
}
import { assertNoPendingAddressIssuance } from './issuance-lock';

/** A partial admission is not protection. At a new calendar month, reconcile
 * every retained transaction before closing the old public consents and asking
 * for fresh, month-bound approvals. Credits and journals are never reset. */
export async function rolloverPrivateMembershipTransition(db: Firestore, id: string): Promise<PrivateMembershipTransition> {
  const ref = db.collection(PRIVATE_MEMBERSHIP_TRANSITIONS).doc(id), row = await ref.get();
  if (!row.exists) return fail('missing');
  const operation = row.data() as PrivateMembershipTransition;
  if (operation.kind !== 'join' || operation.status !== 'consenting' || operation.departureRequested) return operation;
  const chain = createRecourseChainPort(), block = await chain.finalizedBlock(), blockHash = await chain.blockHash(block);
  if (!blockHash) return fail('checkpoint');
  const states = await Promise.all(operation.bindings.map(b => readHistoricalRecoursePoolState(b.binding, { block, blockHash })));
  const nowMonth = utcCalendarMonth(states[0].timestamp);
  if (operation.admissionMonth === nowMonth) return operation;
  const bindings: RequiredConsent[] = operation.bindings.map((b, i) => {
    const state = states[i];
    if (state.pool !== operation.pool || state.kernel !== operation.kernel || state.currentAddress !== b.address
      || state.consentNonce !== String(BigInt(b.nonce) + (b.departure ? 1n : 0n) + (b.admission ? 1n : 0n))
      || utcCalendarMonth(state.timestamp) !== nowMonth) return fail('reconciliation_pending');
    return { ...b, nonce: state.consentNonce, generation: state.consentGeneration,
      initiallyJoined: state.addressConsent, departure: null, admission: null };
  });
  const next: PrivateMembershipTransition = { ...operation, status: 'preparing', bindings, openedAtMs: Date.now(),
    admissionMonth: nowMonth, rejoinPayments: [], checkpoint: { block, blockHash, timestamp: states[0].timestamp, logIndex: -1 } };
  return db.runTransaction(async tx => {
    const current = await tx.get(ref);
    const pending = await tx.get(db.collection(MEMBERSHIP_CONSENT_OPERATIONS).where('request.transitionId', '==', id).where('status', 'in', ['queued', 'submitted']));
    const account = await tx.get(db.collection(C.owners).doc(operation.ownerIdentity));
    if (digest(current.data()) !== digest(operation)) return fail('concurrent');
    if (!pending.empty || account.get('pendingReservation') != null) return operation;
    await checkedPortfolio(tx, db, operation);
    // Reopening cannot skip unreconciled earnings or an incomplete scan.
    if (account.exists && (account.get('needsScan') || account.get('checkpoint')?.block !== block
      || account.get('checkpoint')?.blockHash !== blockHash)) return fail('reconciliation_pending');
    tx.create(db.collection(PRIVATE_MEMBERSHIP_TRANSITIONS).doc(digest([id, 'month', operation.checkpoint, operation.bindings])),
      { ...operation, status: 'superseded', continuedBy: id });
    tx.set(ref, next);
    return next;
  });
}

/**
 * Whether a membership change has nothing signed that could still take effect: a join or renewal
 * (never a departure), not turned into a departure, still waiting for consents, with no consent
 * recorded on any address, and no consent operation queued, submitted or confirmed for it (a
 * failed one was refused or reverted). Such a change cannot alter what any payee is owed, so it
 * must not hold anyone's payout. It lapses only once no challenge handed out for it can still be
 * signed: its signing window has passed since it was begun or last opened, and since the latest
 * challenge was issued (`signableUntilMs`). A row from before those times were recorded has passed them.
 */
export function isUnsignedLapsableTransition(operation: PrivateMembershipTransition | undefined, ownerIdentity: string,
  consentOperationStatuses: readonly unknown[], nowMs: number): boolean {
  if (!operation || operation.ownerIdentity !== ownerIdentity) return false;
  if (operation.kind !== 'join' && operation.kind !== 'renew') return false;
  if (operation.departureRequested) return false;
  if (operation.status !== 'preparing' && operation.status !== 'consenting') return false;
  if (!Array.isArray(operation.bindings) || operation.bindings.some(b => b.admission != null || b.departure != null)) return false;
  if (consentOperationStatuses.some(status => status !== 'failed')) return false;
  const opened = operation.openedAtMs;
  if (typeof opened === 'number' && Number.isFinite(opened)
    && nowMs - opened < MEMBERSHIP_CONSENT_SIGNING_WINDOW_SECONDS * 1000) return false;
  const signable = operation.signableUntilMs;
  if (typeof signable === 'number' && Number.isFinite(signable) && nowMs <= signable) return false;
  return true;
}

/** Raised when challenges are asked for on a change that is no longer open (it lapsed or finished). */
export const MEMBERSHIP_TRANSITION_NOT_OPEN = 'recourse_membership_transition_not_open';

/**
 * Record that consent challenges were just handed out for transition `id`, before they are returned:
 * `signableUntilMs` moves forward to the later of their latest expiry and now plus the signing
 * window, so the change cannot lapse while any of them can still be signed. It runs in a transaction
 * that reads the transition and the owner, so it serializes with a lapse: if the change lapsed first,
 * this refuses and no challenge is handed out.
 */
export async function markMembershipChallengesIssued(db: Firestore, id: string, expiresAtSeconds: readonly string[],
  nowMs: number = Date.now()): Promise<void> {
  const latestExpiryMs = expiresAtSeconds.reduce((max, value) => {
    const seconds = /^[0-9]{1,15}$/.test(value) ? Number(value) : NaN;
    return Number.isSafeInteger(seconds) ? Math.max(max, seconds * 1000) : max;
  }, 0);
  const signableUntilMs = Math.max(latestExpiryMs, nowMs + MEMBERSHIP_CONSENT_SIGNING_WINDOW_SECONDS * 1000);
  await db.runTransaction(async tx => {
    const ref = db.collection(PRIVATE_MEMBERSHIP_TRANSITIONS).doc(id);
    const row = await tx.get(ref);
    const operation = row.exists ? row.data() as PrivateMembershipTransition : undefined;
    if (!operation) throw Error(MEMBERSHIP_TRANSITION_NOT_OPEN);
    const owner = await tx.get(db.collection(R.owners).doc(operation.ownerIdentity));
    if (owner.get('membershipTransition') !== id || operation.lapsedUnsigned
      || (operation.status !== 'preparing' && operation.status !== 'consenting')) throw Error(MEMBERSHIP_TRANSITION_NOT_OPEN);
    const prior = operation.signableUntilMs;
    if (typeof prior !== 'number' || !Number.isFinite(prior) || prior < signableUntilMs) tx.update(ref, { signableUntilMs });
  });
}

/**
 * A join or renewal that is never signed never holds anyone's payout: once it is
 * {@link isUnsignedLapsableTransition}, it lapses (kept as a `superseded` record marked
 * `lapsedUnsigned`) and the owner's open change is cleared, in one transaction that re-reads the
 * consent queue — so a consent queued meanwhile keeps the change open. A change with anything
 * signed in flight is left exactly as it is, and still holds. Returns whether it lapsed.
 */
export async function lapseUnsignedMembershipTransition(db: Firestore, ownerIdentity: string, nowMs: number = Date.now()): Promise<boolean> {
  if (!/^0x[0-9a-f]{64}$/.test(ownerIdentity)) return false;
  const ownerRef = db.collection(R.owners).doc(ownerIdentity);
  return db.runTransaction(async tx => {
    const owner = await tx.get(ownerRef);
    const id: unknown = owner.exists ? owner.get('membershipTransition') : null;
    if (typeof id !== 'string') return false;
    const ref = db.collection(PRIVATE_MEMBERSHIP_TRANSITIONS).doc(id);
    const [row, consents] = await Promise.all([tx.get(ref),
      tx.get(db.collection(MEMBERSHIP_CONSENT_OPERATIONS).where('request.transitionId', '==', id))]);
    const operation = row.exists ? row.data() as PrivateMembershipTransition : undefined;
    if (!isUnsignedLapsableTransition(operation, ownerIdentity, consents.docs.map(d => d.get('status')), nowMs)) return false;
    tx.update(ref, { status: 'superseded', lapsedUnsigned: true });
    tx.update(ownerRef, { membershipTransition: null });
    return true;
  });
}
