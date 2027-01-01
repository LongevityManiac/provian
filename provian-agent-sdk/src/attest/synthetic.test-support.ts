/** Machines made up for the tests: a CA, a TPM quote, an SEV-SNP report and a Google token, all signed here. */
import { execFileSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { AmdTrustAnchor } from './amd-roots';

export interface TestCert { readonly key: crypto.KeyObject; readonly pem: string; readonly files: { readonly key: string; readonly crt: string } }

/**
 * A certificate made with openssl: self-signed, or issued by `issuer`. `extensions` are DER by OID.
 * `basic` and `usage` are its basicConstraints and keyUsage (default: a CA unless it has extensions, and no usage named).
 * `subject` is the name in it where that is not `name`, and `days` how long it holds (30).
 */
export function makeCert(dir: string, name: string, curve: 'prime256v1' | 'secp384r1' | 'brainpoolP384r1', issuer: TestCert | null, extensions: Readonly<Record<string, Buffer>> = {}, as: { basic?: string; usage?: string; subject?: string; days?: number } = {}): TestCert {
  const f = (ext: string): string => path.join(dir, `${name}.${ext}`);
  const ssl = (...args: string[]): void => { execFileSync('openssl', args, { stdio: 'ignore' }); };
  ssl('ecparam', '-name', curve, '-genkey', '-noout', '-out', f('key'));
  fs.writeFileSync(f('cnf'), `[req]\ndistinguished_name=dn\n[dn]\n[ext]\nbasicConstraints=critical,${as.basic ?? `CA:${Object.keys(extensions).length ? 'FALSE' : 'TRUE'}`}\n${as.usage ? `keyUsage=critical,${as.usage}\n` : ''}${Object.entries(extensions).map(([oid, der]) => `${oid}=DER:${der.toString('hex')}\n`).join('')}`);
  ssl('req', '-new', '-key', f('key'), '-subj', `/O=Test/CN=${as.subject ?? name}`, '-config', f('cnf'), '-out', f('csr'));
  ssl('x509', '-req', '-in', f('csr'), '-sha384', '-days', String(as.days ?? 30), '-extfile', f('cnf'), '-extensions', 'ext', '-out', f('crt'),
    ...(issuer ? ['-CA', issuer.files.crt, '-CAkey', issuer.files.key, '-set_serial', String(1 + Math.floor(Math.random() * 1e9))] : ['-signkey', f('key')]));
  return { key: crypto.createPrivateKey(fs.readFileSync(f('key'))), pem: fs.readFileSync(f('crt'), 'utf8').trim(), files: { key: f('key'), crt: f('crt') } };
}

export function withTempDir(): { dir: string; remove: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provian-attest-test-'));
  return { dir, remove: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

// --- SEV-SNP -----------------------------------------------------------------

const AMD = '1.3.6.1.4.1.3704.1';
const int = (n: number): Buffer => (n > 127 ? Buffer.from([2, 2, 0, n]) : Buffer.from([2, 1, n]));

/** A chip's id and versions as its certificate carries them. */
export function vcekExtensions(chipId: Buffer, v: { bl: number; tee: number; snp: number; ucode: number; fmc?: number }): Record<string, Buffer> {
  return {
    [`${AMD}.3.1`]: int(v.bl), [`${AMD}.3.2`]: int(v.tee), [`${AMD}.3.3`]: int(v.snp), [`${AMD}.3.8`]: int(v.ucode),
    ...(v.fmc === undefined ? {} : { [`${AMD}.3.9`]: int(v.fmc) }), [`${AMD}.4`]: chipId,
  };
}

export interface SnpParts { nonce: Buffer; chipId: Buffer; tcb: Buffer; policy?: bigint; signer?: number; version?: number; algo?: number; cpuid?: [number, number] }

export function snpReport(p: SnpParts, key: crypto.KeyObject): Buffer {
  const r = Buffer.alloc(0x4a0);
  r.writeUInt32LE(p.version ?? 3, 0);
  r.writeBigUInt64LE(p.policy ?? 0x30000n, 0x08);
  r.writeUInt32LE(p.algo ?? 1, 0x34);
  r.writeUInt32LE(p.signer ?? 0, 0x48);
  p.nonce.copy(r, 0x50);
  r.fill(0xab, 0x90, 0xc0);
  for (const at of [0x38, 0x180, 0x1e0, 0x1f0]) p.tcb.copy(r, at);
  if (p.cpuid) { r[0x188] = p.cpuid[0]; r[0x189] = p.cpuid[1]; }
  p.chipId.copy(r, 0x1a0);
  const sig = crypto.sign('sha384', r.subarray(0, 0x2a0), { key, dsaEncoding: 'ieee-p1363' });
  Buffer.from(sig.subarray(0, 48)).reverse().copy(r, 0x2a0);
  Buffer.from(sig.subarray(48)).reverse().copy(r, 0x2a0 + 72);
  return r;
}

export interface SnpWorld { anchor: AmdTrustAnchor; ark: TestCert; ask: TestCert; vcek: TestCert; chipId: Buffer; tcb: Buffer }

export function snpWorld(dir: string): SnpWorld {
  const chipId = crypto.createHash('sha512').update('chip').digest(), tcb = Buffer.from([4, 0, 0, 0, 0, 0, 24, 219]);
  const ark = makeCert(dir, 'ark', 'secp384r1', null), ask = makeCert(dir, 'ask', 'secp384r1', ark);
  const vcek = makeCert(dir, 'vcek', 'secp384r1', ask, vcekExtensions(chipId, { bl: 4, tee: 0, snp: 24, ucode: 219 }));
  return { anchor: { product: 'Milan', ark: ark.pem, ask: ask.pem }, ark, ask, vcek, chipId, tcb };
}

// --- TPM ---------------------------------------------------------------------

const u16 = (n: number): Buffer => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const u32 = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const tpm2b = (b: Buffer): Buffer => Buffer.concat([u16(b.length), b]);
const HASH_IDS: Readonly<Record<string, number>> = { sha1: 0x0004, sha256: 0x000b };

/** A quote over `values` (by register) signed by an EC P-256 key, in the TPM's own structures. */
export function tpmQuote(key: crypto.KeyObject, nonce: Buffer, values: Readonly<Record<string, string>>, opts: { hash?: 'sha1' | 'sha256'; magic?: number; type?: number } = {}): { quote: string; signature: string; ak_public: string } {
  const hash = opts.hash ?? 'sha256', registers = Object.keys(values).map(Number).sort((a, b) => a - b);
  const bits = Buffer.alloc(3);
  for (const r of registers) bits[r >> 3] |= 1 << (r & 7);
  const digest = crypto.createHash(hash).update(Buffer.concat(registers.map((r) => Buffer.from(values[String(r)], 'hex')))).digest();
  const quote = Buffer.concat([
    u32(opts.magic ?? 0xff544347), u16(opts.type ?? 0x8018), tpm2b(Buffer.alloc(34, 1)), tpm2b(nonce), Buffer.alloc(8), u32(1), u32(0), Buffer.from([1]), Buffer.alloc(8, 2),
    u32(1), u16(0x000b), Buffer.from([3]), bits, tpm2b(digest),
  ]);
  const sig = crypto.sign(hash, quote, { key, dsaEncoding: 'ieee-p1363' });
  const jwk = crypto.createPublicKey(key).export({ format: 'jwk' });
  const pub = Buffer.concat([
    u16(0x0023), u16(0x000b), u32(0x00050072), tpm2b(Buffer.alloc(0)), u16(0x0010), u16(0x0018), u16(0x000b), u16(0x0003), u16(0x0010),
    tpm2b(Buffer.from(jwk.x as string, 'base64url')), tpm2b(Buffer.from(jwk.y as string, 'base64url')),
  ]);
  return {
    quote: quote.toString('base64'), ak_public: pub.toString('base64'),
    signature: Buffer.concat([u16(0x0018), u16(HASH_IDS[hash]), tpm2b(sig.subarray(0, 32)), tpm2b(sig.subarray(32))]).toString('base64'),
  };
}

// --- Google token ------------------------------------------------------------

export function googleToken(key: crypto.KeyObject, claims: Record<string, unknown>, kid = 'k1'): string {
  const part = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
  const input = `${part({ alg: 'RS256', kid })}.${part(claims)}`;
  return `${input}.${crypto.sign('sha256', Buffer.from(input), key).toString('base64url')}`;
}
