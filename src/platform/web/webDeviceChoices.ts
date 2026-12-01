/**
 * What the web app shows differently by device, as plain decisions the screens and tests share.
 *
 *   backupOrder        the back-up screen's order: on every Apple device (Mac, iPhone, iPad) the
 *                      passkey backup first and recommended (iCloud Keychain syncs the passkey to
 *                      the person's other Apple devices); elsewhere Google Drive first.
 *   homeScreenHintKey  the line asking Safari users on an iPhone or iPad to add Provian to the Home
 *                      Screen: none outside iOS Safari or inside the Home Screen app; before a
 *                      wallet exists in this tab, "add it first"; once one exists, "add it, then
 *                      restore once from your backup" (the Home Screen app's storage is its own).
 *   restoreQrLast      "I already have a Provian wallet": in a phone or tablet browser the QR code
 *                      goes below the other options (a phone cannot scan its own screen); on a
 *                      computer it stays first.
 */

export type BackupMethod = 'passkey' | 'drive' | 'phrase';

export function backupOrder(passkeyOk: boolean, apple: boolean): BackupMethod[] {
    if (!passkeyOk) return ['drive', 'phrase'];
    return apple ? ['passkey', 'drive', 'phrase'] : ['drive', 'passkey', 'phrase'];
}

export type HomeScreenHintKey = 'webApp.homeScreen.beforeWallet' | 'webApp.homeScreen.withWallet';

export function homeScreenHintKey(iosSafari: boolean, homeScreenApp: boolean, walletHere: boolean): HomeScreenHintKey | null {
    if (!iosSafari || homeScreenApp) return null;
    return walletHere ? 'webApp.homeScreen.withWallet' : 'webApp.homeScreen.beforeWallet';
}

export function restoreQrLast(web: boolean, handheld: boolean): boolean {
    return web && handheld;
}
