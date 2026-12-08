/**
 * The app's PE list from the PEs the phone holds: own PEs with their receipt's disposition,
 * mailbox PEs (v2 and the handed-back v1 history) counted too. MONEY-SAFETY : no row ever
 * carries a PVT amount — record points are not PVT, and the phone computes no settlement projection.
 */
import { describe, it, expect } from 'vitest';
import { peHashOf, PE_V2_SCHEMA, type PeV2 } from '../meter-wire';
import { PhoneBatcher } from '../phoneBatcher';
import { formatAtomic1, localHistoryEntries, oneWalletBirth } from '../peHistoryView';
import type { PVTHistoryEntry } from '../../../services/RelayAPIService';
import { FakeRelay, openStore, recordPes } from './meterTestkit';

describe('localHistoryEntries', () => {
    it('own PEs carry their receipt disposition (unsent ones none); received v2 + v1 are listed; no row has a PVT amount', async () => {
        const { store } = await openStore();
        await recordPes(store, 2, { intent_text: 'Asked Claude about tamales' });
        await new PhoneBatcher({ store, transport: new FakeRelay(), resendDelayMs: 0 }).flush();
        await recordPes(store, 1);
        const pe: PeV2 = { schema: PE_V2_SCHEMA, pe_id: 'agent_pe', device_id: 'device_agent', prev_hash: 'genesis', timestamp: 3, action_type: 'coding_session' };
        await store.recordReceived({ mailbox_id: 'm1', pe_id: 'agent_pe', format: 'pe_v2', pe, pe_hash: peHashOf(pe), from_device: 'device_agent', from_actor: 'a', batch_hash: '', created_at_ms: 1, received_at_ms: 2 });
        await store.recordReceived({ mailbox_id: 'm2', pe_id: 'pe_old', format: 'v1_envelope', pe: { id: 'pe_old', action_type: 'wallet_created', timestamp: 2, mint_status: 'record_only' }, pe_hash: 'e'.repeat(64), from_device: '', from_actor: '', batch_hash: '', created_at_ms: 1, received_at_ms: 2 });

        const rows = await localHistoryEntries(store);
        expect(rows).toHaveLength(5);
        const own = rows.filter((r) => r.description?.includes('tamales'));
        expect(own.map((r) => r.mintStatus)).toEqual(['eligible', 'eligible']);
        expect(own[0].recordPoints).toBe('1.0');
        const unsent = rows.find((r) => !r.description?.includes('tamales') && r.actionType === 'ai_conversation');
        expect(unsent?.mintStatus).toBeNull();
        expect(rows.find((r) => r.peId === 'pe_old')?.mintStatus).toBe('record_only');
        expect(rows.find((r) => r.peId === 'agent_pe')?.actionType).toBe('coding_session');
        // RED guard: a PVT amount on any row would be a record-points sum shown as earnings.
        for (const r of rows) {
            expect(r.currentSettlementProjectionPVT).toBeNull();
            expect(r.currentSettlementProjectionAtomic).toBeNull();
        }
    });

    it('formatAtomic1 formats 18-decimal atomic points', () => {
        expect(formatAtomic1('1500000000000000000')).toBe('1.5');
        expect(formatAtomic1('not a number')).toBe('0.0');
    });
});

describe('one "Wallet created"', () => {
    function birth(peId: string, timestamp: number, mintStatus: string | null, recordPointsAtomic: string | null = null): PVTHistoryEntry {
        return { peId, actionType: 'wallet_created', timestamp, attestationDepth: 'software', mintStatus, commitSha: null,
            recordPoints: '0.0', recordPointsAtomic, currentSettlementProjectionPVT: null, currentSettlementProjectionAtomic: null,
            exactGenesisReservedGrossPVT: '0.0', exactGenesisReservedGrossAtomic: null, hash: `h_${peId}`, hidden: false };
    }

    it('RED: a wallet whose phone sealed its own copy and later received the relay birth record lists ONE, the relay one', async () => {
        // Production, 2026-12-08: the phone sealed `wallet_created` at setup (priced record_only),
        // registration succeeded two hours later and the relay delivered its own birth record.
        const { store } = await openStore();
        await recordPes(store, 1, { action_type: 'wallet_created', intent_text: 'Wallet created during onboarding' });
        await new PhoneBatcher({ store, transport: new FakeRelay(), resendDelayMs: 0 }).flush();
        await recordPes(store, 1);
        const pe: PeV2 = { schema: PE_V2_SCHEMA, pe_id: 'relay_birth', device_id: 'relay:user_x', prev_hash: 'genesis', timestamp: 9e12, action_type: 'wallet_created' };
        await store.recordReceived({ mailbox_id: 'm1', pe_id: 'relay_birth', format: 'pe_v2', pe, pe_hash: peHashOf(pe), from_device: 'relay:user_x', from_actor: 'user_x', batch_hash: '', created_at_ms: 1, received_at_ms: 2 });

        const rows = await localHistoryEntries(store);
        const births = rows.filter((r) => r.actionType === 'wallet_created');
        expect(births.map((r) => r.peId)).toEqual(['relay_birth']);
        expect(rows).toHaveLength(2); // the other PE is untouched
    });

    it('a phone with only its own copy still lists it', async () => {
        const { store } = await openStore();
        await recordPes(store, 1, { action_type: 'wallet_created' });
        expect((await localHistoryEntries(store)).filter((r) => r.actionType === 'wallet_created')).toHaveLength(1);
    });

    it('keeps the earning row whatever the order, never a record-only one over another; equals keep the earliest', () => {
        const other = { ...birth('x', 5, 'eligible'), actionType: 'ai_conversation' };
        const own = birth('own', 1, 'record_only');
        const priced = birth('relay', 3, 'eligible', '19800000000000000000');
        const unknown = birth('relay_unpriced', 4, null);
        expect(oneWalletBirth([own, other, priced])).toEqual([other, priced]);
        expect(oneWalletBirth([priced, other, own])).toEqual([priced, other]);
        expect(oneWalletBirth([own, unknown])).toEqual([unknown]);
        expect(oneWalletBirth([unknown, own])).toEqual([unknown]);
        expect(oneWalletBirth([birth('late', 9, null), birth('early', 2, null)]).map((r) => r.peId)).toEqual(['early']);
        expect(oneWalletBirth([own, other])).toEqual([own, other]);
        expect(oneWalletBirth([other])).toEqual([other]);
    });
});
