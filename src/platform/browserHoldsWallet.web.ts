/**
 * Whether this browser holds a wallet it can open. A web wallet's seed is sealed under the passkey
 * + PIN vault, and the vault is made before any seed is written, so a browser with no vault has
 * nothing it can open. The app's own saved state can still say a wallet is here: an app.provian.ai
 * tab left open saves that state again after the browser's site data is cleared.
 *
 * `unreadable` is a vault record this app cannot read (damaged, or from a version it does not
 * know). It is reported separately: it is not an absent wallet, and nothing is cleared because of it.
 */
import { vaultPresence } from './web/webVault';

export type BrowserWalletPresence = 'present' | 'missing' | 'unreadable';

export function browserWalletPresence(): BrowserWalletPresence {
    return vaultPresence();
}
