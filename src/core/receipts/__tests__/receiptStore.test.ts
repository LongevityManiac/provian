/** Drafts at rest: sealed on this device, listed by wallet, gone after a local wipe. */
import { describe, expect, it } from 'vitest';
import * as SecureStore from 'expo-secure-store';
import { addNote, draftReceipt, setHidden, setNames, type ReceiptState } from '../receiptBuild';
import { ReceiptStore } from '../receiptStore';
import { memoryFiles, NOW, person, USER, WINDOW } from './receiptTestkit';

const ADDRESS = `0x${'ab'.repeat(20)}`;
async function draft(address = ADDRESS, now = NOW): Promise<ReceiptState> {
    const state = draftReceipt({ collected: await (await person()).collect(), request: WINDOW, address, actorId: USER, open: null, now });
    return addNote(setNames(state, { title: 'Winter release', client: 'Acme Ltd' }), 'Reviewed with the client');
}

describe('receipt drafts on this device', () => {
    it('nothing typed and no link key is readable in the stored files', async () => {
        const files = memoryFiles();
        const store = new ReceiptStore(files);
        const state = await draft();
        await store.save(state);
        const text = [...files.held.values()].join('\n');
        expect(files.held.size).toBe(2);
        for (const secret of ['Acme', 'Winter', 'Reviewed', state.link_key, state.receipt_id]) expect(text).not.toContain(secret);
        // Control: the same words are in what the store gives back.
        expect(JSON.stringify(await store.load(state.receipt_id))).toContain('Acme');
        // A later start reads it with the key from the secure store.
        expect(await new ReceiptStore(files).load(state.receipt_id)).toEqual(state);
    });

    it('still opens a file written before files named their key', async () => {
        const files = memoryFiles();
        const store = new ReceiptStore(files);
        const state = await draft();
        await store.save(state);
        for (const [name, text] of files.held) files.held.set(name, text.split('.').slice(2).join('.'));
        expect(await store.load(state.receipt_id)).toEqual(state);
        expect((await store.list(ADDRESS)).map((s) => s.receipt_id)).toEqual([state.receipt_id]);
        expect(await store.unreadable()).toEqual([]);
    });

    it('a file does not say which wallet made it to anyone without the key', async () => {
        const [one, two] = [memoryFiles(), memoryFiles()];
        const state = await draft();
        await new ReceiptStore(one).save(state);
        await SecureStore.deleteItemAsync('provian_receipt_store_key');
        await new ReceiptStore(two).save(state);
        const tags = [one, two].map((f) => (f.held.get(`${state.receipt_id}.draft`) as string).split('.')[1]);
        expect(tags[0]).not.toBe(tags[1]);
    });

    it('RED: a file moved to another receipt\'s name does not open', async () => {
        const files = memoryFiles();
        const store = new ReceiptStore(files);
        const state = await draft();
        await store.save(state);
        const other = `rcp_${'0'.repeat(32)}`;
        files.held.set(`${other}.draft`, files.held.get(`${state.receipt_id}.draft`) as string);
        await expect(store.load(other)).rejects.toThrow();
    });

    it('lists one wallet\'s receipts, newest first, and skips one it can\'t open', async () => {
        const files = memoryFiles();
        const store = new ReceiptStore(files);
        const older = await draft();
        const newer = await draft(ADDRESS, NOW + 1_000);
        const another = await draft(`0x${'cd'.repeat(20)}`);
        for (const s of [older, newer, another]) await store.save(s);
        files.held.set(`rcp_${'1'.repeat(32)}.summary`, 'AAAA.AAAA');
        expect((await store.list(ADDRESS)).map((s) => s.receipt_id)).toEqual([newer.receipt_id, older.receipt_id]);
        // One whose summary alone is damaged is still listed, from its draft.
        files.held.set(`${newer.receipt_id}.summary`, 'AAAA.AAAA');
        expect((await store.list(ADDRESS)).map((s) => s.receipt_id)).toEqual([newer.receipt_id, older.receipt_id]);
        expect(await store.unreadable()).toEqual([`rcp_${'1'.repeat(32)}`]);
        await store.remove(newer.receipt_id);
        expect((await store.list(ADDRESS)).map((s) => s.receipt_id)).toEqual([older.receipt_id]);
    });

    it('a local wipe removes every file and the key', async () => {
        const files = memoryFiles();
        const store = new ReceiptStore(files);
        const state = await draft();
        await store.save(state);
        const kept = new Map(files.held);
        await store.clear();
        expect(files.held.size).toBe(0);
        // A copy taken before the wipe stays shut: the next wallet's key is a new one.
        for (const [name, text] of kept) files.held.set(name, text);
        const next = new ReceiptStore(files);
        await expect(next.load(state.receipt_id)).rejects.toThrow();
        expect(await SecureStore.getItemAsync('provian_receipt_store_key')).not.toBeNull();
    });

    it('RED: after a wipe, or while one runs, the old store writes nothing back', async () => {
        const files = memoryFiles();
        const store = new ReceiptStore(files);
        const state = await draft();
        await store.save(state);
        const late = store.save(setNames(state, { client: 'Late Ltd' })).catch((e: Error) => e.message);
        await store.clear();
        await late;
        await expect(store.save(state)).rejects.toThrow('receipt_store_closed');
        expect([store.closed, files.held.size, await SecureStore.getItemAsync('provian_receipt_store_key')]).toEqual([true, 0, null]);
    });

    it('RED: a screen that opened the draft earlier can\'t write its burn, signature or publication away', async () => {
        const store = new ReceiptStore(memoryFiles());
        const early = await draft();
        await store.save(early);
        const facts: Partial<ReceiptState>[] = [
            { burn: { tx_hash: '0x1', amount_atomic: '5' } }, { fixed: true }, { signed: { receipt: {} as never, burn_tx: '0x1', signature: '0x' } },
            { published: { at_ms: NOW, status: 'confirming', digest: 'd' } },
        ];
        for (const fact of facts) {
            await store.save({ ...early, ...fact }, true);
            await expect(store.save(setHidden(early, 1, true))).rejects.toMatchObject({ code: 'DRAFT_CHANGED' });
            expect(await store.load(early.receipt_id)).toEqual({ ...early, ...fact });
        }
        // Control: a write that keeps them, or means to release them, goes through.
        await store.save({ ...early, ...facts[3], names: {} });
        await store.save(early, true);
        expect(await store.load(early.receipt_id)).toEqual(early);
    });
});
