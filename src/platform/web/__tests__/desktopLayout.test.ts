/**
 * The web app in a wide window: a sidebar and one centered column instead of the phone layout
 * stretched across the screen. Phones and narrow windows keep the phone layout. Mounting the frame
 * across the width (no remount), and the badge store, run in desktopShellWidth.test.ts.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({ Platform: { OS: 'web' }, useWindowDimensions: () => ({ width: 1440, height: 900 }) }));

import { DESKTOP_MIN_WIDTH, isDesktopLayout, shellRouteOf, sidebarShownFor } from '../../desktopLayout';

const SRC = resolve(__dirname, '../../..');
const read = (p: string) => readFileSync(resolve(SRC, p), 'utf8');

describe('when the desktop layout applies', () => {
    it('RED: only the web app, and only from the desktop width up', () => {
        expect(isDesktopLayout('web', DESKTOP_MIN_WIDTH)).toBe(true);
        expect(isDesktopLayout('web', 1440)).toBe(true);
        expect(isDesktopLayout('web', DESKTOP_MIN_WIDTH - 1)).toBe(false);
        expect(isDesktopLayout('web', 390)).toBe(false);
        expect(isDesktopLayout('ios', 1366)).toBe(false);
        expect(isDesktopLayout('android', 1280)).toBe(false);
    });

    const open = { onboardingComplete: true, isAuthenticated: true };
    const shown = (state: Parameters<typeof shellRouteOf>[0], wallet = open) => sidebarShownFor(shellRouteOf(state), wallet);
    const stack = (...names: (string | { name: string; params?: object })[]) => ({
        index: names.length - 1,
        routes: names.map((n) => (typeof n === 'string' ? { name: n } : n)),
    });

    it('the sidebar shows inside an open, unlocked wallet', () => {
        expect(shown(stack('MainTabs'))).toBe(true);
        expect(shown(stack('MainTabs', 'Send'))).toBe(true);
        expect(shown(stack('MainTabs', 'Settings'))).toBe(true);
        // The backup page from Settings is an ordinary page.
        expect(shown(stack('MainTabs', 'Settings', { name: 'CloudBackupConfirm', params: { fromSettings: true } }))).toBe(true);
    });

    it('RED: never over a required step, an unlock, a restore, or before the unlock', () => {
        // Terms changed since this install accepted them (afterUnlock resets to this).
        expect(shown(stack({ name: 'Consent', params: { review: true } }))).toBe(false);
        // The required backup after a restore or unlock, and the phrase option inside it.
        expect(shown(stack({ name: 'CloudBackupConfirm', params: { requiredBeforeApp: true } }))).toBe(false);
        expect(shown(stack({ name: 'CloudBackupConfirm', params: { requiredBeforeApp: true } }, { name: 'PhraseBackup', params: { requiredBeforeApp: true } }))).toBe(false);
        // A required step anywhere under the screen showing still holds the sidebar back.
        expect(shown(stack({ name: 'CloudBackupConfirm', params: { requiredBeforeApp: true } }, 'Settings'))).toBe(false);
        // The lock screen, and the restore it offers when the passkey or Face ID is unavailable.
        expect(shown(stack('WalletLock'))).toBe(false);
        expect(shown(stack('WalletLock', 'RecoveryStart'))).toBe(false);
        // An unreadable seed opens the restore over the app: no way around it either.
        expect(shown(stack('MainTabs', 'RecoveryStart'))).toBe(false);
        for (const screen of ['ImportRecoveryPhrase', 'PasskeyRestore', 'HandoffScan', 'CloudRecovery', 'Lockdown']) {
            expect(shown(stack('MainTabs', screen)), screen).toBe(false);
        }
        expect(shown(stack('Onboarding'))).toBe(false);
        expect(shown(stack('Onboarding', 'ImportRecoveryPhrase'))).toBe(false);
        // The app's own screens, but locked or not yet set up.
        expect(shown(stack('MainTabs'), { onboardingComplete: true, isAuthenticated: false })).toBe(false);
        expect(shown(stack('MainTabs'), { onboardingComplete: false, isAuthenticated: true })).toBe(false);
        // No route known yet.
        expect(shown(undefined)).toBe(false);
    });

    it('the sidebar knows the screen, the tab showing and the bottom of the stack', () => {
        expect(shellRouteOf(undefined)).toEqual({ root: null, tab: null, base: null, required: false });
        expect(shellRouteOf({ index: 0, routes: [{ name: 'WalletLock' }] })).toEqual({ root: 'WalletLock', tab: null, base: 'WalletLock', required: false });
        expect(shellRouteOf({ index: 0, routes: [{ name: 'MainTabs' }] })).toEqual({ root: 'MainTabs', tab: 'WalletTab', base: 'MainTabs', required: false });
        expect(shellRouteOf({ index: 0, routes: [{ name: 'MainTabs', state: { index: 3, routes: [{ name: 'WalletTab' }, { name: 'AgentsTab' }, { name: 'ChatTab' }, { name: 'CommonsTab' }] } }] }))
            .toEqual({ root: 'MainTabs', tab: 'CommonsTab', base: 'MainTabs', required: false });
        expect(shellRouteOf({ index: 1, routes: [{ name: 'MainTabs' }, { name: 'Send' }] })).toEqual({ root: 'Send', tab: null, base: 'MainTabs', required: false });
    });
});

describe('what the desktop layout replaces', () => {
    it('RED: the floating phone tab bar and the menu button give way to the sidebar', () => {
        expect(read('navigation/TabNavigator.tsx')).toContain('tabBar={(props) => (desktop ? null : <FloatingTabBar {...props} />)}');
        expect(read('components/AppMenu.tsx')).toMatch(/const desktop = useIsDesktop\(\);[\s\S]*if \(desktop\) return null;/);
        const shell = read('platform/DesktopShell.tsx');
        // The sidebar carries every tab and every menu destination.
        for (const name of ['WalletTab', 'AgentsTab', 'ChatTab', 'CommonsTab', 'PromisesTab', "'Vision'", "'BuildWithProvian'", "'Settings'"]) {
            expect(shell).toContain(name);
        }
        expect(read('navigation/AppNavigator.tsx')).toMatch(/<DesktopShell[\s\S]*<NavigationContainer[\s\S]*<\/NavigationContainer>\s*<\/DesktopShell>/);
    });

    it('screens that size from the width read the column, not the window', () => {
        for (const file of ['screens/Recovery/ImportRecoveryPhraseScreen.tsx', 'screens/Onboarding/UnifiedOnboardingScreen.tsx']) {
            const text = read(file);
            expect(text, file).not.toContain('useWindowDimensions');
            expect(text, file).toContain('useContentWidth()');
        }
    });
});
