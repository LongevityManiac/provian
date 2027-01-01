import { Timestamp } from 'firebase-admin/firestore';
import type { Request } from 'express';
import { relayDb } from '../../firestore-db';
import { HUMAN_PROVEN_ADDRESSES_COLLECTION } from '../external-address/link';
import { isSolanaAddress } from '../external-address/solana-keys';
import { SOLANA_PROVEN_ADDRESSES_COLLECTION } from '../external-address/solana-link';
import { countryFromIp } from '../jurisdiction/country';
import { resolveJurisdictionPolicy } from '../jurisdiction/jurisdiction-policy';
import { screenAddresses } from '../jurisdiction/sdn';
import { isActiveHumanWallet } from '../wallet/active-human-wallet';
import { LIFI_SOLANA_CHAIN_ID, SwapFeeError } from './swap-fees';

const unavailable = () => new SwapFeeError('swap_check_unavailable',
  'We could not complete the required swap checks. Please try again.', 503);
const isEvm = (value: unknown): value is string => typeof value === 'string' && /^0x[0-9a-f]{40}$/i.test(value);

/** The only LI.FI egress. Screen exactly the rebuilt query and the authenticated person's registrations. */
export async function fetchLifiQuote(req: Pick<Request, 'ip' | 'user'>, query: URLSearchParams,
  apiKey: string, fetchQuote: (url: string, init: RequestInit) => Promise<Response>): Promise<Response> {
  const requestedAt = Date.now();
  try {
    const db = relayDb();
    const ip = req.ip;
    const { country, region } = countryFromIp(ip);
    const policy = await resolveJurisdictionPolicy(country, region, db);
    if (policy === 'blocked') {
      throw new SwapFeeError('swap_location_refused', "Swaps between networks aren't available where you are.", 451);
    }
    // Deferral applies only to minting.
    if (!ip || (policy !== 'immediate' && policy !== 'deferred')) throw unavailable();

    const userId = req.user?.id;
    if (!userId) throw unavailable();
    const addresses: string[] = [];
    for (const side of ['from', 'to']) {
      const address = query.get(side + 'Address');
      const valid = Number(query.get(side + 'Chain')) === LIFI_SOLANA_CHAIN_ID ? isSolanaAddress : isEvm;
      if (!valid(address)) throw unavailable();
      addresses.push(address);
    }

    // Include every registration, even when the two endpoints are different wallets.
    const [native, evm, solana] = await Promise.all([
      db.collection('wallets').where('user_id', '==', userId).get(),
      db.collection(HUMAN_PROVEN_ADDRESSES_COLLECTION).where('user_id', '==', userId).get(),
      db.collection(SOLANA_PROVEN_ADDRESSES_COLLECTION).where('user_id', '==', userId).get(),
    ]);
    const registrations = native.docs.map(doc => doc.data())
      .filter(wallet => wallet.released_at_ms === undefined && wallet.displaced_at_ms === undefined);
    if (!registrations.length) throw unavailable();
    for (const wallet of registrations) {
      if (!isActiveHumanWallet(wallet) || !isEvm(wallet.address)) throw unavailable();
      addresses.push(wallet.address);
    }
    for (const doc of evm.docs) {
      const address: unknown = doc.data().address;
      if (!isEvm(address)) throw unavailable();
      addresses.push(address);
    }
    for (const doc of solana.docs) {
      const address: unknown = doc.data().address;
      if (!isSolanaAddress(address)) throw unavailable();
      addresses.push(address);
    }
    const screening = await screenAddresses(db, addresses);
    if (screening === 'hit') {
      throw new SwapFeeError('swap_wallet_refused', 'A wallet address is on a US sanctions list.', 403);
    }
    if (screening !== 'clear') throw unavailable();
    await db.collection('lifi_requests_v1').doc().set({
      ip, requested_at_ms: requestedAt, expire_at: Timestamp.fromMillis(requestedAt + 30 * 86_400_000),
    });
  } catch (error) {
    // Never pass a storage or lookup exception (which may contain the IP) to the proxy logger.
    if (error instanceof SwapFeeError) throw error;
    throw unavailable();
  }
  return fetchQuote(`https://li.quest/v1/quote?${query.toString()}`, { headers: { 'x-lifi-api-key': apiKey } });
}
