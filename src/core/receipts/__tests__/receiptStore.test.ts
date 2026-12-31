/** Drafts at rest: sealed on this device, listed by wallet, gone after a local wipe. */
import { describe, expect, it } from 'vitest';
import * as SecureStore from 'expo-secure-store';
import { addNote, draftReceipt, setNames, type ReceiptState } from '../receiptBuild';
import { ReceiptStore, type ReceiptFiles } from '../receiptStore';
import { NOW, person, USER, WINDOW } from './receiptTestkit';

const ADDRESS = `0x${'ab'.repeat(20)}`;
function memory(): ReceiptFiles & { readonly held: Map<string, string> } {
    const held = new Map<string, string>();
    return {
        held,
        read: async (name) => held.get(name) ?? null,
        write: async (name, text) => { held.set(name, text); },
        remove: async (name) => { held.delete(name); },
        list: async () => [...held.keys()],
    };
}
async function draft(address = ADDRESS, now = NOW): Promise<ReceiptState> {
    const state = draftReceipt({ collected: await (await person()).collect(), request: WINDOW, address, actorId: USER, open: null, now });
    return addNote(setNames(state, { title: 'Winter release', client: 'Acme Ltd' }), 'Reviewed with the client');
}

describe('receipt drafts on this device', () => {
    it('nothing typed and no link key is readable in the stored files', async () => {
        const files = memory();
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

    it('RED: a file moved to another receipt\'s name does not open', async () => {
        const files = memory();
        const store = new ReceiptStore(files);
        const state = await draft();
        await store.save(state);
        const other = `rcp_${'0'.repeat(32)}`;
        files.held.set(`${other}.draft`, files.held.get(`${state.receipt_id}.draft`) as string);
        await expect(store.load(other)).rejects.toThrow();
    });

    it('lists one wallet\'s receipts, newest first, and skips one it can\'t open', async () => {
        const files = memory();
        const store = new ReceiptStore(files);
        const older = await draft();
        const newer = await draft(ADDRESS, NOW + 1_000);
        const another = await draft(`0x${'cd'.repeat(20)}`);
        for (const s of [older, newer, another]) await store.save(s);
        files.held.set(`rcp_${'1'.repeat(32)}.summary`, 'AAAA.AAAA');
        expect((await store.list(ADDRESS)).map((s) => s.receipt_id)).toEqual([newer.receipt_id, older.receipt_id]);
        await store.remove(newer.receipt_id);
        expect((await store.list(ADDRESS)).map((s) => s.receipt_id)).toEqual([older.receipt_id]);
    });

    it('a local wipe removes every file and the key', async () => {
        const files = memory();
        const store = new ReceiptStore(files);
        const state = await draft();
        await store.save(state);
        const kept = new Map(files.held);
        await store.clear();
        expect(files.held.size).toBe(0);
        // A copy taken before the wipe stays shut: the next key is a new one.
        for (const [name, text] of kept) files.held.set(name, text);
        await expect(store.load(state.receipt_id)).rejects.toThrow();
        expect(await SecureStore.getItemAsync('provian_receipt_store_key')).not.toBeNull();
    });
});
