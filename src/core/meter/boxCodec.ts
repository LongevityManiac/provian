/**
 * Opening a PE sealed to this phone (a mailbox copy from a linked agent or the person's other
 * device) when the sender compressed it before sealing.
 *
 * The plaintext inside the sealed box is either the PE's UTF-8 JSON (it starts with `{`) or
 * BOX_COMPRESSED_MAGIC followed by the JSON compressed with raw DEFLATE. The
 * app asks for the smaller copy and can open either form.
 */
import { fromB64u, openWithAnchor } from '../security/agentKeyRecovery';
import { inflateRaw } from './inflateRaw';

/** First bytes of a compressed plaintext: 0x00 'P' 'Z' and the format version 1. */
export const BOX_COMPRESSED_MAGIC: readonly number[] = [0x00, 0x50, 0x5a, 0x01];
/** The largest plaintext one mailbox copy may inflate to. */
export const BOX_MAX_INFLATED_BYTES = 8 * 1024 * 1024;

/**
 * The JSON bytes an opened plaintext carries: inflated when compressed, as-is otherwise. Throws on
 * a compressed plaintext that does not inflate within `maxBytes`, or a zero first byte that is not
 * this format's magic (no JSON starts with one).
 */
export function decodeBoxPlaintext(bytes: Uint8Array, maxBytes: number = BOX_MAX_INFLATED_BYTES): Uint8Array {
    if (bytes.length === 0 || bytes[0] !== 0x00) return bytes;
    if (bytes.length < BOX_COMPRESSED_MAGIC.length || BOX_COMPRESSED_MAGIC.some((b, i) => bytes[i] !== b)) {
        throw new Error('box_codec_unknown');
    }
    return inflateRaw(bytes.subarray(BOX_COMPRESSED_MAGIC.length), maxBytes);
}

/** Open a mailbox box to its JSON text. Null (never throws) on a wrong key, tamper or a bad stream. */
export function openMailboxBox(secretKey: Uint8Array, boxB64u: string): string | null {
    try {
        return new TextDecoder().decode(decodeBoxPlaintext(openWithAnchor(secretKey, fromB64u(boxB64u))));
    } catch {
        return null;
    }
}
