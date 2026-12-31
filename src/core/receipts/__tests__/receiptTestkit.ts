/**
 * One person's records for the receipt tests, built through the phone's real store: chats sealed by
 * this device, a commit the relay checked, a linked agent's act and a chat from before proof was on.
 */
import { MemoryMeterFiles } from '../../meter/meterFiles';
import { actLeafOf, actRecordOf, actsRootOf, batchLeafOf, METER_GENESIS_PREV_HASH, PE_V2_SCHEMA, peHashOf, type PeV2 } from '../../meter/meter-wire';
import { anchoredLeafOf, meterAnchorBatchIdOf, PE_EXPORT_PE_ANCHOR, type PeV2WithHash } from '../../meter/pe-export-wire';
import { collectPhonePes, type CollectedPes, type PhonePeWindow } from '../../meter/phoneExport';
import { buildPhonePeV2 } from '../../meter/phonePeBuilder';
import { PhonePeStore, type StoredPeV2 } from '../../meter/phonePeStore';
import { envelope } from '../../meter/__tests__/meterTestkit';
import type { ProvenanceEnvelope } from '../../provenance/types';
import type { ReceiptFiles } from '../receiptStore';

export const USER = 'user_1';
export const DEVICE = 'device_phone_1';
export const DAY = '2026-12-30';
export const START = Date.parse(`${DAY}T09:00:00Z`);
export const NOW = START + 6 * 3_600_000;
export const REPO = 'acme/secret-client-repo';
export const WINDOW: PhonePeWindow = { fromMs: START - 3_600_000, toMs: NOW };

/** The receipt store's files, in memory. */
export function memoryFiles(): ReceiptFiles & { readonly held: Map<string, string> } {
    const held = new Map<string, string>();
    return {
        held,
        read: async (name) => held.get(name) ?? null,
        write: async (name, text) => { held.set(name, text); },
        remove: async (name) => { held.delete(name); },
        list: async () => [...held.keys()],
    };
}

export interface BatchFixture {
    readonly device: string; readonly actor: string; readonly seq: number; readonly hash: string;
    readonly pes: readonly PeV2WithHash[]; readonly anchored: boolean;
}
const identityOf = (b: BatchFixture) => ({
    device_id: b.device, actor_id: b.actor, seq: b.seq, batch_hash: b.hash, acts_root: actsRootOf(b.pes.map((p) => actRecordOf(p))),
});
/** The batch as the relay keeps it. A one-batch day, so its leaf is the day's root. */
export function relayRow(b: BatchFixture): Record<string, unknown> {
    const leaf = batchLeafOf(identityOf(b));
    const anchor = {
        day: DAY, segment: b.seq, anchor_batch_id: meterAnchorBatchIdOf(DAY, b.seq), leaf_index: 0, leaf_count: 1, leaf_hash: anchoredLeafOf(leaf),
        proof: [] as string[], merkle_root: anchoredLeafOf(leaf), anchor_tx_hash: `0x${'5'.repeat(64)}`, anchored_at_ms: NOW,
    };
    return {
        ...identityOf(b), batch_leaf: leaf, day: DAY, accepted_at_ms: START, anchored: b.anchored, ...(b.anchored ? { anchor } : {}),
        act_leaves: b.pes.map((p) => actLeafOf(actRecordOf(p))),
    };
}

async function chat(at: number, prev: string, sealed: boolean): Promise<{ pe: StoredPeV2; env: ProvenanceEnvelope }> {
    const env = envelope({
        timestamp: at, action_type: 'ai_conversation',
        ai_conversation_metadata: {
            provider: 'claude', surface: 'mobile_wrapper', duration_ms: 60_000, active_duration_ms: 50_000, turn_count: 2, char_count: 9, image_count: 0,
            video_seconds: 0, session_fingerprint_hash: 'a'.repeat(64), input_fidelity: 'full',
            model_usage: { models: ['claude-opus-5-6'], input_tokens: 100, output_tokens: 40 },
        } as ProvenanceEnvelope['ai_conversation_metadata'],
    });
    const pe = await buildPhonePeV2({
        envelope: env, detailHash: 'd'.repeat(64), deviceId: DEVICE, prevHash: prev, ...(sealed ? { privacySecret: 'wallet credential' } : {}),
    });
    return { pe, env };
}

export function sealedPe(over: Record<string, unknown>): PeV2WithHash {
    const pe = { schema: PE_V2_SCHEMA, prev_hash: METER_GENESIS_PREV_HASH, ...over } as unknown as PeV2;
    return { ...pe, pe_hash: peHashOf(pe) } as PeV2WithHash;
}

export interface Person { readonly store: PhonePeStore; readonly batches: BatchFixture[]; collect(window?: PhonePeWindow): Promise<CollectedPes> }

export async function person(options: { readonly verified?: boolean } = {}): Promise<Person> {
    const store = new PhonePeStore(new MemoryMeterFiles());
    await store.open(DEVICE);
    const chain = store.own();
    const own: StoredPeV2[] = [];
    for (let i = 0; i < 6; i += 1) {
        // The fourth keeps its pricing inputs readable, as records made without the credential do.
        const { pe, env } = await chat(START + i * 60_000, (await chain.head()).last_pe_hash, i !== 3);
        const added = await chain.append(pe, { detail: env });
        if (!added.ok) throw new Error(added.reason);
        own.push(pe);
    }
    const commit = sealedPe({
        pe_id: 'pe_commit', device_id: `relay:${USER}`, timestamp: START + 500_000, action_type: 'service:github_commit',
        metadata: { ...(options.verified === false ? {} : { verified: true }), commit_sha: 'c'.repeat(40), repo: REPO },
    });
    const agents = sealedPe({ pe_id: 'pe_agent', device_id: 'dev_agent', timestamp: START + 600_000, action_type: 'agent_tool_orchestration' });
    const batches: BatchFixture[] = [
        { device: DEVICE, actor: USER, seq: 1, hash: '1a'.repeat(32), pes: own.slice(0, 3), anchored: true },
        { device: DEVICE, actor: USER, seq: 2, hash: '2a'.repeat(32), pes: own.slice(3, 5), anchored: false },
        { device: `relay:${USER}`, actor: USER, seq: 3, hash: '3a'.repeat(32), pes: [commit], anchored: true },
        { device: 'dev_agent', actor: 'agent_9', seq: 4, hash: '4a'.repeat(32), pes: [agents], anchored: true },
    ];
    let first = 0;
    for (const b of batches.slice(0, 2)) {
        const row = relayRow(b);
        await chain.recordBatch({
            seq: b.seq, batch_hash: b.hash, prev_batch_hash: b.seq === 1 ? METER_GENESIS_PREV_HASH : batches[0].hash, acts_root: identityOf(b).acts_root,
            first_index: first, count: b.pes.length, last_pe_hash: b.pes[b.pes.length - 1].pe_hash, created_at_ms: START, accepted_at_ms: START, actor_id: USER, totals: null,
        }, {
            schema: 'provian.pe-batch-receipt.v1', ...identityOf(b), batch_leaf: row.batch_leaf as string, accepted_at_ms: START, acts: [],
            totals: { eligible_points_atomic: '0', acts: b.pes.length, eligible: 0 },
        });
        first += b.pes.length;
        if (b.anchored) {
            await chain.recordProof({
                seq: b.seq, batch_hash: b.hash, batch_leaf: row.batch_leaf as string, acts_root: identityOf(b).acts_root, actor_id: USER, chain_id: 8453,
                anchor_contract: PE_EXPORT_PE_ANCHOR, anchor: row.anchor as never, fetched_at_ms: NOW, verified: true,
            });
        }
    }
    await store.recordReceivedMany([commit, agents].map((pe, i) => ({
        mailbox_id: `mb_${i}`, pe_id: pe.pe_id, format: 'pe_v2' as const, pe, pe_hash: pe.pe_hash, from_device: pe.device_id,
        from_actor: i === 0 ? USER : 'agent_9', batch_hash: batches[2 + i].hash, created_at_ms: START, received_at_ms: START,
    })));
    await store.addLegacy([envelope({
        envelope_id: 'before_proof', timestamp: START - 1_000, action_type: 'ai_conversation',
        ai_conversation_metadata: { active_duration_ms: 90_000, model_usage: { models: ['claude-sonnet-5-6'], input_tokens: 1, output_tokens: 1 } } as never,
    })]);
    const collect = (window = WINDOW): Promise<CollectedPes> => collectPhonePes({
        store, archive: null, activity: { hot: async () => [], archived: async () => [] }, cutoverMs: START, owner: { walletId: 'hw_1', address: null },
        appVersion: 'test', mailbox: { waiting: 0, truncated: false, reason: null },
        batchProofs: async (hashes) => ({
            status: 200, error: null,
            body: {
                batches: batches.filter((b) => hashes.includes(b.hash)).map((b) => ({ ...relayRow(b), chain_id: 8453, anchor_contract: PE_EXPORT_PE_ANCHOR, anchor: relayRow(b).anchor ?? null })),
                missing: hashes.filter((h) => !batches.some((b) => b.hash === h)),
            },
        }),
    }, window);
    return { store, batches, collect };
}
