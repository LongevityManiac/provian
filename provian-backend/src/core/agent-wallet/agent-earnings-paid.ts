import type { Firestore } from 'firebase-admin/firestore';
import { BeneficiaryClass, HUMAN_FOUNDATION_BPS } from '../pvt/mint-claims/settlement-batch';
import { humanReceived } from '../pvt/policy/received-share';
import type { OwnerOperationChain } from '../recourse/owner-operation-queue';
import { Interface, id } from 'ethers';
import { decodeSettlementCalldata } from '../pvt/settlement/batch-approval';
import { KERNEL_OBSERVATION_ABI } from '../pvt/settlement/settlement-chain-adapter';
import { claimKeyOf, normalizePeId, CLAIM_LEDGER_COLLECTION, SETTLEMENT_BATCHES_COLLECTION,
  type BatchMemberRecord, type ClaimLedgerRow, type SettlementBatchDoc } from '../pvt/settlement/durable-settlement-store';
import { planSettlementIssuance, type SettlementIssuancePolicy } from '../recourse/settlement-issuance';
import { PRIVATE_ISSUANCE_BATCHES } from '../recourse/issuance-lock';
import type { PrivateIssuanceBatchRecord } from '../recourse/private-issuance-batch';
import { canonicalPayoutMembers, meterPayoutClaimId, meterPayoutClaimKey, pendingClaimIntact } from '../meter/meter-claims';
import { METER_PENDING_CLAIMS_COLLECTION, type MeterPayoutMember, type MeterPendingClaim } from '../meter/meter-store';
import { visitQueryDocuments } from '../provenance/private-store';
import { AGENT_WALLET_ADDRESS_RETIREMENT_COLLECTION } from '../pvt/native-wallet-registration';
import { classifyRetiredAddressRow } from '../pvt/policy/same-owner-detection';

export const AGENT_EARNINGS = 'agent_earnings_v1';
export const OTHER_AGENTS = '';
type Split = Record<string, string>;
interface Credit {
  batch: string;
  wallet: string;
  claim: string;
  points: string;
  amounts: Split;
  counted?: boolean;
}
interface Part extends MeterPayoutMember { actor_id: string }
interface BackupMember extends Part {
  contributor: string;
  leg: string;
  beneficiary_class: number;
  unit: string;
  payout_key: string | null;
}
interface Evidence extends MeterPayoutMember {
  contributor: string;
  beneficiary_class: number;
  batch: string;
}
type Check = 'evidence_invalid' | 'members_file' | 'duplicate_claim' | 'payout_commitment' | 'member_mismatch'
  | 'live_claim' | 'missing_split' | 'ledger_mismatch' | 'calldata_net' | 'batch_policy' | 'batch_incomplete' | 'marker_mismatch' | 'ledger_without_batch';
type Counts = Partial<Record<Check, number>>;
export class EarningsRefusal extends Error {
  constructor(readonly counts: Counts) { super('agent_earnings_' + Object.keys(counts).join(',')); }
}
function failure(error: unknown, fallback: Check): Counts {
  return error instanceof EarningsRefusal ? error.counts : { [fallback]: 1 };
}
type HistoricalPolicy = (batch: SettlementBatchDoc) => Promise<SettlementIssuancePolicy>;
type PaidClaim = MeterPendingClaim & { settled_batch_id: string };
function invalid(check: Check = 'evidence_invalid'): never { throw new EarningsRefusal({ [check]: 1 }); }
const address = (v: string) => /^0x[0-9a-f]{40}$/i.test(v) ? v.toLowerCase() : invalid();
const uint = (v: unknown) => typeof v === 'string' && /^(0|[1-9]\d*)$/.test(v) ? BigInt(v) : invalid();
const sum = (split: Split) => Object.values(split).reduce((s, n) => s + uint(n), 0n);
const marker = (claim: string) => 'paid_' + claim.toLowerCase();

function add(split: Split, actor: string, n: bigint): void {
  if (typeof actor !== 'string' || actor in Object.prototype) invalid();
  const next = uint(split[actor] ?? '0') + n;
  if (next < 0n) invalid();
  if (next === 0n) delete split[actor];
  else split[actor] = String(next);
}

// Standalone display records. The empty key represents an unresolved agent on
// the wire internally, encoded as a separate field for Firestore.
export function readPaidSplit(data: FirebaseFirestore.DocumentData | undefined): Split {
  if (!data) return {};
  const byAgent = data.by_agent;
  if (!byAgent || typeof byAgent !== 'object' || Array.isArray(byAgent)) return invalid();
  const result: Split = {};
  for (const [agent, amount] of Object.entries(byAgent)) add(result, agent, uint(amount));
  add(result, OTHER_AGENTS, uint(data.other_atomic));
  if (sum(result) !== uint(data.paid_atomic)) invalid();
  return result;
}

function stored(split: Split) {
  const { [OTHER_AGENTS]: other_atomic = '0', ...by_agent } = split;
  return { by_agent, other_atomic, paid_atomic: String(sum(split)) };
}

/** A batch total includes other payees, two treasuries and floor rounding.
 * Recover older policies from the emitting kernel, never by dividing totals. */
export async function historicalPolicy(batch: SettlementBatchDoc,
  port?: Pick<OwnerOperationChain, 'agree'>): Promise<SettlementIssuancePolicy> {
  const chain = port ?? (await import('../recourse/break-deployment-queue')).breakDeploymentChain();
  const receipt = await chain.agree('eth_getTransactionReceipt', [batch.confirmed_tx_hash]) as {
    transactionHash: string; status: string; logs: { address: string; topics: string[] }[];
  };
  if (receipt?.transactionHash?.toLowerCase() !== batch.confirmed_tx_hash || receipt.status !== '0x1') return invalid();
  const signature = id('SettlementBatchBound(bytes32,uint8,uint64,bytes32,uint256,uint256,bytes32,bytes32)');
  const logs = receipt.logs.filter(l => l.topics[0] === signature && l.topics[1]?.toLowerCase() === batch.batch_id
    && BigInt(l.topics[2]) === 0n && BigInt(l.topics[3]) === BigInt(batch.epoch));
  if (logs.length !== 1) return invalid();
  const kernel = address(logs[0].address), abi = new Interface(KERNEL_OBSERVATION_ABI);
  const value = await chain.agree('eth_call', [{ to: kernel, data: abi.encodeFunctionData('getEpochPolicy', [batch.epoch]) }, 'latest']);
  if (typeof value !== 'string') return invalid();
  const policy = abi.decodeFunctionResult('getEpochPolicy', value)[0];
  if (!policy.opened || String(policy.epoch) !== String(batch.epoch) || policy.policyHash.toLowerCase() !== batch.policy_hash) return invalid();
  return { kernel, epoch: String(policy.epoch), policyHash: batch.policy_hash,
    mintRateAtomic: String(policy.mintRate), agentFoundationBps: String(policy.agentFoundationBps) };
}

async function settlementPolicy(db: Firestore, batch: SettlementBatchDoc, older: HistoricalPolicy) {
  if (!batch.membership_issuance_id) return older(batch);
  const record = (await db.collection(PRIVATE_ISSUANCE_BATCHES).doc(batch.membership_issuance_id).get()).data() as PrivateIssuanceBatchRecord;
  if (record?.status !== 'committed' || record.batch.id !== batch.membership_issuance_id || record.batch.kernelCall !== batch.calldata
    || record.batch.context.batchId !== batch.batch_id || record.transactionHash !== batch.confirmed_tx_hash) return invalid();
  return record.batch.policy;
}

const units = new Map([['mb_', 'batch'], ['ma_', 'act'], ['mt_', 'topup'], ['mw_', 'window']]);

export function backupMembers(input: unknown): BackupMember[] {
  if (!Array.isArray(input)) invalid('members_file');
  const keys = new Set<string>(), ids = new Set<string>();
  return input.map((p: BackupMember) => {
    if (!p || typeof p.actor_id !== 'string' || !p.actor_id || p.actor_id in Object.prototype
      || typeof p.claim_id !== 'string' || !/^0x[\da-f]{64}$/i.test(p.claim_id)
      || typeof p.claim_key !== 'string' || !p.claim_key || typeof p.unit !== 'string'
      || units.get(p.claim_key.slice(0, 3)) !== p.unit || !['beneficiary', 'agent', 'sole'].includes(p.leg)
      || ![0, 1, 2].includes(p.beneficiary_class) || (p.payout_key !== null && !/^mp_[a-f0-9]{48}$/.test(p.payout_key))
      || typeof p.points_atomic !== 'string' || !/^[1-9]\d*$/.test(p.points_atomic)
      || !/^0x[0-9a-f]{40}$/i.test(p.contributor)) invalid('members_file');
    const claim_id = p.claim_id.toLowerCase();
    if (keys.has(p.claim_key) || ids.has(claim_id)) invalid('duplicate_claim');
    keys.add(p.claim_key);
    ids.add(claim_id);
    return { ...p, claim_id, contributor: address(p.contributor) };
  });
}

function memberIndex(input: unknown) {
  const byKey = new Map<string, BackupMember>(), byId = new Map<string, BackupMember>();
  const payouts = new Map<string, BackupMember[]>();
  for (const p of backupMembers(input)) {
    byKey.set(p.claim_key, p);
    byId.set(p.claim_id, p);
    if (p.payout_key === null) continue;
    const group = payouts.get(p.payout_key) ?? [];
    group.push(p);
    payouts.set(p.payout_key, group);
  }
  for (const [key, members] of payouts) {
    const first = members[0];
    if (meterPayoutClaimKey(members) !== key || members.some(p => p.leg !== first.leg
      || p.contributor !== first.contributor || p.beneficiary_class !== first.beneficiary_class)) invalid('payout_commitment');
  }
  return { byKey, byId, payouts };
}
type MemberIndex = ReturnType<typeof memberIndex>;

/** An agent keeps its id when its key rotates. The rotation records name both
 * addresses, so an old one resolves only when they all agree on one agent. */
async function formerAddressActor(db: Firestore, account: string): Promise<string> {
  const actors = new Set<string>();
  await visitQueryDocuments(db.collection(AGENT_WALLET_ADDRESS_RETIREMENT_COLLECTION), doc => {
    const row = doc.data();
    if (![doc.id, row.address, row.new_address].some(v => typeof v === 'string' && v.toLowerCase() === account)) return;
    const owner = classifyRetiredAddressRow(row);
    actors.add(owner.kind === 'resolved' && owner.value.ownerType === 'agent' && owner.value.ownerId
      ? owner.value.ownerId : OTHER_AGENTS);
  });
  return actors.size === 1 ? [...actors][0] : OTHER_AGENTS;
}

async function legacyActor(db: Firestore, pe: string, aliases: Map<string, string>) {
  const sibling = (await db.collection(CLAIM_LEDGER_COLLECTION).doc(claimKeyOf(pe, 'agent')).get()).data();
  if (!sibling) return OTHER_AGENTS;
  if (sibling.pe_key !== normalizePeId(pe) || sibling.leg !== 'agent') return invalid();
  const account = address(sibling.contributor);
  if (!aliases.has(account)) {
    const agents = await db.collection('agent_wallets').where('address', '==', account).limit(2).get();
    const actor = agents.docs.length === 1 ? agents.docs[0].data().agent_id : null;
    aliases.set(account, typeof actor === 'string' && actor ? actor
      : agents.docs.length ? OTHER_AGENTS : await formerAddressActor(db, account));
  }
  return aliases.get(account)!;
}

function checkClaim(c: PaidClaim, paid: Evidence, item: MeterPayoutMember, payout?: string): void {
  if (c.state !== 'settled' || c.settled_batch_id !== paid.batch || c.leg !== 'beneficiary'
    || address(c.contributor) !== paid.contributor || c.claim_key !== item.claim_key
    || c.beneficiary_class !== paid.beneficiary_class || c.claim_id.toLowerCase() !== item.claim_id.toLowerCase()
    || c.record_points_atomic !== item.points_atomic || c.payout_key !== payout || !pendingClaimIntact(c)) invalid('live_claim');
}

function resolvePart(paid: Evidence, item: MeterPayoutMember, index: MemberIndex, live?: PaidClaim, payout?: string): Part {
  const saved = index.byKey.get(item.claim_key);
  if (saved !== index.byId.get(item.claim_id.toLowerCase()) || (saved && (saved.payout_key !== (payout ?? null)
    || saved.contributor !== paid.contributor || saved.points_atomic !== item.points_atomic
    || saved.leg !== 'beneficiary' || saved.beneficiary_class !== paid.beneficiary_class))) invalid('member_mismatch');
  if (live) {
    checkClaim(live, paid, item, payout);
    if (!live.actor_id || live.unit !== units.get(item.claim_key.slice(0, 3))) invalid('live_claim');
    if (saved && (saved.actor_id !== live.actor_id || saved.unit !== live.unit)) invalid('member_mismatch');
    return { ...item, actor_id: live.actor_id };
  }
  if (!saved) invalid('missing_split');
  return saved;
}

async function splitParts(db: Firestore, paid: Evidence, index: MemberIndex, aliases: Map<string, string>): Promise<Part[]> {
  const claims = db.collection(METER_PENDING_CLAIMS_COLLECTION);
  const pe = paid.claim_key;
  if (pe.startsWith('pe_')) return [{ ...paid, actor_id: await legacyActor(db, pe, aliases) }];
  const top = (await claims.doc(pe).get()).data() as PaidClaim | undefined;
  if (!pe.startsWith('mp_')) return [resolvePart(paid, paid, index, top)];
  if (top) {
    checkClaim(top, paid, paid);
    if (top.unit !== 'payout' || !top.members?.length) invalid('live_claim');
  }
  const saved = index.payouts.get(pe);
  let list: readonly MeterPayoutMember[] | undefined = top?.members ?? saved;
  if (!list) {
    // The parent can expire before the last member. Only a complete set
    // reproducing both commitments can stand in for it.
    const remaining = await claims.where('payout_key', '==', pe).get();
    list = remaining.docs.map(doc => {
      const c = doc.data() as PaidClaim;
      return { claim_key: doc.id, claim_id: c.claim_id, points_atomic: c.record_points_atomic };
    });
    if (!list.length || meterPayoutClaimKey(list) !== pe) invalid('missing_split');
  }
  const members = canonicalPayoutMembers(list);
  const matches = (items: readonly MeterPayoutMember[]) => meterPayoutClaimKey(items) === pe
    && meterPayoutClaimId({ leg: 'beneficiary', contributor: paid.contributor,
      beneficiary_class: paid.beneficiary_class, members: items }) === paid.claim_id;
  if (!matches(members) || (saved && !matches(saved))) invalid('payout_commitment');
  const parts: Part[] = [];
  for (let i = 0; i < members.length; i += 100) {
    const chunk = members.slice(i, i + 100);
    const docs = await db.getAll(...chunk.map(m => claims.doc(m.claim_key)));
    for (const [j, doc] of docs.entries()) parts.push(resolvePart(paid, chunk[j], index, doc.data() as PaidClaim | undefined, pe));
  }
  return parts;
}

function key(m: BatchMemberRecord) { return claimKeyOf(m.pe_id, m.leg, m.claim_kind); }
const eligible = (b: SettlementBatchDoc) => b.lane === 'standard' && b.status === 'confirmed'
  && b.applied && b.writebacks_complete && !!b.confirmed_tx_hash;
const net = (points: bigint, rate: bigint) => humanReceived(points * rate / 10n ** 18n);

interface Payment extends Evidence {
  member: BatchMemberRecord;
  before: bigint;
  after: bigint;
}

/** Resolve recipients before looking up policy or short-lived evidence. Even a
 * failure affecting a whole batch can then be scoped to its human payees. */
function payments(batch: SettlementBatchDoc): Payment[] {
  const call = decodeSettlementCalldata(batch.calldata);
  if (call.kind !== 'standard' || call.header.batchId.toLowerCase() !== batch.batch_id) invalid('batch_incomplete');
  const members = new Map(batch.members.map(m => [m.claim_id.toLowerCase(), m]));
  if (members.size !== batch.members.length || members.size !== call.claims.length) invalid('batch_incomplete');
  const result: Payment[] = [];
  let pos = 0;
  for (const r of call.recipients) {
    let points = 0n;
    for (let i = 0n; i < r.claimCount; i++) {
      const c = call.claims[pos++];
      if (!c) invalid('batch_incomplete');
      const claim = c.claimId.toLowerCase(), member = members.get(claim);
      if (!member) invalid('batch_incomplete');
      members.delete(claim);
      const before = points;
      points += c.recordPointsAtomic;
      if (member.leg === 'beneficiary') result.push({
        member, before, after: points, claim_id: claim, claim_key: member.pe_id, batch: batch.batch_id,
        contributor: address(r.contributor), beneficiary_class: r.beneficiaryClass, points_atomic: String(c.recordPointsAtomic),
      });
    }
  }
  if (members.size) invalid('batch_incomplete');
  return result;
}

async function verifiedRate(db: Firestore, b: SettlementBatchDoc, items: Payment[], older: HistoricalPolicy) {
  if (!eligible(b)) invalid('batch_incomplete');
  const policy = await settlementPolicy(db, b, older);
  planSettlementIssuance(b, policy);
  if (uint(policy.agentFoundationBps) !== HUMAN_FOUNDATION_BPS
    && items.some(p => p.beneficiary_class !== BeneficiaryClass.HumanResolving)) invalid('batch_policy');
  return uint(policy.mintRateAtomic);
}

function sameSplit(left: Split, right: Split): boolean {
  return sum(left) === sum(right) && Object.keys(left).every(k => left[k] === right[k]);
}

/** Attribute only the change in running net, in calldata order and then
 * canonical member order. A surviving ledger row is a cross-check. */
async function creditFor(db: Firestore, paid: Payment, rate: bigint, index: MemberIndex,
  aliases: Map<string, string>, ledger?: Map<string, ClaimLedgerRow>): Promise<Credit> {
  const { claim_id: claim, contributor: wallet, batch, member, points_atomic: points } = paid;
  const row = ledger?.get(claim) ?? (await db.collection(CLAIM_LEDGER_COLLECTION).doc(key(member)).get()).data() as ClaimLedgerRow | undefined;
  if (row && (!row.settled || row.lane !== 'standard' || row.leg !== member.leg || row.claim_id.toLowerCase() !== claim
    || row.claim_key !== key(member) || row.pe_id !== member.pe_id || row.pe_key !== normalizePeId(member.pe_id)
    || row.settled_batch_id !== batch || address(row.contributor) !== wallet || row.beneficiary_class !== paid.beneficiary_class
    || row.record_points_atomic !== points)) invalid('ledger_mismatch');
  const saved = (await db.collection(AGENT_EARNINGS).doc(marker(claim)).get()).data();
  const amounts: Split = saved ? readPaidSplit(saved) : {};
  if (saved && (saved.batch !== batch || saved.wallet !== wallet || saved.points !== points)) invalid('marker_mismatch');
  // A durable marker survives expiry of both sources. Still verify overlapping
  // file evidence against the marker before authorizing a backfill rerun.
  if (!saved || index.payouts.has(member.pe_id) || index.byKey.has(member.pe_id) || index.byId.has(claim)) {
    const parts = await splitParts(db, paid, index, aliases);
    const split: Split = {};
    let prefix = paid.before;
    for (const p of parts) {
      const next = prefix + uint(p.points_atomic);
      add(split, p.actor_id, net(next, rate) - net(prefix, rate));
      prefix = next;
    }
    if (prefix !== paid.after) invalid('calldata_net');
    if (saved && !sameSplit(amounts, split)) invalid('marker_mismatch');
    Object.assign(amounts, split);
  }
  if (sum(amounts) !== net(paid.after, rate) - net(paid.before, rate)) invalid('calldata_net');
  return { batch, wallet, claim, points, amounts, counted: !!saved };
}

// Only display documents participate in this transaction. A payout claim id
// commits to its entire ordered member list, so the marker covers all members
// together. A display failure cannot block or roll back ledger writeback.
async function post(db: Firestore, batch: SettlementBatchDoc, items: Credit[], reverse = false): Promise<number> {
  const col = db.collection(AGENT_EARNINGS);
  let changed = 0;
  for (let i = 0; i < items.length; i += 100) {
    const group = items.slice(i, i + 100);
    changed += await db.runTransaction(async tx => {
      const refs = group.map(c => col.doc(marker(c.claim)));
      const prior = await Promise.all(refs.map(ref => tx.get(ref)));
      const updates = group.flatMap((credit, j) => {
        const data = prior[j].data();
        if (reverse && data?.batch !== batch.batch_id) return [];
        if (data && (data.batch !== batch.batch_id || data.wallet !== credit.wallet || data.points !== credit.points)) invalid('marker_mismatch');
        if (reverse) return [{ ...credit, j, amounts: readPaidSplit(data) }];
        if (data && !sameSplit(readPaidSplit(data), credit.amounts)) invalid('marker_mismatch');
        return data ? [] : [{ ...credit, j }];
      });
      if (!updates.length) return 0;
      const totals = new Map<string, Split>();
      for (const wallet of new Set(updates.map(u => u.wallet))) totals.set(wallet, readPaidSplit((await tx.get(col.doc(wallet))).data()));
      // Recheck after locking the markers. Do not take a settlement lock.
      const current = (await db.collection(SETTLEMENT_BATCHES_COLLECTION).doc(batch.batch_id).get()).data() as SettlementBatchDoc;
      if (!current || current.updated_at !== batch.updated_at || current.applied !== batch.applied
        || current.confirmed_tx_hash !== batch.confirmed_tx_hash || current.writebacks_complete !== batch.writebacks_complete) return invalid();
      for (const u of updates) {
        for (const [agent, value] of Object.entries(u.amounts)) add(totals.get(u.wallet)!, agent, uint(value) * (reverse ? -1n : 1n));
        if (reverse) tx.delete(refs[u.j]);
        else tx.set(refs[u.j], { wallet: u.wallet, batch: u.batch, points: u.points, ...stored(u.amounts) });
      }
      for (const [wallet, split] of totals) tx.set(col.doc(wallet), stored(split));
      return updates.length;
    });
  }
  return changed;
}

export async function reconcileAgentEarnings(db: Firestore, nowMs: number, older: HistoricalPolicy = historicalPolicy) {
  const cursor = db.collection(AGENT_EARNINGS).doc('cursor');
  try {
    return await runReconciliation(db, nowMs, older);
  } catch (error) {
    // A failed scan has no reliable list of affected wallets.
    await cursor.set({ incomplete: true }, { merge: true });
    throw error;
  }
}

async function runReconciliation(db: Firestore, nowMs: number, older: HistoricalPolicy) {
  const cursor = db.collection(AGENT_EARNINGS).doc('cursor');
  const since = await db.runTransaction(async tx => {
    const prior = (await tx.get(cursor)).data();
    if (prior?.through_ms !== undefined) return prior.through_ms as number;
    const start = nowMs - 24 * 3600000;
    tx.set(cursor, { through_ms: start }, { merge: true });
    return start;
  });
  const batches = db.collection(SETTLEMENT_BATCHES_COLLECTION).where('updated_at', '>=', since - 3600000);
  const incomplete = new Set<string>(), aliases = new Map<string, string>(), index = memberIndex([]);
  let changed = 0, failures = 0, unknown = false;
  function refuse(wallet?: string) {
    failures++;
    if (wallet && /^0x[0-9a-f]{40}$/i.test(wallet)) incomplete.add(wallet.toLowerCase());
    else unknown = true;
  }
  await visitQueryDocuments(batches, async doc => {
    const b = doc.data() as SettlementBatchDoc;
    if (b.lane !== 'standard' || !b.members.some(m => m.leg === 'beneficiary') || (!b.applied && !b.reorgs?.length)) return;
    let items: Payment[];
    try { items = payments(b); } catch { refuse(); return; }
    let rate = 0n;
    if (b.applied) {
      try { rate = await verifiedRate(db, b, items, older); }
      catch { for (const wallet of new Set(items.map(p => p.contributor))) refuse(wallet); return; }
    }
    // A bad member or wallet total cannot prevent posting a sibling payee.
    const groups = new Map<string, Payment[]>();
    for (const p of items) {
      const group = groups.get(p.contributor) ?? [];
      group.push(p);
      groups.set(p.contributor, group);
    }
    for (const [wallet, group] of groups) {
      try {
        const credits: Credit[] = [];
        for (const p of group) credits.push(b.applied ? await creditFor(db, p, rate, index, aliases)
          : { batch: p.batch, claim: p.claim_id, wallet, amounts: {}, points: p.points_atomic });
        changed += await post(db, b, credits, !b.applied);
      } catch { refuse(wallet); }
    }
  });
  await visitQueryDocuments(db.collection(CLAIM_LEDGER_COLLECTION).where('settled', '==', true)
    .where('settled_batch_id', '==', null), doc => {
    const row = doc.data();
    if (row.leg === 'beneficiary') refuse(row.contributor);
  });
  // Keep the lower bound until every failed payment can be checked again.
  await cursor.set({ through_ms: failures ? since : nowMs, incomplete: unknown, incomplete_wallets: [...incomplete] });
  return { changed, failures };
}

function totalInto(totals: Map<string, bigint>, wallet: string, amount: bigint) {
  totals.set(wallet, (totals.get(wallet) ?? 0n) + amount);
}

function mismatches(expected: Map<string, bigint>, actual: Map<string, bigint>) {
  return [...new Set([...expected.keys(), ...actual.keys()])].filter(w => expected.get(w) !== actual.get(w)).length;
}

export async function backfillAgentEarnings(db: Firestore, apply = false, backup: unknown = [], older: HistoricalPolicy = historicalPolicy) {
  const index = memberIndex(backup);
  const ledger = new Map<string, ClaimLedgerRow>(), ledgerPoints = new Map<string, bigint>();
  const errors: Counts = {};
  function record(error: unknown, fallback: Check) {
    const checks = failure(error, fallback);
    for (const k of Object.keys(checks) as Check[]) errors[k] = (errors[k] ?? 0) + checks[k]!;
  }
  await visitQueryDocuments(db.collection(CLAIM_LEDGER_COLLECTION).where('settled', '==', true), doc => {
    const row = doc.data() as ClaimLedgerRow;
    if (row.leg !== 'beneficiary') return;
    if (!row.settled_batch_id) {
      errors.ledger_without_batch = (errors.ledger_without_batch ?? 0) + 1;
      return;
    }
    const claim = row.claim_id.toLowerCase(), wallet = address(row.contributor);
    if (row.lane !== 'standard' || ledger.has(claim) || doc.id !== row.claim_key) invalid('ledger_mismatch');
    ledger.set(claim, row);
    totalInto(ledgerPoints, wallet, uint(row.record_points_atomic));
  });
  const matchedPoints = new Map<string, bigint>(), aliases = new Map<string, string>();
  const expectedNet = new Map<string, bigint>(), allocated = new Map<string, bigint>();
  const plans: { batch: SettlementBatchDoc; credits: Credit[] }[] = [];
  const seen = new Set<string>();
  let paid = 0n, other = 0n;
  await visitQueryDocuments(db.collection(SETTLEMENT_BATCHES_COLLECTION).where('applied', '==', true), async doc => {
    const batch = doc.data() as SettlementBatchDoc;
    if (batch.lane !== 'standard' || !batch.members.some(m => m.leg === 'beneficiary')) return;
    let items: Payment[], rate: bigint;
    try {
      items = payments(batch);
      rate = await verifiedRate(db, batch, items, older);
    } catch (error) { record(error, 'batch_policy'); return; }
    const credits: Credit[] = [];
    for (const item of items) {
      if (seen.has(item.claim_id)) invalid('duplicate_claim');
      seen.add(item.claim_id);
      totalInto(expectedNet, item.contributor, net(item.after, rate) - net(item.before, rate));
    }
    // Each payment already knows its place in the calldata, so the reads can overlap.
    for (let i = 0; i < items.length; i += 50) {
      const settled = await Promise.allSettled(items.slice(i, i + 50).map(item => creditFor(db, item, rate, index, aliases, ledger)));
      for (const result of settled) {
        if (result.status === 'rejected') { record(result.reason, 'evidence_invalid'); continue; }
        const c = result.value;
        if (ledger.has(c.claim)) totalInto(matchedPoints, c.wallet, uint(c.points));
        totalInto(allocated, c.wallet, sum(c.amounts));
        paid += sum(c.amounts);
        other += uint(c.amounts[OTHER_AGENTS] ?? '0');
        credits.push(c);
      }
    }
    plans.push({ batch, credits });
  });
  if (Object.keys(errors).length) throw new EarningsRefusal(errors);
  const netFailures = mismatches(expectedNet, allocated);
  if (netFailures) throw new EarningsRefusal({ calldata_net: netFailures });
  const ledgerFailures = mismatches(ledgerPoints, matchedPoints);
  if (ledgerFailures || [...ledger.keys()].some(k => !seen.has(k))) throw new EarningsRefusal({ ledger_mismatch: ledgerFailures || 1 });
  // Validate the already-posted portion independently. A missing marker,
  // orphaned wallet total, or split inconsistent with its markers must stop
  // the entire backfill before any document is written.
  const counted = new Map<string, Split>();
  for (const { credits } of plans) for (const credit of credits) {
    if (!credit.counted) continue;
    const split = counted.get(credit.wallet) ?? {};
    for (const [actor, n] of Object.entries(credit.amounts)) add(split, actor, uint(n));
    counted.set(credit.wallet, split);
  }
  await visitQueryDocuments(db.collection(AGENT_EARNINGS), doc => {
    if (doc.id === 'cursor' || doc.id === 'ready') return;
    if (doc.id.startsWith('paid_')) {
      if (!seen.has(doc.id.slice(5))) invalid('marker_mismatch');
      return;
    }
    const wallet = address(doc.id);
    const existing = readPaidSplit(doc.data()), split = counted.get(wallet) ?? {};
    if (!sameSplit(existing, split)) errors.marker_mismatch = (errors.marker_mismatch ?? 0) + 1;
    counted.delete(wallet);
  });
  if (counted.size || errors.marker_mismatch) throw new EarningsRefusal({ marker_mismatch: counted.size + (errors.marker_mismatch ?? 0) });
  let written = 0;
  if (apply) for (const { batch, credits } of plans) written += await post(db, batch, credits);
  if (apply) await db.collection(AGENT_EARNINGS).doc('ready').set({ complete: true });
  return { apply, wallets: expectedNet.size, claims: seen.size, paid_atomic: String(paid), other_atomic: String(other), written };
}
