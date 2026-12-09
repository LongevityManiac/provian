/**
 * BOX CODEC — compress a PE before it is sealed, for a recipient that can open it.
 *
 * A sealed copy of a PE (the mailbox copy to the linked human's or owner's phone, the payload of
 * an archived day) carries JSON, which compresses well. The plaintext inside the sealed box is
 * either:
 *   - the UTF-8 JSON itself (what every opener has always read; it starts with `{`), or
 *   - BOX_COMPRESSED_MAGIC followed by the JSON compressed with raw DEFLATE (RFC 1951).
 * The magic starts with a zero byte, which no JSON text starts with, so an opener tells the two
 * apart from the first byte and an opener that predates compression refuses a compressed box as
 * not-JSON (it is left on the relay, never filed wrong).
 *
 * The sender seals both forms when the relay advertises support. The relay
 * returns the original unless the recipient asks for the smaller copy.
 */

import { deflateRawSync, inflateRawSync } from 'node:zlib';

/** First bytes of a compressed plaintext: 0x00 'P' 'Z' and the format version 1. */
export const BOX_COMPRESSED_MAGIC: Uint8Array = Uint8Array.of(0x00, 0x50, 0x5a, 0x01);
/** The largest plaintext a mailbox copy may inflate to (a PE far above anything a device writes). */
export const BOX_MAX_INFLATED_BYTES = 8 * 1024 * 1024;

/** The plaintext to seal: `bytes` compressed behind the magic. */
export function compressBoxPlaintext(bytes: Uint8Array): Uint8Array {
  if (bytes.length > BOX_MAX_INFLATED_BYTES) return bytes;
  const deflated = deflateRawSync(bytes, { level: 6 });
  if (deflated.length + BOX_COMPRESSED_MAGIC.length >= bytes.length) return bytes;
  const out = new Uint8Array(BOX_COMPRESSED_MAGIC.length + deflated.length);
  out.set(BOX_COMPRESSED_MAGIC, 0);
  out.set(deflated, BOX_COMPRESSED_MAGIC.length);
  return out;
}

/** Whether an opened plaintext is a compressed one. */
export function isCompressedBoxPlaintext(bytes: Uint8Array): boolean {
  if (bytes.length < BOX_COMPRESSED_MAGIC.length) return false;
  for (let i = 0; i < BOX_COMPRESSED_MAGIC.length; i++) if (bytes[i] !== BOX_COMPRESSED_MAGIC[i]) return false;
  return true;
}

/**
 * The plaintext an opened box carries: inflated when it is compressed, as-is otherwise. Throws on a
 * compressed plaintext that does not inflate or inflates past `maxBytes`; a zero first byte that is
 * not this format's magic is refused too (no JSON starts with one).
 */
export function decodeBoxPlaintext(bytes: Uint8Array, maxBytes: number = BOX_MAX_INFLATED_BYTES): Uint8Array {
  if (bytes.length === 0 || bytes[0] !== 0x00) return bytes;
  if (!isCompressedBoxPlaintext(bytes)) throw new Error('box_codec_unknown');
  try {
    return new Uint8Array(inflateRawSync(bytes.subarray(BOX_COMPRESSED_MAGIC.length), { maxOutputLength: maxBytes }));
  } catch {
    throw new Error('box_codec_inflate_failed');
  }
}
