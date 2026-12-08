/**
 * What the web app shows differently by device, as plain decisions the screens and tests share.
 *
 *   backupOrder        the back-up screen's order: on every Apple device (Mac, iPhone, iPad) the
 *                      passkey backup first and recommended (iCloud Keychain syncs the passkey to
 *                      the person's other Apple devices); elsewhere Google Drive first.
 *   homeScreenHintKey  the line asking Safari users to add Provian to the Home Screen (iPhone, iPad)
 *                      or the Dock (Mac): none outside Safari or inside the added app; before a
 *                      wallet exists in this tab, "add it first"; once one exists, "add it, then
 *                      restore once from your backup" (the added app's storage is its own).
 *   splitAtShareIcon   the Home Screen line cut where Safari's Share icon is drawn as a picture.
 *   addedAppOpensWalletFirst  an app added to the Home Screen or Dock with no wallet in it opens on
 *                      "open your wallet with your passkey": the wallet the person made in Safari
 *                      is in Safari's storage, never the added app's, and following the line
 *                      above used to land them in new-wallet setup.
 *   restoreQrLast      "I already have a Provian wallet": in a phone or tablet browser the QR code
 *                      goes below the other options (a phone cannot scan its own screen); on a
 *                      computer it stays first.
 */

export type BackupMethod = 'passkey' | 'drive' | 'phrase';

export function backupOrder(passkeyOk: boolean, apple: boolean): BackupMethod[] {
    if (!passkeyOk) return ['drive', 'phrase'];
    return apple ? ['passkey', 'drive', 'phrase'] : ['drive', 'passkey', 'phrase'];
}

export type HomeScreenHintKey =
    | 'webApp.homeScreen.beforeWallet'
    | 'webApp.homeScreen.withWallet'
    | 'webApp.homeScreen.macBeforeWallet'
    | 'webApp.homeScreen.macWithWallet';

export function homeScreenHintKey(safari: 'ios' | 'mac' | null, homeScreenApp: boolean, walletHere: boolean): HomeScreenHintKey | null {
    if (!safari || homeScreenApp) return null;
    if (safari === 'mac') return walletHere ? 'webApp.homeScreen.macWithWallet' : 'webApp.homeScreen.macBeforeWallet';
    return walletHere ? 'webApp.homeScreen.withWallet' : 'webApp.homeScreen.beforeWallet';
}

/**
 * An app added to the Home Screen (iPhone, iPad) or to the Dock from Safari (Mac) keeps its own
 * storage, apart from the browser's (`separateStorageAddedApp`). Opened with no wallet in it, it
 * leads with opening the person's existing wallet once, with the passkey they saved it with;
 * making a new wallet stays one tap away. An app that shares its browser's storage (Chrome or Edge
 * on a Mac, Android) holding no wallet means no wallet was made there: the usual setup.
 */
export function addedAppOpensWalletFirst(separateStorage: 'ios' | 'mac' | null, homeScreenApp: boolean, onboardingComplete: boolean): boolean {
    return separateStorage !== null && homeScreenApp && !onboardingComplete;
}

/** The app's first screen: the lock screen once a wallet is set up here, else the two above. */
export function firstRoute(input: {
    readonly onboardingComplete: boolean;
    readonly web: boolean;
    readonly separateStorage: 'ios' | 'mac' | null;
    readonly homeScreenApp: boolean;
}): 'WalletLock' | 'AddedAppWelcome' | 'Onboarding' {
    if (input.onboardingComplete) return 'WalletLock';
    return input.web && addedAppOpensWalletFirst(input.separateStorage, input.homeScreenApp, false) ? 'AddedAppWelcome' : 'Onboarding';
}

/**
 * Closing the Home Screen line hides it for good in this browser. Safari cannot tell that the
 * person already added Provian to the Home Screen, so a line that came back on every page load
 * asked them again each visit. Storage that cannot be read or written just shows the line.
 */
export const HOME_SCREEN_HINT_HIDDEN_KEY = 'provian_home_screen_hint_hidden_v1';

export function homeScreenHintHidden(storage: Pick<Storage, 'getItem'> | null): boolean {
    try {
        return storage?.getItem(HOME_SCREEN_HINT_HIDDEN_KEY) === '1';
    } catch {
        return false;
    }
}

export function rememberHomeScreenHintHidden(storage: Pick<Storage, 'setItem'> | null): void {
    try {
        storage?.setItem(HOME_SCREEN_HINT_HIDDEN_KEY, '1');
    } catch {
        // The line is hidden for this page either way.
    }
}

/**
 * Where Safari's Share icon is drawn inside the Home Screen line: the iPhone copy carries a
 * `{{shareIcon}}` slot right after the word for Share, filled with this marker and split on it, so the
 * icon sits in the sentence as a picture of what to tap. A translation without the slot shows no icon.
 */
export const SHARE_ICON_SLOT = '\u2063shareIcon\u2063';

export function splitAtShareIcon(text: string): string[] {
    return text.split(SHARE_ICON_SLOT);
}

export function restoreQrLast(web: boolean, handheld: boolean): boolean {
    return web && handheld;
}
