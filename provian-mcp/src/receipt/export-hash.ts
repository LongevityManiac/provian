/** Per-package keccak-256 adapter for `pe-export-wire.ts` (the anchor's on-chain rules). */
import { getBytes, keccak256 } from 'ethers';

export function keccak256Bytes(data: Uint8Array): Uint8Array {
  return getBytes(keccak256(data));
}
