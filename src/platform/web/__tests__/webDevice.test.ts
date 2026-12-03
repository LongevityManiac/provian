/**
 * The web app tells Apple devices, iOS Safari, phones and the Home Screen app apart, and decides
 * from that: the passkey backup first on every Apple device, the QR code last in a phone browser,
 * the Home Screen line only in iOS Safari outside the Home Screen app. Each rule has a case that
 * shows it can answer the other way.
 */
import { describe, expect, it } from 'vitest';
import { isAppleBrowser, isHandheldBrowser, isHomeScreenApp, isIosBrowser, isIosSafari, isMacSafari, safariKind, type DeviceNavigator } from '../webDevice';
import { backupOrder, homeScreenHintKey, restoreQrLast } from '../webDeviceChoices';

const UA = {
    iphoneSafari: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1',
    iphoneChrome: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1',
    iphoneHomeScreen: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
    // iPad Safari asks for desktop sites: it reports a Mac.
    macLike: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15',
    macChrome: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    android: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
    windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};

const nav = (userAgent: string, extra: Partial<DeviceNavigator> = {}): DeviceNavigator => ({ userAgent, platform: '', maxTouchPoints: 0, ...extra });
const iphone = nav(UA.iphoneSafari, { platform: 'iPhone', maxTouchPoints: 5 });
const ipad = nav(UA.macLike, { platform: 'MacIntel', maxTouchPoints: 5 });
const mac = nav(UA.macLike, { platform: 'MacIntel', maxTouchPoints: 0 });
const macChrome = nav(UA.macChrome, { platform: 'MacIntel', userAgentData: { platform: 'macOS', mobile: false } });
const android = nav(UA.android, { platform: 'Linux armv8l', maxTouchPoints: 5, userAgentData: { platform: 'Android', mobile: true } });
const windows = nav(UA.windows, { platform: 'Win32', userAgentData: { platform: 'Windows', mobile: false } });

describe('Apple devices', () => {
    it('Mac, iPhone and iPad are all Apple', () => {
        expect([mac, macChrome, iphone, ipad].map(n => isAppleBrowser(n))).toEqual([true, true, true, true]);
    });
    it('RED: Android and Windows are not', () => {
        expect([android, windows].map(n => isAppleBrowser(n))).toEqual([false, false]);
    });
    it('the iPad that reports a Mac is iOS; a Mac without touch is not', () => {
        expect(isIosBrowser(ipad)).toBe(true);
        expect(isIosBrowser(iphone)).toBe(true);
        expect(isIosBrowser(mac)).toBe(false);
    });
    it('outside a browser nothing is Apple', () => {
        expect(isAppleBrowser(null)).toBe(false);
        expect(isIosBrowser(null)).toBe(false);
    });
});

describe('iOS Safari', () => {
    it('Safari on iPhone and iPad', () => {
        expect(isIosSafari(iphone)).toBe(true);
        expect(isIosSafari(ipad)).toBe(true);
    });
    it('RED: Chrome on iPhone, Safari on a Mac and the Home Screen app are not', () => {
        expect(isIosSafari(nav(UA.iphoneChrome, { maxTouchPoints: 5 }))).toBe(false);
        expect(isIosSafari(mac)).toBe(false);
        // The Home Screen app's agent has no "Safari/" token.
        expect(isIosSafari(nav(UA.iphoneHomeScreen, { maxTouchPoints: 5 }))).toBe(false);
    });
});

describe('phones and tablets', () => {
    it('iPhone, iPad and Android are handheld', () => {
        expect([iphone, ipad, android].map(n => isHandheldBrowser(n))).toEqual([true, true, true]);
    });
    it('RED: a Mac and a Windows computer are not', () => {
        expect([mac, macChrome, windows].map(n => isHandheldBrowser(n))).toEqual([false, false, false]);
    });
});

describe('the Home Screen app', () => {
    const win = (standalone: boolean) => ({ matchMedia: (q: string) => ({ matches: standalone && q === '(display-mode: standalone)' }) });
    it('navigator.standalone or the standalone display mode', () => {
        expect(isHomeScreenApp({ ...iphone, standalone: true }, win(false))).toBe(true);
        expect(isHomeScreenApp(iphone, win(true))).toBe(true);
    });
    it('RED: a Safari tab is not', () => {
        expect(isHomeScreenApp({ ...iphone, standalone: false }, win(false))).toBe(false);
        expect(isHomeScreenApp(null, null)).toBe(false);
    });
});

describe('choices by device', () => {
    it('every Apple device leads with the passkey backup; others with Google Drive', () => {
        for (const device of [mac, iphone, ipad]) expect(backupOrder(true, isAppleBrowser(device))[0]).toBe('passkey');
        for (const device of [android, windows]) expect(backupOrder(true, isAppleBrowser(device))[0]).toBe('drive');
        expect(backupOrder(false, true)).toEqual(['drive', 'phrase']);
    });
    it('the restore QR code goes last only in a phone or tablet browser', () => {
        expect(restoreQrLast(true, isHandheldBrowser(iphone))).toBe(true);
        expect(restoreQrLast(true, isHandheldBrowser(android))).toBe(true);
        expect(restoreQrLast(true, isHandheldBrowser(mac))).toBe(false);
        expect(restoreQrLast(false, true)).toBe(false);
    });
    it('the Home Screen line: iOS Safari only, never inside the Home Screen app', () => {
        expect(homeScreenHintKey('ios', false, false)).toBe('webApp.homeScreen.beforeWallet');
        expect(homeScreenHintKey('ios', false, true)).toBe('webApp.homeScreen.withWallet');
        expect(homeScreenHintKey('ios', true, true)).toBeNull();
        expect(homeScreenHintKey(null, false, false)).toBeNull();
    });
    it('the Dock line: Safari on a Mac (which also clears storage after seven days away), never inside the Dock app', () => {
        expect(homeScreenHintKey(safariKind(mac), false, false)).toBe('webApp.homeScreen.macBeforeWallet');
        expect(homeScreenHintKey(safariKind(mac), false, true)).toBe('webApp.homeScreen.macWithWallet');
        expect(homeScreenHintKey(safariKind(mac), true, true)).toBeNull();
        // RED: Chrome on a Mac, the iPad that reports a Mac, Windows and Android get no Dock line.
        expect(isMacSafari(mac)).toBe(true);
        expect([macChrome, ipad, iphone, windows, android].map(n => isMacSafari(n))).toEqual([false, false, false, false, false]);
        expect([mac, ipad, iphone, macChrome, windows].map(n => safariKind(n))).toEqual(['mac', 'ios', 'ios', null, null]);
        const edge = nav('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0', { platform: 'MacIntel' });
        const firefox = nav('Mozilla/5.0 (Macintosh; Intel Mac OS X 14.5; rv:133.0) Gecko/20100101 Firefox/133.0', { platform: 'MacIntel' });
        expect([edge, firefox].map(n => safariKind(n))).toEqual([null, null]);
    });
});
