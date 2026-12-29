import { it, expect } from 'vitest';
import { verifyWalletBundle } from './check-ios-wallet.mjs';

it('allows history, legal disclosures and token names but refuses packaged exchange controls', () => {
  const valid = 'dashboard.send dashboard.receive dashboard.buy walletConnect.connect howBuyCrypto transactionSwap Jupiter LI.FI';
  expect(() => verifyWalletBundle(Buffer.from(valid))).not.toThrow();
  for (const feature of ['howSwap', 'swapForUsdc', 'dashboard.swap', 'getZeroXUrl', '0x Swap',
    'SwapScreen', 'initialSwapPair', 'Send, receive, and swap']) {
    expect(() => verifyWalletBundle(Buffer.from(valid + feature))).toThrow(/Unexpected/);
  }
  expect(() => verifyWalletBundle(Buffer.from(valid.replace('dashboard.send', '')))).toThrow(/Missing/);
});
