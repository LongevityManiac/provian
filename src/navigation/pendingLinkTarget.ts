/**
 * pendingLinkTarget — a screen a link asked for before the app could show it: there was no wallet
 * yet, or the unlock led to a required restore, backup or terms review first.
 *
 * Setting up or restoring a wallet ends by putting the app's tabs in place of the setup screens. A
 * screen opened before that is thrown away with them, so the link waits until the tabs are there. On
 * a locked wallet it goes to the lock at once, which holds it until the unlock. Kept in memory only:
 * a link that was never opened can be tapped again.
 */
import { openBehindLock, type LockAwareNavigation } from './openBehindLock';
import { consumeProtectedNav, type ProtectedNavTarget } from './pendingProtectedNav';

/** A restore can sit on top of the tabs. Nothing opens over it. */
const RESTORE = ['RecoveryStart', 'CloudRecovery', 'ImportRecoveryPhrase', 'PasskeyRestore', 'HandoffScan'];

let pending: ProtectedNavTarget | null = null;

/** Keep the screen for later. Last write wins. */
export function holdLinkTarget(target: ProtectedNavTarget): void {
    pending = target;
}

/** Take what the lock held, for when the wallet was opened some other way than by its unlock. */
export function holdProtectedNav(): void {
    const target = consumeProtectedNav();
    if (target !== null) pending = target;
}

/** Open the kept screen if the app can show it now. Opens it at most once. */
export function replayLinkTarget(
    navigation: LockAwareNavigation,
    wallet: { readonly onboardingComplete: boolean; readonly isAuthenticated: boolean },
    routes: readonly { readonly name: string }[],
): void {
    if (pending === null || !wallet.onboardingComplete) return;
    if (wallet.isAuthenticated && (!routes.some((r) => r.name === 'MainTabs') || routes.some((r) => RESTORE.includes(r.name)))) return;
    const target = pending;
    pending = null;
    openBehindLock(navigation, wallet.isAuthenticated, target);
}
