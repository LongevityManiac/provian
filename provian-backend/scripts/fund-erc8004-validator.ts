/**
 * Send the ERC-8004 validator a small amount of ETH from the service-charge gas signer, so it can
 * pay to post its answers. An operator runs it by hand. Without --execute it only says what it would send.
 *
 *   npx ts-node scripts/fund-erc8004-validator.ts [--execute]
 *
 * It can pay nobody else: the recipient and both addresses are the pinned service wallets, and the
 * send goes through that signer's own nonce journal, so it cannot collide with the relay's use of the
 * key. Never fund it from the Recourse gas signer: that lane stops for good once anything else spends
 * one of its nonces. The key is read into memory for one signature and is never printed.
 */
import { execFileSync } from 'child_process';
import { ethers } from 'ethers';
import { ERC8004_VALIDATOR_ADDRESS, isProvianServiceWallet } from '../src/core/pvt/provian-service-wallets';

const AMOUNT = ethers.parseEther('0.002');
/** At or above this, hundreds of answers are already paid for: send nothing. */
const ENOUGH = ethers.parseEther('0.001');

function secret(name: string): string {
  return execFileSync('gcloud', ['secrets', 'versions', 'access', 'latest', `--secret=${name}`, '--project=provian-ai'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
}

async function main(): Promise<void> {
  process.env.FIRESTORE_DATABASE_ID ??= 'relay';
  process.env.GOOGLE_CLOUD_PROJECT ??= 'provian-ai';
  const provider = new ethers.JsonRpcProvider('https://mainnet.base.org', 8453, { staticNetwork: true });
  const held = await provider.getBalance(ERC8004_VALIDATOR_ADDRESS);
  if (held >= ENOUGH) { console.log(`The validator already holds ${ethers.formatEther(held)} ETH. Nothing sent.`); return; }
  if (!process.argv.includes('--execute')) {
    console.log(`Would send ${ethers.formatEther(AMOUNT)} ETH on Base to the validator ${ERC8004_VALIDATOR_ADDRESS}. Add --execute to send it.`);
    return;
  }
  // The nonce journal is private relay storage, opened with the relay's own secret.
  process.env.RELAY_SIGNING_KEY ??= secret('relay-signing-key');
  const key = secret('payout-base-gas-key');
  const { default: admin } = await import('firebase-admin');
  if (!admin.apps.length) admin.initializeApp({ projectId: 'provian-ai' });
  const { CanonicalWallet } = await import('../src/core/onchain/canonical-wallet');
  const signer = new CanonicalWallet(key, provider);
  if (!isProvianServiceWallet(signer.address)) throw new Error('the gas signer is not a pinned service wallet; nothing sent');
  const tx = await signer.sendTransaction({ to: ERC8004_VALIDATOR_ADDRESS, value: AMOUNT });
  console.log(`Sent ${ethers.formatEther(AMOUNT)} ETH: https://basescan.org/tx/${tx.hash}`);
  const receipt = await tx.wait();
  if (receipt?.status !== 1) throw new Error('the transfer did not succeed on Base');
  console.log(`The validator now holds ${ethers.formatEther(await provider.getBalance(ERC8004_VALIDATOR_ADDRESS))} ETH.`);
}

// Never print a library error whole: one from a bad key can carry it.
main().then(() => process.exit(0), (error: unknown) => { console.error(`Not funded: ${error instanceof Error ? error.message.slice(0, 200).replace(/(0x)?[0-9a-fA-F]{64}/g, '[redacted]') : 'unknown error'}`); process.exit(1); });
