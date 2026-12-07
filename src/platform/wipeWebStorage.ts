/**
 * The local wipe's browser part: nothing to do on the phone (the web build loads
 * wipeWebStorage.web.ts). The phone's PE store and device identity live outside what the wipe
 * clears, so there is nothing to carry across it either.
 */
export function captureKeptWebItems(): () => void {
    return () => undefined;
}

export async function wipeWebStorage(): Promise<void> {
    return undefined;
}
