/**
 * Creating a wallet in the web app stalled on "Creating Your Wallet": the wallet_created envelope
 * waited on the energy log, whose expo-sqlite worker never answers in iPhone Safari, so setup never
 * reached the required backup. An envelope never waits on the energy log, and the web app never
 * starts that store. Each guard ships its RED control.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProvenanceEnvelope } from '../types';

/** true when `promise` settles within `ms`; a promise that never settles gives false. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), ms); });
    try {
        return await Promise.race([promise.then(() => true, () => true), late]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

const BASE = {
    actionType: 'wallet_created', intentText: 'Wallet created during onboarding', assetSymbol: 'ETH', amount: '0',
    chainId: 0, riskScore: 0, riskCategory: 'low', policyDecision: 'allow',
    actorAddress: '0xabc0000000000000000000000000000000000001',
};

afterEach(() => {
    vi.doUnmock('../../security/KeyManager');
    vi.doUnmock('../../footprint/FootprintService');
    vi.doUnmock('react-native');
    vi.doUnmock('expo-sqlite');
    vi.resetModules();
});

describe('an envelope never waits on the energy log', () => {
    it('RED control: the check reports a promise that never settles', async () => {
        expect(await settlesWithin(new Promise(() => undefined), 50)).toBe(false);
        expect(await settlesWithin(Promise.resolve(), 50)).toBe(true);
    });

    it('createEnvelope returns its signed envelope while the energy log never answers', async () => {
        vi.doMock('../../security/KeyManager', () => ({
            default: {
                getAddress: vi.fn().mockResolvedValue(BASE.actorAddress),
                performDeviceAttestation: vi.fn().mockResolvedValue({ deviceId: 'dev-1', isHardwareBacked: false, securityLevel: 'software' }),
                signPayload: vi.fn().mockResolvedValue('sig'),
            },
        }));
        const ingestPE = vi.fn(() => new Promise<void>(() => undefined));
        vi.doMock('../../footprint/FootprintService', () => ({ ingestPE, estimateFromPE: vi.fn().mockReturnValue(0) }));
        vi.resetModules();
        const mgr = (await import('../ProvenanceEnvelopeManager')).default as unknown as {
            createEnvelope(p: Record<string, unknown>): Promise<ProvenanceEnvelope>;
        };

        const first = mgr.createEnvelope(BASE);
        expect(await settlesWithin(first, 2000)).toBe(true);
        expect((await first).signature).toBe('sig');
        // The next envelope is not held behind the first one's energy entry either.
        expect(await settlesWithin(mgr.createEnvelope({ ...BASE, actionType: 'device_register' }), 2000)).toBe(true);
        // The estimate is still handed to the energy log, in the background.
        await vi.waitFor(() => expect(ingestPE).toHaveBeenCalledTimes(2));
    });

    it('an energy log failure is reported, never thrown into the envelope', async () => {
        vi.doMock('../../security/KeyManager', () => ({
            default: {
                getAddress: vi.fn().mockResolvedValue(BASE.actorAddress),
                performDeviceAttestation: vi.fn().mockResolvedValue({ deviceId: 'dev-1', isHardwareBacked: false, securityLevel: 'software' }),
                signPayload: vi.fn().mockResolvedValue('sig'),
            },
        }));
        vi.doMock('../../footprint/FootprintService', () => ({
            ingestPE: vi.fn().mockRejectedValue(new Error('disk full')), estimateFromPE: vi.fn().mockReturnValue(0),
        }));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        vi.resetModules();
        const mgr = (await import('../ProvenanceEnvelopeManager')).default as unknown as {
            createEnvelope(p: Record<string, unknown>): Promise<ProvenanceEnvelope>;
        };
        await expect(mgr.createEnvelope(BASE)).resolves.toMatchObject({ signature: 'sig' });
        await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[Footprint] PE ingestion failed (non-blocking):', expect.any(Error)));
        warn.mockRestore();
    });
});

describe('the web app never starts the energy log store', () => {
    async function storeOn(os: string) {
        const openDatabaseAsync = vi.fn(() => new Promise(() => undefined));
        vi.doMock('react-native', () => ({ Platform: { OS: os, select: (o: Record<string, unknown>) => o?.default } }));
        vi.doMock('expo-sqlite', () => ({ openDatabaseAsync }));
        vi.resetModules();
        const store = await import('../../footprint/FootprintStore');
        const service = await import('../../footprint/FootprintService');
        return { store, service, openDatabaseAsync };
    }
    const entry = {
        timestamp: 1, source: 'pe' as const, totalWh: 0, confidence: 'low' as const, method: 'pe' as const, archived: false,
    };

    it('on the web the store refuses at once and ingestPE records nothing, quietly', async () => {
        const { store, service, openDatabaseAsync } = await storeOn('web');
        await expect(store.addEntry(entry as never)).rejects.toBeInstanceOf(store.FootprintStoreUnavailableError);
        const pe = { envelope_id: 'e1', timestamp: 1, action_type: 'wallet_created', intent_text: 'x' } as ProvenanceEnvelope;
        expect(await settlesWithin(service.ingestPE(pe), 500)).toBe(true);
        await expect(service.ingestPE(pe)).resolves.toBeUndefined();
        expect(openDatabaseAsync).not.toHaveBeenCalled();
    });

    it('RED control: on the phone the store does open SQLite', async () => {
        const { store, openDatabaseAsync } = await storeOn('ios');
        void store.addEntry(entry as never);
        await vi.waitFor(() => expect(openDatabaseAsync).toHaveBeenCalledWith('provian_footprint.db'));
    });
});
