/**
 * Where this build is distributed, which decides how the PE Archive and Settle now are paid for:
 * an in-app purchase through the store in a store build, USDC from the wallet in the web app.
 *
 * Every iOS build ships through the App Store and every Android build through Google Play, so
 * both are store builds and their stores update them. The web app (app.provian.ai) has no store:
 * it pays with USDC from the wallet.
 */
import { Platform } from 'react-native';

export type Distribution = 'store' | 'web';

export function distributionFor(os: string): Distribution {
    return os === 'ios' || os === 'android' ? 'store' : 'web';
}

export function appDistribution(): Distribution {
    return distributionFor(Platform.OS);
}

/** The store this build buys through, or null for the web app. */
export function storeOfThisBuild(): 'app_store' | 'google_play' | null {
    if (appDistribution() !== 'store') return null;
    return Platform.OS === 'ios' ? 'app_store' : 'google_play';
}
