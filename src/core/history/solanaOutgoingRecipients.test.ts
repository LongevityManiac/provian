import { describe, expect, it } from 'vitest';
import type { SolanaParsedTx } from '../chains/solana/SolanaRpc';
import { solanaOutgoingRecipients } from './solanaOutgoingRecipients';

const wallet = `3KBx2A${'Q'.repeat(34)}d8Lp`;
const intended = `3KBx2A${'R'.repeat(34)}d8Lp`;
const unrelated = `3KBx2A${'Y'.repeat(34)}d8Lp`;

function input(signer: boolean): SolanaParsedTx {
    return {
        slot: 1, blockTime: 1,
        transaction: {
            signatures: ['signature'],
            message: {
                accountKeys: [{ pubkey: wallet, signer }, 'walletToken', 'anotherToken', 'creditedToken', 'intendedToken'],
                instructions: [
                    { program: 'spl-token', parsed: { type: 'transfer', info: { source: 'anotherToken', destination: 'creditedToken', authority: 'another' } } },
                    { program: 'spl-token', parsed: { type: 'transferChecked', info: { source: 'walletToken', destination: 'intendedToken', authority: wallet, tokenAmount: { amount: '10' } } } },
                    { program: 'system', parsed: { type: 'transfer', info: { source: unrelated, destination: wallet, lamports: 5 } } },
                    { program: 'system', parsed: { type: 'transfer', info: { source: wallet, destination: unrelated, lamports: 0 } } },
                ],
            },
        },
        meta: {
            err: null, fee: 5000, preBalances: [], postBalances: [],
            postTokenBalances: [
                { accountIndex: 1, mint: 'mint', owner: wallet, uiTokenAmount: { amount: '1', decimals: 6, uiAmountString: '0.000001' } },
                { accountIndex: 3, mint: 'mint', owner: unrelated, uiTokenAmount: { amount: '1', decimals: 6, uiAmountString: '0.000001' } },
                { accountIndex: 4, mint: 'mint', owner: intended, uiTokenAmount: { amount: '1', decimals: 6, uiAmountString: '0.000001' } },
            ],
        },
    };
}

describe('Solana history recipient evidence', () => {
    it('attributes only the destination of the wallet’s own signed transfer', () => {
        expect(solanaOutgoingRecipients(input(true), wallet)).toEqual([intended]);
    });

    it('rejects an incoming or unsigned history row as evidence of an outgoing recipient', () => {
        expect(solanaOutgoingRecipients(input(false), wallet)).toEqual([]);
    });
});
