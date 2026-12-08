/**
 * What kind of device the web app is open on, read from the browser.
 *
 *   isAppleBrowser     Mac, iPhone or iPad. iPad Safari reports itself as a Mac ("Macintosh" in
 *                      the user agent); every Apple device syncs passkeys through iCloud Keychain.
 *   isIosBrowser       iPhone or iPad, the iPad included although it reports itself as a Mac: a
 *                      Mac has no touch screen, an iPad does.
 *   isIosSafari        Safari itself on an iPhone or iPad (not Chrome, Firefox, Edge or another
 *                      browser built on it). Safari's Share menu has Add to Home Screen.
 *   isMacSafari        Safari itself on a Mac (not Chrome, Edge, Firefox or another browser). Safari
 *                      on a Mac has File > Add to Dock; like the iPhone, it clears a site's storage
 *                      after seven days without a visit, and a Dock web app keeps its own.
 *   safariKind         'ios' or 'mac' for Safari on those devices, null for every other browser.
 *   isHandheldBrowser  a phone or tablet: iPhone, iPad, or Android. It cannot scan a QR code shown
 *                      on its own screen.
 *   isHomeScreenApp    opened from the Home Screen as its own app, not in a browser tab.
 *
 * Each takes the browser's navigator (and window) so tests can pass in any device; with none it
 * reads the real ones and answers false outside a browser.
 */

export type DeviceNavigator = {
    userAgent?: string;
    platform?: string;
    maxTouchPoints?: number;
    standalone?: boolean;
    userAgentData?: { platform?: string; mobile?: boolean };
};

type DisplayModeWindow = { matchMedia?: (query: string) => { matches: boolean } };

function currentNavigator(): DeviceNavigator | null {
    return typeof navigator === 'undefined' ? null : (navigator as unknown as DeviceNavigator);
}

function currentWindow(): DisplayModeWindow | null {
    return typeof window === 'undefined' ? null : (window as unknown as DisplayModeWindow);
}

function reportsMac(nav: DeviceNavigator): boolean {
    const uaPlatform = nav.userAgentData?.platform ?? nav.platform ?? '';
    return /mac/i.test(uaPlatform) || /Macintosh/.test(nav.userAgent ?? '');
}

export function isIosBrowser(nav: DeviceNavigator | null = currentNavigator()): boolean {
    if (!nav) return false;
    if (/iPhone|iPad|iPod/.test(nav.userAgent ?? '')) return true;
    // iPad Safari asks for desktop sites and reports a Mac; only the iPad has a touch screen.
    return reportsMac(nav) && (nav.maxTouchPoints ?? 0) > 1;
}

export function isAppleBrowser(nav: DeviceNavigator | null = currentNavigator()): boolean {
    if (!nav) return false;
    return isIosBrowser(nav) || reportsMac(nav);
}

export function isIosSafari(nav: DeviceNavigator | null = currentNavigator()): boolean {
    if (!nav || !isIosBrowser(nav)) return false;
    const ua = nav.userAgent ?? '';
    // Other browsers on iPhone and iPad name themselves; Safari does not.
    return /Safari\//.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|OPT\/|YaBrowser|DuckDuckGo|GSA\/|Brave/.test(ua);
}

export function isMacSafari(nav: DeviceNavigator | null = currentNavigator()): boolean {
    if (!nav || isIosBrowser(nav) || !reportsMac(nav)) return false;
    const ua = nav.userAgent ?? '';
    return /Safari\//.test(ua) && /Version\//.test(ua)
        && !/Chrome\/|Chromium|CriOS|Edg\/|EdgA?\/|Firefox|FxiOS|OPR\/|Brave|YaBrowser|Vivaldi|DuckDuckGo/.test(ua);
}

/**
 * Where an app added from this browser keeps its own storage, apart from the browser's: every
 * Home Screen app on an iPhone or iPad (whichever browser added it; its user agent no longer names
 * Safari), and a Safari Dock app on a Mac. An app installed from Chrome, Edge or another browser on
 * a Mac, or on Android, shares that browser's storage: null.
 */
export function separateStorageAddedApp(nav: DeviceNavigator | null = currentNavigator()): 'ios' | 'mac' | null {
    if (isIosBrowser(nav)) return 'ios';
    if (isMacSafari(nav)) return 'mac';
    return null;
}

export type SafariKind = 'ios' | 'mac' | null;

export function safariKind(nav: DeviceNavigator | null = currentNavigator()): SafariKind {
    if (isIosSafari(nav)) return 'ios';
    if (isMacSafari(nav)) return 'mac';
    return null;
}

export function isHandheldBrowser(nav: DeviceNavigator | null = currentNavigator()): boolean {
    if (!nav) return false;
    if (isIosBrowser(nav)) return true;
    if (nav.userAgentData?.mobile === true) return true;
    return /Android|Mobi/i.test(nav.userAgent ?? '');
}

export function isHomeScreenApp(
    nav: DeviceNavigator | null = currentNavigator(),
    win: DisplayModeWindow | null = currentWindow(),
): boolean {
    if (nav?.standalone === true) return true;
    try {
        return win?.matchMedia?.('(display-mode: standalone)').matches === true
            || win?.matchMedia?.('(display-mode: fullscreen)').matches === true;
    } catch {
        return false;
    }
}
