import { describe, it, expect, vi } from 'vitest';

vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: vi.fn(), setItem: vi.fn() } }));

import { obtainRecordedBurn, obtainBroadcastBurn, rememberRecordedBurn, markBurnConsumed, findPendingBurn, BurnStillFinalizingError, isBurnConsumedError, isRevertedBurnError,
    isRevokedBurnError, isUnusableBurnError, isTransientRecordError, listPendingBurns, listPurposedBurns, obtainPurposedBurn, movePurposedBurn, PHANTOM_BURN_AFTER_MS, forgetProducedBurn, forgetPurposedBurn } from './pendingBurns';

const ADDR = '0xAbC0000000000000000000000000000000000001';
const AMT = '15000000000000000000';

function memStorage() {
    const m = new Map<string, string>();
    return { getItem: async (k: string) => m.get(k) ?? null, setItem: async (k: string, v: string) => { m.set(k, v); } };
}
const refused = () => new Error('insufficient_confirmations: 0/12');

describe('pendingBurns — a broadcast burn is never lost or re-burned', () => {
    it('records through the relay hold (until mined) and returns the burnId', async () => {
        const storage = memStorage();
        const burn = vi.fn(async () => ({ txHash: '0xtx1', amountAtomic: AMT }));
        const record = vi.fn().mockRejectedValueOnce(refused()).mockRejectedValueOnce(refused()).mockResolvedValue({ burnId: 'b1' });
        const out = await obtainRecordedBurn({ address: ADDR, amountPvt: '15', amountAtomic: AMT, intervalMs: 0 }, { burn, record, storage, sleep: async () => {} });
        expect(out).toEqual({ burnId: 'b1', txHash: '0xtx1', resumed: false });
        expect(burn).toHaveBeenCalledTimes(1);
        expect(record).toHaveBeenCalledTimes(3);
    });

    it('RED (double burn): a record that never finalizes throws, and the NEXT attempt resumes the saved burn — burn() is called exactly once', async () => {
        const storage = memStorage();
        let t = 0;
        const burn = vi.fn(async () => ({ txHash: '0xtx1', amountAtomic: AMT }));
        const record = vi.fn(async (_p: { txHash: string }): Promise<{ burnId: string }> => { throw refused(); });
        const deps = { burn, record, storage, sleep: async () => { t += 10_000; }, now: () => t };
        await expect(obtainRecordedBurn({ address: ADDR, amountPvt: '15', amountAtomic: AMT, deadlineMs: 30_000 }, deps)).rejects.toBeInstanceOf(BurnStillFinalizingError);
        expect(await findPendingBurn(ADDR, AMT, storage)).toMatchObject({ txHash: '0xtx1' });
        record.mockResolvedValueOnce({ burnId: 'b1' });
        const out = await obtainRecordedBurn({ address: ADDR, amountPvt: '15', amountAtomic: AMT }, deps);
        expect(out).toMatchObject({ burnId: 'b1', txHash: '0xtx1', resumed: true });
        expect(burn).toHaveBeenCalledTimes(1);
    });

    it('RED: a non-transient refusal is thrown at once, and the burn stays saved (never dropped)', async () => {
        const storage = memStorage();
        const burn = vi.fn(async () => ({ txHash: '0xtx1', amountAtomic: AMT }));
        const record = vi.fn(async () => { throw new Error('This burn tx was already recorded by a different wallet'); });
        await expect(obtainRecordedBurn({ address: ADDR, amountPvt: '15', amountAtomic: AMT }, { burn, record, storage, sleep: async () => {} })).rejects.toThrow(/different wallet/);
        expect(record).toHaveBeenCalledTimes(1);
        expect(await findPendingBurn(ADDR, AMT, storage)).not.toBeNull();
    });

    it('a recorded-but-unconsumed burn is reused without another record call; consumption forgets it', async () => {
        const storage = memStorage();
        const burn = vi.fn(async () => ({ txHash: '0xtx1', amountAtomic: AMT }));
        const record = vi.fn(async () => ({ burnId: 'b1' }));
        await obtainRecordedBurn({ address: ADDR, amountPvt: '15', amountAtomic: AMT }, { burn, record, storage });
        const again = await obtainRecordedBurn({ address: ADDR, amountPvt: '15', amountAtomic: AMT }, { burn, record, storage });
        expect(again).toMatchObject({ burnId: 'b1', resumed: true });
        expect(record).toHaveBeenCalledTimes(1);
        await markBurnConsumed(ADDR, { burnId: 'b1' }, storage);
        expect(await findPendingBurn(ADDR, AMT, storage)).toBeNull();
        await obtainRecordedBurn({ address: ADDR, amountPvt: '15', amountAtomic: AMT }, { burn, record, storage });
        expect(burn).toHaveBeenCalledTimes(2);
    });

    it('a burn of a different amount is never reused for this one', async () => {
        const storage = memStorage();
        const burn = vi.fn(async (pvt: string) => ({ txHash: `0x${pvt}`, amountAtomic: `${pvt}000000000000000000` }));
        const record = vi.fn(async (p: { txHash: string }) => ({ burnId: p.txHash }));
        await obtainRecordedBurn({ address: ADDR, amountPvt: '5', amountAtomic: '5000000000000000000' }, { burn, record, storage });
        const out = await obtainRecordedBurn({ address: ADDR, amountPvt: '15', amountAtomic: AMT }, { burn, record, storage });
        expect(out).toMatchObject({ txHash: '0x15', resumed: false });
    });

    it('recognizes the relay consumed-burn refusal', () => {
        expect(isBurnConsumedError(new Error('this burn has already been consumed'))).toBe(true);
        expect(isBurnConsumedError(new Error('insufficient_confirmations: 0/12'))).toBe(false);
    });
});

describe('broadcast without waiting; the relay holds the record until the burn is mined ', () => {
    it('obtainRecordedBurn asks the relay to hold the record (await_finality)', async () => {
        const storage = memStorage();
        const burn = vi.fn(async () => ({ txHash: '0xtx1', amountAtomic: AMT }));
        const record = vi.fn(async () => ({ burnId: 'b1' }));
        await obtainRecordedBurn({ address: ADDR, amountPvt: '15', amountAtomic: AMT }, { burn, record, storage });
        expect(record).toHaveBeenCalledWith({ txHash: '0xtx1', chain: 'base', amountAtomic: AMT, awaitFinality: true });
    });

    it('obtainBroadcastBurn saves the burn BEFORE returning and makes no relay call', async () => {
        const storage = memStorage();
        const burn = vi.fn(async () => ({ txHash: '0xtx1', amountAtomic: AMT }));
        const out = await obtainBroadcastBurn({ address: ADDR, amountPvt: '15', amountAtomic: AMT }, { burn, storage });
        expect(out).toEqual({ txHash: '0xtx1', amountAtomic: AMT, resumed: false });
        expect(await findPendingBurn(ADDR, AMT, storage)).toMatchObject({ txHash: '0xtx1' });
    });

    it('RED: a second tap resumes the saved burn (burn() once), and carries its burnId once the relay recorded it', async () => {
        const storage = memStorage();
        const burn = vi.fn(async () => ({ txHash: '0xtx1', amountAtomic: AMT }));
        await obtainBroadcastBurn({ address: ADDR, amountPvt: '15', amountAtomic: AMT }, { burn, storage });
        const again = await obtainBroadcastBurn({ address: ADDR, amountPvt: '15', amountAtomic: AMT }, { burn, storage });
        expect(again).toEqual({ txHash: '0xtx1', amountAtomic: AMT, resumed: true });
        await rememberRecordedBurn(ADDR, '0xtx1', 'b1', storage);
        const third = await obtainBroadcastBurn({ address: ADDR, amountPvt: '15', amountAtomic: AMT }, { burn, storage });
        expect(third).toEqual({ txHash: '0xtx1', amountAtomic: AMT, burnId: 'b1', resumed: true });
        expect(burn).toHaveBeenCalledTimes(1);
    });

    it('RED: a burn the relay reports REVERTED (tx_failed) is forgotten — never resumed — and not retried', async () => {
        const storage = memStorage();
        const burn = vi.fn(async () => ({ txHash: '0xtx1', amountAtomic: AMT }));
        const record = vi.fn(async () => { throw new Error('tx_failed'); });
        await expect(obtainRecordedBurn({ address: ADDR, amountPvt: '15', amountAtomic: AMT }, { burn, record, storage, sleep: async () => {} })).rejects.toThrow(/reverted/);
        expect(record).toHaveBeenCalledTimes(1);
        expect(await findPendingBurn(ADDR, AMT, storage)).toBeNull();
        expect(isRevertedBurnError(new Error('tx_failed'))).toBe(true);
        expect(isRevertedBurnError(new Error('insufficient_confirmations: 3/12'))).toBe(false);
    });

    it('RED : a burn the relay REVOKED (never reached finality) is forgotten — never resumed — and not retried', async () => {
        const storage = memStorage();
        const burn = vi.fn(async () => ({ txHash: '0xtx1', amountAtomic: AMT }));
        const record = vi.fn(async () => { throw new Error('burn_revoked'); });
        await expect(obtainRecordedBurn({ address: ADDR, amountPvt: '15', amountAtomic: AMT }, { burn, record, storage, sleep: async () => {} })).rejects.toThrow(/did not confirm on Base/);
        expect(record).toHaveBeenCalledTimes(1);
        expect(await findPendingBurn(ADDR, AMT, storage)).toBeNull();
        expect(isRevokedBurnError(new Error('This burn did not reach Base finality and was revoked'))).toBe(true);
        expect(isRevokedBurnError(new Error('tx_not_found'))).toBe(false);
        // The consume-path refusal a SAVED, recorded burn meets after revocation.
        expect(isRevokedBurnError(new Error('this burn did not reach Base finality and was revoked (burn_revoked)'))).toBe(true);
        expect(isTransientRecordError(new Error('burn_revoked'))).toBe(false);
    });

    it('RED: a saved burn that mined with no live-PVT burn from this wallet (retired token) is forgotten, not retried', async () => {
        const storage = memStorage();
        const burn = vi.fn(async () => ({ txHash: '0xtx1', amountAtomic: AMT }));
        const record = vi.fn(async () => { throw new Error('no_matching_pvt_burn_log'); });
        await expect(obtainRecordedBurn({ address: ADDR, amountPvt: '15', amountAtomic: AMT }, { burn, record, storage, sleep: async () => {} })).rejects.toThrow(/can't be used/);
        expect(record).toHaveBeenCalledTimes(1);
        expect(await findPendingBurn(ADDR, AMT, storage)).toBeNull();
        // the next tap burns afresh instead of resuming the unusable one
        await obtainBroadcastBurn({ address: ADDR, amountPvt: '15', amountAtomic: AMT }, { burn, storage });
        expect(burn).toHaveBeenCalledTimes(2);
        expect(isUnusableBurnError(new Error('no_matching_pvt_burn_log'))).toBe(true);
        expect(isUnusableBurnError(new Error('tx_from_mismatch'))).toBe(true);
        // still-pending refusals stay saved and are retried
        expect(isUnusableBurnError(new Error('tx_not_found'))).toBe(false);
        expect(isUnusableBurnError(new Error('insufficient_confirmations: 0/12'))).toBe(false);
        expect(isUnusableBurnError(new Error('rpc_error: timeout'))).toBe(false);
    });

    it('a client timeout during the relay hold (an aborted fetch) is transient', () => {
        expect(isTransientRecordError(new Error('Aborted'))).toBe(true);
        expect(isTransientRecordError(new Error('This burn tx was already recorded by a different wallet'))).toBe(false);
    });
});

// a burn saved at broadcast that never mines must not be resumed forever.
describe('uncertain saved burns are recovered without another payment', () => {
    it('unknown after three minutes resumes the original operation and refuses a changed hash', async () => {
        const storage = memStorage();
        let t = 1_000_000;
        const burn = vi.fn().mockResolvedValueOnce({ txHash: '0xold', amountAtomic: AMT }).mockResolvedValueOnce({ txHash: '0xnew', amountAtomic: AMT });
        await obtainBroadcastBurn({ address: ADDR, amountPvt: '15', amountAtomic: AMT }, { burn, storage, now: () => t });
        t += PHANTOM_BURN_AFTER_MS + 1;
        const txStatus = vi.fn(async () => 'unknown' as const);
        await expect(obtainBroadcastBurn({ address: ADDR, amountPvt: '15', amountAtomic: AMT }, { burn, storage, now: () => t, txStatus })).rejects.toThrow('burn_recovery_hash_changed');
        expect(burn.mock.calls[1][1]).toBe(burn.mock.calls[0][1]);
        expect(await listPendingBurns(ADDR, storage)).toEqual([expect.objectContaining({ txHash: '0xold' })]);
    });

    it('a pending or mined burn is resumed, and so is one too young to judge or whose status read fails', async () => {
        for (const [status, age] of [['pending', PHANTOM_BURN_AFTER_MS + 1], ['mined', PHANTOM_BURN_AFTER_MS + 1], ['unknown', 1_000], ['throws', PHANTOM_BURN_AFTER_MS + 1]] as const) {
            const storage = memStorage();
            let t = 1_000_000;
            const burn = vi.fn().mockResolvedValueOnce({ txHash: '0xold', amountAtomic: AMT }).mockResolvedValueOnce({ txHash: '0xold', amountAtomic: AMT });
            await obtainBroadcastBurn({ address: ADDR, amountPvt: '15', amountAtomic: AMT }, { burn, storage, now: () => t });
            t += age;
            const txStatus = vi.fn(async () => { if (status === 'throws') throw new Error('rpc'); return status; });
            const out = await obtainBroadcastBurn({ address: ADDR, amountPvt: '15', amountAtomic: AMT }, { burn, storage, now: () => t, txStatus });
            expect(out).toMatchObject({ txHash: '0xold', resumed: true });
            expect(burn).toHaveBeenCalledTimes(status === 'pending' || status === 'unknown' ? 2 : 1);
            if (burn.mock.calls.length === 2) expect(burn.mock.calls[1][1]).toBe(burn.mock.calls[0][1]);
        }
    });

    it('a RECORDED saved burn is never judged phantom (the relay already verified it)', async () => {
        const storage = memStorage();
        let t = 1_000_000;
        const burn = vi.fn(async () => ({ txHash: '0xold', amountAtomic: AMT }));
        await obtainBroadcastBurn({ address: ADDR, amountPvt: '15', amountAtomic: AMT }, { burn, storage, now: () => t });
        await rememberRecordedBurn(ADDR, '0xold', 'b1', storage);
        t += PHANTOM_BURN_AFTER_MS + 1;
        const txStatus = vi.fn(async () => 'unknown' as const);
        const out = await obtainBroadcastBurn({ address: ADDR, amountPvt: '15', amountAtomic: AMT }, { burn, storage, now: () => t, txStatus });
        expect(out).toMatchObject({ txHash: '0xold', burnId: 'b1' });
        expect(txStatus).not.toHaveBeenCalled();
    });
});

describe('a burn whose presentation was produced is forgotten', () => {
    it('a fresh burn saved under its tx hash only is forgotten, so the next tap never offers a spent burn', async () => {
        const storage = memStorage();
        const burn = vi.fn(async () => ({ txHash: '0xfresh', amountAtomic: AMT }));
        const broadcast = await obtainBroadcastBurn({ address: ADDR, amountPvt: '15', amountAtomic: AMT }, { burn, storage });
        expect(broadcast.burnId).toBeUndefined();
        expect(await findPendingBurn(ADDR, AMT, storage)).not.toBeNull();
        await forgetProducedBurn(ADDR, broadcast, 'b'.repeat(64), storage);
        expect(await findPendingBurn(ADDR, AMT, storage)).toBeNull();
    });

    it('RED control: forgetting the same burn by burn id alone leaves it saved (the defect)', async () => {
        const storage = memStorage();
        const burn = vi.fn(async () => ({ txHash: '0xfresh', amountAtomic: AMT }));
        await obtainBroadcastBurn({ address: ADDR, amountPvt: '15', amountAtomic: AMT }, { burn, storage });
        await markBurnConsumed(ADDR, { burnId: 'b'.repeat(64) }, storage);
        expect(await findPendingBurn(ADDR, AMT, storage)).not.toBeNull();
    });

    it('both presenting surfaces forget a produced burn with forgetProducedBurn', async () => {
        const { readFileSync } = await import('fs');
        const { join } = await import('path');
        for (const file of ['src/screens/Presentment/HumanPresentmentScreen.tsx', 'src/core/commons/openSpeechWindow.ts']) {
            const src = readFileSync(join(process.cwd(), file), 'utf8');
            expect(src).toMatch(/forgetProducedBurn\(address, (operation\.)?broadcast, burnId\)/);
            expect(src).not.toMatch(/markBurnConsumed\(address, \{ burnId \}\)/);
        }
    });

    it('M-16: saved-burn retry or deviceRequired without prepared proof runs preflight instead of skipping recovery', async () => {
        const { prepareBurnPresentationProof } = await import('./pendingBurns');
        const preflight = vi.fn(async (id: string) => ({ body: { id, recovered: true } }));
        const buildProof = vi.fn(async (id: string) => ({ body: { id, recovered: false } }));

        const resumedOut = await prepareBurnPresentationProof({
            burnId: 'b_saved',
            txHash: '0xold',
            resumed: true,
            deviceRequired: true,
            prepared: {},
            preflight,
            buildProof,
        });
        expect(preflight).toHaveBeenCalledWith('b_saved');
        expect(buildProof).not.toHaveBeenCalled();
        expect(resumedOut).toEqual({ body: { id: 'b_saved', recovered: true } });

        const freshNoDevice = await prepareBurnPresentationProof({
            burnId: 'b_fresh',
            txHash: '0xnew',
            resumed: false,
            deviceRequired: false,
            prepared: {},
            preflight,
            buildProof,
        });
        expect(buildProof).toHaveBeenCalledWith('b_fresh');
        expect(freshNoDevice).toEqual({ body: { id: 'b_fresh', recovered: false } });
    });
});

describe('a burn kept for one purpose', () => {
    const FIVE = '5000000000000000000';
    const ask = (amountAtomic: string) => ({ address: ADDR, purpose: 'receipt:a', operationBase: 'receipt-burn-a', amountPvt: 'ignored', amountAtomic });
    const outcome = async () => 'mined' as const;

    it('a burn never sent follows the new amount under a new operation; one already sent keeps its own', async () => {
        const storage = memStorage();
        const stopped = vi.fn(async () => { throw new Error('approval declined'); });
        await expect(obtainPurposedBurn(ask(FIVE), { burn: stopped, outcome, storage })).rejects.toThrow('approval declined');
        const burn = vi.fn(async (_amount: string, id: string, onSigned: (tx: string) => Promise<void>) => {
            await onSigned(`0x${id}`);
            return { txHash: `0x${id}`, amountAtomic: AMT };
        });
        expect(await obtainPurposedBurn(ask(AMT), { burn, outcome, storage })).toEqual({ txHash: '0xreceipt-burn-a-1', amountAtomic: AMT, resumed: false });
        expect(burn.mock.calls[0].slice(0, 2)).toEqual(['15', 'receipt-burn-a-1']);
        expect(await obtainPurposedBurn(ask(FIVE), { burn, outcome, storage })).toEqual({ txHash: '0xreceipt-burn-a-1', amountAtomic: AMT, resumed: true });
        expect(burn).toHaveBeenCalledTimes(1);
    });

    it('RED: an unreadable chain never signs a second burn', async () => {
        const storage = memStorage();
        const burn = vi.fn(async () => ({ txHash: '0xone', amountAtomic: FIVE }));
        await obtainPurposedBurn(ask(FIVE), { burn, outcome, storage });
        await obtainPurposedBurn(ask(FIVE), { burn, outcome: async () => { throw new Error('rpc down'); }, storage });
        expect(burn).toHaveBeenCalledTimes(1);
        // Control: a burn known to have reverted is replaced.
        await obtainPurposedBurn(ask(FIVE), { burn, outcome: async () => 'reverted', storage });
        expect(burn).toHaveBeenCalledTimes(2);
    });

    it('RED: another product asking for the same amount makes its own burn', async () => {
        const storage = memStorage();
        await obtainPurposedBurn(ask(FIVE), { burn: async () => ({ txHash: '0xone', amountAtomic: FIVE }), outcome, storage });
        const burn = vi.fn(async () => ({ txHash: '0xtwo', amountAtomic: FIVE }));
        expect(await obtainBroadcastBurn({ address: ADDR, amountPvt: '5', amountAtomic: FIVE }, { burn, storage })).toMatchObject({ txHash: '0xtwo', resumed: false });
        expect((await listPurposedBurns(ADDR, storage)).map((b) => b.txHash)).toEqual(['0xone']);
    });

    it('its hash is saved before it is sent, so a crash while sending is taken up with the same burn', async () => {
        const storage = memStorage();
        const crash = async (_amount: string, _id: string, onSigned: (tx: string) => Promise<void>) => {
            await onSigned('0xsigned');
            throw new Error('app closed');
        };
        await expect(obtainPurposedBurn(ask(FIVE), { burn: crash, outcome, storage })).rejects.toThrow('app closed');
        const burn = vi.fn(async () => ({ txHash: '0xsecond', amountAtomic: FIVE }));
        expect(await obtainPurposedBurn(ask(FIVE), { burn, outcome, storage })).toMatchObject({ txHash: '0xsigned', resumed: true });
        expect(burn).not.toHaveBeenCalled();
    });

    it('RED: forgetting a burn that is not there writes nothing, so a wiped wallet\'s address stays gone', async () => {
        const storage = memStorage();
        await obtainPurposedBurn(ask(FIVE), { burn: async () => ({ txHash: '0xone', amountAtomic: FIVE }), outcome, storage });
        const setItem = vi.spyOn(storage, 'setItem');
        await forgetPurposedBurn(ADDR, 'receipt:other', storage);
        expect(setItem).not.toHaveBeenCalled();
        // Control: one that is there goes.
        await forgetPurposedBurn(ADDR, 'receipt:a', storage);
        expect(await listPurposedBurns(ADDR, storage)).toEqual([]);
    });

    it('moves only to a purpose that holds none, and is never offered to another product', async () => {
        const storage = memStorage();
        const burn = async () => ({ txHash: '0xone', amountAtomic: FIVE });
        await obtainPurposedBurn(ask(FIVE), { burn, outcome, storage });
        await obtainPurposedBurn({ ...ask(FIVE), purpose: 'receipt:b', operationBase: 'receipt-burn-b' }, { burn, outcome, storage });
        expect(await movePurposedBurn(ADDR, 'receipt:a', 'receipt:b', storage)).toBeNull();
        expect(await movePurposedBurn(ADDR, 'receipt:a', 'receipt:c', storage)).toMatchObject({ purpose: 'receipt:c', txHash: '0xone' });
        expect((await listPurposedBurns(ADDR, storage)).map((b) => b.purpose).sort()).toEqual(['receipt:b', 'receipt:c']);
        expect(await findPendingBurn(ADDR, FIVE, storage)).toBeNull();
        expect(await listPendingBurns(ADDR, storage)).toEqual([]);
        // One asked for and never signed gives way, but only when the caller says none is under way.
        await expect(obtainPurposedBurn({ ...ask(FIVE), purpose: 'receipt:d' }, { burn: async () => { throw new Error('offline'); }, outcome, storage })).rejects.toThrow('offline');
        expect(await movePurposedBurn(ADDR, 'receipt:c', 'receipt:d', storage)).toBeNull();
        expect(await movePurposedBurn(ADDR, 'receipt:c', 'receipt:d', storage, true)).toMatchObject({ purpose: 'receipt:d', txHash: '0xone' });
        expect(await movePurposedBurn(ADDR, 'receipt:b', 'receipt:d', storage, true)).toBeNull();
        expect((await listPurposedBurns(ADDR, storage)).map((b) => b.purpose).sort()).toEqual(['receipt:b', 'receipt:d']);
    });
});
