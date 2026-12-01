/**
 * The web app's App Store card turns on by itself when Apple's public lookup returns Provian's
 * listing. Only Provian's own bundle id on apps.apple.com counts; "not live" is asked again within
 * the hour; a live answer is kept; a failed lookup keeps the last answer.
 */
import { describe, expect, it, vi } from 'vitest';
import {
    APP_STORE_LOOKUP_URL, IOS_BUNDLE_ID, LISTING_CACHE_KEY, LIVE_TTL_MS, NOT_LIVE_TTL_MS,
    fetchAppStoreListing, listingUrlFrom,
} from '../appStoreListing';

const LISTING = 'https://apps.apple.com/us/app/provian/id6700000000?uo=4';
const live = { resultCount: 1, results: [{ bundleId: IOS_BUNDLE_ID, trackViewUrl: LISTING }] };
const notLive = { resultCount: 0, results: [] };

function memoryStorage(): { getItem(k: string): string | null; setItem(k: string, v: string): void; data: Map<string, string> } {
    const data = new Map<string, string>();
    return { data, getItem: k => data.get(k) ?? null, setItem: (k, v) => { data.set(k, v); } };
}

const answer = (body: unknown, ok = true) => vi.fn(async () => ({ ok, json: async () => body }) as unknown as Response);

describe('reading Apple\'s lookup', () => {
    it('the live listing for Provian', () => {
        expect(listingUrlFrom(live)).toBe(LISTING);
    });
    it('RED: no result, another app, another host or a non-HTTPS link is not live', () => {
        expect(listingUrlFrom(notLive)).toBeNull();
        expect(listingUrlFrom({ results: [{ bundleId: 'com.example.other', trackViewUrl: LISTING }] })).toBeNull();
        expect(listingUrlFrom({ results: [{ bundleId: IOS_BUNDLE_ID, trackViewUrl: 'https://evil.example/app' }] })).toBeNull();
        expect(listingUrlFrom({ results: [{ bundleId: IOS_BUNDLE_ID, trackViewUrl: 'http://apps.apple.com/app/x' }] })).toBeNull();
        expect(listingUrlFrom(null)).toBeNull();
        expect(listingUrlFrom('nope')).toBeNull();
    });
    it('asks for Provian\'s bundle id', () => {
        expect(APP_STORE_LOOKUP_URL).toContain(`bundleId=${IOS_BUNDLE_ID}`);
        expect(APP_STORE_LOOKUP_URL.startsWith('https://itunes.apple.com/lookup?')).toBe(true);
    });
});

describe('turning on by itself', () => {
    it('not live today, live within the hour after Apple publishes', async () => {
        const storage = memoryStorage();
        const t0 = 1_800_000_000_000;
        expect(await fetchAppStoreListing(answer(notLive), storage, t0)).toBeNull();
        // Inside the hour the kept answer stands and Apple is not asked.
        const notAsked = answer(live);
        expect(await fetchAppStoreListing(notAsked, storage, t0 + NOT_LIVE_TTL_MS - 1)).toBeNull();
        expect(notAsked).not.toHaveBeenCalled();
        // After the hour Apple is asked again and the listing is live.
        const asked = answer(live);
        expect(await fetchAppStoreListing(asked, storage, t0 + NOT_LIVE_TTL_MS)).toBe(LISTING);
        expect(asked).toHaveBeenCalledTimes(1);
        expect(JSON.parse(storage.data.get(LISTING_CACHE_KEY) as string)).toEqual({ url: LISTING, checked_at: t0 + NOT_LIVE_TTL_MS });
    });
    it('a live answer is kept for a week', async () => {
        const storage = memoryStorage();
        await fetchAppStoreListing(answer(live), storage, 0);
        const notAsked = answer(notLive);
        expect(await fetchAppStoreListing(notAsked, storage, LIVE_TTL_MS - 1)).toBe(LISTING);
        expect(notAsked).not.toHaveBeenCalled();
    });
    it('a failed lookup keeps the last answer, and none means not live', async () => {
        const storage = memoryStorage();
        await fetchAppStoreListing(answer(live), storage, 0);
        const failing = vi.fn(async () => { throw new Error('offline'); });
        expect(await fetchAppStoreListing(failing as unknown as typeof fetch, storage, LIVE_TTL_MS + 1)).toBe(LISTING);
        expect(await fetchAppStoreListing(answer(live, false), memoryStorage(), 0)).toBeNull();
        expect(await fetchAppStoreListing(answer(live), null, 0)).toBe(LISTING);
    });
    it('RED: a corrupt kept answer is ignored and Apple is asked', async () => {
        const storage = memoryStorage();
        storage.setItem(LISTING_CACHE_KEY, '{"url":42,"checked_at":0}');
        const asked = answer(live);
        expect(await fetchAppStoreListing(asked, storage, 1)).toBe(LISTING);
        expect(asked).toHaveBeenCalledTimes(1);
    });
});
