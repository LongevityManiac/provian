'use strict';

const { Buffer } = require('buffer');

// The Solana layouts only encode unsigned values. Never truncate an amount to fit.
function encode(value, width, littleEndian) {
  if (typeof value !== 'bigint') throw new TypeError('Expected a bigint');
  if (!Number.isSafeInteger(width) || width < 0 || width > 32) {
    throw new RangeError('Expected a Solana layout width of 0 to 32 bytes');
  }
  if (value < 0n || value >= (1n << BigInt(8 * width))) {
    throw new RangeError('Value outside unsigned layout range');
  }
  const bytes = Buffer.alloc(width);
  for (let i = 0; i < width; i++) {
    bytes[littleEndian ? i : width - 1 - i] = Number(value & 255n);
    value >>= 8n;
  }
  return bytes;
}

function decode(bytes, littleEndian) {
  if (!Buffer.isBuffer(bytes)) throw new TypeError('Expected a Buffer');
  let value = 0n;
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8n) | BigInt(bytes[littleEndian ? bytes.length - 1 - i : i]);
  }
  return value;
}

exports.toBufferBE = (value, width) => encode(value, width, false);
exports.toBufferLE = (value, width) => encode(value, width, true);
exports.toBigIntBE = bytes => decode(bytes, false);
exports.toBigIntLE = bytes => decode(bytes, true);
