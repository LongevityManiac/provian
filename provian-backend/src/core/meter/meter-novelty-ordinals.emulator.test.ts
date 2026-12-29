/** Real ingest, accrual, seal, Firestore commit and counter effects. Stateful Redis counters
 * reproduce delayed batch writes. This MUST fail on pre-fix master: [60] repeats ordinal 25
 * while [1,...] crosses ordinal 50. Run with FIRESTORE_EMULATOR_HOST set. */
import { describe, it, expect, jest, beforeAll } from '@jest/globals';
import { createHash } from 'crypto';

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST;
const suite = EMULATOR ? describe : describe.skip;

const memory = new Map<string, unknown>();
const readBarriers = new Map<string, () => Promise<void>>();
jest.mock('../../cache', () => ({
  cache: {
    getUserDailyPECountStrict: async (u: string) => {
      const count = memory.get(`daily:${u}`) ?? 24;
      await readBarriers.get(u)?.();
      return count;
    },
    getUserActionTypeCountStrict: async (u: string, a: string) => memory.get(`occ:${u}:${a}`) ?? 24,
    isArtifactHashSeen: async () => false,
    recordArtifactHash: async () => {},
    incrementUserActionTypeCount: async () => 1,
    incrementHourlyPECount: async () => {},
    commitPEAccountingCountersOnce: async (p: { peId: string; userId: string; actionType: string }) => {
      const claim = `claimed:${p.peId}`;
      if (memory.has(claim)) return { idempotent: true };
      memory.set(claim, true);
      for (const key of [`daily:${p.userId}`, `occ:${p.userId}:${p.actionType}`]) memory.set(key, Number(memory.get(key) ?? 24) + 1);
      return { idempotent: false };
    },
    checkRateLimit: async () => ({ allowed: true }),
    get: async (k: string) => memory.get(k) ?? null,
    set: async (k: string, v: unknown) => { memory.set(k, v); },
    del: async (k: string) => { memory.delete(k); },
    setBeneficiaryStatus: async () => {},
    getBeneficiaryStatus: async () => null,
  },
  CacheUnavailableError: class CacheUnavailableError extends Error {},
}));
jest.mock('../foundation-membership/client', () => ({
  loadFoundationMembershipConfig: () => ({ enabled: false }), queueInitialMembershipGrants: async () => {},
}));

jest.setTimeout(60_000);

const RUN = `s${Date.now().toString(36)}`;
const NOW = Date.now();

function fp(seed: string): string {
  return createHash('sha256').update(`${RUN}:${seed}`).digest('hex');
}

type Wire = typeof import('./meter-wire');
let db: FirebaseFirestore.Firestore;
let wire: Wire;
const committedRows = new Map<string, Record<string, unknown>>();

async function seedUnlinkedAgent(walletId: string, agentId: string, address: string): Promise<void> {
  await db.collection('agent_wallets').doc(walletId).set({
    id: walletId, agent_id: agentId, address, status: 'active', created_at: NOW - 86_400_000,
    operational_reserve_ratio: null, parent_wallet_id: null,
    linked_human_wallet_id: null, linked_human_user_id: null, linked_human_address: null,
  });
  const { canonicalAgentPeHash } = await import('../agent-wallet/canonical-agent-pe-chain');
  const rel = {
    state: 'unlinked', human_wallet_id: null, human_user_id: null, human_address: null,
    operational_reserve_ratio: null, parent_wallet_id: null, revision: 1,
  };
  const sourcePeId = `pe_rel_${walletId}`;
  const canonical = {
    id: sourcePeId, wallet_id: walletId, agent_id: agentId, user_id: agentId, actor_address: address,
    action_type: 'agent_wallet_created', timestamp: 1, prev_hash: '0x0000', attestation_type: 'software',
    metadata: { beneficiary_relationship: rel },
    compute: null, geo: null, execution_env: null, cited_pe_ids: null, parent_goal_pe_id: null,
  };
  const hash = canonicalAgentPeHash(canonical);
  await db.collection('identity_pes_legacy_v1').doc(sourcePeId).set({
    ...canonical, hash, policy_action_type: 'wallet_created', integration_source: 'agent_bank_generate_pe',
    counterparty_address: null, counterparty_type: null, session_lineage: null, self_referencing: false,
    trust_level_at_creation: null, created_at: 1, durability: 'final',
  });
  await db.collection('agent_beneficiary_relationships_v1').doc(walletId).set({
    schema_version: 'agent-beneficiary-relationship/v1', wallet_id: walletId, agent_id: agentId, ...rel,
    source_action_type: 'agent_wallet_created', source_pe_id: sourcePeId, source_pe_hash: hash,
    created_at_ms: 1, updated_at_ms: 1,
  });
}

interface Device {
  readonly deviceId: string;
  readonly agentId: string;
  readonly walletId: string;
  readonly address: string;
  chainTip: string;
  seq: number;
  prevBatch: string;
  n: number;
}

async function newDevice(tag: string): Promise<Device> {
  const d: Device = {
    deviceId: `dev_${tag}_${RUN}`,
    agentId: `agent_${tag}_${RUN}`,
    walletId: `wallet_aw_${tag}${RUN}`,
    address: `0x${createHash('sha256').update(`${tag}${RUN}`).digest('hex').slice(0, 40)}`,
    chainTip: 'genesis', seq: 0, prevBatch: 'genesis', n: 0,
  };
  await seedUnlinkedAgent(d.walletId, d.agentId, d.address);
  await db.collection('devices').doc(d.deviceId).set(deviceDoc(d) as unknown as Record<string, unknown>);
  return d;
}

function deviceDoc(d: Device): import('../../routes/middleware/device-auth').DeviceDocument {
  return {
    device_id: d.deviceId, owner_type: 'agent', owner_user_id: d.agentId, owner_wallet_id: d.walletId,
    owner_address: d.address, signing_method: 'bearer', attestation_capability: 'software',
    platform: 'darwin', status: 'active',
  } as unknown as import('../../routes/middleware/device-auth').DeviceDocument;
}

function chatPe(d: Device, fingerprint: string, timestamp: number): import('./meter-wire').PeV2 {
  const pe = {
    schema: wire.PE_V2_SCHEMA, pe_id: `pe_${d.deviceId}_${d.n++}`, device_id: d.deviceId, prev_hash: d.chainTip,
    timestamp, action_type: 'ai_conversation',
    metadata: { session_fingerprint_hash: fingerprint, surface: 'claude_code' },
  };
  d.chainTip = wire.peHashOf(pe);
  return pe;
}

async function laneFor(d: Device, singleLaneCut: boolean, nowMs: number): Promise<import('./meter-ingest').MeterLane> {
  const deviceAct = await import('./device-act');
  const cache = (await import('../../cache')).cache;
  const dl = await deviceAct.openDeviceBatchLane({
    db, cache, device: deviceDoc(d), signatureAuthenticated: false, bodyBound: true, receivedAtMs: nowMs,
  });
  return {
    deviceId: d.deviceId, actorId: dl.ownerId, resolveSealedRecipient: () => null,
    mapAct: (act, relayPeId) => deviceAct.deviceActToAccrualParams(dl, act, relayPeId),
    extraWrites: () => { const w = deviceAct.laneLineageWrite(dl); return w ? [w] : []; },
    singleLaneCut,
  };
}

function batchOf(d: Device, pes: import('./meter-wire').PeV2[], createdAt: number): import('./meter-wire').PeBatch {
  return wire.buildBatch({ device_id: d.deviceId, seq: d.seq + 1, prev_batch_hash: d.prevBatch, created_at_ms: createdAt, pes });
}

function accept(d: Device, batch: import('./meter-wire').PeBatch): void {
  d.seq = batch.seq;
  d.prevBatch = wire.batchHashOf(batch);
}

suite('novelty ordinals are independent of batch partition (native Firestore)', () => {
  beforeAll(async () => {
    process.env.GCLOUD_PROJECT = 'demo-meter';
    const admin = (await import('firebase-admin')).default;
    if (admin.apps.length === 0) admin.initializeApp({ projectId: 'demo-meter' });
    process.env.FIRESTORE_DATABASE_ID = 'novelty-' + RUN;
    const raw = (await import('firebase-admin/firestore')).getFirestore(admin.app(),process.env.FIRESTORE_DATABASE_ID);
    db = (await import('../../firestore-db')).relayDb();
    const {PRIVATE_RETENTION_STATE_COLLECTION,PRIVATE_RETENTION_STATE_DOC} = await import('../provenance/private-retention');
    await raw.collection(PRIVATE_RETENTION_STATE_COLLECTION).doc(PRIVATE_RETENTION_STATE_DOC).set({opaque_ids_ready:true,opaque_records_complete:true});
    wire = await import('./meter-wire');
    const commits = await import('./meter-commit');
    const commit = commits.commitMeterBatch;
    jest.spyOn(commits, 'commitMeterBatch').mockImplementation(async (database, input) => {
      const receipt = await commit(database, input);
      for (const act of input.acts) if (act.kind === 'priced') committedRows.set(act.outcome.relayPeId, act.outcome.row);
      return receipt;
    });
  });

  async function checkHistory(actorId: string) {
    const { readActorStats } = await import('../pvt/actor-stats');
    const { assembleVocabulary } = await import('../presentation/vocabulary');
    const stats = await readActorStats(db, actorId);
    const facts = assembleVocabulary({
      stats, principal: {kind: 'agent', walletId: 'test', peOwnerUserId: actorId, address: '0xabc'},
      nowMs: NOW + 900000, inEdges: [], outEdges: {signer: actorId, owners: new Map(), totalEdges: 0},
      registeredDevices: 0, bondActive: 0, openBondClaimsAgainst: 0, invalidationActive: 0, humanBeneficiary: 0,
      linkedAgents: 0, presentationsProduced: 0, presentationsRecent: 0, presentationsWindowed: {30: 0, 90: 0, 365: 0},
    });
    expect(facts['continuity.chain_depth']).toBe(3);
    expect(facts['work.total']).toBe(2);
    expect(facts['work.witnessed']).toBe(2);
    expect(facts['work.witnessed_90d']).toBe(2);
    expect(facts['work.external_events']).toBe(0);
  }

  it.each(['same', 'split', 'devices', 'race'])('a second sighting of the same act leaves both ordinals intact (%s)', async mode => {
    const { ingestMeterBatch } = await import('./meter-ingest');
    const root = await newDevice('once' + mode);
    const other = { ...root, deviceId: root.deviceId + '_b' };
    await db.collection('devices').doc(other.deviceId).set(deviceDoc(other) as unknown as Record<string, unknown>);
    const send = async (device: Device, ids: number[], step: number) => {
      const now = NOW + 301000 * step;
      const pes = ids.map(id => chatPe(device, fp(mode + '/' + id), NOW - 60000 + step));
      const batch = batchOf(device, pes, now);
      const lane = await laneFor(device, true, now);
      const result = await ingestMeterBatch(db, lane, batch, now);
      expect(result.status).toBe(201);
      const receipt = result.body as import('./meter-store').MeterBatchReceipt;
      expect(receipt.acts).toHaveLength(ids.length);
      const retry = await ingestMeterBatch(db, lane, batch, now + 1);
      expect(retry.status).toBe(200);
      expect(retry.body).toEqual(receipt);
      accept(device, batch);
      return receipt.acts;
    };
    const pair = mode === 'same' ? await send(root, [0, 0], 0)
      : mode === 'race' ? (await Promise.all([send(root, [0], 0), send(other, [0], 0)])).flat()
      : [...await send(root, [0], 0), ...await send(mode === 'devices' ? other : root, [0], 1)];
    expect(pair.filter(a => a.disposition === 'eligible')).toHaveLength(1);
    expect(pair.filter(a => a.reason === 'mint_once_duplicate' && a.record_points_atomic === '0')).toHaveLength(1);
    const [fresh] = await send(root, [1], 2);
    expect(fresh.disposition).toBe('eligible');
    await checkHistory(root.agentId);
    const snapshot = committedRows.get(fresh.relay_pe_id)?.economic_snapshot as import('../pvt/policy/monetary-accounting').RecordEconomicSnapshot;
    const factors = snapshot.recordTimeFactors;
    // The suite starts with 24 existing acts. Only two new acts occurred.
    expect([factors.dailyOrdinal, factors.occurrenceOrdinal,
      memory.get('daily:' + root.agentId), memory.get('occ:' + root.agentId + ':ai_conversation')])
      .toEqual([26, 26, 26, 26]);
  });

  it('a second report of the same local commit leaves the next commit at its original weight', async () => {
    const { ingestMeterBatch } = await import('./meter-ingest');
    const d = await newDevice('gitOnce');
    const outcomes = [];
    for (const [step, identity] of [1, 1, 2].entries()) {
      const now = NOW + step * 301000;
      const pe = {schema: wire.PE_V2_SCHEMA, pe_id: 'pe_' + d.deviceId + '_' + step,
        device_id: d.deviceId, prev_hash: d.chainTip, timestamp: NOW - 60000 + step,
        action_type: 'coding_session', metadata: {tool: 'provian-observer-git',
          commit_sha: fp('local' + identity).slice(0, 40), files_changed: 1, success: true}};
      d.chainTip = wire.peHashOf(pe);
      const batch = batchOf(d, [pe], now);
      const result = await ingestMeterBatch(db, await laneFor(d, true, now), batch, now);
      expect(result.status).toBe(201);
      const receipt = result.body as import('./meter-store').MeterBatchReceipt;
      outcomes.push(receipt.acts[0]);
      accept(d, batch);
    }
    expect(outcomes.map(a => a.disposition)).toEqual(['eligible', 'duplicate', 'eligible']);
    expect(outcomes[1].record_points_atomic).toBe('0');
    await checkHistory(d.agentId);
    const snapshot = committedRows.get(outcomes[2].relay_pe_id)?.economic_snapshot as import('../pvt/policy/monetary-accounting').RecordEconomicSnapshot;
    expect([snapshot.recordTimeFactors.dailyOrdinal, snapshot.recordTimeFactors.occurrenceOrdinal,
      memory.get('daily:' + d.agentId), memory.get('occ:' + d.agentId + ':coding_session')])
      .toEqual([26,26,26,26]);
  });

  it('a commit seen again after its claim record expired is a duplicate, and the rest of its batch still counts', async () => {
    const { ingestMeterBatch } = await import('./meter-ingest');
    const d = await newDevice('gitExpired');
    const sha = fp('expired').slice(0, 40);
    const first = batchOf(d, [commitPeOf(d, 0, sha)], NOW);
    expect((await ingestMeterBatch(db, await laneFor(d, true, NOW), first, NOW)).status).toBe(201);
    accept(d, first);
    const claims = await db.collection('commit_mint_claims').where('event_id', '==', sha).get();
    expect(claims.size).toBe(1);
    await claims.docs[0].ref.delete(); // The store's own expiry, 31 days after the commit.
    const now = NOW + 301000;
    const again = batchOf(d, [commitPeOf(d, 1, sha), commitPeOf(d, 2, fp('fresh').slice(0, 40))], now);
    const result = await ingestMeterBatch(db, await laneFor(d, true, now), again, now);
    expect(result.status).toBe(201);
    const receipt = result.body as import('./meter-store').MeterBatchReceipt;
    expect(receipt.acts.map(a => a.disposition)).toEqual(['duplicate', 'eligible']);
    expect(receipt.acts[0].record_points_atomic).toBe('0');
  });

  /** Runs `during` between the next claim read and its fingerprint read, where a concurrent writer can land. */
  async function betweenClaimReads(during: () => Promise<void>): Promise<() => number> {
    const { BatchOccurrences } = await import('./batch-occurrences');
    const contains = BatchOccurrences.prototype.contains;
    let ran = 0;
    const spy = jest.spyOn(BatchOccurrences.prototype, 'contains').mockImplementation(async function (this: InstanceType<typeof BatchOccurrences>, actor, occurrence) {
      spy.mockRestore(); // one read only, and nothing left installed for a later test
      ran += 1;
      await during();
      return contains.call(this, actor, occurrence);
    });
    return () => ran;
  }
  const commitPeOf = (d: Device, step: number, commit: string, timestamp = NOW - 60000 + step) => {
    const pe = {schema: wire.PE_V2_SCHEMA, pe_id: 'pe_' + d.deviceId + '_' + step,
      device_id: d.deviceId, prev_hash: d.chainTip, timestamp,
      action_type: 'coding_session', metadata: {tool: 'provian-observer-git',
        commit_sha: commit, files_changed: 1, success: true}};
    d.chainTip = wire.peHashOf(pe);
    return pe;
  };

  it('a batch re-sent while its first copy is landing gets the receipt of the first', async () => {
    const { ingestMeterBatch } = await import('./meter-ingest');
    const d = await newDevice('gitResend');
    const batch = batchOf(d, [commitPeOf(d, 0, fp('resend').slice(0, 40))], NOW);
    let landed: import('./meter-ingest').MeterIngestResult | null = null;
    const ran = await betweenClaimReads(async () => {
      landed = await ingestMeterBatch(db, await laneFor(d, true, NOW), batch, NOW);
    });
    const second = await ingestMeterBatch(db, await laneFor(d, true, NOW), batch, NOW + 18000);
    expect(ran()).toBe(1);
    const first = landed as unknown as import('./meter-ingest').MeterIngestResult;
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect((second.body as import('./meter-store').MeterBatchReceipt).acts[0].disposition).toBe('eligible');
  });

  it('a commit another device lands mid-pricing is a duplicate that still names the claim it lost to', async () => {
    const { ingestMeterBatch } = await import('./meter-ingest');
    const root = await newDevice('gitCross');
    const other = { ...root, deviceId: root.deviceId + '_b' };
    await db.collection('devices').doc(other.deviceId).set(deviceDoc(other) as unknown as Record<string, unknown>);
    const sha = fp('cross').slice(0, 40);
    // Seen on another day, so no shared day counter re-prices the loser: only the claim read decides.
    const winner = batchOf(other, [commitPeOf(other, 0, sha, NOW - 2 * 86_400_000)], NOW);
    const ran = await betweenClaimReads(async () => {
      expect((await ingestMeterBatch(db, await laneFor(other, true, NOW), winner, NOW)).status).toBe(201);
    });
    const result = await ingestMeterBatch(db, await laneFor(root, true, NOW), batchOf(root, [commitPeOf(root, 0, sha)], NOW), NOW);
    expect(ran()).toBe(1);
    expect(result.status).toBe(201);
    const [act] = (result.body as import('./meter-store').MeterBatchReceipt).acts;
    expect([act.disposition, act.record_points_atomic]).toEqual(['duplicate', '0']);
    const claims = await db.collection('commit_mint_claims').where('event_id', '==', sha).get();
    expect(claims.size).toBe(1);
    expect(committedRows.get(act.relay_pe_id)?.mint_once_claim_evidence).toMatchObject([
      { relation: 'duplicate', claim: { claim_kind: 'commit', owner_pe_id: claims.docs[0].data().owner_pe_id } }]);
  });

  it.each(['before', 'during'])('a push that takes over a commit the device landed %s its pricing keeps the device as its corroboration', async when => {
    const { ingestMeterBatch } = await import('./meter-ingest');
    const { buildRelayActIntake, priceRelayAct } = await import('./meter-relay-authored');
    const d = await newDevice('forge' + when);
    const sha = fp('forge' + when).slice(0, 40);
    const batch = batchOf(d, [commitPeOf(d, 0, sha)], NOW);
    let devicePeId = '';
    const land = async () => {
      const result = await ingestMeterBatch(db, await laneFor(d, true, NOW), batch, NOW);
      expect(result.status).toBe(201);
      devicePeId = (result.body as import('./meter-store').MeterBatchReceipt).acts[0].relay_pe_id;
    };
    const ran = when === 'during' ? await betweenClaimReads(land) : (await land(), () => 1);
    const pe = {schema: wire.PE_V2_SCHEMA, pe_id: 'pe_forge_' + d.deviceId, device_id: 'relay:' + d.agentId, prev_hash: 'genesis',
      timestamp: NOW - 30000, action_type: 'service:github_commit', metadata: {commit_sha: sha, verified: true}};
    const accrual = {peId: pe.pe_id, userId: d.agentId, actionType: pe.action_type, peHash: wire.peHashOf(pe), timestamp: pe.timestamp,
      integrationSource: 'agent_bank_generate_pe', attestationDepth: 'software', ownerType: 'agent', walletAddress: d.address,
      commitSha: sha, witnessClass: 'forge_witnessed', economicEvidenceState: 'verified', economicCanonicalEventId: 'github:commit:' + sha,
      throwOnError: true} as import('../../pvt-accrual').RecordPEAccrualParams;
    const receipt = await priceRelayAct(db, buildRelayActIntake({pe, actorId: d.agentId, accrual, sealed: [], nowMs: NOW}), {nowMs: NOW});
    expect(ran()).toBe(1);
    expect(receipt!.acts[0].disposition).toBe('eligible');
    // Same UTC day, so the shared day counter moves too: the takeover must survive the re-pricing.
    expect(committedRows.get(pe.pe_id)).toMatchObject({corroboration_status: 'service_grant_attested', corroboration_source: devicePeId});
    const { readActRow } = await import('./act-row-store');
    expect((await readActRow(db, devicePeId))?.row).toMatchObject({mint_status: 'corroborated_duplicate'});
    const { readActorStats } = await import('../pvt/actor-stats');
    const stats = await readActorStats(db, d.agentId);
    // One commit, two witnesses: the push is the repeat observation, never a second act of work.
    expect([stats?.pe_count, stats?.continuity_records]).toEqual([1, 1]);
  });

  it.each(['x402', 'financial_settlement', 'occurrence', 'device_occurrence', 'completion'] as const)(
    'a %s act another witness lands mid-pricing is a duplicate that names the claim it lost to', async kind => {
      const { buildRelayActIntake, priceRelayAct } = await import('./meter-relay-authored');
      const d = await newDevice('race' + kind.replace('_', ''));
      const tx = '0x' + fp('tx' + kind);
      const payment = {walletAddress: d.address, counterpartyAddress: '0x' + 'c2'.repeat(20)};
      const keyed = {
        x402: {actionType: 'x402_payment', x402PayerAddress: d.address, x402SettlementTxHash: tx, x402ChainVerified: true,
          economicCanonicalEventId: `8453:${tx}:0`, ...payment},
        financial_settlement: {actionType: 'send', economicCanonicalEventId: `8453:${tx}:3`, ...payment},
        occurrence: {actionType: 'service:github_commit', sovereignWorkOccurrenceId: 'race-occurrence-1',
          sovereignWorkSignerAddress: d.address, economicCanonicalEventId: 'race-occurrence-1'},
        device_occurrence: {actionType: 'service:github_commit', deviceWitnessedOccurrenceHash: fp('race'),
          economicCanonicalEventId: 'race-device-occurrence'},
        completion: {actionType: 'escrow_completed', completionCanonicalId: 'escrow:esc_race-1',
          economicCanonicalEventId: `8453:${tx}:7`, ...payment},
      }[kind];
      const price = async (tag: string, timestamp: number) => {
        const pe = {schema: wire.PE_V2_SCHEMA, pe_id: `pe_${tag}_${d.deviceId}`, device_id: 'relay:' + d.agentId, prev_hash: 'genesis',
          timestamp, action_type: keyed.actionType, metadata: {verified: true}};
        const accrual = {...keyed, peId: pe.pe_id, userId: d.agentId, peHash: wire.peHashOf(pe), timestamp, ownerType: 'agent',
          integrationSource: 'agent_bank_generate_pe', attestationDepth: 'software', economicEvidenceState: 'verified',
          throwOnError: true} as unknown as import('../../pvt-accrual').RecordPEAccrualParams;
        const receipt = await priceRelayAct(db, buildRelayActIntake({pe, actorId: d.agentId, accrual, sealed: [], nowMs: NOW}), {nowMs: NOW});
        return receipt!.acts[0];
      };
      // The winner is dated another day, so no shared day counter re-prices the loser for another reason.
      const landed: import('./meter-store').MeterActReceipt[] = [];
      const ran = await betweenClaimReads(async () => { landed.push(await price('winner', NOW - 2 * 86_400_000)); });
      const loser = await price('loser', NOW - 30000);
      expect(ran()).toBe(1);
      expect(landed.map(act => [act.relay_pe_id, act.disposition])).toEqual([['pe_winner_' + d.deviceId, 'eligible']]);
      expect([loser.disposition, loser.record_points_atomic]).toEqual(['duplicate', '0']);
      expect(committedRows.get(loser.relay_pe_id)?.mint_once_claim_evidence).toMatchObject([
        {relation: 'duplicate', claim: {claim_kind: kind, owner_pe_id: landed[0].relay_pe_id}}]);
    });

  /** Runs `during` right after the next pricing pass reads its counters, before it reads any claim. */
  async function afterCounterRead(during: () => Promise<void>): Promise<() => number> {
    const { BatchPricingCounters } = await import('./batch-pricing-counters');
    const counts = BatchPricingCounters.prototype.counts;
    let ran = 0;
    const spy = jest.spyOn(BatchPricingCounters.prototype, 'counts').mockImplementation(async function (this: InstanceType<typeof BatchPricingCounters>, ...args) {
      spy.mockRestore(); // one pass only, and nothing left installed for a later test
      const read = await counts.apply(this, args);
      ran += 1;
      await during();
      return read;
    });
    return () => ran;
  }
  type Accrual = import('../../pvt-accrual').RecordPEAccrualParams;
  /** One relay-authored act (a push or an on-chain release), priced through the real relay path. */
  async function relayAct(d: Device, tag: string, actionType: string, keyed: Partial<Accrual>, timestamp = NOW - 30000) {
    const { buildRelayActIntake, priceRelayAct } = await import('./meter-relay-authored');
    const pe = {schema: wire.PE_V2_SCHEMA, pe_id: `pe_${tag}_${d.deviceId}`, device_id: 'relay:' + d.agentId, prev_hash: 'genesis',
      timestamp, action_type: actionType, metadata: {verified: true}};
    const accrual = {...keyed, peId: pe.pe_id, userId: d.agentId, actionType, peHash: wire.peHashOf(pe), timestamp, ownerType: 'agent',
      integrationSource: 'agent_bank_generate_pe', attestationDepth: 'software', economicEvidenceState: 'verified',
      throwOnError: true} as unknown as Accrual;
    const intake = buildRelayActIntake({pe, actorId: d.agentId, accrual, sealed: [], nowMs: NOW});
    return { peId: pe.pe_id, price: async () => (await priceRelayAct(db, intake, {nowMs: NOW}))!.acts[0] };
  }
  const push = (d: Device, sha: string) => relayAct(d, 'push', 'service:github_commit',
    {commitSha: sha, witnessClass: 'forge_witnessed', economicCanonicalEventId: 'github:commit:' + sha, walletAddress: d.address});
  async function landCommits(d: Device, shas: string[]): Promise<string[]> {
    const { ingestMeterBatch } = await import('./meter-ingest');
    const batch = batchOf(d, shas.map((sha, i) => commitPeOf(d, i, sha)), NOW);
    const result = await ingestMeterBatch(db, await laneFor(d, true, NOW), batch, NOW);
    expect(result.status).toBe(201);
    accept(d, batch);
    return (result.body as import('./meter-store').MeterBatchReceipt).acts.map(act => act.relay_pe_id);
  }
  const rowOf = async (peId: string) => (await (await import('./act-row-store')).readActRow(db, peId))?.row;
  async function work(d: Device) {
    const stats = await (await import('../pvt/actor-stats')).readActorStats(db, d.agentId);
    return [stats?.pe_count, stats?.continuity_records];
  }

  it('a takeover re-priced because the device landed before its claim read keeps the device as its corroboration', async () => {
    const d = await newDevice('tkpush'), sha = fp('tkpush').slice(0, 40), act = await push(d, sha);
    let devicePeId = '';
    const ran = await afterCounterRead(async () => { [devicePeId] = await landCommits(d, [sha]); });
    expect((await act.price()).disposition).toBe('eligible');
    expect(ran()).toBe(1);
    expect(committedRows.get(act.peId)).toMatchObject({corroboration_status: 'service_grant_attested', corroboration_source: devicePeId});
    expect(await rowOf(devicePeId)).toMatchObject({mint_status: 'corroborated_duplicate', commit_takeover_demoted_by_pe_id: act.peId});
    expect(await work(d)).toEqual([1, 1]);
  });

  it('a completion takeover re-priced by an unrelated act still counts one completion', async () => {
    const d = await newDevice('tkcomp');
    const release = (tag: string) => relayAct(d, tag, 'escrow_completed', {completionCanonicalId: 'escrow:esc_' + d.deviceId.toLowerCase().replace(/_/g, '-'),
      economicCanonicalEventId: `8453:0x${fp(tag)}:7`, counterpartyAddress: '0x' + 'c2'.repeat(20), walletAddress: d.address});
    const incumbent = await release('offchain');
    expect((await incumbent.price()).disposition).toBe('eligible');
    // The off-chain confirmation witness: the one incumbent an on-chain release may displace.
    await db.collection('meter_act_keys_v1').doc(incumbent.peId).update({'row.completion_witness': 'counterparty_confirmation'});
    expect((await rowOf(incumbent.peId))?.completion_witness).toBe('counterparty_confirmation');
    const taker = await release('onchain');
    const ran = await afterCounterRead(async () => { await landCommits(d, [fp('tkcomp').slice(0, 40)]); });
    expect((await taker.price()).disposition).toBe('eligible');
    expect(ran()).toBe(1);
    expect(await rowOf(incumbent.peId)).toMatchObject({mint_status: 'corroborated_duplicate', completion_takeover_demoted_by_pe_id: taker.peId});
    expect(await work(d)).toEqual([2, 1]); // the completion and the commit; the second witness is a repeat
  });

  it('a takeover whose batch does not commit leaves the device owning its commit', async () => {
    const d = await newDevice('tkfail'), sha = fp('tkfail').slice(0, 40), [devicePeId] = await landCommits(d, [sha]);
    const commits = await import('./meter-commit');
    const commit = jest.mocked(commits.commitMeterBatch).getMockImplementation()!;
    jest.mocked(commits.commitMeterBatch).mockImplementationOnce((database, input) => commit(database, {...input,
      txnHooks: [...(input.txnHooks ?? []), {read: async () => { throw new Error('forced takeover abort'); }, write: () => {}}]}));
    const act = await push(d, sha);
    await expect(act.price()).rejects.toThrow('forced takeover abort');
    expect((await rowOf(devicePeId))?.mint_status).toBe('eligible');
    const claim = async () => (await db.collection('commit_mint_claims').where('event_id', '==', sha).get()).docs[0].data().owner_pe_id;
    expect(await claim()).toBe(devicePeId);
    expect((await act.price()).disposition).toBe('eligible'); // the replay takes over exactly as the first attempt would have
    expect(await claim()).toBe(act.peId);
    expect(committedRows.get(act.peId)).toMatchObject({corroboration_source: devicePeId});
    expect(await work(d)).toEqual([1, 1]);
  });

  /** A device-shaped batch whose commits price as pushes. No device lane carries one today; the batch must hold anyway. */
  async function pushBatch(d: Device, shas: string[]) {
    const { ingestMeterBatch } = await import('./meter-ingest');
    const other: Device = {...d, deviceId: d.deviceId + '_b', chainTip: 'genesis', seq: 0, prevBatch: 'genesis'};
    await db.collection('devices').doc(other.deviceId).set(deviceDoc(other) as unknown as Record<string, unknown>);
    const batch = batchOf(other, shas.map((sha, i) => commitPeOf(other, i, sha)), NOW);
    const lane = await laneFor(other, true, NOW);
    const pushes: import('./meter-ingest').MeterLane = {...lane, mapAct: async (act, id) => {
      const mapped = await lane.mapAct(act, id);
      return mapped.ok ? {...mapped, params: {...mapped.params, actionType: 'service:github_commit', witnessClass: 'forge_witnessed'}} : mapped;
    }};
    return async () => {
      const result = await ingestMeterBatch(db, pushes, batch, NOW);
      expect(result.status).toBe(201);
      return (result.body as import('./meter-store').MeterBatchReceipt).acts;
    };
  }

  it.each(['relay act', 'device batch'])('a takeover whose incumbent is taken into a payout before the commit corroborates it instead (%s)', async path => {
    const d = await newDevice('tkpaid' + path.length), sha = fp('tkpaid' + path).slice(0, 40), [devicePeId] = await landCommits(d, [sha]);
    const commits = await import('./meter-commit');
    const commit = jest.mocked(commits.commitMeterBatch).getMockImplementation()!;
    let priced = 0;
    jest.mocked(commits.commitMeterBatch).mockImplementationOnce(async (database, input) => {
      priced = input.acts.filter(act => act.kind === 'priced' && act.outcome.row.mint_status === 'eligible').length;
      const claims = (await db.collection('meter_pending_claims_v1').where('batch_hash', '==', d.prevBatch).get()).docs;
      expect(claims.length).toBeGreaterThan(0);
      for (const claim of claims) await claim.ref.update({state: 'registered'});
      return commit(database, input);
    });
    const sealed = path === 'relay act' ? await (await push(d, sha)).price() : (await (await pushBatch(d, [sha]))())[0];
    expect(priced).toBe(1); // it had priced as the new owner
    expect([sealed.disposition, sealed.record_points_atomic]).toEqual(['duplicate', '0']);
    expect(await rowOf(devicePeId)).toMatchObject({mint_status: 'eligible', corroboration_status: 'service_grant_attested', corroboration_source: sealed.relay_pe_id});
    expect(await work(d)).toEqual([1, 1]);
  });

  it('a takeover retried because its act lost another claim still takes over', async () => {
    const d = await newDevice('tkretry'), sha = fp('tkretry').slice(0, 40), [devicePeId] = await landCommits(d, [sha]);
    const claims = await import('../pvt/mint-once-claim');
    const act = await relayAct(d, 'push', 'service:github_commit', {commitSha: sha, witnessClass: 'forge_witnessed',
      economicCanonicalEventId: 'github:commit:' + sha, walletAddress: d.address, artifact_hash: fp('tkretry-artifact')});
    const race = jest.spyOn(claims, 'inspectPreparedMintOnceClaimInTransaction').mockImplementation(async () => {
      race.mockRestore();
      throw new claims.MintOnceClaimRaceError();
    });
    const sealed = await act.price();
    expect(jest.isMockFunction(claims.inspectPreparedMintOnceClaimInTransaction)).toBe(false); // the race happened
    expect(sealed.disposition).toBe('eligible');
    expect(committedRows.get(act.peId)).toMatchObject({corroboration_source: devicePeId});
    expect((await rowOf(devicePeId))?.mint_status).toBe('corroborated_duplicate');
  });

  /** The next act to price finds no payee, as a wallet the settlement inlet cannot use does: eligible, and held for its payee. */
  async function heldForPayee(price: () => Promise<string>): Promise<string> {
    const inlet = await import('../pvt/settlement/claim-inlet-source');
    const spy = jest.spyOn(inlet, 'resolvePayee').mockResolvedValue({kind: 'refused', reason: 'payee_wallet_unusable'});
    const peId = await price().finally(() => spy.mockRestore());
    expect((await db.collection('meter_held_acts_v1').doc(peId).get()).data()).toMatchObject(
      {held_reason: 'payee_payee_wallet_unusable', key: {row: {mint_status: 'eligible'}, legs: null}});
    return peId;
  }
  /** One entry per pending claim member, distinguishing the base from the additive lift. */
  async function payable(d: Device): Promise<string[]> {
    return (await db.collection('meter_pending_claims_v1').get()).docs.map(doc => doc.data())
      .filter(claim => claim.actor_id === d.agentId && claim.state === 'pending')
      .flatMap(claim => claim.acts.map((act: {relay_pe_id: string}) => (claim.unit === 'topup' ? 'lift:' : 'base:') + act.relay_pe_id)).sort();
  }

  it('a stored GitHub confirmation before a device batch pays only the increment once', async () => {
    const d = await newDevice('ghReceipt'), sha = fp('ghReceipt').slice(0, 40);
    const { rememberGitHubConfirmation } = await import('../witnesses/github-commit-receipt');
    await rememberGitHubConfirmation(db, d.agentId, sha, 'prior', NOW - 90000);
    await rememberGitHubConfirmation(db, d.agentId, sha, 'first', NOW - 3000);
    await rememberGitHubConfirmation(db, d.agentId, sha, 'mirror', NOW - 1000);
    const [id] = await landCommits(d, [sha, sha]);
    expect(await payable(d)).toEqual(['base:' + id, 'lift:' + id]);
    expect(await rowOf(id)).toMatchObject({corroboration_status: 'service_grant_attested', corroboration_received_at: NOW - 3000});
  });

  it('racing GitHub mirrors and a fresh device seal converge on the same payable increment', async () => {
    const {rememberGitHubConfirmation} = await import('../witnesses/github-commit-receipt');
    const {findPEsByCommitSha} = await import('../witnesses/pe-lookup');
    const {recordMeterIncumbentCorroboration} = await import('./meter-corroboration');
    const d = await newDevice('githubRace'), sha = fp('githubRace').slice(0, 40);
    const deliver = async (delivery: string) => {
      await rememberGitHubConfirmation(db, d.agentId, sha, delivery, NOW);
      for (const m of await findPEsByCommitSha(db, sha, 'github')) {
        if (m.userId !== d.agentId) continue;
        await recordMeterIncumbentCorroboration(db, {
          incumbentPeId: m.envelopeId, corroboratingPeId: delivery, nowMs: NOW,
          githubTarget: {actor: m.userId, hash: m.hash, sha}, status: 'service_grant_attested',
        });
      }
    };
    const [[id]] = await Promise.all([landCommits(d, [sha]), deliver('master'), deliver('prod')]);
    expect(await payable(d)).toEqual(['base:' + id, 'lift:' + id]);
    await deliver('prod');
    expect(await payable(d)).toEqual(['base:' + id, 'lift:' + id]);
    const active = (await db.collection('meter_pending_claims_v1').get()).docs.map(s => s.data())
      .filter(c => c.actor_id === d.agentId && c.state !== 'void');
    expect(active.map(c => [c.unit, c.record_points_atomic]).sort())
      .toEqual([['topup', '60000000000000000'], ['window', '240000000000000000']]);
    const batch = (await db.collection('meter_batches_v1').doc(active[0].batch_hash).get()).data();
    expect(batch?.topup_claim_keys).toEqual([active.find(c => c.unit === 'topup')!.claim_key]);
  });

  it.each(['wrong actor', 'wrong commit', 'before work', 'expired', 'held', 'aborted', 'device first'])(
    'a non-introducing confirmation respects the device act boundary (%s)', async mode => {
      const {rememberGitHubConfirmation} = await import('../witnesses/github-commit-receipt');
      const {recordMeterIncumbentCorroboration} = await import('./meter-corroboration');
      const {ingestMeterBatch} = await import('./meter-ingest');
      const d = await newDevice('gh' + fp(mode).slice(0, 8)), sha = fp('gh' + mode).slice(0, 40);
      const remember = () => rememberGitHubConfirmation(db, mode === 'wrong actor' ? 'elsewhere' : d.agentId,
        mode === 'wrong commit' ? 'b'.repeat(40) : sha, 'first', mode === 'before work' ? NOW - 60001 : NOW);
      if (mode !== 'device first') await remember();
      const batch = batchOf(d, [commitPeOf(d, 0, sha)], NOW);
      const lane = await laneFor(d, true, NOW);
      const receive = async () => {
        const r = await ingestMeterBatch(db, lane, batch, NOW);
        expect(r.status).toBe(201);
        return (r.body as import('./meter-store').MeterBatchReceipt).acts[0].relay_pe_id;
      };
      if (mode === 'aborted') {
        const fail = {...lane, txnHooks: () => [{read: async () => {}, write: () => { throw Error('abort seal'); }}]};
        await expect(ingestMeterBatch(db, fail, batch, NOW)).rejects.toThrow('abort seal');
        expect(await payable(d)).toEqual([]);
      }
      if (mode === 'expired') {
        // Check the exclusive horizon even if Firestore TTL has not deleted the marker.
        const {withGitHubConfirmations} = await import('../witnesses/github-commit-receipt');
        const {attestationEnhancementWindowMsFor} = await import('../pvt/policy/monetary-accounting');
        const time = NOW - attestationEnhancementWindowMsFor(NOW);
        const id = await receive();
        const key = (await db.collection('meter_act_keys_v1').doc(id).get()).data()!;
        const copy = {...key as import('./meter-act-key').MeterActKeyDoc, timestamp: time, row: {...key.row, timestamp: time, corroboration_status: 'none'}};
        const act = {...(await import('./meter-seal')).outcomeFromKey(copy, false), key: copy};
        const checked = await db.runTransaction(tx => withGitHubConfirmations(db, tx, [act]));
        expect(checked[0]).toBe(act);
        return;
      }
      const id = mode === 'held' ? await heldForPayee(receive) : await receive();
      if (mode === 'held') {
        expect(await payable(d)).toEqual([]);
        const {retryHeldActPayees} = await import('../pvt/held-act-recovery');
        await retryHeldActPayees(db, {nowMs: NOW + 1000});
        await retryHeldActPayees(db, {nowMs: NOW + 2000});
      }
      if (mode === 'device first') {
        await remember();
        const key = (await db.collection('meter_act_keys_v1').doc(id).get()).data()!;
        const target = {actor: d.agentId, sha, hash: key.pe_hash};
        const input = {incumbentPeId: id, corroboratingPeId: 'github', status: 'service_grant_attested', nowMs: NOW + 1000};
        for (const bad of [{actor: 'wrong'}, {sha: 'wrong'}, {hash: 'wrong'}]) {
          expect(await recordMeterIncumbentCorroboration(db, {...input, githubTarget: {...target, ...bad}})).toEqual({topups: 0});
        }
        for (const topups of [1, 0]) expect(await recordMeterIncumbentCorroboration(db, {...input, githubTarget: target})).toEqual({topups});
        expect((await rowOf(id))?.corroboration_received_at).toBe(NOW);
      }
      expect((await ingestMeterBatch(db, lane, batch, NOW + 2000)).status).toBe(200);
      const earns = ['device first', 'held', 'aborted'].includes(mode);
      expect(await payable(d)).toEqual(earns ? ['base:' + id, 'lift:' + id] : ['base:' + id]);
    });

  it.each(['deviceFirst', 'forgeFirst', 'heldFirst', 'heldTakeover'])(
    'the same commit earns its base and one independent witness lift (%s)', async order => {
      const { retryHeldActPayees } = await import('../pvt/held-act-recovery');
      const d = await newDevice(order), sha = fp(order).slice(0, 40);
      const act = await push(d, sha);
      const first = order === 'deviceFirst' || order === 'heldTakeover';
      if (first) await landCommits(d, [sha]);
      if (order.startsWith('held')) {
        await heldForPayee(async () => (await act.price()).relay_pe_id);
      } else {
        expect((await act.price()).disposition).toBe('eligible');
      }
      // The device recorded its commit before the push. Its batch can arrive later.
      if (!first) await landCommits(d, [sha]);
      if (order.startsWith('held')) {
        expect(await payable(d)).toEqual([]);
        await retryHeldActPayees(db, {nowMs: NOW + 1000});
        await retryHeldActPayees(db, {nowMs: NOW + 2000});
      }
      const { recordMeterIncumbentCorroboration } = await import('./meter-corroboration');
      expect(await recordMeterIncumbentCorroboration(db, {incumbentPeId: act.peId,
        corroboratingPeId: 'later', status: 'peer_verified', nowMs: NOW + 3000})).toEqual({topups: 0});
      const claims = (await db.collection('meter_pending_claims_v1').get()).docs.map(doc => doc.data())
        .filter(c => c.actor_id === d.agentId && c.state !== 'void');
      expect(claims.map(c => [c.unit === 'topup' ? 'lift' : 'base', c.record_points_atomic]).sort())
        .toEqual([['base', '720000000000000000'], ['lift', '180000000000000000']]);
      expect(await payable(d)).toEqual(['base:' + act.peId, 'lift:' + act.peId]);
      const batch = (await db.collection('meter_batches_v1').doc(claims[0].batch_hash).get()).data();
      expect(batch?.topup_claim_keys).toEqual([claims.find(c => c.unit === 'topup')!.claim_key]);
      expect(batch?.settlement_complete).toBe(false);
      expect(await rowOf(act.peId)).toMatchObject({corroboration_received_at: NOW});
      const { ECONOMIC_AGGREGATE_COLLECTION } = await import('../pvt/policy/economic-aggregate');
      const totals = (await db.collection(ECONOMIC_AGGREGATE_COLLECTION).doc(d.agentId).get()).data();
      expect(totals?.roles?.contributor?.frozen_projection_rated_atomic).toBe('900000000000000000');
    });

  it('an aborted witness batch leaves the push alone, then a retry credits it once', async () => {
    const { ingestMeterBatch } = await import('./meter-ingest');
    const d = await newDevice('abortWitness'), sha = fp('abortWitness').slice(0, 40);
    const act = await push(d, sha);
    expect((await act.price()).disposition).toBe('eligible');
    const batch = batchOf(d, [commitPeOf(d, 0, sha), commitPeOf(d, 1, sha)], NOW);
    const lane = await laneFor(d, true, NOW);
    const aborted = {...lane, txnHooks: () => [{read: async () => {}, write: () => { throw new Error('abort witness'); }}]};
    await expect(ingestMeterBatch(db, aborted, batch, NOW)).rejects.toThrow('abort witness');
    expect(await payable(d)).toEqual(['base:' + act.peId]);
    expect(await rowOf(act.peId)).toMatchObject({corroboration_status: 'none'});
    for (const status of [201, 200]) {
      expect((await ingestMeterBatch(db, lane, batch, NOW + 1000)).status).toBe(status);
      expect(await payable(d)).toEqual(['base:' + act.peId, 'lift:' + act.peId]);
      expect(await rowOf(act.peId)).toMatchObject({corroboration_received_at: NOW + 1000});
    }
  });

  it.each([-1, 0])('a minted push uses receipt time at the exclusive deadline (%i ms)', async offset => {
    const { attestationEnhancementWindowMsFor } = await import('../pvt/policy/monetary-accounting');
    const { ingestMeterBatch } = await import('./meter-ingest');
    const d = await newDevice('minted' + offset), sha = fp('minted' + offset).slice(0, 40);
    const recorded = NOW - attestationEnhancementWindowMsFor(NOW);
    const act = await relayAct(d, 'push', 'service:github_commit', {
      commitSha: sha, witnessClass: 'forge_witnessed', economicCanonicalEventId: 'github:commit:' + sha,
      walletAddress: d.address,
    }, recorded);
    expect((await act.price()).disposition).toBe('eligible');
    await db.collection('meter_act_keys_v1').doc(act.peId).update({'row.mint_status': 'minted'});
    const deadline = recorded + attestationEnhancementWindowMsFor(recorded);
    const at = deadline + offset;
    const batch = batchOf(d, [commitPeOf(d, 0, sha, NOW - 1000)], at);
    expect((await ingestMeterBatch(db, await laneFor(d, true, at), batch, at)).status).toBe(201);
    expect((await payable(d)).filter(id => id.startsWith('lift:'))).toEqual(offset < 0 ? ['lift:' + act.peId] : []);
    expect((await rowOf(act.peId))?.corroboration_received_at).toBe(offset < 0 ? at : null);
  });

  it('an old commit date cannot bring a late second witness back inside the window', async () => {
    const { attestationEnhancementWindowMsFor } = await import('../pvt/policy/monetary-accounting');
    const { ingestMeterBatch } = await import('./meter-ingest');
    const d = await newDevice('lateCommit'), sha = fp('lateCommit').slice(0, 40);
    const act = await push(d, sha);
    expect((await act.price()).disposition).toBe('eligible');
    const at = NOW - 30000 + attestationEnhancementWindowMsFor(NOW - 30000);
    const batch = batchOf(d, [commitPeOf(d, 0, sha, NOW - 1000)], at);
    expect((await ingestMeterBatch(db, await laneFor(d, true, at), batch, at)).status).toBe(201);
    expect(await rowOf(act.peId)).toMatchObject({corroboration_received_at: at});
    expect(await payable(d)).toEqual(['base:' + act.peId]);
  });

  it.each(['commit', 'completion'])('a %s held for its payee earns nothing once another witness has taken it over', async kind => {
    const { retryHeldActPayees } = await import('../pvt/held-act-recovery');
    const d = await newDevice('tkheld' + kind), sha = fp('tkheld' + kind).slice(0, 40);
    const release = (tag: string) => relayAct(d, tag, 'escrow_completed', {completionCanonicalId: 'escrow:esc_' + d.deviceId.toLowerCase().replace(/_/g, '-'),
      economicCanonicalEventId: `8453:0x${fp(tag)}:7`, counterpartyAddress: '0x' + 'c2'.repeat(20), walletAddress: d.address});
    const incumbent = await heldForPayee(async () => kind === 'commit' ? (await landCommits(d, [sha]))[0]
      : (await (await release('heldoff')).price()).relay_pe_id);
    if (kind === 'completion') {
      await db.collection('meter_act_keys_v1').doc(incumbent).update({'row.completion_witness': 'counterparty_confirmation'});
      const held = db.collection('meter_held_acts_v1').doc(incumbent), key = (await held.get()).data()!.key;
      await held.update({key: {...key, row: {...key.row, completion_witness: 'counterparty_confirmation'}}});
    }
    const taker = kind === 'commit' ? await push(d, sha) : await release('heldon');
    expect((await taker.price()).disposition).toBe('eligible');
    expect(await rowOf(incumbent)).toMatchObject({mint_status: 'corroborated_duplicate'});
    await retryHeldActPayees(db, {nowMs: NOW + 1000}); // its payee resolves again
    expect(await payable(d)).toEqual(kind === 'commit'
      ? ['base:' + taker.peId, 'lift:' + taker.peId] : ['base:' + taker.peId]);
    expect((await db.collection('meter_held_acts_v1').doc(incumbent).get()).exists).toBe(false);
    expect((await db.collection('meter_act_keys_v1').doc(incumbent).get()).data()?.held_reason).toBeNull();
    expect(await rowOf(incumbent)).toMatchObject({mint_status: 'corroborated_duplicate'});
    const { ECONOMIC_AGGREGATE_COLLECTION } = await import('../pvt/policy/economic-aggregate');
    const totals = (await db.collection(ECONOMIC_AGGREGATE_COLLECTION).doc(d.agentId).get()).data();
    expect(totals?.roles?.contributor?.pes_by_mint_status).toEqual({eligible: 1, corroborated_duplicate: 1});
  });

  it('a commit held for its payee earns once its payee resolves, until another witness takes it over', async () => {
    const { retryHeldActPayees } = await import('../pvt/held-act-recovery');
    const d = await newDevice('tkheldonly'), sha = fp('tkheldonly').slice(0, 40);
    const peId = await heldForPayee(async () => (await landCommits(d, [sha]))[0]);
    expect(await payable(d)).toEqual([]);
    await retryHeldActPayees(db, {nowMs: NOW + 1000});
    expect(await payable(d)).toEqual(['base:' + peId]);
    // Released first, then taken over: the claim its release created leaves with it.
    const taker = await push(d, sha);
    expect((await taker.price()).disposition).toBe('eligible');
    expect(await payable(d)).toEqual(['base:' + taker.peId, 'lift:' + taker.peId]);
  });

  it('takeovers in one batch each displace their own incumbent, and one commit is taken over once', async () => {
    const d = await newDevice('tkmany'), shas = [0, 1].map(i => fp('tkmany' + i).slice(0, 40)), incumbents = await landCommits(d, shas);
    const claimsOf = async (id: string) => (await db.collection('meter_pending_claims_v1').get()).docs.map(doc => doc.data())
      .filter(claim => claim.acts?.some((act: {relay_pe_id: string}) => act.relay_pe_id === id) && claim.state === 'pending');
    expect((await Promise.all(incumbents.map(claimsOf))).map(found => found.length)).toEqual([1, 1]);
    const acts = await (await pushBatch(d, [shas[0], shas[1], shas[0]]))();
    expect(acts.map(act => act.disposition)).toEqual(['eligible', 'eligible', 'duplicate']);
    for (const i of [0, 1]) {
      expect(await rowOf(incumbents[i])).toMatchObject({mint_status: 'corroborated_duplicate', commit_takeover_demoted_by_pe_id: acts[i].relay_pe_id});
      expect(committedRows.get(acts[i].relay_pe_id)).toMatchObject({corroboration_source: incumbents[i]});
      expect(await claimsOf(incumbents[i])).toEqual([]);
      expect((await claimsOf(acts[i].relay_pe_id)).map(c => c.unit).sort()).toEqual(['topup', 'window']);
    }
    expect(await claimsOf(acts[2].relay_pe_id)).toEqual([]);
    // Both device commits sat in one claim, voided by the push that emptied it.
    const emptied = (await db.collection('meter_pending_claims_v1').where('batch_hash', '==', d.prevBatch).get()).docs.map(doc => doc.data());
    expect(emptied.map(claim => [claim.state, claim.voided_by])).toEqual([['void', acts[1].relay_pe_id]]);
    // The owner's running totals count each commit as payable once, under the push that holds it.
    const { ECONOMIC_AGGREGATE_COLLECTION } = await import('../pvt/policy/economic-aggregate');
    const totals = (await db.collection(ECONOMIC_AGGREGATE_COLLECTION).doc(d.agentId).get()).data();
    expect(totals?.roles?.contributor?.pes_by_mint_status).toEqual({eligible: 2, corroborated_duplicate: 3});
    // A taken claim outlives the device's own expiry.
    for (const sha of shas) expect((await db.collection('commit_mint_claims').where('event_id', '==', sha).get()).docs.map(doc => doc.data().expire_at)).toEqual([null]);
  });

  async function sequence(tag: string, partitions: number[], single: boolean, mobile = false) {
    const { ingestMeterBatch } = await import('./meter-ingest');
    const { readBatchActPages } = await import('./meter-act-pages');
    const d = await newDevice(tag);
    if (mobile) await db.collection('wallets').doc(d.walletId).set({ user_id: d.agentId, address: d.address });
    const all = [];
    let index = 0;
    for (let b = 0; b < partitions.length; b++) {
      const now = NOW + b * ((await import('./meter-constants')).METER_MIN_BATCH_INTERVAL_MS + 1);
      const pes = Array.from({ length: partitions[b] }, () => {
        const fingerprint = fp(`${tag}:${index++}`);
        if (!mobile) return chatPe(d, fingerprint, NOW - 60_000);
        const pe = { schema: wire.PE_V2_SCHEMA, pe_id: `pe_${d.deviceId}_${d.n++}`, device_id: d.deviceId,
          prev_hash: d.chainTip, timestamp: NOW - 60_000, action_type: 'ai_conversation',
          ai_conversation_metadata: { provider: 'chatgpt', surface: 'mobile_wrapper', duration_ms: 1,
            active_duration_ms: 1, turn_count: 1, char_count: 1, image_count: 0, video_seconds: 0,
            session_fingerprint_hash: fingerprint, input_fidelity: 'full' } };
        d.chainTip = wire.peHashOf(pe);
        return pe;
      });
      const batch = batchOf(d, pes, now);
      let lane = await laneFor(d, single, now);
      if (mobile) {
        const { mobileActToAccrualParams } = await import('./mobile-act');
        const ml: import('./mobile-act').MobileBatchLane = { db, userId: d.agentId, deviceId: d.deviceId,
          attestationTier: 'software', deviceAttestationId: null, actorAddress: d.address,
          humanWalletDocId: d.walletId, receivedAtMs: now, appleAssertion: null, hooks: [], afterCommit: [] };
        lane = { deviceId: d.deviceId, actorId: d.agentId, resolveSealedRecipient: () => null,
          mapAct: (a, id) => mobileActToAccrualParams(ml, a, id), extraWrites: () => [], singleLaneCut: single };
      }
      const result = await ingestMeterBatch(db, lane, batch, now);
      expect(result.status).toBe(201);
      const receipt = result.body as import('./meter-store').MeterBatchReceipt;
      const pages = await readBatchActPages(db, receipt.batch_hash);
      for (const a of receipt.acts) {
        expect(a.disposition).toBe('eligible');
        expect(BigInt(a.record_points_atomic)).toBeGreaterThan(0n);
        const pageAct = pages.flatMap(p => Object.values(p.doc.acts)).find(r => r.relay_pe_id === a.relay_pe_id);
        const row = single ? committedRows.get(a.relay_pe_id) : (await (await import('../provenance/private-retention')).privateRetentionCollection(db, 'meter_act_keys_v1').doc(a.relay_pe_id).get()).data()?.row;
        expect(row).toBeDefined();
        const snapshot = row?.economic_snapshot as import('../pvt/policy/monetary-accounting').RecordEconomicSnapshot;
        all.push({ occurrence: snapshot.recordTimeFactors.occurrenceOrdinal, daily: snapshot.recordTimeFactors.dailyOrdinal,
          novelty: snapshot.recordTimeFactors.noveltyBps, points: a.record_points_atomic });
      }
      const again = await ingestMeterBatch(db, lane, batch, now + 1);
      expect(again.status).toBe(200);
      expect(again.body).toEqual(receipt);
      accept(d, batch);
    }
    expect(all).toHaveLength(60);
    expect(memory.get(`occ:${d.agentId}:ai_conversation`)).toBe(84);
    return all;
  }

  it.each([[true, false], [false, false], [true, true]])('large = split = one-at-a-time (single %s mobile %s)', async (single, mobile) => {
    const tag = `${single}${mobile}`;
    const large = await sequence(`${tag}large`, [60], single, mobile);
    const split = await sequence(`${tag}split`, [7, 19, 1, 33], single, mobile);
    const ones = await sequence(`${tag}ones`, Array(60).fill(1), single, mobile);
    expect(large).toEqual(ones);
    expect(split).toEqual(ones);
    expect(large.map(a => a.occurrence)).toEqual(Array.from({ length: 60 }, (_, i) => 25 + i));
    expect(large.map(a => a.daily)).toEqual(Array.from({ length: 60 }, (_, i) => 25 + i));
    expect(large[25].novelty).toBe(6000);
    expect(large[26].novelty).toBe(3000);
    console.log('[novelty partition]', JSON.stringify({single, mobile, acts: large.length, first: large[0], last: large[59]}));
  });
  it.each([[true, false], [false, false], [true, true]])('concurrent devices allocate one continuous sequence (single %s mobile %s)', async (single, mobile) => {
    const { ingestMeterBatch } = await import('./meter-ingest');
    const { readBatchActPages } = await import('./meter-act-pages');
    const root = await newDevice(`concurrent${single}${mobile}`);
    if (mobile) await db.collection('wallets').doc(root.walletId).set({ user_id: root.agentId, address: root.address });
    const devices = Array.from({ length: 3 }, (_, i) => ({ ...root, deviceId: `${root.deviceId}_${i}` }));
    let arrived = 0;
    let release!: () => void;
    const allRead = new Promise<void>((resolve) => { release = resolve; });
    readBarriers.set(root.agentId, async () => { if (++arrived === 3) release(); await allRead; });
    const jobs = await Promise.all(devices.map(async (d, i) => {
      await db.collection('devices').doc(d.deviceId).set(deviceDoc(d) as unknown as Record<string, unknown>);
      const pes = Array.from({ length: 20 }, (_, n) => {
        const fingerprint = fp(`${d.deviceId}:${n}`);
        if (!mobile) return chatPe(d, fingerprint, NOW - 60_000);
        const pe = { schema: wire.PE_V2_SCHEMA, pe_id: `pe_${d.deviceId}_${d.n++}`, device_id: d.deviceId,
          prev_hash: d.chainTip, timestamp: NOW - 60_000, action_type: 'ai_conversation',
          ai_conversation_metadata: { provider: 'chatgpt', surface: 'mobile_wrapper', duration_ms: 1,
            active_duration_ms: 1, turn_count: 1, char_count: 1, image_count: 0, video_seconds: 0,
            session_fingerprint_hash: fingerprint, input_fidelity: 'full' } };
        d.chainTip = wire.peHashOf(pe); return pe;
      });
      const batch = batchOf(d, pes, NOW + i);
      let lane = await laneFor(d, single, NOW);
      if (mobile) {
        const { mobileActToAccrualParams } = await import('./mobile-act');
        const ml: import('./mobile-act').MobileBatchLane = { db, userId: d.agentId, deviceId: d.deviceId,
          attestationTier: 'software', deviceAttestationId: null, actorAddress: d.address,
          humanWalletDocId: d.walletId, receivedAtMs: NOW, appleAssertion: null, hooks: [], afterCommit: [] };
        lane = { deviceId: d.deviceId, actorId: d.agentId, resolveSealedRecipient: () => null,
          mapAct: (a, id) => mobileActToAccrualParams(ml, a, id), extraWrites: () => [], singleLaneCut: single };
      }
      return { batch, lane };
    }));
    const results = await Promise.all(jobs.map(j => ingestMeterBatch(db, j.lane, j.batch, NOW)));
    readBarriers.delete(root.agentId);
    const seals = [];
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      expect(result.status).toBe(201);
      const receipt = result.body as import('./meter-store').MeterBatchReceipt;
      const pages = await readBatchActPages(db, receipt.batch_hash);
      for (const a of receipt.acts) {
        expect(a.disposition).toBe('eligible');
        const row = single ? committedRows.get(a.relay_pe_id)
          : (await (await import('../provenance/private-retention')).privateRetentionCollection(db, 'meter_act_keys_v1').doc(a.relay_pe_id).get()).data()?.row;
        expect(row).toBeDefined();
        const snapshot = row?.economic_snapshot as import('../pvt/policy/monetary-accounting').RecordEconomicSnapshot;
        seals.push({ ordinal: snapshot.recordTimeFactors.occurrenceOrdinal, daily: snapshot.recordTimeFactors.dailyOrdinal,
          novelty: snapshot.recordTimeFactors.noveltyBps, points: a.record_points_atomic });
      }
      const replay = await ingestMeterBatch(db, jobs[i].lane, jobs[i].batch, NOW + 1);
      expect(replay.status).toBe(200); expect(replay.body).toEqual(receipt);
    }
    seals.sort((a,b) => a.ordinal - b.ordinal);
    console.log('[novelty concurrent]', JSON.stringify({ single, mobile, acts: seals.length,
      distinct: new Set(seals.map(s => s.ordinal)).size, first: seals[0], last: seals.at(-1) }));
    expect(seals).toHaveLength(60);
    expect(seals.map(s => s.ordinal)).toEqual(Array.from({length: 60}, (_, i) => 25 + i));
    expect(seals.map(s => s.daily).sort((a,b) => a-b)).toEqual(Array.from({length: 60}, (_, i) => 25 + i));
    expect(seals.filter(s => s.novelty === 6000)).toHaveLength(26);
    expect(seals.filter(s => s.novelty === 3000)).toHaveLength(34);
    expect(memory.get(`occ:${root.agentId}:ai_conversation`)).toBe(84);
  });

  it('a paused cutover rejects the batch without initializing counters or advancing its tip', async () => {
    const { ingestMeterBatch } = await import('./meter-ingest');
    const { NOVELTY_COUNTERS_COLLECTION } = await import('./batch-pricing-counters');
    const d = await newDevice('cutover-pause');
    const b = batchOf(d, [chatPe(d, fp('cutover-pause'), NOW - 60_000)], NOW);
    const lane = await laneFor(d, true, NOW);
    const before = (await db.collection(NOVELTY_COUNTERS_COLLECTION).get()).size;
    process.env.PVT_NOVELTY_SEALS_PAUSED = 'true';
    try { await expect(ingestMeterBatch(db, lane, b, NOW)).rejects.toThrow('novelty_seals_paused'); }
    finally { delete process.env.PVT_NOVELTY_SEALS_PAUSED; }
    expect((await db.collection(NOVELTY_COUNTERS_COLLECTION).get()).size).toBe(before);
    expect((await db.collection('meter_device_tips_v1').doc(d.deviceId).get()).exists).toBe(false);
    const result = await ingestMeterBatch(db, lane, b, NOW);
    expect(result.status).toBe(201);
    expect(BigInt((result.body as import('./meter-store').MeterBatchReceipt).acts[0].record_points_atomic)).toBeGreaterThan(0n);
  });
  it('a failed seal consumes no ordinal; concurrent replay consumes it exactly once', async () => {
    const { ingestMeterBatch } = await import('./meter-ingest');
    const { readBatchActPages } = await import('./meter-act-pages');
    const d = await newDevice('aborted-seal');
    const b = batchOf(d, [chatPe(d, fp('aborted-seal'), NOW - 60_000)], NOW);
    const lane = await laneFor(d, true, NOW);
    const refused = { ...lane, txnHooks: () => [{ read: async () => { throw new Error('forced seal abort'); }, write: () => {} }] };
    await expect(ingestMeterBatch(db, refused, b, NOW)).rejects.toThrow('forced seal abort');
    expect((await db.collection('meter_device_tips_v1').doc(d.deviceId).get()).exists).toBe(false);
    const results = await Promise.all([ingestMeterBatch(db, lane, b, NOW), ingestMeterBatch(db, await laneFor(d, true, NOW), b, NOW)]);
    expect(results.filter(r => r.status === 201)).toHaveLength(1);
    expect(results.every(r => [200,201,409].includes(r.status))).toBe(true);
    const receipt = results.find(r => r.status === 201)!.body as import('./meter-store').MeterBatchReceipt;
    const replay = await ingestMeterBatch(db, await laneFor(d,true,NOW), b,NOW+1);
    expect(replay.status).toBe(200);expect(replay.body).toEqual(receipt);
    const pages = await readBatchActPages(db, receipt.batch_hash);
    const row = committedRows.get(receipt.acts[0].relay_pe_id)!;
    expect((row.economic_snapshot as import('../pvt/policy/monetary-accounting').RecordEconomicSnapshot).recordTimeFactors.occurrenceOrdinal).toBe(25);
    expect(memory.get(`occ:${d.agentId}:ai_conversation`)).toBe(25);
    accept(d,b);
    const after = NOW + (await import('./meter-constants')).METER_MIN_BATCH_INTERVAL_MS + 1;
    const next = batchOf(d,[chatPe(d,fp('after-abort'),NOW-30_000)],after);
    const accepted = await ingestMeterBatch(db,await laneFor(d,true,after),next,after);
    expect(accepted.status).toBe(201);
    const nextPages=await readBatchActPages(db,(accepted.body as import('./meter-store').MeterBatchReceipt).batch_hash);
    const nextRow=committedRows.get((accepted.body as import('./meter-store').MeterBatchReceipt).acts[0].relay_pe_id)!;
    expect((nextRow.economic_snapshot as import('../pvt/policy/monetary-accounting').RecordEconomicSnapshot).recordTimeFactors.occurrenceOrdinal).toBe(26);
  });

  it('relay-only acts compact, concurrent replay counts once, and an expired batch cannot mint again', async () => {
    const { buildRelayActIntake, priceRelayAct, relayBatchOf } = await import('./meter-relay-authored');
    const { privateRetentionCollection } = await import('../provenance/private-retention');
    const { readBatchActPages } = await import('./meter-act-pages');
    const d = await newDevice('relay-compaction');
    const lane = await laneFor(d, true, NOW);
    const pe = chatPe(d, fp('relay-compaction'), NOW - 60_000);
    const mapping = await lane.mapAct(wire.actRecordOf(pe), pe.pe_id);
    if (!mapping.ok) throw new Error('relay fixture refused');
    const intake = buildRelayActIntake({ pe, actorId: d.agentId, accrual: mapping.params, sealed: [], nowMs: NOW });
    const receipts = await Promise.all([priceRelayAct(db, intake, {nowMs: NOW}), priceRelayAct(db, intake, {nowMs: NOW})]);
    expect(receipts[0]).not.toBeNull();
    expect(receipts[1]).toEqual(receipts[0]);
    const receipt = receipts[0]!;
    expect(BigInt(receipt.acts[0].record_points_atomic)).toBeGreaterThan(0n);
    expect(memory.get(`occ:${d.agentId}:ai_conversation`)).toBe(25);
    expect((await privateRetentionCollection(db,'meter_act_keys_v1').doc(pe.pe_id).get()).exists).toBe(false);
    expect(await readBatchActPages(db, receipt.batch_hash)).toEqual([]);
    const batchRef = db.collection('meter_batches_v1').doc(receipt.batch_hash);
    const batch = (await batchRef.get()).data()!;
    expect(batch).toMatchObject({ relay_single_lane: true, retained_act_ids: [], settlement_complete: false });
    expect(batch.economic_totals.length).toBeGreaterThan(0);
    expect(batch.claim_keys.length).toBeGreaterThan(0);
    const claims = await Promise.all(batch.claim_keys.map((id: string) => db.collection('meter_pending_claims_v1').doc(id).get()));
    expect(claims.every(c => c.exists && c.data()?.unit === 'batch')).toBe(true);
    await batchRef.update({ anchored: true, anchor_tx: 'preserved' });
    expect(await priceRelayAct(db, intake, {nowMs: NOW + 1})).toEqual(receipt);
    expect((await batchRef.get()).data()?.anchor_tx).toBe('preserved');
    await batchRef.delete(); // model its eventual TTL; the permanent digest must still win
    expect(await priceRelayAct(db, intake, {nowMs: NOW + 40 * 86_400_000})).toBeNull();
    const changedPe = { ...pe, timestamp: NOW + 40 * 86_400_000 };
    const changed = buildRelayActIntake({ pe: changedPe, actorId: d.agentId, accrual: mapping.params, sealed: [], nowMs: changedPe.timestamp });
    expect(await priceRelayAct(db, changed, {nowMs: changedPe.timestamp})).toBeNull();
    expect((await db.collection('meter_batches_v1').doc(wire.batchHashOf(relayBatchOf(d.agentId,changed.act))).get()).exists).toBe(false);
    expect(memory.get(`occ:${d.agentId}:ai_conversation`)).toBe(25);
    expect(await Promise.all(batch.claim_keys.map((id: string) => db.collection('meter_pending_claims_v1').doc(id).get()))).toHaveLength(claims.length);
  });

  it('device, relay-authored and ordinary seals share the actor counter concurrently', async () => {
    const { ingestMeterBatch } = await import('./meter-ingest');
    const { readBatchActPages } = await import('./meter-act-pages');
    const { buildRelayActIntake, priceRelayAct } = await import('./meter-relay-authored');
    const { recordPEAccrual } = await import('../../pvt-accrual');
    const d = await newDevice('mixed-paths');
    const lane = await laneFor(d, true, NOW);
    const pes = Array.from({length:3}, (_,i) => chatPe(d, fp(`mixed-${i}`), NOW-60_000));
    const batch = batchOf(d, [pes[0]], NOW);
    const mappings = await Promise.all(pes.slice(1).map(pe => lane.mapAct(wire.actRecordOf(pe),pe.pe_id)));
    if (!mappings[0].ok || !mappings[1].ok) throw new Error('mixed fixture mapping refused');
    const intake = buildRelayActIntake({pe:pes[1],actorId:d.agentId,accrual:mappings[0].params,sealed:[],nowMs:NOW});
    const {buildOrdinaryAccrualIntake,ORDINARY_ACCRUAL_INTAKE_COLLECTION} = await import('../pvt/cutover/ordinary-accrual-intake');
    const ordinaryParams = {...mappings[1].params,throwOnError:false};
    await db.collection(ORDINARY_ACCRUAL_INTAKE_COLLECTION).doc(pes[2].pe_id).set(buildOrdinaryAccrualIntake({prevHash:pes[2].prev_hash,peHash:wire.peHashOf(pes[2]),accrualParams:ordinaryParams}));
    let arrived=0;let release!:()=>void;
    const barrier=new Promise<void>(resolve=>{release=resolve;});
    const {BatchPricingCounters} = await import('./batch-pricing-counters');
    const counts = BatchPricingCounters.prototype.counts;
    const pricing = jest.spyOn(BatchPricingCounters.prototype,'counts').mockImplementation(async function(this: import('./batch-pricing-counters').BatchPricingCounters,...args: Parameters<typeof counts>) {
      const result = await counts.apply(this,args);
      if (++arrived <= 3) { if(arrived === 3)release();await barrier; }
      return result;
    });
    const [device,relay] = await Promise.all([
      ingestMeterBatch(db,lane,batch,NOW), priceRelayAct(db,intake,{nowMs:NOW}),
      recordPEAccrual(ordinaryParams),
    ]);
    pricing.mockRestore();
    expect(device.status).toBe(201);expect(relay).not.toBeNull();
    const snapshots=[];
    for(const receipt of [device.body as import('./meter-store').MeterBatchReceipt,relay!]) {
      const pages=await readBatchActPages(db,receipt.batch_hash);
      const keyed=(await db.collection('meter_act_keys_v1').doc(receipt.acts[0].relay_pe_id).get()).data();
      const row=committedRows.get(receipt.acts[0].relay_pe_id)??pages.flatMap(p=>Object.values(p.doc.acts))[0]?.row??keyed?.row;
      expect(row).toBeDefined();snapshots.push(row.economic_snapshot);
    }
    const ordinary=(await db.collection('pe_history').doc(pes[2].pe_id).get()).data();
    expect(ordinary).toBeDefined();snapshots.push(ordinary!.economic_snapshot);
    expect(snapshots.map(s=>s.recordTimeFactors.occurrenceOrdinal).sort((a,b)=>a-b)).toEqual([25,26,27]);
  });

});
