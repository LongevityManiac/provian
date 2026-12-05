/**
 * The web app's desktop layout: what a wide browser window gets instead of the phone layout
 * stretched across it.
 *
 * - From DESKTOP_MIN_WIDTH up, the app sits beside a left sidebar (DesktopShell) instead of the
 *   floating phone tab bar, and every screen renders in one centered column no wider than
 *   APP_COLUMN_MAX_WIDTH: the phone screens were laid out for a column, and a column reads well
 *   on a desktop too.
 * - Before the wallet opens (sign-up, restore, unlock) there is no sidebar; those screens sit in a
 *   centered panel (PANEL_MAX_WIDTH).
 * - A screen that sizes itself from the width reads `useContentWidth()`, the column's width, not
 *   the window's.
 *
 * Phones, tablets in portrait and narrow windows keep the phone layout unchanged.
 */
import React from 'react';
import { Platform, useWindowDimensions } from 'react-native';

export const DESKTOP_MIN_WIDTH = 960;
export const SIDEBAR_WIDTH = 248;
export const APP_COLUMN_MAX_WIDTH = 880;
export const PANEL_MAX_WIDTH = 720;

/** True for the web app in a window at least DESKTOP_MIN_WIDTH wide. */
export function isDesktopLayout(os: string, windowWidth: number): boolean {
    return os === 'web' && windowWidth >= DESKTOP_MIN_WIDTH;
}

export function useIsDesktop(): boolean {
    const { width } = useWindowDimensions();
    return isDesktopLayout(Platform.OS, width);
}

/** Screens where the wallet is not open yet, or is locked: no sidebar there. */
const NO_SIDEBAR_ROUTES = new Set(['WalletLock', 'Lockdown', 'Onboarding']);

/** Whether the sidebar shows over this root route: only inside an open, set-up wallet. */
export function sidebarShownFor(rootRoute: string | null | undefined, onboardingComplete: boolean): boolean {
    if (!onboardingComplete || !rootRoute) return false;
    return !NO_SIDEBAR_ROUTES.has(rootRoute);
}

export type DesktopTab = 'WalletTab' | 'AgentsTab' | 'ChatTab' | 'CommonsTab' | 'PromisesTab';
export interface ShellRoute { root: string | null; tab: DesktopTab | null }
export type RouteStateLike = { index?: number; routes: { name: string; state?: RouteStateLike }[] } | undefined;

/** The root route and, inside MainTabs, the tab showing (the first tab until a tab is chosen). */
export function shellRouteOf(state: RouteStateLike): ShellRoute {
    if (!state || state.routes.length === 0) return { root: null, tab: null };
    const route = state.routes[state.index ?? state.routes.length - 1];
    if (route.name !== 'MainTabs') return { root: route.name, tab: null };
    const tabs = route.state;
    const tab = tabs && tabs.routes.length > 0 ? tabs.routes[tabs.index ?? 0].name : 'WalletTab';
    return { root: 'MainTabs', tab: tab as DesktopTab };
}

/** The width of the column screens render in (the window's width outside the desktop layout). */
export const ContentWidthContext = React.createContext<number | null>(null);

export function useContentWidth(): number {
    const { width } = useWindowDimensions();
    const column = React.useContext(ContentWidthContext);
    return column !== null && column > 0 ? Math.min(column, width) : width;
}

/** The counts on the Home and Commons destinations, shared by the tab bar and the sidebar. */
export interface NavBadges { home: number; commons: number }
let badges: NavBadges = { home: 0, commons: 0 };
const badgeListeners = new Set<() => void>();

export function publishNavBadges(next: NavBadges): void {
    if (next.home === badges.home && next.commons === badges.commons) return;
    badges = next;
    for (const listener of [...badgeListeners]) listener();
}

export function useNavBadges(): NavBadges {
    return React.useSyncExternalStore(
        (listener) => { badgeListeners.add(listener); return () => { badgeListeners.delete(listener); }; },
        () => badges,
        () => badges,
    );
}
