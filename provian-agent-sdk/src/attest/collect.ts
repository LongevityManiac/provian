/**
 * collectHardwareReport — ask this Linux machine's hardware to sign your nonce, and write the answer in
 * the shape `verifyHardwareReport` reads. For a Google Compute Engine Confidential VM or Confidential
 * Space. Run it as root: the TPM and the SEV-SNP report interface are root's.
 *
 * What it reads, each only when the machine has it:
 *   - the vTPM, with tpm2-tools: a quote by the key Google certified (certificate at NV 0x01c10000, key
 *     template at 0x01c10001), and the raw PCR values. A plain Shielded VM has no certified key;
 *   - the SEV-SNP report, through the kernel's configfs-tsm (`/sys/kernel/config/tsm/report`, Linux 6.7 and
 *     later), or the `snpguest` program when it is installed;
 *   - the Confidential Space launcher's token.
 *
 * It sends nothing anywhere, with two exceptions: the certificate of the key's issuer is fetched from the
 * address in Google's certificate, and a chip certificate the host did not supply is fetched from AMD,
 * whose address names the chip's id and firmware versions.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { guardedFetcher } from '../guarded-fetch';
import { gcpConfidentialSpaceProvider, tpm2QuoteProvider, type HardwareWitnessInput } from '../hardware-witness';
import { execFileSync } from '../quiet-child';
import { parseCertificate } from './x509';
import { shippedIntermediatesFor } from './roots';
import { parseTpmsAttestQuote } from './tpm2';
import { amdProductOf, parseSnpReport, SNP_REPORT_BYTES, vcekUrl } from './snp';
import { attestationNonce, DEFAULT_ATTEST_AUDIENCE, HARDWARE_REPORT_FORMAT, pcrDigestMatches, type HardwareReport, type PcrValues } from './verify';

export interface SnpAnswer { readonly report: Buffer; /** The host's certificate table, when it gave one. */ readonly certificates: Buffer | null }

/** Where the collector gets each thing (tests replace them). Null: this machine has none, or it failed. */
export interface HardwareSources {
  /** `issuers`: the issuer certificates an earlier quote of this run came with, so they are fetched once. */
  quote(nonceHex: string, selection: string, issuers?: readonly string[]): Promise<HardwareWitnessInput | null>;
  /** The registers' values one after another, in the selection's order. */
  pcrs(selection: string): Buffer | null;
  snp(reportData: Buffer): SnpAnswer | null;
  /** The processor's family and model. */
  cpu(): { family: number; model: number } | null;
  vcek(url: string): Promise<Buffer | null>;
  token(nonceHex: string, audience: string): Promise<HardwareWitnessInput | null>;
}

export interface CollectHardwareReportOptions {
  /** The nonce the verifier chose: 16 to 32 bytes, as hex or bytes. */
  readonly nonce: string | Uint8Array;
  /** Which SHA-256 PCRs to quote. Default: 0 to 7 (firmware and boot). */
  readonly pcrs?: readonly number[];
  /** Who a Confidential Space token is for. Default: `provian-attest`. */
  readonly audience?: string;
  readonly now?: () => number;
  readonly sources?: Partial<HardwareSources>;
}

export interface CollectedHardwareReport {
  /** Null when this machine could sign nothing. */
  readonly report: HardwareReport | null;
  readonly collected: readonly ('tpm' | 'snp' | 'token')[];
  /** What was not collected, and why. */
  readonly notes: readonly string[];
}

const TSM_DIR = '/sys/kernel/config/tsm/report';
const PCR_BYTES = 32;
const VCEK_TABLE_ID = Buffer.from('63da758de6644564adc5f4b93be8accd', 'hex');

/** The part of the file system configfs-tsm needs. */
export type TsmFs = Pick<typeof fs, 'existsSync' | 'mkdirSync' | 'writeFileSync' | 'readFileSync' | 'rmdirSync'>;

/** A report through configfs-tsm: make an entry, write the 64 bytes, read the signed answer. */
export function readTsmReport(reportData: Buffer, io: TsmFs = fs, dir: string = TSM_DIR): SnpAnswer | null {
  if (!io.existsSync(dir)) return null;
  const entry = path.join(dir, `provian-${process.pid}-${Date.now()}`);
  io.mkdirSync(entry);
  try {
    io.writeFileSync(path.join(entry, 'inblob'), reportData);
    const report = io.readFileSync(path.join(entry, 'outblob')) as Buffer;
    if (String(io.readFileSync(path.join(entry, 'provider'))).trim() !== 'sev_guest') return null;
    let certificates: Buffer | null = null;
    try { certificates = io.readFileSync(path.join(entry, 'auxblob')) as Buffer; } catch { /* the host gave none */ }
    return { report, certificates: certificates?.length ? certificates : null };
  } finally {
    io.rmdirSync(entry);
  }
}

/** The chip's certificate in a host's table: entries of a 16-byte id, offset and length, ended by zeros. */
export function vcekFromTable(table: Buffer): Buffer | null {
  for (let at = 0; at + 24 <= table.length; at += 24) {
    const id = table.subarray(at, at + 16);
    if (id.every((b) => b === 0)) return null;
    if (!id.equals(VCEK_TABLE_ID)) continue;
    const from = table.readUInt32LE(at + 16), length = table.readUInt32LE(at + 20);
    return length > 0 && from + length <= table.length ? Buffer.from(table.subarray(from, from + length)) : null;
  }
  return null;
}

function inTempDir<T>(fn: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provian-attest-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** Program output goes to files: `-o /dev/stdout` fails under a piped sudo. */
const run = (name: string, args: string[]): void => { execFileSync(name, args, { stdio: 'ignore', timeout: 20_000 }); };

const SOURCES: HardwareSources = {
  quote: (nonceHex, selection, issuers) => tpm2QuoteProvider({ pcrSelection: selection, ...(issuers?.length ? { intermediatePems: [...issuers] } : {}) })(nonceHex),
  pcrs: (selection) => inTempDir((dir) => {
    const out = path.join(dir, 'pcrs.bin');
    run('tpm2_pcrread', [selection, '-o', out]);
    return fs.readFileSync(out);
  }),
  snp: (reportData) => {
    const tsm = readTsmReport(reportData);
    if (tsm) return tsm;
    if (!fs.existsSync('/dev/sev-guest')) return null;
    return inTempDir((dir) => {
      const request = path.join(dir, 'request.bin'), out = path.join(dir, 'report.bin');
      fs.writeFileSync(request, reportData);
      run('snpguest', ['report', out, request, '--vmpl', '0']);
      return { report: fs.readFileSync(out), certificates: null };
    });
  },
  cpu: () => {
    const info = fs.readFileSync('/proc/cpuinfo', 'utf8');
    const family = /^cpu family\s*:\s*(\d+)/m.exec(info)?.[1], model = /^model\s*:\s*(\d+)/m.exec(info)?.[1];
    return family && model ? { family: Number(family), model: Number(model) } : null;
  },
  vcek: async (url) => {
    const res = await guardedFetcher()(url, { signal: AbortSignal.timeout(15_000) });
    return res.ok ? Buffer.from(await res.arrayBuffer()) : null;
  },
  token: (nonceHex, audience) => gcpConfidentialSpaceProvider({ audience })(nonceHex),
};

/** What a source gave, or null with its error kept as a note. */
async function attempt<T>(name: string, notes: string[], fn: () => T | Promise<T>): Promise<T | null> {
  try { return await fn(); } catch (err) { notes.push(`${name}: ${err instanceof Error ? err.message.split('\n')[0].slice(0, 200) : 'failed'}`); return null; }
}

/** A note when the certificate that issued the quoting key's is not in the report. */
function missingIssuer(chain: readonly string[]): string | null {
  const leaf = chain.length === 1 ? parseCertificate(chain[0]) : null;
  if (!leaf) return null;
  return shippedIntermediatesFor('tpm2_quote').some((c) => leaf.checkIssued(c))
    ? 'tpm: the certificate of the key\'s issuer could not be fetched. The checker carries that one, so the report can still be verified'
    : 'tpm: the certificate of the key\'s issuer could not be fetched, and the checker does not carry it, so the report cannot be verified until it is added to tpm.ak_cert_chain';
}

async function collectTpm(src: HardwareSources, nonceHex: string, registers: readonly number[], notes: string[]): Promise<HardwareReport['tpm'] | null> {
  const selection = `sha256:${registers.join(',')}`;
  let slot: HardwareWitnessInput | null = null;
  // A register can change between the quote and the read, so a pair that does not match is taken again.
  for (let tries = 0; tries < 3; tries += 1) {
    const issuers: readonly string[] | undefined = (slot as HardwareWitnessInput | null)?.ak_cert_chain?.slice(1);
    slot = await attempt('tpm', notes, () => src.quote(nonceHex, selection, issuers));
    const quote = slot?.quote ? parseTpmsAttestQuote(Buffer.from(slot.quote, 'base64')) : null;
    if (!slot || !quote || !slot.signature || !slot.ak_public || !slot.ak_cert_chain) {
      notes.push('tpm: no quote. Run as root with tpm2-tools installed. Only a Confidential VM has a key Google certified; a plain Shielded VM has none');
      return null;
    }
    const missing = missingIssuer(slot.ak_cert_chain);
    if (missing) notes.push(missing);
    const part = { quote: slot.quote as string, signature: slot.signature, ak_public: slot.ak_public, ak_cert_chain: slot.ak_cert_chain };
    const raw = await attempt('tpm: PCR values', notes, () => src.pcrs(selection));
    if (!raw || raw.length !== registers.length * PCR_BYTES) { notes.push('tpm: the raw PCR values could not be read, so only their digest is in the report'); return part; }
    const pcrs: PcrValues = { sha256: Object.fromEntries(registers.map((r, i) => [String(r), raw.subarray(i * PCR_BYTES, (i + 1) * PCR_BYTES).toString('hex')])) };
    if (pcrDigestMatches(part, pcrs)) return { ...part, pcrs };
  }
  notes.push('tpm: the PCR values kept changing while they were read, so only their digest is in the report');
  return slot ? { quote: slot.quote as string, signature: slot.signature as string, ak_public: slot.ak_public as string, ak_cert_chain: slot.ak_cert_chain as string[] } : null;
}

async function collectSnp(src: HardwareSources, nonce: Buffer, notes: string[]): Promise<HardwareReport['snp'] | null> {
  const reportData = Buffer.alloc(64);
  nonce.copy(reportData);
  const answer = await attempt('snp', notes, () => src.snp(reportData));
  if (!answer) {
    notes.push('snp: no report. It needs a SEV-SNP machine, root, and Linux 6.7 or later (configfs-tsm) or the snpguest program');
    return null;
  }
  const report = parseSnpReport(answer.report);
  if (!report) { notes.push(`snp: the answer is not a report of ${SNP_REPORT_BYTES} bytes`); return null; }
  const part = { report: answer.report.toString('base64') };
  const given = answer.certificates && vcekFromTable(answer.certificates);
  if (given && parseCertificate(given)) return { ...part, vcek: given.toString('base64') };
  const cpu = report.cpuid ?? (await attempt('snp: processor', notes, () => src.cpu()));
  const product = cpu && amdProductOf(cpu.family, cpu.model);
  const fetched = product ? await attempt('snp: certificate', notes, () => src.vcek(vcekUrl(report, product))) : null;
  if (fetched && parseCertificate(fetched)) return { ...part, vcek: fetched.toString('base64') };
  notes.push('snp: the chip\'s certificate was not found, so the report cannot be verified until it is added as snp.vcek');
  return part;
}

/** The registers to quote, as given or 0 to 7. */
function registersOf(pcrs: readonly number[] | undefined): number[] {
  const list = [...new Set(pcrs ?? [0, 1, 2, 3, 4, 5, 6, 7])].sort((a, b) => a - b);
  if (!list.length || list.some((n) => !Number.isInteger(n) || n < 0 || n > 23)) throw new TypeError('PCRs are numbers from 0 to 23');
  return list;
}

export async function collectHardwareReport(options: CollectHardwareReportOptions): Promise<CollectedHardwareReport> {
  const nonce = attestationNonce(options.nonce), nonceHex = nonce.toString('hex'), registers = registersOf(options.pcrs);
  const src: HardwareSources = { ...SOURCES, ...options.sources };
  const notes: string[] = [];
  const tpm = await collectTpm(src, nonceHex, registers, notes);
  const snp = await collectSnp(src, nonce, notes);
  const token = (await attempt('token', notes, () => src.token(nonceHex, options.audience ?? DEFAULT_ATTEST_AUDIENCE)))?.token ?? null;
  if (!token) notes.push('token: none. Only a Confidential Space container has the launcher that gives one');
  const collected = ([['tpm', tpm], ['snp', snp], ['token', token]] as const).filter(([, v]) => v).map(([k]) => k);
  const report: HardwareReport | null = collected.length === 0 ? null : {
    format: HARDWARE_REPORT_FORMAT, nonce: nonceHex, collected_at_ms: (options.now ?? Date.now)(),
    ...(tpm ? { tpm } : {}), ...(snp ? { snp } : {}), ...(token ? { token } : {}),
  };
  return { report, collected, notes: [...new Set(notes)] };
}
