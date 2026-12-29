import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('SPL unsigned integer layouts', () => {
  it('uses the local implementation from the layout package itself', () => {
    const fromSpl = createRequire(require.resolve('@solana/spl-token'));
    const fromLayout = createRequire(fromSpl.resolve('@solana/buffer-layout-utils'));
    expect(fromLayout.resolve('bigint-buffer')).toBe(resolve(__dirname, '../compat/unsigned-buffer/index.js'));
  });

  for (const bits of [64, 128, 192, 256] as const) {
    it(`preserves ${bits}-bit amounts, offset and byte order without truncation`, () => {
      // The package's declaration barrel uses extensionless ESM re-exports.
      type Factory = (width: number) => () => {
        encode(value: bigint, target: Buffer, offset: number): number;
        decode(data: Buffer, offset: number): bigint;
      };
      const layouts: { bigInt: Factory; bigIntBE: Factory } = require('@solana/buffer-layout-utils');
      const width = bits / 8;
      const max = (1n << BigInt(bits)) - 1n;
      for (const be of [false, true]) {
        const layout = (be ? layouts.bigIntBE : layouts.bigInt)(width)();
        for (const amount of [0n, 0x0102030405060708n, max]) {
          const data = Buffer.alloc(width + 2, 0x55);
          const bytes = Buffer.from(amount.toString(16).padStart(width * 2, '0'), 'hex');
          layout.encode(amount, data, 1);
          expect(data.toString('hex')).toBe('55' + (be ? bytes : bytes.reverse()).toString('hex') + '55');
          expect(layout.decode(data, 1)).toBe(amount);
        }
        for (const invalid of [-1n, max + 1n]) {
          const target = Buffer.alloc(width, 0x55);
          expect(() => layout.encode(invalid, target, 0)).toThrow(RangeError);
          expect(target.equals(Buffer.alloc(width, 0x55))).toBe(true);
        }
      }
    });
  }
});
