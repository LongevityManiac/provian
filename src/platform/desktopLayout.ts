/**
 * The web app's desktop layout: what a wide browser window gets instead of the phone layout
 * stretched across it.
 *
 * - From DESKTOP_MIN_WIDTH up, the app sits beside a left sidebar (DesktopShell) instead of the
 *   floating phone tab bar, and every screen renders in one centered column no wider than
 *   APP_COLUMN_MAX_WIDTH: the phone screens were laid out for a column, and a column reads well
 *   on a desktop too.
 * - Before the wallet opens (sign-up, restore, unlock) and on a required step (Terms review, the
 *   required backup) there is no sidebar; those screens sit in a centered panel (PANEL_MAX_WIDTH).
 * - Crossing DESKTOP_MIN_WIDTH never remounts the app: the frame keeps the same tree at every
 *   width and only shows or hides the sidebar, so the screen and anything typed into it stay.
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

/**
 * Screens that must be finished before the app opens, or that open a wallet rather than use one:
 * no sidebar over them, so its Home and other destinations can never skip past them. (Terms
 * re-acceptance and the required backup also appear with `review` / `requiredBeforeApp`; restore and
 * unlock screens never belong to an open wallet.)
 */
const REQUIRED_OR_PRE_APP_ROUTES = new Set([
    'WalletLock', 'Lockdown', 'Onboarding', 'Consent',
    'RecoveryStart', 'CloudRecovery', 'ImportRecoveryPhrase', 'PasskeyRestore', 'HandoffScan',
]);
/** Screens that are an ordinary page from Settings but a required step when opened with `requiredBeforeApp`. */
const REQUIRED_WHEN_FLAGGED = new Set(['CloudBackupConfirm', 'PhraseBackup']);

export interface SidebarWalletState { onboardingComplete: boolean; isAuthenticated: boolean }

/**
 * Whether the sidebar shows: only inside an open wallet. That means the wallet is set up and
 * unlocked, the app itself (MainTabs) is the bottom of the stack (a required backup, a Terms
 * review and the lock screen each replace the whole stack), and the screen showing is not a
 * required step, an unlock or a restore. Anything else, including a route not yet known, shows no
 * sidebar (unknown = no way around a required screen).
 */
export function sidebarShownFor(route: ShellRoute, wallet: SidebarWalletState): boolean {
    if (!wallet.onboardingComplete || !wallet.isAuthenticated) return false;
    if (!route.root || route.base !== 'MainTabs') return false;
    if (route.required) return false;
    return !REQUIRED_OR_PRE_APP_ROUTES.has(route.root);
}

export type DesktopTab = 'WalletTab' | 'AgentsTab' | 'ChatTab' | 'CommonsTab' | 'PromisesTab';
export interface ShellRoute {
    /** The root stack route showing now. */
    root: string | null;
    /** The tab showing when the root route is MainTabs. */
    tab: DesktopTab | null;
    /** The bottom of the root stack (MainTabs inside an open wallet). */
    base: string | null;
    /** The route showing is a required step (`review` Terms, a `requiredBeforeApp` backup). */
    required: boolean;
}
type RouteLike = { name: string; params?: object; state?: RouteStateLike };
export type RouteStateLike = { index?: number; routes: RouteLike[] } | undefined;

export const NO_SHELL_ROUTE: ShellRoute = { root: null, tab: null, base: null, required: false };

function requiredStep(route: RouteLike): boolean {
    // Consent is only ever a step before the app (sign-up, restore, or a Terms review after unlock).
    if (route.name === 'Consent') return true;
    const params = (route.params ?? {}) as { requiredBeforeApp?: unknown };
    return REQUIRED_WHEN_FLAGGED.has(route.name) && params.requiredBeforeApp === true;
}

/** The root route, the stack's bottom and, inside MainTabs, the tab showing (the first tab until a tab is chosen). */
export function shellRouteOf(state: RouteStateLike): ShellRoute {
    if (!state || state.routes.length === 0) return NO_SHELL_ROUTE;
    const route = state.routes[state.index ?? state.routes.length - 1];
    const base = state.routes[0].name;
    const required = state.routes.some(requiredStep);
    if (route.name !== 'MainTabs') return { root: route.name, tab: null, base, required };
    const tabs = route.state;
    const tab = tabs && tabs.routes.length > 0 ? tabs.routes[tabs.index ?? 0].name : 'WalletTab';
    return { root: 'MainTabs', tab: tab as DesktopTab, base, required };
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
