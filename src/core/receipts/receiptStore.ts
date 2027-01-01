/**
 * Where work receipt drafts are kept on this device. A draft holds the client's name, the notes and
 * the link key, so each file is encrypted under one key that lives in the secure store. The files
 * are in the app's document directory on a phone and in IndexedDB in a browser; a local wipe
 * removes them and the key.
 */
import { gcm } from '@noble/ciphers/aes';
import { sha256 } from '@noble/hashes/sha256';
import { utf8ToBytes } from '@noble/hashes/utils';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import { createExpoMeterFiles } from '../meter/meterFiles';
import { indexedDbTextKv, withBrowserLock } from '../../platform/web/webMeterFiles';
import { fromBase64Url, hiddenCount, randomBytes, ReceiptBuildError, toBase64Url, type ReceiptAsker, type ReceiptNames, type ReceiptState } from './receiptBuild';
import type { Receipt } from '../meter/receipt-wire';

const KEY_ITEM = 'provian_receipt_store_key';
const KEY_OPTIONS = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const DIR = 'work_receipts';
const ID = /^rcp_[0-9a-f]{32}$/;
const FILE = /^(rcp_[0-9a-f]{32})\.(draft|summary|deleted)$/;
/** A file says which key and wallet wrote it: `r1.<tag>.<iv>.<sealed>`. */
const TAGGED = /^r1\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]+)$/;
/** The first files had no tag. They are older than requests from other apps, so none of them answers one. */
const UNTAGGED = /^([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]+)$/;

export interface ReceiptFiles {
    read(name: string): Promise<string | null>;
    write(name: string, text: string): Promise<void>;
    remove(name: string): Promise<void>;
    list(): Promise<string[]>;
}

/** What the list of receipts shows, kept apart so listing never opens a whole draft. */
export interface ReceiptSummary {
    readonly receipt_id: string;
    readonly created_at_ms: number;
    readonly address: string;
    readonly names: ReceiptNames;
    readonly scope: Receipt['scope'];
    readonly link_key: string;
    readonly line_count: number;
    readonly hidden_count: number;
    readonly burned: boolean;
    readonly burn_free: boolean;
    readonly published?: ReceiptState['published'];
    /** The request another app made for it. */
    readonly asker?: { readonly host: string; readonly state: string };
}

/**
 * What is kept of a deleted draft that another app asked for and that was signed for its burn: enough
 * to return the receipt if Provian turns out to have published it. `asker` holds the app's address and
 * the names of the projects the person chose, because the app is told them. No client, notes or lines.
 * It is removed once the receipt can no longer be published (`lookAtDeleted` in `receiptPublish`).
 */
export interface DeletedReceipt {
    readonly receipt_id: string;
    readonly address: string;
    readonly link_key: string;
    readonly asker: ReceiptAsker;
    readonly deleted_at_ms: number;
    /** The burn it was signed for. Nothing else can publish it. */
    readonly burn_tx: string;
}

export function summaryOf(state: ReceiptState): ReceiptSummary {
    return {
        receipt_id: state.receipt_id, created_at_ms: state.created_at_ms, address: state.issuer.address, names: state.names, scope: state.scope,
        link_key: state.link_key, line_count: state.lines.length, hidden_count: hiddenCount(state),
        burned: state.burn !== undefined, burn_free: state.burn_free === true,
        ...(state.published !== undefined ? { published: state.published } : {}),
        ...(state.asker !== undefined ? { asker: { host: state.asker.host, state: state.asker.state } } : {}),
    };
}

/** Runs alone in this app and across a browser's tabs. It can't be asked for again from inside. */
const alone = <T>(run: () => Promise<T>): Promise<T> => withBrowserLock('provian-receipt-store', run);
/** What a screen that opened the draft earlier may not know of, and so may not write away. */
const KEPT = ['burn', 'signed', 'fixed', 'published'] as const;

export class ReceiptStore {
    private key: Promise<Uint8Array> | null = null;
    private wiped = false;

    constructor(private readonly files: ReceiptFiles) {}

    /** True once this wallet's receipts were wiped. Nothing is read or written here again. */
    get closed(): boolean {
        return this.wiped;
    }
    private assertOpen(): void {
        if (this.wiped) throw new Error('receipt_store_closed');
    }

    private async storeKey(): Promise<Uint8Array> {
        this.assertOpen();
        this.key ??= alone(async () => {
            this.assertOpen();
            const held = await SecureStore.getItemAsync(KEY_ITEM, KEY_OPTIONS);
            if (held !== null) return fromBase64Url(held);
            const made = randomBytes(32);
            await SecureStore.setItemAsync(KEY_ITEM, toBase64Url(made), KEY_OPTIONS);
            return made;
        }).catch((error: unknown) => {
            this.key = null;
            throw error;
        });
        return this.key;
    }

    /** Says which key and wallet wrote a file, to nobody who does not hold that key. */
    private async tagOf(address: string): Promise<string> {
        const key = await this.storeKey();
        return toBase64Url(sha256(new Uint8Array([...key, ...utf8ToBytes(address.toLowerCase())])).slice(0, 12));
    }

    private async put(name: string, value: unknown, address: string): Promise<void> {
        const iv = randomBytes(12);
        const sealed = gcm(await this.storeKey(), iv, utf8ToBytes(name)).encrypt(utf8ToBytes(JSON.stringify(value)));
        await this.files.write(name, `r1.${await this.tagOf(address)}.${toBase64Url(iv)}.${toBase64Url(sealed)}`);
    }

    private async get(name: string): Promise<unknown> {
        const text = await this.files.read(name);
        if (text === null) return null;
        const [iv, sealed] = (TAGGED.exec(text)?.slice(2) ?? UNTAGGED.exec(text)?.slice(1) ?? []) as (string | undefined)[];
        if (iv === undefined || sealed === undefined) throw new Error('receipt_file_damaged');
        return JSON.parse(new TextDecoder().decode(gcm(await this.storeKey(), fromBase64Url(iv), utf8ToBytes(name)).decrypt(fromBase64Url(sealed)))) as unknown;
    }

    /** A file's text, null when it is gone, or undefined when it can't be read. A phone refuses one that is not valid UTF-8. */
    private textOf(name: string): Promise<string | null | undefined> {
        return this.files.read(name).catch(() => undefined);
    }

    /** Whether a file is there and does not open. Throws when the key can't be read. */
    private async shut(name: string): Promise<boolean> {
        await this.storeKey();
        return await this.textOf(name) !== null && await this.get(name).then(() => false, () => true) && await this.textOf(name) !== null;
    }

    /**
     * The name of every receipt's summary, also where only the draft is left. A save or a deletion that was
     * cut off leaves that, and the draft may hold a burn, so it stays listed until it is deleted whole.
     */
    private async summaries(): Promise<string[]> {
        const ids = (await this.files.list()).flatMap((n) => {
            const [, id, kind] = FILE.exec(n) ?? [];
            return id === undefined || kind === 'deleted' ? [] : [id];
        });
        return [...new Set(ids)].map((id) => `${id}.summary`);
    }

    async load(receiptId: string): Promise<ReceiptState | null> {
        if (!ID.test(receiptId)) return null;
        const state = await this.get(`${receiptId}.draft`) as ReceiptState | null;
        if (state !== null && (state.v !== 1 || state.receipt_id !== receiptId)) throw new Error('receipt_draft_damaged');
        return state;
    }

    /**
     * Keep a draft. A write that would lose its burn, signature or publication is refused with
     * `DRAFT_CHANGED`, unless the caller is `releasing` them.
     */
    async save(state: ReceiptState, releasing = false): Promise<void> {
        await this.storeKey(); // before the lock, which it may need itself
        await alone(async () => {
            const held = await this.load(state.receipt_id);
            if (!releasing && held !== null && KEPT.some((k) => held[k] !== undefined && state[k] === undefined)) throw new ReceiptBuildError('DRAFT_CHANGED');
            await this.put(`${state.receipt_id}.draft`, state, state.issuer.address);
            await this.put(`${state.receipt_id}.summary`, summaryOf(state), state.issuer.address);
        });
    }

    /** What the list shows of one receipt, from its draft when its summary is missing or does not open. */
    private async summaryIn(name: string): Promise<ReceiptSummary | null> {
        const summary = await this.get(name).catch(() => null) as ReceiptSummary | null;
        if (summary !== null) return summary;
        const state = await this.load(name.slice(0, -'.summary'.length));
        return state === null ? null : summaryOf(state);
    }

    /** Every readable receipt this wallet made here, newest first. */
    async list(address: string): Promise<ReceiptSummary[]> {
        await this.storeKey();
        const names = await this.summaries();
        const all = await Promise.all(names.map((n) => this.summaryIn(n).catch(() => null)));
        return all.filter((s): s is ReceiptSummary => s !== null && s.address === address.toLowerCase())
            .sort((a, b) => b.created_at_ms - a.created_at_ms);
    }

    /**
     * The receipts here that do not open, whoever made them: saved under a key this device no longer
     * has, or damaged. They can only be removed.
     */
    async unreadable(): Promise<string[]> {
        const names = (await this.files.list()).filter((n) => FILE.test(n));
        const shut = new Set((await Promise.all(names.map(async (n) => (await this.shut(n) ? [n] : [])))).flat());
        const ids = new Set(names.map((n) => n.slice(0, n.indexOf('.'))));
        return [...ids].filter((id) => {
            const live = [`${id}.draft`, `${id}.summary`].filter((n) => names.includes(n));
            return shut.has(`${id}.deleted`) || (live.length > 0 && live.every((n) => shut.has(n)));
        }).sort();
    }

    /** Whether this receipt's draft is here and does not open. Its summary may still list it. */
    async draftShut(receiptId: string): Promise<boolean> {
        return ID.test(receiptId) && this.shut(`${receiptId}.draft`);
    }

    /** Remove everything kept of one receipt. */
    async forget(receiptId: string): Promise<void> {
        if (!ID.test(receiptId)) return;
        for (const kind of ['summary', 'draft', 'deleted']) await this.files.remove(`${receiptId}.${kind}`);
    }

    /**
     * The receipt already made here for this request, and whether it is published. One that can never be
     * published doesn't count, so the app can ask again. One of this wallet's that can't be read might be
     * the answer, so it stops the search with `DRAFTS_UNREADABLE`: a second receipt would burn a second time.
     */
    async findAsked(address: string, asker: { readonly host: string; readonly state: string }): Promise<{ readonly receiptId: string; readonly published: boolean } | null> {
        const all = await this.every(await this.summaries(), address, (name) => this.summaryIn(name));
        const made = all.filter((s) => s.address === address.toLowerCase() && s.asker?.host === asker.host && s.asker.state === asker.state);
        const found = made.find((s) => s.published !== undefined) ?? made.find((s) => !s.burn_free);
        return found === undefined ? null : { receiptId: found.receipt_id, published: found.published !== undefined };
    }

    /** This wallet's deleted drafts that Provian may have published. */
    async deleted(address: string): Promise<DeletedReceipt[]> {
        const names = (await this.files.list()).filter((n) => n.endsWith('.deleted'));
        const all = await this.every(names, address, (name) => this.get(name) as Promise<DeletedReceipt | null>);
        return all.filter((d) => d.address === address.toLowerCase());
    }
    async removeDeleted(receiptId: string): Promise<void> {
        if (ID.test(receiptId)) await this.files.remove(`${receiptId}.deleted`);
    }

    /**
     * Every file of these that opens. `DRAFTS_UNREADABLE` when one does not and this key and wallet may
     * have written it. One written under another key, as after moving to a new phone, can't ever open here
     * and stands in no request's way, and neither does one that can't even be read; `unreadable` lists them.
     */
    private async every<T extends object>(names: readonly string[], address: string, read: (name: string) => Promise<T | null>): Promise<T[]> {
        const tag = await this.tagOf(address);
        const all = await Promise.all(names.map(async (name) => {
            const found = await read(name).catch(() => null);
            if (found !== null) return found;
            const texts = await Promise.all([name, name.replace(/\.summary$/, '.draft')].map((n) => this.textOf(n)));
            const text = texts.find((x) => typeof x === 'string');
            if (text === undefined || text === null) {
                // Another tab may have removed it meanwhile. When no file here can be read, it is not this one that is damaged.
                if (texts.includes(undefined) && !(await this.anyReads())) throw new ReceiptBuildError('DRAFTS_UNREADABLE');
                return null;
            }
            if (UNTAGGED.test(text)) return null;
            const wrote = TAGGED.exec(text)?.[1];
            if (wrote === undefined || wrote === tag) throw new ReceiptBuildError('DRAFTS_UNREADABLE');
            return null;
        }));
        return all.flatMap((x) => (x === null ? [] : [x as T]));
    }

    private async anyReads(): Promise<boolean> {
        const texts = await Promise.all((await this.files.list()).filter((n) => FILE.test(n)).map((n) => this.textOf(n)));
        return texts.some((text) => typeof text === 'string');
    }

    /**
     * Remove a draft. `left` is what to keep of it. The draft goes last: while it is there the receipt is
     * listed with its burn, so a deletion that was cut off can be done again.
     */
    async remove(receiptId: string, left?: DeletedReceipt): Promise<void> {
        if (!ID.test(receiptId)) return;
        if (left !== undefined) await this.put(`${receiptId}.deleted`, left, left.address);
        await this.files.remove(`${receiptId}.summary`);
        await this.files.remove(`${receiptId}.draft`);
    }

    /**
     * The local wipe. The store closes first, so a publish still running stops and can't write the
     * names back; then the key goes, so nothing left behind can be opened, then every file.
     */
    async clear(): Promise<void> {
        this.wiped = true;
        if (instance === this) instance = null;
        await alone(async () => {
            this.key = null;
            await SecureStore.deleteItemAsync(KEY_ITEM);
            for (const name of await this.files.list()) await this.files.remove(name);
        });
    }
}

const browserFiles: ReceiptFiles = {
    read: (name) => indexedDbTextKv.get(`${DIR}/${name}`),
    write: (name, text) => indexedDbTextKv.set(`${DIR}/${name}`, text),
    remove: (name) => indexedDbTextKv.delete(`${DIR}/${name}`),
    list: async () => (await indexedDbTextKv.keysWithPrefix(`${DIR}/`)).map((k) => k.slice(DIR.length + 1)),
};

function phoneFiles(): ReceiptFiles {
    const files = createExpoMeterFiles(DIR);
    return {
        read: (name) => files.read(name),
        write: (name, text) => files.writeAtomic(name, text),
        list: () => files.list(''),
        async remove(name) {
            const fs = await import('expo-file-system/legacy');
            await fs.deleteAsync(`${fs.documentDirectory ?? ''}${DIR}/${name}`, { idempotent: true });
            await fs.deleteAsync(`${fs.documentDirectory ?? ''}${DIR}/${name}.tmp`, { idempotent: true });
        },
    };
}

let instance: ReceiptStore | null = null;
export function receiptStore(): ReceiptStore {
    instance ??= new ReceiptStore(Platform.OS === 'web' ? browserFiles : phoneFiles());
    return instance;
}
