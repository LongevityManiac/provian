import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Check the actual compiled asset. History, security warnings, external activity,
// legal texts and the JUP token still need their own descriptive vocabulary.
export function verifyWalletBundle(bundle) {
  for (const marker of ['howSwap', 'swapForUsdc', 'dashboard.swap', 'getZeroXUrl', '0x Swap',
    'SwapScreen', 'initialSwapPair', 'Send, receive, and swap']) {
    if (bundle.includes(marker)) throw new Error('Unexpected iOS exchange marker: ' + marker);
  }
  for (const marker of ['dashboard.send', 'dashboard.receive', 'dashboard.buy',
    'walletConnect.connect', 'howBuyCrypto', 'transactionSwap']) {
    if (!bundle.includes(marker)) throw new Error('Missing iOS wallet marker: ' + marker);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  verifyWalletBundle(readFileSync(process.argv[2]));
  console.log('iOS wallet bundle checks passed');
}
