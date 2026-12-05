/**
 * The web app in a wide window: a sidebar and one centered column instead of the phone layout
 * stretched across the screen. Phones and narrow windows keep the phone layout.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({ Platform: { OS: 'web' }, useWindowDimensions: () => ({ width: 1440, height: 900 }) }));

import { DESKTOP_MIN_WIDTH, isDesktopLayout, publishNavBadges, shellRouteOf, sidebarShownFor } from '../../desktopLayout';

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

    it('the sidebar shows only inside an open, set-up wallet', () => {
        expect(sidebarShownFor('MainTabs', true)).toBe(true);
        expect(sidebarShownFor('Send', true)).toBe(true);
        expect(sidebarShownFor('Settings', true)).toBe(true);
        expect(sidebarShownFor('WalletLock', true)).toBe(false);
        expect(sidebarShownFor('Lockdown', true)).toBe(false);
        expect(sidebarShownFor('Onboarding', true)).toBe(false);
        expect(sidebarShownFor('ImportRecoveryPhrase', false)).toBe(false);
        expect(sidebarShownFor('MainTabs', false)).toBe(false);
        expect(sidebarShownFor(null, true)).toBe(false);
    });

    it('the sidebar knows the screen and the tab showing', () => {
        expect(shellRouteOf(undefined)).toEqual({ root: null, tab: null });
        expect(shellRouteOf({ index: 0, routes: [{ name: 'WalletLock' }] })).toEqual({ root: 'WalletLock', tab: null });
        expect(shellRouteOf({ index: 0, routes: [{ name: 'MainTabs' }] })).toEqual({ root: 'MainTabs', tab: 'WalletTab' });
        expect(shellRouteOf({ index: 0, routes: [{ name: 'MainTabs', state: { index: 3, routes: [{ name: 'WalletTab' }, { name: 'AgentsTab' }, { name: 'ChatTab' }, { name: 'CommonsTab' }] } }] }))
            .toEqual({ root: 'MainTabs', tab: 'CommonsTab' });
        expect(shellRouteOf({ index: 1, routes: [{ name: 'MainTabs' }, { name: 'Send' }] })).toEqual({ root: 'Send', tab: null });
    });

    it('publishing the same counts twice is quiet', () => {
        publishNavBadges({ home: 2, commons: 1 });
        publishNavBadges({ home: 2, commons: 1 });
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
