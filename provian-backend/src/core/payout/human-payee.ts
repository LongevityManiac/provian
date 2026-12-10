import type { Firestore } from 'firebase-admin/firestore';
import { isPrivateFirestore } from '../provenance/private-store';
import {
  NATIVE_WALLET_ADDRESS_INDEX_COLLECTION, nativeWalletAddressIndexId,
  parseCanonicalNativeAddressIndex, type CanonicalNativeAddressIndex,
} from '../pvt/native-wallet-registration';

const BASE_ADDRESS = /^0x[0-9a-f]{40}$/;

function ownedHumanAddress(row: Record<string, unknown> | undefined, userId: string): string | null {
  if (!row || row.user_id !== userId || (row.type !== undefined && row.type !== 'human')) return null;
  const address = typeof row.address === 'string' ? row.address.toLowerCase() : '';
  return BASE_ADDRESS.test(address) ? address : null;
}

/** Resolve an explicit wallet by address or require a unique human wallet for default selection. */
export async function resolveHumanPayee(
  db: Firestore, userId: string, input: unknown,
): Promise<{ payee: string | null; wallets: number }> {
  const requested = typeof input === 'string' ? input.toLowerCase() : null;
  if (requested !== null && !BASE_ADDRESS.test(requested)) return { payee: null, wallets: 0 };
  if (!isPrivateFirestore(db)) {
    const legacy = await db.collection('wallets').where('user_id', '==', userId).get();
    const addresses = [...new Set(legacy.docs.map(doc => ownedHumanAddress(doc.data(), userId)).filter(address => address !== null))];
    return { payee: requested ? addresses.find(address => address === requested) ?? null
      : addresses.length === 1 ? addresses[0] : null, wallets: addresses.length };
  }
  const index = db.collection(NATIVE_WALLET_ADDRESS_INDEX_COLLECTION);
  if (requested !== null) {
    const snap = await index.doc(nativeWalletAddressIndexId(requested)).get();
    if (!snap.exists) return { payee: null, wallets: 0 };
    return confirmedPayee(db, userId, snap.id, parseCanonicalNativeAddressIndex(snap.data(), snap.id));
  }
  const owner = await index.where('owner_id', '==', userId).where('owner_type', '==', 'human').limit(2).get();
  if (owner.size !== 1) return { payee: null, wallets: owner.size };
  const doc = owner.docs[0];
  return confirmedPayee(db, userId, doc.id, parseCanonicalNativeAddressIndex(doc.data(), doc.id));
}

async function confirmedPayee(db: Firestore, userId: string, id: string, row: CanonicalNativeAddressIndex) {
  if (row.owner_type !== 'human' || row.owner_id !== userId || nativeWalletAddressIndexId(row.address) !== id) {
    return { payee: null, wallets: 0 };
  }
  const current = await db.collection('wallets').doc(row.wallet_id).get();
  const address = ownedHumanAddress(current.data(), userId);
  return address === row.address ? { payee: address, wallets: 1 } : { payee: null, wallets: 0 };
}
