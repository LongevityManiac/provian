import type { Asset } from '../../store/walletStore';
import { getChainIdFromAssetChain } from '../../core/chains/ChainConstants';
import type { ScannedAddress } from '../../core/wallet/addressQr';

/**
 * A sendable asset. PVT9 is a real, first-party sendable ERC-20 :
 * exclude only stale legacy `PVT` rows that predate the balance-reader wiring
 * and therefore do not carry both the live marker and a token address.
 */
export const isSendableAsset = (asset: Asset): boolean =>
    asset.symbol.toUpperCase() !== 'PVT' || (asset.isPVT === true && !!asset.tokenAddress);

/** PVT leads the Send picker; every other asset keeps its wallet-provided order. */
export function getSendableAssets(assets: readonly Asset[]): Asset[] {
    const sendableAssets = assets.filter(isSendableAsset);
    return [
        ...sendableAssets.filter((asset) => asset.isPVT === true),
        ...sendableAssets.filter((asset) => asset.isPVT !== true),
    ];
}

/** An explicit unavailable symbol is a hard miss, never a different asset. */
export function resolveInitialSendAsset(
    assets: readonly Asset[],
    requestedSymbol?: string,
): Asset | null {
    const availableAssets = getSendableAssets(assets);
    if (requestedSymbol) {
        return availableAssets.find((asset) => asset.symbol === requestedSymbol) ?? null;
    }
    return availableAssets[0] ?? null;
}

/**
 * The EVM network picker (Base / Arbitrum / Optimism) applies only to an EVM asset whose symbol
 * exists on more than one EVM chain. A Solana asset — "USDC (Solana)" — is its own asset on its
 * own chain and never gets it: the picker would substitute the EVM default for the chosen asset.
 */
export function offersEvmNetworkPicker(asset: Pick<Asset, 'chain'> | null, evmChainCount: number): boolean {
    return asset !== null && asset.chain !== 'Solana' && evmChainCount > 1;
}

/**
 * The row whose balance a send spends. For an EVM symbol on several chains it is the row on the
 * chosen chain; a Solana asset carries no chainId, and its own row is the balance being spent.
 */
export function balanceRowForSend(asset: Asset, assets: readonly Asset[], chainId: number): Asset {
    if (asset.chain === 'Solana') return asset;
    return assets.find((a) => a.symbol === asset.symbol && a.chainId === chainId) ?? asset;
}

/** A Solana token (SPL) send: its network fee and any recipient-account rent are paid in SOL. */
export function isSolanaTokenSend(asset: Pick<Asset, 'chain' | 'tokenAddress'>): boolean {
    return asset.chain === 'Solana' && !!asset.tokenAddress;
}

/**
 * Lamports → SOL for a "you need at least X" figure: rounded UP at 6 decimals, so holding the
 * displayed amount is always enough (rounding to nearest could show less than is needed).
 */
export function formatSolAtLeast(lamports: number): string {
    return (Math.ceil(lamports / 1000) / 1e6).toString();
}

/** Lamports → SOL for a "you hold X" figure: rounded DOWN, never overstating the balance. */
export function formatSolHeld(lamports: number): string {
    return (Math.floor(lamports / 1000) / 1e6).toString();
}

/**
 * The network a Send starts on for a multi-chain token: the chain of the ROW the person tapped
 * (their "USDC (Arbitrum)" balance) when the picker offers it, else the cheapest. Before this the
 * picker always jumped to the cheapest network, so a tap on the Arbitrum row quietly became a Base
 * send and failed the balance check against a Base balance of zero.
 */
export function defaultSendChainId(assetChain: string, availableChains: readonly { readonly chainId: number }[]): number | null {
    if (availableChains.length === 0) return null;
    const home = getChainIdFromAssetChain(assetChain);
    return availableChains.some((c) => c.chainId === home) ? (home as number) : availableChains[0].chainId;
}

/**
 * The asset a Send opens on. A named asset (the asset screen's Send) is that symbol on the named
 * chain, else that symbol on any chain; a symbol that is not sendable is a hard miss, never a
 * different asset. With no named asset, a 'solana' chain prefill (a Solana contact or caller)
 * opens on a Solana asset when the wallet has one; otherwise the default.
 */
export function initialSendAsset(
    assets: readonly Asset[],
    request: { readonly assetSymbol?: string; readonly assetChain?: string; readonly prefillChain?: string },
): Asset | null {
    const sendable = getSendableAssets(assets);
    if (request.assetSymbol) {
        return sendable.find((asset) => asset.symbol === request.assetSymbol && asset.chain === request.assetChain)
            ?? resolveInitialSendAsset(assets, request.assetSymbol);
    }
    if (request.prefillChain?.toLowerCase() === 'solana') {
        const solana = sendable.find((asset) => asset.chain === 'Solana');
        if (solana) return solana;
    }
    if (request.prefillChain?.toLowerCase() === 'evm') {
        const evm = sendable.find((asset) => asset.chain !== 'Solana');
        if (evm) return evm;
    }
    return resolveInitialSendAsset(assets);
}

export type ScannedQrAction =
    | { readonly kind: 'unsupported_network'; readonly chainId: number }
    | {
        readonly kind: 'accept';
        readonly address: string;
        readonly nextAsset?: Asset;
        readonly nextChainId?: number;
        readonly requestedChainId?: number;
      };

/**
 * Decide how SendScreen should react to a parsed address QR code:
 * - Refuse an EIP-681 QR targeting an EVM chain Provian does not send on.
 * - When the scanned chain family (Solana vs EVM) differs from the currently
 *   selected asset, switch to the same symbol on the scanned chain if held.
 * - When an EVM QR names a supported chainId, select that network or asset row.
 */
export function resolveScannedQrAction(
    scanned: ScannedAddress,
    context: {
        readonly selectedAsset: Asset | null;
        readonly sendableAssets: readonly Asset[];
        readonly supportedEvmChainIds: readonly number[];
        readonly isMultiChain: boolean;
        readonly availableChainIds: readonly number[];
    },
): ScannedQrAction {
    if (
        scanned.chain === 'evm' &&
        scanned.chainId !== undefined &&
        !context.supportedEvmChainIds.includes(scanned.chainId)
    ) {
        return { kind: 'unsupported_network', chainId: scanned.chainId };
    }

    const { selectedAsset, sendableAssets, isMultiChain, availableChainIds } = context;
    if (!selectedAsset) {
        return { kind: 'accept', address: scanned.address };
    }

    if (scanned.chain === 'solana' && selectedAsset.chain !== 'Solana') {
        const match = sendableAssets.find(
            (a) => a.symbol === selectedAsset.symbol && a.chain === 'Solana',
        );
        return match
            ? { kind: 'accept', address: scanned.address, nextAsset: match }
            : { kind: 'accept', address: scanned.address };
    }

    if (scanned.chain === 'evm' && selectedAsset.chain === 'Solana') {
        const match =
            (scanned.chainId !== undefined
                ? sendableAssets.find((a) => a.symbol === selectedAsset.symbol && a.chainId === scanned.chainId)
                : undefined)
            ?? sendableAssets.find((a) => a.symbol === selectedAsset.symbol && a.chain !== 'Solana');
        return match
            ? { kind: 'accept', address: scanned.address, nextAsset: match, requestedChainId: scanned.chainId }
            : { kind: 'accept', address: scanned.address };
    }

    if (scanned.chain === 'evm' && scanned.chainId !== undefined && selectedAsset.chain !== 'Solana') {
        const chainId = scanned.chainId;
        if (isMultiChain && availableChainIds.includes(chainId)) {
            return { kind: 'accept', address: scanned.address, nextChainId: chainId };
        }
        const sameAssetThere = sendableAssets.find(
            (a) => a.symbol === selectedAsset.symbol && a.chainId === chainId,
        );
        if (sameAssetThere && sameAssetThere !== selectedAsset) {
            return {
                kind: 'accept',
                address: scanned.address,
                nextAsset: sameAssetThere,
                requestedChainId: chainId,
            };
        }
    }

    return { kind: 'accept', address: scanned.address };
}
