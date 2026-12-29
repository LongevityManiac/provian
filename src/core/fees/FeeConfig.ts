/**
 * Fee Configuration — the app-side record of Provian's swap fee.
 *
 * Every swap through Provian charges 0.25% (25 bps), human and agent, on every
 * route: same-chain EVM (0x), same-chain Solana (Jupiter), and cross-chain
 * (LI.FI). The fee is set and verified ON THE RELAY
 * (provian-backend/src/core/swap/swap-fees.ts); the app never builds a fee
 * itself and only displays the fee the relay-verified quote carries. Sends and
 * receives carry no Provian fee — only network gas.
 *
 * The recipients below mirror the relay's pinned values for reference; the
 * relay is the enforcement point.
 */

/** Provian's swap fee in basis points (0.25%). */
export const PROVIAN_SWAP_FEE_BPS = 25;

/** The same rate as a fraction. */
export const PROVIAN_SWAP_FEE_PERCENT = PROVIAN_SWAP_FEE_BPS / 10_000;

export { PROVIAN_EVM_TREASURY } from './evmTreasury';

/** Provian treasury (Solana): the Solana address of the same account as the EVM treasury. */
export const PROVIAN_SOLANA_TREASURY = '5PHJDHYveHA1LhqiWpCDRVEgSezDgPBMyL1rwAoMBTco';

/** The Solana treasury's USDC token account — the Jupiter fee account. */
export const PROVIAN_SOLANA_USDC_FEE_ACCOUNT = 'E8WkRWFrrpJH2nvVDB3jTnLrRJQqpCT8qftV4vU7QQkB';
