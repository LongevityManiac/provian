/**
 * Whether the Provian iPhone app is live on the App Store, and its listing's address.
 *
 * The web app asks Apple's public lookup for the app's bundle id. Until Apple publishes the app the
 * lookup has no result and nothing changes; the day the listing goes live the lookup returns it and
 * the web app's App Store card turns on by itself, with no redeploy. The request carries only the
 * bundle id. The answer is kept in this browser: a live listing for a week, "not live yet" for an
 * hour, so a newly published listing shows within the hour.
 */

export const IOS_BUNDLE_ID = 'com.provian.wallet';
export const APP_STORE_LOOKUP_URL = `https://itunes.apple.com/lookup?bundleId=${IOS_BUNDLE_ID}&country=us`;
export const LISTING_CACHE_KEY = '@provian_app_store_listing_v1';
export const LIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const NOT_LIVE_TTL_MS = 60 * 60 * 1000;

type CachedListing = { url: string | null; checked_at: number };

type ListingStorage = { getItem(key: string): string | null; setItem(key: string, value: string): void };

/**
 * The listing address from Apple's lookup answer, or null when the app is not on the App Store.
 * Only a result for Provian's own bundle id, pointing at apps.apple.com over HTTPS, counts.
 */
export function listingUrlFrom(body: unknown): string | null {
    if (typeof body !== 'object' || body === null) return null;
    const results = (body as { results?: unknown }).results;
    if (!Array.isArray(results)) return null;
    for (const result of results) {
        if (typeof result !== 'object' || result === null) continue;
        const { bundleId, trackViewUrl } = result as { bundleId?: unknown; trackViewUrl?: unknown };
        if (bundleId !== IOS_BUNDLE_ID || typeof trackViewUrl !== 'string') continue;
        try {
            const url = new URL(trackViewUrl);
            if (url.protocol === 'https:' && url.hostname === 'apps.apple.com') return url.toString();
        } catch {
            // not a URL
        }
    }
    return null;
}

function readCache(storage: ListingStorage | null): CachedListing | null {
    if (!storage) return null;
    try {
        const raw = storage.getItem(LISTING_CACHE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<CachedListing>;
        if (typeof parsed.checked_at !== 'number') return null;
        if (parsed.url !== null && typeof parsed.url !== 'string') return null;
        return { url: parsed.url ?? null, checked_at: parsed.checked_at };
    } catch {
        return null;
    }
}

function writeCache(storage: ListingStorage | null, entry: CachedListing): void {
    try {
        storage?.setItem(LISTING_CACHE_KEY, JSON.stringify(entry));
    } catch {
        // a full or blocked storage only means asking Apple again next time
    }
}

function browserStorage(): ListingStorage | null {
    try {
        return typeof localStorage === 'undefined' ? null : localStorage;
    } catch {
        return null;
    }
}

/**
 * The live listing's address, or null. Reads the kept answer while it is fresh, otherwise asks
 * Apple; a failed lookup answers with the last known answer (null when there is none).
 */
export async function fetchAppStoreListing(
    fetchFn: typeof fetch = fetch,
    storage: ListingStorage | null = browserStorage(),
    now: number = Date.now(),
): Promise<string | null> {
    const cached = readCache(storage);
    if (cached) {
        const ttl = cached.url ? LIVE_TTL_MS : NOT_LIVE_TTL_MS;
        if (now - cached.checked_at < ttl && now >= cached.checked_at) return cached.url;
    }
    try {
        const response = await fetchFn(APP_STORE_LOOKUP_URL, { method: 'GET', credentials: 'omit', referrerPolicy: 'no-referrer' });
        if (!response.ok) return cached?.url ?? null;
        const url = listingUrlFrom(await response.json());
        writeCache(storage, { url, checked_at: now });
        return url;
    } catch {
        return cached?.url ?? null;
    }
}
