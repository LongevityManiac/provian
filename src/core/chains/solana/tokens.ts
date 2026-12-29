/**
 * Solana tokens the wallet shows once held, beyond SOL and USDC.
 * Decimals and programs were read from the mainnet mint accounts.
 */
import type { Asset } from '../../../store/walletStore';
import { getActiveSolanaCluster } from './config';

export const SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const SPL_TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

export interface SolanaListedToken {
    symbol: string;
    name: string;
    mint: string;
    decimals: number;
    tokenProgram: typeof SPL_TOKEN_PROGRAM_ID | typeof SPL_TOKEN_2022_PROGRAM_ID;
    isStablecoin?: boolean;
}

const MAINNET_TOKENS: readonly SolanaListedToken[] = [
    { symbol: 'BONK', name: 'Bonk', mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', decimals: 5, tokenProgram: SPL_TOKEN_PROGRAM_ID },
    { symbol: 'JUP', name: 'Jupiter', mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', decimals: 6, tokenProgram: SPL_TOKEN_PROGRAM_ID },
    { symbol: 'WIF', name: 'dogwifhat', mint: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm', decimals: 6, tokenProgram: SPL_TOKEN_PROGRAM_ID },
    { symbol: 'PYUSD', name: 'PayPal USD', mint: '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo', decimals: 6, tokenProgram: SPL_TOKEN_2022_PROGRAM_ID, isStablecoin: true },
];

/** The listed tokens for the active cluster (none on devnet: these mints are mainnet-only). */
export function getListedSolanaTokens(): readonly SolanaListedToken[] {
    return getActiveSolanaCluster().isTestnet ? [] : MAINNET_TOKENS;
}

/** A listed token as a wallet Asset (balance in display units). */
export function listedTokenAsset(token: SolanaListedToken, balance = '0', price = 0): Asset {
    return {
        symbol: token.symbol,
        name: token.name,
        balance,
        price,
        chain: 'Solana',
        tokenAddress: token.mint,
        decimals: token.decimals,
        ...(token.isStablecoin ? { isStablecoin: true } : {}),
    };
}
