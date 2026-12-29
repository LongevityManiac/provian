import type { Asset } from '../../../store/walletStore';
import { getListedSolanaTokens, listedTokenAsset, type SolanaListedToken } from './tokens';

/**
 * The destinations the swap screen offers: every held asset, plus each listed Solana token the
 * wallet does not hold yet (at a zero balance) — a swap can open the account for it.
 */
export function swapDestinationAssets(held: readonly Asset[], listed: readonly SolanaListedToken[] = getListedSolanaTokens()): Asset[] {
    const have = new Set(held.filter((a) => a.chain === 'Solana' && a.tokenAddress).map((a) => a.tokenAddress));
    return [...held, ...listed.filter((t) => !have.has(t.mint)).map((t) => listedTokenAsset(t))];
}
