/**
 * AMD SEV-SNP attestation report, signed by the processor's own key.
 *
 * Layout: "SEV Secure Nested Paging Firmware ABI Specification" (AMD publication 56860), table
 * ATTESTATION_REPORT: 0x4A0 bytes, little-endian, of which the first 0x2A0 are signed with ECDSA P-384
 * over SHA-384. The signature holds r and s as 72-byte little-endian numbers.
 *
 * The signing key is the VCEK: derived inside the chip from its secret and its firmware versions. AMD
 * certifies it (VCEK, issued by the ASK, issued by the ARK), and that certificate names the chip and the
 * firmware versions, which must be the report's own.
 */
import crypto from 'crypto';
import { AMD_TRUST_ANCHORS, parseAmdAnchors, type AmdProduct, type AmdTrustAnchor } from './amd-roots';
import { Checks, expectedMachine, partResult, type HardwareNotChecked, type HardwarePartResult, type PartFacts, type SnpFields, type SnpTcb } from './evidence';
import { findExtensionValue, parseCertificate, readTlv, spkiSha256, verifyChainToPinnedRoot } from './x509';

export const SNP_REPORT_BYTES = 0x4a0;
const SIGNED_BYTES = 0x2a0;
const SIGNATURE_NUMBER_BYTES = 72;
const P384_BYTES = 48;
const ALGO_ECDSA_P384_SHA384 = 1;
/** Versions whose first 0x2A0 bytes are laid out as read here. */
const KNOWN_VERSIONS: ReadonlySet<number> = new Set([2, 3, 4, 5]);

const OID = '1.3.6.1.4.1.3704.1';

export interface SnpReport {
  readonly version: number;
  readonly guestSvn: number;
  readonly policy: bigint;
  readonly vmpl: number;
  readonly signatureAlgo: number;
  /** 0: the chip's own key (VCEK). 1: a key AMD loaded for a cloud (VLEK). 7: not signed. */
  readonly signingKey: number;
  readonly chipIdMasked: boolean;
  readonly reportData: Buffer;
  readonly measurement: Buffer;
  readonly hostData: Buffer;
  readonly reportId: Buffer;
  readonly chipId: Buffer;
  readonly currentTcb: Buffer;
  readonly reportedTcb: Buffer;
  readonly committedTcb: Buffer;
  readonly launchTcb: Buffer;
  /** The processor's CPUID family and model, from version 3 on. */
  readonly cpuid: { readonly family: number; readonly model: number } | null;
  readonly signed: Buffer;
  /** r and s, 48 bytes each, big-endian; null when either is out of range. */
  readonly signature: Buffer | null;
}

function signatureOf(raw: Buffer): Buffer | null {
  const numbers: Buffer[] = [];
  for (let i = 0; i < 2; i += 1) {
    const le = raw.subarray(i * SIGNATURE_NUMBER_BYTES, (i + 1) * SIGNATURE_NUMBER_BYTES);
    if (le.subarray(P384_BYTES).some((b) => b !== 0)) return null;
    numbers.push(Buffer.from(le.subarray(0, P384_BYTES)).reverse());
  }
  return Buffer.concat(numbers);
}

export function parseSnpReport(raw: Buffer): SnpReport | null {
  if (raw.length !== SNP_REPORT_BYTES) return null;
  const at = (from: number, length: number): Buffer => Buffer.from(raw.subarray(from, from + length));
  const version = raw.readUInt32LE(0);
  const signer = raw.readUInt32LE(0x48);
  return {
    version,
    guestSvn: raw.readUInt32LE(0x04),
    policy: raw.readBigUInt64LE(0x08),
    vmpl: raw.readUInt32LE(0x30),
    signatureAlgo: raw.readUInt32LE(0x34),
    currentTcb: at(0x38, 8),
    signingKey: (signer >>> 2) & 7,
    chipIdMasked: (signer & 2) !== 0,
    reportData: at(0x50, 64),
    measurement: at(0x90, 48),
    hostData: at(0xc0, 32),
    reportId: at(0x140, 32),
    reportedTcb: at(0x180, 8),
    cpuid: version >= 3 ? { family: raw[0x188], model: raw[0x189] } : null,
    chipId: at(0x1a0, 64),
    committedTcb: at(0x1e0, 8),
    launchTcb: at(0x1f0, 8),
    signed: at(0, SIGNED_BYTES),
    signature: signatureOf(raw.subarray(SIGNED_BYTES)),
  };
}

/** The generation a CPUID family and model belong to, or null. */
export function amdProductOf(family: number, model: number): AmdProduct | null {
  if (family === 0x19) {
    if (model <= 0x0f) return 'Milan';
    if ((model >= 0x10 && model <= 0x1f) || (model >= 0xa0 && model <= 0xaf)) return 'Genoa';
  }
  if (family === 0x1a && model <= 0x1f) return 'Turin';
  return null;
}

/** The versions in a TCB_VERSION. Turin moved them and added one. */
export function snpTcbOf(raw: Buffer, product: AmdProduct | null): SnpTcb {
  return product === 'Turin'
    ? { fmc: raw[0], boot_loader: raw[1], tee: raw[2], snp: raw[3], microcode: raw[7] }
    : { boot_loader: raw[0], tee: raw[1], snp: raw[6], microcode: raw[7] };
}

const tcbText = (t: SnpTcb): string => `${t.fmc === undefined ? '' : `fmc ${t.fmc}, `}boot loader ${t.boot_loader}, tee ${t.tee}, snp ${t.snp}, microcode ${t.microcode}`;

/** A small DER INTEGER extension of a chip's certificate, or null. */
function versionExtension(der: Buffer, id: string): number | null {
  const value = findExtensionValue(der, `${OID}.${id}`);
  const tlv = value && readTlv(value, 0);
  if (!value || !tlv || tlv.tag !== 0x02 || tlv.end !== value.length || tlv.length < 1 || tlv.length > 2) return null;
  const n = value.readUIntBE(tlv.start, tlv.length);
  return n <= 255 ? n : null;
}

/** The firmware versions AMD wrote into the chip's certificate, or null when one is missing. */
function certifiedTcb(der: Buffer, product: AmdProduct): SnpTcb | null {
  const [boot_loader, tee, snp, microcode] = ['3.1', '3.2', '3.3', '3.8'].map((id) => versionExtension(der, id));
  const fmc = product === 'Turin' ? versionExtension(der, '3.9') : undefined;
  if (boot_loader === null || tee === null || snp === null || microcode === null || fmc === null) return null;
  return { boot_loader, tee, snp, microcode, ...(fmc === undefined ? {} : { fmc }) };
}

/** Whether the certificate is for this chip. Turin's id is 8 bytes, and the report pads it with zeros. */
function sameChip(der: Buffer, chipId: Buffer): boolean {
  const id = findExtensionValue(der, `${OID}.4`);
  if (!id || (id.length !== 64 && id.length !== 8) || id.every((b) => b === 0)) return false;
  return chipId.subarray(0, id.length).equals(id) && chipId.subarray(id.length).every((b) => b === 0);
}

/** Where AMD serves the certificate of the chip that signed a report. */
export function vcekUrl(report: SnpReport, product: AmdProduct): string {
  const t = snpTcbOf(report.reportedTcb, product);
  const id = product === 'Turin' ? report.chipId.subarray(0, 8) : report.chipId;
  const two = (n: number): string => String(n).padStart(2, '0');
  const versions = [...(t.fmc === undefined ? [] : [`fmcSPL=${two(t.fmc)}`]), `blSPL=${two(t.boot_loader)}`, `teeSPL=${two(t.tee)}`, `snpSPL=${two(t.snp)}`, `ucodeSPL=${two(t.microcode)}`];
  return `https://kdsintf.amd.com/vcek/v1/${product}/${id.toString('hex')}?${versions.join('&')}`;
}

const NOT_CHECKED: readonly HardwareNotChecked[] = [
  expectedMachine('The processor\'s id (machine.chip_id) was'),
  { item: 'certificate_revocation', why: 'AMD\'s revocation list was not fetched' },
  { item: 'firmware_freshness', why: 'whether the firmware versions (snp.tcb) are the newest, or new enough, was not judged' },
  { item: 'measurement_policy', why: 'the launch measurement (snp.measurement) was not compared with an expected value' },
];

export function verifySnpReport(
  input: { readonly report: Buffer | null; readonly vcek: unknown },
  ctx: { readonly nonce: Buffer; readonly nowMs: number; readonly anchors?: readonly AmdTrustAnchor[] },
): HardwarePartResult {
  const checks = new Checks(), own = ctx.anchors !== undefined;
  const notChecked: HardwareNotChecked[] = [...NOT_CHECKED];
  const done = (facts: PartFacts = {}): HardwarePartResult => partResult({
    kind: 'amd_sev_snp', platform: 'AMD SEV-SNP virtual machine',
    signed_by: own ? 'the processor\'s own key (VCEK), certified by the root you named' : 'AMD: the processor\'s own key (VCEK)',
  }, checks, notChecked, facts);

  const r = input.report && parseSnpReport(input.report);
  if (!r) { checks.add('report_format', false, `not a SEV-SNP report of ${SNP_REPORT_BYTES} bytes`); return done(); }
  const readable = KNOWN_VERSIONS.has(r.version) && r.signatureAlgo === ALGO_ECDSA_P384_SHA384;
  checks.add('report_format', readable, readable ? `version ${r.version}, ECDSA P-384 with SHA-384` : `version ${r.version} with signature algorithm ${r.signatureAlgo} is not supported`);
  checks.add('signing_key', r.signingKey === 0, r.signingKey === 0 ? 'signed with the chip\'s own key (VCEK)'
    : r.signingKey === 1 ? 'signed with a key loaded for a cloud provider (VLEK), which is not supported' : 'the report names no supported signing key');

  const vcek = parseCertificate(input.vcek);
  let product: AmdProduct | null = null;
  let root: string | undefined;
  if (!vcek) checks.add('certificate_chain', false, 'the chip\'s certificate (VCEK) is missing or unreadable');
  else {
    const none = 'no AMD root is given';
    let why = none;
    for (const a of parseAmdAnchors(ctx.anchors ?? AMD_TRUST_ANCHORS)) {
      const chain = verifyChainToPinnedRoot(vcek, [a.ask], [a.ark], ctx.nowMs);
      // Exactly VCEK, ASK, ARK. A certificate the root signed directly is another kind of key.
      if (chain.ok && chain.depth === 2) { product = a.product; root = chain.rootFingerprint ?? undefined; break; }
      // The generation that did issue it says why it fails; the others only say it is not theirs.
      if (why === none || vcek.checkIssued(a.ask)) why = chain.ok ? 'not issued by the intermediate' : chain.reason;
    }
    checks.add('certificate_chain', product !== null, product ? `VCEK, ASK, ARK-${product}: reaches ${own ? 'the root you named' : 'the pinned AMD root'}` : why);
  }

  if (vcek && product) {
    const masked = r.chipIdMasked || r.chipId.every((b) => b === 0);
    const chip = !masked && sameChip(vcek.raw, r.chipId);
    checks.add('chip_id', chip, masked ? 'the report hides the chip\'s id, so its certificate cannot be matched to it' : chip ? 'the certificate is for the chip named in the report' : 'the certificate is for another chip');
    const certified = certifiedTcb(vcek.raw, product), reported = snpTcbOf(r.reportedTcb, product);
    const same = certified !== null && tcbText(certified) === tcbText(reported);
    checks.add('certified_firmware', same, same ? `the certificate is for the reported versions (${tcbText(reported)})`
      : certified ? `the certificate is for ${tcbText(certified)}; the report says ${tcbText(reported)}` : 'the certificate does not name its firmware versions');
  }

  let signed = false;
  const key = vcek?.publicKey;
  const p384 = key?.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'secp384r1';
  if (key && p384 && r.signature) {
    try { signed = crypto.verify('sha384', r.signed, { key, dsaEncoding: 'ieee-p1363' }, r.signature); } catch { signed = false; }
  }
  checks.add('signature', signed, signed ? 'the report is signed by the certified key' : 'the signature does not match the report and the chip\'s certificate');

  const expected = Buffer.alloc(64);
  ctx.nonce.copy(expected);
  const fresh = r.reportData.equals(expected);
  checks.add('nonce', fresh, fresh ? 'report_data is your nonce, followed by zeros' : 'report_data is not your nonce');

  const bit = (n: bigint): boolean => ((r.policy >> n) & 1n) === 1n;
  const debug = bit(19n);
  checks.add('debug_disabled', !debug, debug ? 'the guest policy lets the host read this machine\'s memory (debug)' : 'the guest policy forbids debugging');
  if (bit(18n)) notChecked.push({ item: 'migration_agent', why: 'the guest policy lets a migration agent move this machine and its keys to another host. Whether one is attached, and which, was not judged' });
  notChecked.push({ item: 'privilege_level', why: `the report was asked for at privilege level (VMPL) ${r.vmpl} of 0 to 3; 0 is the most trusted. Which one should ask is your policy to apply` });

  // Without a certificate to name the generation, the processor's own family and model say how to read the versions.
  const layout = product ?? (r.cpuid && amdProductOf(r.cpuid.family, r.cpuid.model));
  const tcb = (raw: Buffer): SnpTcb => snpTcbOf(raw, layout);
  const snp: SnpFields = {
    report_version: r.version, product, measurement: r.measurement.toString('hex'), host_data: r.hostData.toString('hex'),
    report_id: r.reportId.toString('hex'), guest_svn: r.guestSvn, vmpl: r.vmpl,
    policy: {
      raw: `0x${r.policy.toString(16)}`, debug_allowed: debug, migration_agent_allowed: bit(18n), smt_allowed: bit(16n), single_socket_only: bit(20n),
      abi_major: Number((r.policy >> 8n) & 0xffn), abi_minor: Number(r.policy & 0xffn),
    },
    tcb: { reported: tcb(r.reportedTcb), current: tcb(r.currentTcb), committed: tcb(r.committedTcb), launch: tcb(r.launchTcb) },
  };
  return done({
    snp, machine: { chip_id: r.chipId.toString('hex') },
    ...(root ? { root_fingerprint: root } : {}), ...(vcek ? { signer_key_sha256: spkiSha256(vcek) } : {}),
  });
}
