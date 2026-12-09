import { constants, deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { BOX_COMPRESSED_MAGIC, decodeBoxPlaintext } from './boxCodec';

const envelope = (payload: Uint8Array, options?: Parameters<typeof deflateRawSync>[1]): Uint8Array =>
    Uint8Array.from([...BOX_COMPRESSED_MAGIC, ...deflateRawSync(payload, options)]);

describe('mailbox plaintext formats', () => {
    const source = new TextEncoder().encode(JSON.stringify({
        kind: 'provenance',
        repeated: 'compile test output '.repeat(150),
        distinct: 'Unicode 你好 κόσμος',
    }));

    it.each([
        { level: 0 },
        { strategy: constants.Z_FIXED },
        { level: 9 },
    ])('opens the unchanged JSON from Node raw DEFLATE %j', (options) => {
        expect(decodeBoxPlaintext(envelope(source, options))).toEqual(source);
    });

    it('keeps the legacy JSON byte for byte', () => {
        expect(decodeBoxPlaintext(source)).toEqual(source);
    });

    it('rejects an unsupported codec or an output beyond the bounded allocation', () => {
        expect(() => decodeBoxPlaintext(Uint8Array.of(0, 0x50, 0x5a, 0x02))).toThrow('box_codec_unknown');
        expect(() => decodeBoxPlaintext(envelope(source), source.length - 1)).toThrow();
        expect(decodeBoxPlaintext(envelope(source), source.length)).toEqual(source);
    });
});
