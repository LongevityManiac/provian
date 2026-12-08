/**
 * The web app is a page: an open tab keeps running the code it loaded until it is reloaded, so a
 * fix shipped while someone has the tab open never reaches them (seen 2026-12-08, when a person
 * unlocked the open tab four times on the old code). At the lock screen, before anything is
 * unlocked, the app asks the server which build it serves (`/version.json`, written by
 * web-app/scripts/deploy-web-app.sh) and reloads when that differs from the build it is running.
 *
 * A tab reloads at most once for any one served build, so a stale cache cannot loop it. A build
 * without a web stamp (the dev server, the phone apps) never reloads. Any failure leaves the page
 * as it is.
 */

const COMMIT = /^[0-9a-f]{40}$/;
export const WEB_UPDATE_RELOADED_KEY = 'provian_web_update_reloaded_for_v1';

export function bundledWebCommit(stamp: string | undefined = process.env.EXPO_PUBLIC_BUILD_PROVENANCE): string | null {
    const match = /^web:([0-9a-f]{40})$/.exec(stamp ?? '');
    return match ? match[1] : null;
}

export async function servedWebCommit(fetchImpl: typeof fetch = fetch): Promise<string | null> {
    try {
        const response = await fetchImpl('/version.json', { cache: 'no-store' });
        if (!response.ok) return null;
        const body: unknown = await response.json();
        const commit = body && typeof body === 'object' ? (body as { commit?: unknown }).commit : null;
        return typeof commit === 'string' && COMMIT.test(commit) ? commit : null;
    } catch {
        return null;
    }
}

export interface WebUpdateDeps {
    readonly bundled: string | null;
    readonly served: () => Promise<string | null>;
    readonly session: Pick<Storage, 'getItem' | 'setItem'> | null;
    readonly reload: () => void;
}

/** True when it reloaded the page. */
export async function reloadIfNewerWebBuild(deps: WebUpdateDeps): Promise<boolean> {
    if (!deps.bundled) return false;
    const served = await deps.served();
    if (!served || served === deps.bundled) return false;
    try {
        if (deps.session?.getItem(WEB_UPDATE_RELOADED_KEY) === served) return false;
        deps.session?.setItem(WEB_UPDATE_RELOADED_KEY, served);
    } catch {
        // Without session storage there is no loop guard, so do not reload.
        return false;
    }
    deps.reload();
    return true;
}

/** Production wiring for the lock screen (web only). */
export function reloadIfNewerWebBuildNow(): Promise<boolean> {
    let session: Storage | null = null;
    try { session = window.sessionStorage; } catch { session = null; }
    return reloadIfNewerWebBuild({
        bundled: bundledWebCommit(),
        served: () => servedWebCommit(),
        session,
        reload: () => window.location.reload(),
    }).catch(() => false);
}
