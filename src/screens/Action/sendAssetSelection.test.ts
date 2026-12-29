import { describe, expect, it } from 'vitest';
import type { Asset } from '../../store/walletStore';
import {
    balanceRowForSend,
    formatSolAtLeast,
    formatSolHeld,
    getSendableAssets,
    isSolanaTokenSend,
    offersEvmNetworkPicker,
    resolveScannedQrAction,
    resolveInitialSendAsset, defaultSendChainId, initialSendAsset } from './sendAssetSelection';
import { initialSwapPair } from './initialSwapPair';

const asset = (overrides: Partial<Asset> & Pick<Asset, 'symbol' | 'chain'>): Asset => ({
    name: overrides.symbol,
    balance: '1',
    price: 0,
    ...overrides,
});

const eth = asset({ symbol: 'ETH', chain: 'Base' });
const usdc = asset({ symbol: 'USDC', chain: 'Base', tokenAddress: '0xusdc' });
const sol = asset({ symbol: 'SOL', chain: 'Solana' });
const pvt = asset({
    symbol: 'PVT',
    chain: 'Base',
    tokenAddress: '0xpvt',
    isPVT: true,
});

describe('Send asset selection', () => {
    it('places live PVT first while preserving every other asset order', () => {
        expect(getSendableAssets([eth, usdc, pvt, sol])).toEqual([pvt, eth, usdc, sol]);
    });

    it('defaults a non-prefilled Send flow to PVT', () => {
        expect(resolveInitialSendAsset([eth, usdc, pvt, sol])).toBe(pvt);
    });

    it('still honors an explicitly requested send asset', () => {
        expect(resolveInitialSendAsset([eth, usdc, pvt, sol], 'USDC')).toBe(usdc);
    });

    it('filters a stale PVT-symbol row with no live token backing', () => {
        const stalePvt = asset({ symbol: 'PVT', chain: 'Base' });
        expect(getSendableAssets([eth, stalePvt, pvt])).toEqual([pvt, eth]);
    });
});

// wallet: USDC 0.94 on Base, 1.63 on Solana, 0 SOL. Choosing "USDC (Solana)"
// showed the Base/Arbitrum/Optimism picker, auto-selected Base, and refused 1.00 as
// "You only have 0.94 USDC".
describe('USDC (Solana) is its own asset, not an EVM network option', () => {
    const baseUsdc = asset({ symbol: 'USDC', chain: 'Base', chainId: 8453, tokenAddress: '0xusdc', balance: '0.94' });
    const arbUsdc = asset({ symbol: 'USDC', chain: 'Arbitrum', chainId: 42161, tokenAddress: '0xusdca', balance: '0' });
    const solUsdc = asset({
        symbol: 'USDC',
        chain: 'Solana',
        tokenAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
        balance: '1.63',
    });
    const solNative = asset({ symbol: 'SOL', chain: 'Solana', balance: '0' });
    const wallet = [baseUsdc, arbUsdc, solUsdc, solNative];

    it('RED case: a Solana asset never gets the EVM network picker, whatever the symbol spans', () => {
        expect(offersEvmNetworkPicker(solUsdc, 3)).toBe(false);
        expect(offersEvmNetworkPicker(baseUsdc, 3)).toBe(true);
        expect(offersEvmNetworkPicker(baseUsdc, 1)).toBe(false);
        expect(offersEvmNetworkPicker(null, 3)).toBe(false);
    });

    it('RED case: the balance checked for a Solana USDC send is the Solana row, even with Base selected', () => {
        expect(balanceRowForSend(solUsdc, wallet, 8453)).toBe(solUsdc);
        expect(balanceRowForSend(solUsdc, wallet, 8453).balance).toBe('1.63');
    });

    it('an EVM send still checks the row on the chosen chain', () => {
        expect(balanceRowForSend(baseUsdc, wallet, 42161)).toBe(arbUsdc);
        expect(balanceRowForSend(baseUsdc, wallet, 8453)).toBe(baseUsdc);
        expect(balanceRowForSend(baseUsdc, wallet, 10)).toBe(baseUsdc); // no Optimism row: the asset itself
    });

    it('only a Solana TOKEN send needs the SOL-fee preflight (native SOL and EVM do not)', () => {
        expect(isSolanaTokenSend(solUsdc)).toBe(true);
        expect(isSolanaTokenSend(solNative)).toBe(false);
        expect(isSolanaTokenSend(baseUsdc)).toBe(false);
    });
});

describe('SOL figures in the fee alert', () => {
    const toLamports = (sol: string) => Math.round(parseFloat(sol) * 1e9);

    it("RED case: the \"needs at least\" figure rounds UP, so holding it is enough ", () => {
        expect(formatSolAtLeast(2_935_160)).toBe('0.002936');
        expect(toLamports(formatSolAtLeast(2_935_160))).toBeGreaterThanOrEqual(2_935_160);
    });

    it('never shows less than is needed, nor more than is held, across the range', () => {
        let checked = 0;
        for (let l = 0; l < 5_000_000; l += 997) {
            expect(toLamports(formatSolAtLeast(l))).toBeGreaterThanOrEqual(l);
            expect(toLamports(formatSolAtLeast(l)) - l).toBeLessThan(1000);
            expect(toLamports(formatSolHeld(l))).toBeLessThanOrEqual(l);
            checked++;
        }
        expect(checked).toBeGreaterThan(5000);
        expect(formatSolAtLeast(895_880)).toBe('0.000896');
        expect(formatSolHeld(0)).toBe('0');
    });
});

describe('defaultSendChainId — the tapped row decides the starting network', () => {
    const cheapestFirst = [{ chainId: 8453 }, { chainId: 10 }, { chainId: 42161 }];
    it('RED: the Arbitrum USDC row starts on Arbitrum, not the cheapest network', () => {
        expect(defaultSendChainId('Arbitrum', cheapestFirst)).toBe(42161);
        expect(defaultSendChainId('Optimism', cheapestFirst)).toBe(10);
    });
    it('falls back to the cheapest network when the row\'s chain is not offered, and to null with no picker', () => {
        expect(defaultSendChainId('Base', cheapestFirst)).toBe(8453);
        expect(defaultSendChainId('Solana', cheapestFirst)).toBe(8453);
        expect(defaultSendChainId('Arbitrum', [])).toBeNull();
    });
});

describe('the asset a Send or Swap opens on', () => {
    const usdcArb = asset({ symbol: 'USDC', chain: 'Arbitrum', tokenAddress: '0xusdcarb' });
    const usdcSol = asset({ symbol: 'USDC', chain: 'Solana', tokenAddress: 'EPjF' });
    const all = [eth, usdc, usdcArb, pvt, sol, usdcSol];

    it('opens Send on the named symbol and chain', () => {
        expect(initialSendAsset(all, { assetSymbol: 'USDC', assetChain: 'Arbitrum' })).toBe(usdcArb);
        expect(initialSendAsset(all, { assetSymbol: 'USDC', assetChain: 'Solana' })).toBe(usdcSol);
    });

    it('falls back to the named symbol on another chain, and a missing symbol is a hard miss', () => {
        expect(initialSendAsset(all, { assetSymbol: 'USDC', assetChain: 'Optimism' })).toBe(usdc);
        expect(initialSendAsset(all, { assetSymbol: 'DAI', assetChain: 'Base' })).toBeNull();
    });

    it('opens on a Solana asset for a solana chain prefill, else the default', () => {
        expect(initialSendAsset(all, { prefillChain: 'solana' })).toBe(sol);
        expect(initialSendAsset([eth, pvt], { prefillChain: 'solana' })).toBe(pvt);
        expect(initialSendAsset(all, { prefillChain: 'evm' })).toBe(pvt);
        expect(initialSendAsset([sol, eth], { prefillChain: 'evm' })).toBe(eth);
        expect(initialSendAsset(all, {})).toBe(pvt);
    });

    it('keeps the usual Swap default with no named asset', () => {
        expect(initialSwapPair(all)).toEqual({ from: eth, to: pvt });
        expect(initialSwapPair([])).toEqual({ from: null, to: null });
    });

    it('starts a Swap from the named asset and never pairs it with itself', () => {
        expect(initialSwapPair(all, 'SOL', 'Solana')).toEqual({ from: sol, to: pvt });
        expect(initialSwapPair(all, 'PVT', 'Base')).toEqual({ from: pvt, to: eth });
        expect(initialSwapPair(all, 'USDC', 'Solana')).toEqual({ from: usdcSol, to: pvt });
    });
});

describe('resolveScannedQrAction', () => {
    const baseUsdc = asset({ symbol: 'USDC', chain: 'Base', chainId: 8453, tokenAddress: '0xusdc' });
    const arbUsdc = asset({ symbol: 'USDC', chain: 'Arbitrum', chainId: 42161, tokenAddress: '0xusdca' });
    const solUsdc = asset({ symbol: 'USDC', chain: 'Solana', tokenAddress: 'EPjF' });
    const all = [eth, baseUsdc, arbUsdc, pvt, sol, solUsdc];
    const EVM_ADDR = `0x1234${'0'.repeat(32)}abcd`;
    const SOL_ADDR = '7KBx2AQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQd8Lp';
    const SUPPORTED = [8453, 42161, 10];

    it('refuses an EIP-681 QR targeting an unsupported EVM network without filling the recipient', () => {
        expect(resolveScannedQrAction(
            { address: EVM_ADDR, chain: 'evm', chainId: 1 },
            { selectedAsset: baseUsdc, sendableAssets: all, supportedEvmChainIds: SUPPORTED, isMultiChain: true, availableChainIds: SUPPORTED },
        )).toEqual({ kind: 'unsupported_network', chainId: 1 });

        expect(resolveScannedQrAction(
            { address: EVM_ADDR, chain: 'evm', chainId: 137 },
            { selectedAsset: baseUsdc, sendableAssets: all, supportedEvmChainIds: SUPPORTED, isMultiChain: true, availableChainIds: SUPPORTED },
        )).toEqual({ kind: 'unsupported_network', chainId: 137 });
    });

    it('switches to the matching Solana or EVM asset when a cross-chain QR is scanned', () => {
        expect(resolveScannedQrAction(
            { address: SOL_ADDR, chain: 'solana' },
            { selectedAsset: baseUsdc, sendableAssets: all, supportedEvmChainIds: SUPPORTED, isMultiChain: true, availableChainIds: SUPPORTED },
        )).toEqual({ kind: 'accept', address: SOL_ADDR, nextAsset: solUsdc });

        expect(resolveScannedQrAction(
            { address: SOL_ADDR, chain: 'solana' },
            { selectedAsset: pvt, sendableAssets: all, supportedEvmChainIds: SUPPORTED, isMultiChain: true, availableChainIds: [] },
        )).toEqual({ kind: 'accept', address: SOL_ADDR });

        expect(resolveScannedQrAction(
            { address: EVM_ADDR, chain: 'evm', chainId: 42161 },
            { selectedAsset: solUsdc, sendableAssets: all, supportedEvmChainIds: SUPPORTED, isMultiChain: false, availableChainIds: [] },
        )).toEqual({ kind: 'accept', address: EVM_ADDR, nextAsset: arbUsdc, requestedChainId: 42161 });

        expect(resolveScannedQrAction(
            { address: EVM_ADDR, chain: 'evm' },
            { selectedAsset: solUsdc, sendableAssets: all, supportedEvmChainIds: SUPPORTED, isMultiChain: false, availableChainIds: [] },
        )).toEqual({ kind: 'accept', address: EVM_ADDR, nextAsset: baseUsdc, requestedChainId: undefined });
    });

    it('switches the EVM network on a multi-chain asset when a supported chainId is scanned', () => {
        expect(resolveScannedQrAction(
            { address: EVM_ADDR, chain: 'evm', chainId: 42161 },
            { selectedAsset: baseUsdc, sendableAssets: all, supportedEvmChainIds: SUPPORTED, isMultiChain: true, availableChainIds: SUPPORTED },
        )).toEqual({ kind: 'accept', address: EVM_ADDR, nextChainId: 42161 });
    });
});
