/**
 * Whether this browser holds a wallet it can open: always on the phone (the web build loads
 * browserHoldsWallet.web.ts).
 */
export type BrowserWalletPresence = 'present' | 'missing' | 'unreadable';

export function browserWalletPresence(): BrowserWalletPresence {
    return 'present';
}
