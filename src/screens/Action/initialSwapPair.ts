import type { Asset } from '../../store/walletStore';

/**
 * The pair a Swap opens on. With no named asset it is the screen's usual default (the first asset,
 * swapped into the fourth or second). A named asset is the "from" side; the "to" side keeps the
 * default unless that is the same asset, then the first other asset.
 */
export function initialSwapPair(
    assets: readonly Asset[],
    symbol?: string,
    chain?: string,
): { from: Asset | null; to: Asset | null } {
    const defaultTo = assets[3] ?? assets[1] ?? null;
    const named = symbol
        ? assets.find((asset) => asset.symbol === symbol && asset.chain === chain)
            ?? assets.find((asset) => asset.symbol === symbol)
        : undefined;
    if (!named) return { from: assets[0] ?? null, to: defaultTo };
    const same = (asset: Asset | null) => asset !== null && asset.symbol === named.symbol && asset.chain === named.chain;
    const to = same(defaultTo) ? (assets.find((asset) => !same(asset)) ?? null) : defaultTo;
    return { from: named, to };
}
