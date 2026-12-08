/**
 * Provian added to the Home Screen opens the wallet the person made in Safari first.
 *
 * Production, 2026-12-08: a person made a wallet in iPhone Safari, did what the app asks next
 * (add Provian to the Home Screen, then restore there once) and opened the icon onto new-wallet
 * setup. The added app keeps its own storage, apart from Safari's, so it held no wallet; nothing
 * on that screen said the wallet they had just made was one passkey away.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { addedAppOpensWalletFirst, firstRoute } from '../webDeviceChoices';
import { separateStorageAddedApp } from '../webDevice';

const base = { onboardingComplete: false, web: true, separateStorage: 'ios' as const, homeScreenApp: true };

describe('the first screen', () => {
    it('RED: an iPhone Home Screen app with no wallet opens "open your wallet" (it opened new-wallet setup)', () => {
        expect(firstRoute(base)).toBe('AddedAppWelcome');
    });
    it('a wallet already here always opens the lock screen', () => {
        expect(firstRoute({ ...base, onboardingComplete: true })).toBe('WalletLock');
        expect(firstRoute({ ...base, web: false, onboardingComplete: true })).toBe('WalletLock');
    });
    it('Safari itself, a non-Apple added app, and the phone apps keep the usual setup', () => {
        expect(firstRoute({ ...base, homeScreenApp: false })).toBe('Onboarding');
        expect(firstRoute({ ...base, separateStorage: null })).toBe('Onboarding');
        expect(firstRoute({ ...base, separateStorage: 'mac' })).toBe('AddedAppWelcome');
        expect(firstRoute({ ...base, web: false })).toBe('Onboarding');
    });
    it('the predicate itself', () => {
        expect(addedAppOpensWalletFirst('ios', true, false)).toBe(true);
        expect(addedAppOpensWalletFirst('mac', true, false)).toBe(true);
        expect(addedAppOpensWalletFirst('ios', true, true)).toBe(false);
        expect(addedAppOpensWalletFirst('ios', false, false)).toBe(false);
        expect(addedAppOpensWalletFirst(null, true, false)).toBe(false);
    });
});

describe('which added apps keep their own storage', () => {
    const IPHONE_HOME_SCREEN = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
    const MAC_SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15';
    const MAC_CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    const ANDROID_CHROME = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
    it('an iPhone Home Screen app (its user agent no longer names Safari) and a Safari Dock app do', () => {
        expect(separateStorageAddedApp({ userAgent: IPHONE_HOME_SCREEN, platform: 'iPhone', maxTouchPoints: 5 })).toBe('ios');
        expect(separateStorageAddedApp({ userAgent: MAC_SAFARI, platform: 'MacIntel', maxTouchPoints: 0 })).toBe('mac');
    });
    it('RED: an app installed from Chrome on a Mac or on Android shares its browser\'s storage', () => {
        expect(separateStorageAddedApp({ userAgent: MAC_CHROME, platform: 'MacIntel', maxTouchPoints: 0 })).toBeNull();
        expect(separateStorageAddedApp({ userAgent: ANDROID_CHROME, platform: 'Linux armv8l', maxTouchPoints: 5 })).toBeNull();
    });
});

describe('the navigator and the screen use it', () => {
    const navigator = readFileSync('src/navigation/AppNavigator.tsx', 'utf8');
    const screen = readFileSync('src/screens/Recovery/AddedAppWelcomeScreen.tsx', 'utf8');
    it('the initial route comes from firstRoute and the screen is registered on the web', () => {
        expect(navigator).toMatch(/initialRouteName=\{getInitialRoute\(\)\}/);
        expect(navigator).toMatch(/const getInitialRoute = \(\) => \{\s*const web = Platform\.OS === 'web';\s*return firstRoute\(/);
        expect(navigator).toMatch(/Platform\.OS === 'web' && <Stack\.Screen name="AddedAppWelcome" component=\{AddedAppWelcomeScreen\} \/>/);
    });
    it('leads with the passkey restore, through the same acknowledgements as every restore', () => {
        expect(screen).toMatch(/restoreEntry\('PasskeyRestore', legalAccepted\)/);
        expect(screen.indexOf("webApp.addedAppWelcome.passkey")).toBeLessThan(screen.indexOf("webApp.addedAppWelcome.newWallet"));
        expect(screen).toMatch(/navigation\.navigate\('Onboarding'\)/);
        // A Mac has a Dock, not a Home Screen.
        expect(screen).toMatch(/separateStorageAddedApp\(\) === 'mac' \? 'webApp\.addedAppWelcome\.macBody' : 'webApp\.addedAppWelcome\.body'/);
    });
});
