/**
 * The link and what its key opens. The key is in the link's fragment. It is imported once as a key
 * the page can use and cannot read back, and it is never put in a request, a store or a log.
 */
import {
  receiptAnswerAad, receiptEmailCommitmentOf, receiptPrivateAad, receiptSealedDigestOf, receiptSealedOk, receiptTextError,
  type Receipt, type ReceiptAnswer, type ReceiptAnswerEntry, type ReceiptPrivate, type ReceiptPrivateText,
} from './receipt-wire';

export const fromBase64Url = (value: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const toBase64Url = (bytes: Uint8Array): string =>
  btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const text = new TextEncoder();
const algorithm = (iv: Uint8Array<ArrayBuffer>, aad: string) => ({ name: 'AES-GCM', iv, additionalData: text.encode(aad) });

/** `/receipt?id=rcp_…#k=…`. A part that is missing or cut short is null. */
export async function readLink(search: string, hash: string): Promise<{ id: string | null; key: CryptoKey | null }> {
  const id = (new URLSearchParams(search).get('id') ?? '').trim().toLowerCase();
  const k = new URLSearchParams(hash.replace(/^#/, '')).get('k') ?? '';
  return {
    id: /^rcp_[0-9a-f]{32}$/.test(id) ? id : null,
    key: /^[A-Za-z0-9_-]{43}$/.test(k)
      ? await crypto.subtle.importKey('raw', fromBase64Url(k), 'AES-GCM', false, ['encrypt', 'decrypt']) : null,
  };
}

async function open(key: CryptoKey, sealed: ReceiptPrivate, aad: string): Promise<unknown> {
  try {
    const plain = await crypto.subtle.decrypt(algorithm(fromBase64Url(sealed.iv), aad), key, fromBase64Url(sealed.ciphertext));
    return JSON.parse(new TextDecoder().decode(plain)) as unknown;
  } catch {
    return null;
  }
}

/** The owner's names and notes, or null when this key does not open them. */
export async function openNames(key: CryptoKey, receipt: Receipt): Promise<ReceiptPrivateText | null> {
  const names = await open(key, receipt.private, receiptPrivateAad(receipt.receipt_id));
  return receiptTextError(receipt, names) === null ? names as ReceiptPrivateText : null;
}

export interface OpenedAnswer {
  /** Null when the address inside is not the one Provian confirmed. */
  readonly email: string | null;
  readonly text: string | null;
}

/** The client's address and words. The client's browser wrote both, so the address is held to the signed commitment. */
export async function openAnswer(key: CryptoKey, receiptId: string, sealed: ReceiptPrivate, answer: ReceiptAnswer): Promise<OpenedAnswer | null> {
  const inside = await open(key, sealed, receiptAnswerAad(receiptId));
  if (inside === null || typeof inside !== 'object') return null;
  const { email, email_salt: salt, text: words } = inside as Record<string, unknown>;
  return {
    email: typeof email === 'string' && typeof salt === 'string' && receiptEmailCommitmentOf(email, salt) === answer.email_commitment ? email : null,
    text: typeof words === 'string' && words !== '' ? words : null,
  };
}

/** The words the verifier matched to a signed answer. */
export const sealedOf = (answers: readonly ReceiptAnswerEntry[], answer: ReceiptAnswer): ReceiptPrivate | undefined =>
  answers.find((entry) => receiptSealedOk(entry?.sealed) && receiptSealedDigestOf(entry.sealed) === answer.sealed_digest)?.sealed;

/** Encrypt a client's address and words so that only people with the whole link can read them. */
export async function sealAnswer(key: CryptoKey, receiptId: string, email: string, words: string): Promise<{ email_salt: string; sealed: ReceiptPrivate }> {
  const email_salt = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = text.encode(JSON.stringify({ email, email_salt, ...(words !== '' ? { text: words } : {}) }));
  const ciphertext = await crypto.subtle.encrypt(algorithm(iv, receiptAnswerAad(receiptId)), key, plain);
  return { email_salt, sealed: { alg: 'A256GCM', iv: toBase64Url(iv), ciphertext: toBase64Url(new Uint8Array(ciphertext)) } };
}
