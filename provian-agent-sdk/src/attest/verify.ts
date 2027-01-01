/**
 * verifyHardwareReport — check a report a machine's hardware (or its cloud) signed over your nonce.
 *
 * Anyone can run it: no account, no Provian server. Three kinds of report, alone or together in one file:
 *   - a TPM 2.0 quote whose key Google certified (a Compute Engine Confidential VM's vTPM);
 *   - an attestation token from Google's Confidential Computing service;
 *   - an AMD SEV-SNP report, signed by the processor's own key.
 *
 * The TPM and token verifiers are the relay's own files, kept byte-identical
 * (`scripts/check-attest-parity.sh`). This module asks them for the verdict and adds what a reader needs:
 * every check with its reason, the machine named in the certificate, and a list of what was not checked.
 * It also refuses more than the relay does. Tokens: another audience, a debug image, hardware that is not
 * confidential, or any time past the expiry (the relay allows 5 minutes). Quotes: a SHA-1 signature, no
 * boot register, a machine Google does not call a production one, or raw PCR values that do not hash to
 * the quoted digest.
 *
 * It fails closed: anything missing, unreadable or unknown is a failed check, never a pass. It proves what
 * the machine is and that it answered your nonce. It says nothing about the work done on it.
 */
import crypto from 'crypto';
import { guardedFetcher } from '../guarded-fetch';
import type { HostResolver } from '../egress-guard';
import { Checks, expectedMachine, isRecord, partResult, strictBase64, type HardwareMachine, type HardwareNotChecked, type HardwarePartKind, type HardwarePartResult, type HardwareReportVerification, type HardwareTrust, type PartFacts, type TokenFields } from './evidence';
import { verifyGcpConfidential } from './gcp-confidential';
import { gceIdentityOf } from './gce-identity';
import { decodeJwt, str } from './jwt';
import { GCP_CONFIDENTIAL_ISSUER, rootsForScheme, shippedIntermediatesFor } from './roots';
import { verifySnpReport } from './snp';
import { parseTpmsAttestQuote, parseTpmtPublic, parseTpmtSignature, verifyTpm2Quote } from './tpm2';
import type { HardwareVerifyContext, HardwareWitnessInput } from './types';
import { findExtensionValue, parseCertificate, readTlv, spkiSha256, spkiSha256OfKey, verifyChainToPinnedRoot } from './x509';

export const HARDWARE_REPORT_FORMAT = 'provian.hardware-report.v1';
/** The audience `provian attest` asks Google's token for, and the one expected here unless you name another. */
export const DEFAULT_ATTEST_AUDIENCE = 'provian-attest';

/** The raw PCR values, by hash and register: `{ sha256: { '0': '<hex>' } }`. */
export type PcrValues = Readonly<Record<string, Readonly<Record<string, string>>>>;

/** What `provian attest` writes. At least one of `tpm`, `snp` and `token`. */
export interface HardwareReport {
  readonly format: typeof HARDWARE_REPORT_FORMAT;
  /** The nonce it answers, hex. Only a note: the one you pass to the check is the one that counts. */
  readonly nonce: string;
  readonly collected_at_ms: number;
  readonly tpm?: {
    readonly quote: string;
    readonly signature: string;
    readonly ak_public: string;
    readonly ak_cert_chain: readonly string[];
    readonly pcrs?: PcrValues;
  };
  readonly snp?: {
    /** The 1184-byte report, base64. */
    readonly report: string;
    /** The chip's certificate (VCEK), base64 DER or PEM. */
    readonly vcek?: string;
  };
  readonly token?: string;
}

/** A PE's `hardware_witness` slot is accepted too, with the PCR values beside it when you have them. */
export type HardwareReportInput = HardwareReport | (HardwareWitnessInput & { readonly pcrs?: PcrValues });

export interface VerifyHardwareReportOptions {
  /** The nonce YOU chose: 16 to 32 bytes, as hex or bytes. A report is only fresh against a nonce its maker could not know before. */
  readonly nonce: string | Uint8Array;
  /** The time to check certificates and tokens at, in ms. Default: now. */
  readonly now?: number;
  /** Who the token must be for. Default: `provian-attest`. */
  readonly audience?: string;
  readonly trust?: HardwareTrust;
  /** Used for Google's signing keys only (token reports), through the SDK's egress guard. */
  readonly fetch?: typeof globalThis.fetch;
  readonly resolveHost?: HostResolver;
}

/** The longest report read, as JSON text. */
export const MAX_REPORT_CHARS = 1 << 20;
const FETCH_TIMEOUT_MS = 10_000;
/** The registers a PC's firmware and boot measure into. 16 and 23 can be reset by any program. */
const BOOT_REGISTERS: ReadonlySet<string> = new Set(['0', '1', '2', '3', '4', '5', '6', '7']);
const PCR_BYTES: Readonly<Record<string, number>> = { sha1: 20, sha256: 32, sha384: 48, sha512: 64 };
const CONFIDENTIAL_HARDWARE: ReadonlySet<string> = new Set(['GCP_AMD_SEV', 'GCP_AMD_SEV_ES', 'GCP_AMD_SEV_SNP', 'GCP_INTEL_TDX']);

/** A nonce as bytes. Throws: a nonce that cannot be read is the caller's mistake, not the report's. */
export function attestationNonce(nonce: string | Uint8Array): Buffer {
  const bytes = typeof nonce === 'string' ? (/^(?:[0-9a-f]{2})+$/i.test(nonce) ? Buffer.from(nonce, 'hex') : null) : Buffer.from(nonce);
  if (!bytes || bytes.length < 16 || bytes.length > 32) throw new TypeError('the nonce must be 16 to 32 bytes: 32 to 64 hex characters');
  return bytes;
}

/** The registers of `sha256:0,1,2;sha384:0`. */
function quotedRegisters(selection: string): Array<{ bank: string; registers: string[] }> {
  return selection.split(';').filter(Boolean).map((s) => ({ bank: s.slice(0, s.indexOf(':')), registers: s.slice(s.indexOf(':') + 1).split(',').filter(Boolean) }));
}

/** The digest a TPM quotes over these values, or why they cannot give one. */
function digestOfPcrs(selection: string, hash: string, values: unknown): { digest: Buffer; values: PcrValues } | { error: string } {
  if (!isRecord(values)) return { error: 'the PCR values are not readable' };
  const quoted = quotedRegisters(selection), h = crypto.createHash(hash);
  const kept: Record<string, Record<string, string>> = Object.create(null) as Record<string, Record<string, string>>;
  for (const { bank, registers } of quoted) {
    const given = values[bank];
    if (!isRecord(given)) return { error: `no ${bank} values were given` };
    const stray = Object.keys(given).find((k) => !registers.includes(k));
    if (stray !== undefined) return { error: `a value is given for ${bank} PCR ${stray.slice(0, 20)}, which was not quoted` };
    kept[bank] = {};
    for (const r of registers) {
      const v = given[r];
      if (typeof v !== 'string' || !/^[0-9a-f]+$/i.test(v) || v.length !== PCR_BYTES[bank] * 2) return { error: `the value of ${bank} PCR ${r} is missing or malformed` };
      h.update(Buffer.from(v, 'hex'));
      kept[bank][r] = v.toLowerCase();
    }
  }
  const stray = Object.keys(values).find((k) => !quoted.some((q) => q.bank === k));
  return stray !== undefined ? { error: `values are given for ${stray.slice(0, 20)}, which was not quoted` } : { digest: h.digest(), values: kept };
}

/** Whether raw PCR values are the ones a quote signed. The quote itself is not verified here. */
export function pcrDigestMatches(tpm: { readonly quote: string; readonly signature: string }, pcrs: PcrValues): boolean {
  const quoteRaw = strictBase64(tpm.quote), sigRaw = strictBase64(tpm.signature);
  const quote = quoteRaw && parseTpmsAttestQuote(quoteRaw), sig = sigRaw && parseTpmtSignature(sigRaw);
  const got = quote && sig ? digestOfPcrs(quote.pcrSelection, sig.hash, pcrs) : null;
  return quote !== null && got !== null && 'digest' in got && got.digest.equals(quote.pcrDigest);
}

/** Whether the certificate names a machine that counts. Null: nothing to judge, under a root of the caller's own. */
export function machineIdentityCheck(identity: HardwareMachine | null | 'malformed', ownRoot: boolean): { ok: boolean; detail: string } | null {
  if (identity === 'malformed') return { ok: false, detail: 'the machine named in the certificate could not be read' };
  if (identity === null) return ownRoot ? null : { ok: false, detail: 'the certificate does not name a machine' };
  if (identity.production === false) return { ok: false, detail: 'Google marks this machine as not production' };
  if (identity.production === undefined && !ownRoot) return { ok: false, detail: 'the certificate does not say that this is a production machine' };
  return { ok: true, detail: `${identity.instance_name}, project ${identity.project_id}, ${identity.zone}` };
}

/** Whether a certificate's key may sign data: key usage, where the certificate names any, must include digitalSignature. */
function maySign(der: Buffer): boolean {
  const value = findExtensionValue(der, '2.5.29.15');
  if (!value) return true;
  const bits = readTlv(value, 0);
  return bits !== null && bits.tag === 0x03 && bits.length >= 2 && (value[bits.start + 1] & 0x80) !== 0;
}

function verifyTpm(input: Record<string, unknown>, nonce: Buffer, nowMs: number, trust: HardwareTrust): HardwarePartResult {
  const checks = new Checks();
  const notChecked: HardwareNotChecked[] = [
    expectedMachine('The project and instance (machine) were'),
    { item: 'certificate_revocation', why: 'Google\'s revocation list was not fetched' },
    { item: 'firmware_freshness', why: 'the quote carries a TPM firmware version; whether it is the newest was not judged' },
    { item: 'pcr_policy', why: 'the PCRs were not compared with expected values: that is your policy to apply' },
    { item: 'event_log', why: 'the boot event log, which explains what each PCR measured, is not part of the report' },
  ];
  const own = trust.tpmRoots !== undefined;
  const base = {
    kind: 'tpm2_quote' as const,
    platform: own ? 'TPM 2.0' : 'Google Compute Engine virtual machine (vTPM)',
    signed_by: own ? 'the certificate authority you named' : 'Google: a virtual TPM key certified by Google\'s EK/AK CA, not by the chip maker',
  };
  const done = (facts: PartFacts = {}): HardwarePartResult => partResult(base, checks, notChecked, facts);

  const quoteRaw = strictBase64(input.quote), sigRaw = strictBase64(input.signature), akRaw = strictBase64(input.ak_public);
  const chain = Array.isArray(input.ak_cert_chain) && input.ak_cert_chain.length > 0 && input.ak_cert_chain.length <= 8 ? input.ak_cert_chain : null;
  const quote = quoteRaw && parseTpmsAttestQuote(quoteRaw), sig = sigRaw && parseTpmtSignature(sigRaw), ak = akRaw && parseTpmtPublic(akRaw);
  const certs = chain?.map((c) => parseCertificate(c)) ?? [];
  const leaf = certs[0];
  const unreadable = [[quote, 'quote'], [sig, 'signature'], [ak, 'public key'], [leaf && !certs.includes(null), 'certificate chain']].filter(([v]) => !v).map(([, name]) => name);
  if (!checks.add('report_format', unreadable.length === 0, unreadable.length ? `missing or malformed: ${unreadable.join(', ')}` : 'a TPM 2.0 quote') || !quoteRaw || !quote || !sig || !ak || !leaf) return done();

  const roots = own ? (trust.tpmRoots ?? []).map((p) => parseCertificate(p)).filter((c): c is crypto.X509Certificate => c !== null) : rootsForScheme('tpm2_quote', {});
  const intermediates = [...certs.slice(1).filter((c): c is crypto.X509Certificate => c !== null), ...(own ? [] : shippedIntermediatesFor('tpm2_quote'))];
  const path = verifyChainToPinnedRoot(leaf, intermediates, roots, nowMs);
  const signer = maySign(leaf.raw);
  checks.add('certificate_chain', path.ok && signer, path.ok && !signer ? 'the certificate is for a key that may not sign' : path.ok ? `reaches the ${own ? 'root you named' : 'pinned Google EK/AK CA Root'} in ${path.depth} step${path.depth === 1 ? '' : 's'}` : path.reason);
  const match = spkiSha256OfKey(ak.key) === spkiSha256(leaf);
  checks.add('key_match', match, match ? 'the quoting key is the certified key' : 'the quoting key is not the key in the certificate');

  let signed = false;
  try {
    // With the key from the certificate, so this check stands by itself.
    signed = sig.alg === 'rsassa'
      ? crypto.verify(sig.hash, quoteRaw, { key: leaf.publicKey, padding: crypto.constants.RSA_PKCS1_PADDING }, sig.raw)
      : crypto.verify(sig.hash, quoteRaw, { key: leaf.publicKey, dsaEncoding: 'der' }, sig.der);
  } catch { signed = false; }
  const strong = sig.hash !== 'sha1';
  checks.add('signature', signed && strong, !strong ? 'signed over SHA-1, which is not accepted' : signed ? `${sig.alg} with ${sig.hash}, by the certified key` : 'the signature does not match the quote and the certificate');
  const fresh = quote.extraData.equals(nonce);
  checks.add('nonce', fresh, fresh ? 'the quote carries your nonce' : 'the quote carries another nonce');

  const quoted = quotedRegisters(quote.pcrSelection).flatMap((q) => q.registers);
  const boot = quoted.some((r) => BOOT_REGISTERS.has(r));
  checks.add('pcr_selection', boot, boot ? `quotes ${quote.pcrSelection}` : quoted.length ? 'quotes none of the boot registers, 0 to 7' : 'quotes no PCR');
  let values: PcrValues | undefined;
  if (input.pcrs === undefined) notChecked.push({ item: 'pcr_values', why: 'the raw PCR values were not given, so only their digest is known' });
  else {
    const got = digestOfPcrs(quote.pcrSelection, sig.hash, input.pcrs);
    const same = 'digest' in got && got.digest.equals(quote.pcrDigest);
    checks.add('pcr_values', same, 'error' in got ? got.error : same ? 'the given values hash to the quoted digest' : 'the given values do not hash to the quoted digest');
    if (same && 'values' in got) values = got.values;
  }

  // What a certificate says counts only once its chain holds.
  const identity = path.ok ? gceIdentityOf(leaf.raw) : null;
  if (path.ok) {
    const named = machineIdentityCheck(identity, own);
    if (named) checks.add('machine_identity', named.ok, named.detail);
    else notChecked.push({ item: 'machine_identity', why: 'the certificate does not name a machine' });
  }

  // The relay's own verifier, over the same bytes. It must agree.
  const ctx: HardwareVerifyContext = { bindingNonce: nonce, actorKeyFingerprints: new Set(), nowMs, ...(own ? { rootsOverride: { tpm2_quote: roots } } : {}) };
  const verdict = verifyTpm2Quote({ scheme: 'tpm2_quote', quote: input.quote as string, signature: input.signature as string, ak_public: input.ak_public as string, ak_cert_chain: chain as string[] }, ctx);
  if (!verdict.admitted && checks.ok) checks.add('relay_verifier', false, verdict.reason);

  return done({
    ...(identity && identity !== 'malformed' ? { machine: identity } : {}),
    pcrs: { selection: quote.pcrSelection, digest: `${sig.hash}:${quote.pcrDigest.toString('hex')}`, ...(values ? { values } : {}) },
    ...(path.rootFingerprint ? { root_fingerprint: path.rootFingerprint } : {}),
    signer_key_sha256: spkiSha256(leaf),
  });
}

/** A token's time in ms, or null when it is not one a date can hold. */
const seconds = (v: unknown): number | null => (typeof v === 'number' && Math.abs(v * 1000) <= 8.64e15 ? v * 1000 : null);

async function verifyToken(raw: unknown, nonce: Buffer, nowMs: number, audience: string, fetchImpl: HardwareVerifyContext['fetch']): Promise<HardwarePartResult> {
  const checks = new Checks();
  const notChecked: HardwareNotChecked[] = [
    expectedMachine('The project and instance (machine) were'),
    { item: 'hardware_evidence', why: 'Google checked the machine\'s own evidence and says so in the token; the evidence itself is not in it' },
    { item: 'image_policy', why: 'the container image digest (token.image_digest) was not compared with an expected value' },
    { item: 'support_status', why: 'whether Google still supports this image version was not judged' },
  ];
  const base = { kind: 'gcp_confidential_token' as const, signed_by: 'Google: its Confidential Computing attestation service' };
  const done = (platform: string, facts: PartFacts = {}): HardwarePartResult => partResult({ ...base, platform }, checks, notChecked, facts);
  const token = typeof raw === 'string' && raw.length <= 64 * 1024 ? raw.trim() : '';
  const jwt = token ? decodeJwt(token) : null;
  if (!checks.add('report_format', jwt !== null, jwt ? 'a signed token' : 'not a token') || !jwt) return done('Google Confidential Computing');
  const p = jwt.payload;
  const issued = p.iss === GCP_CONFIDENTIAL_ISSUER;
  checks.add('issuer', issued, issued ? GCP_CONFIDENTIAL_ISSUER : 'not issued by Google\'s attestation service');

  const verdict = await verifyGcpConfidential({ scheme: 'gcp_confidential_space', token }, { bindingNonce: nonce, actorKeyFingerprints: new Set(), nowMs, clockMs: Date.now(), fetch: fetchImpl });
  const signed = verdict.reason === 'verified' || verdict.reason === 'nonce_not_bound';
  const KEYS: Readonly<Record<string, string>> = {
    jwks_discovery_failed: 'Google\'s signing keys could not be found', jwks_unavailable: 'Google\'s signing keys could not be read',
    signing_key_unknown: 'signed with a key Google does not publish (now)', signature_invalid: 'the signature does not match Google\'s key',
  };
  checks.add('signature', signed, signed ? 'signed with a key Google publishes' : KEYS[verdict.reason] ?? `not reached: ${verdict.reason}`);
  // Stricter than the relay, which allows for a few minutes of clock difference.
  const expires = seconds(p.exp), from = seconds(p.nbf);
  const live = expires !== null && nowMs < expires && (from === null || nowMs >= from - 300_000);
  checks.add('validity', live, live ? `valid until ${new Date(expires).toISOString()}` : 'the token is not valid at this time');
  const fresh = verdict.reason === 'verified';
  checks.add('nonce', fresh, fresh ? 'the token carries your nonce' : signed ? 'the token does not carry your nonce' : 'not reached: the signature was not verified');
  const meant = p.aud === audience || (Array.isArray(p.aud) && p.aud.length === 1 && p.aud[0] === audience);
  checks.add('audience', meant, meant ? `meant for ${audience}` : `meant for ${typeof p.aud === 'string' ? p.aud.slice(0, 200) : 'nobody named'}, not ${audience}`);
  const off = p.dbgstat === 'disabled-since-boot';
  checks.add('debug_disabled', off, off ? 'debugging was off since the machine started' : p.dbgstat === undefined ? 'the token does not say that debugging is off' : 'a debug image: its operator can change what it runs');
  const model = str(p.hwmodel);
  const confidential = model !== null && CONFIDENTIAL_HARDWARE.has(model);
  checks.add('hardware', confidential, confidential ? model : model ? `${model.slice(0, 60)} is not confidential hardware known here` : 'the token names no hardware');

  if (p.secboot !== true) notChecked.push({ item: 'secure_boot', why: p.secboot === false ? 'the token says that secure boot was off. That is not refused: it is your policy to apply' : 'the token does not say whether secure boot was on' });

  const sub = (v: unknown, k: string): Record<string, unknown> => (isRecord(v) && isRecord(v[k]) ? v[k] : {});
  const gce = sub(p.submods, 'gce'), software = str(p.swname);
  const named: Array<[keyof HardwareMachine, string | null]> = [['project_id', str(gce.project_id)], ['project_number', str(gce.project_number)], ['zone', str(gce.zone)], ['instance_id', str(gce.instance_id)], ['instance_name', str(gce.instance_name)]];
  const fields: TokenFields = {
    issued_at_ms: seconds(p.iat), expires_at_ms: expires, audience: str(p.aud), hardware_model: model, software,
    software_version: str(p.swversion) ?? (Array.isArray(p.swversion) ? str(p.swversion[0]) : null),
    secure_boot: typeof p.secboot === 'boolean' ? p.secboot : null, image_digest: str(sub(p.submods, 'container').image_digest),
  };
  if (!named.some(([, v]) => v !== null)) notChecked.push({ item: 'machine_identity', why: 'the token does not name a machine' });
  return done(software === 'CONFIDENTIAL_SPACE' ? 'Google Confidential Space' : 'Google Confidential VM', {
    machine: Object.fromEntries(named.filter(([, v]) => v !== null)) as HardwareMachine, token: fields,
    ...(verdict.fields ? { signer_key_sha256: verdict.fields.signer_key_sha256 } : {}),
  });
}

/** The fields of a `hardware_witness` slot, by its scheme. */
const WITNESS_FIELDS: ReadonlyMap<string, readonly string[]> = new Map([
  ['tpm2_quote', ['scheme', 'nonce_binding', 'quote', 'signature', 'ak_public', 'ak_cert_chain', 'pcrs']],
  ['gcp_confidential_space', ['scheme', 'nonce_binding', 'token']],
]);
/** What a slot of one scheme must not hold: a part that would go unchecked. */
const SIGNED_PARTS = ['format', 'tpm', 'snp', 'token', 'quote'];
const keysOutside = (report: Record<string, unknown>, known: readonly string[]): string[] => Object.keys(report).filter((k) => !known.includes(k)).map((k) => k.slice(0, 40));

/** What a report of the checker's own format holds in each part. */
const PART_FIELDS = { tpm: ['quote', 'signature', 'ak_public', 'ak_cert_chain', 'pcrs'], snp: ['report', 'vcek'] } as const;

/** A file's parts, or why it holds none. */
function partsOf(report: unknown): { tpm?: Record<string, unknown>; snp?: Record<string, unknown>; token?: unknown; unread: string[] } | { error: string } {
  if (!isRecord(report)) return { error: 'the report is not a JSON object' };
  if (report.scheme !== undefined) {
    if (typeof report.scheme !== 'string') return { error: 'the scheme is not text' };
    const fields = WITNESS_FIELDS.get(report.scheme);
    if (!fields) return { error: `reports of the kind ${report.scheme.slice(0, 40)} are not verified here` };
    const other = SIGNED_PARTS.find((k) => k in report && !fields.includes(k));
    if (other) return { error: `a report with the scheme ${report.scheme} can't hold ${other} too` };
    const unread = keysOutside(report, fields);
    return report.scheme === 'tpm2_quote' ? { tpm: report, unread } : { token: report.token ?? null, unread };
  }
  if (report.format !== HARDWARE_REPORT_FORMAT) return { error: `the format is not ${HARDWARE_REPORT_FORMAT}` };
  const unread = keysOutside(report, ['format', 'nonce', 'collected_at_ms', 'tpm', 'snp', 'token']);
  for (const part of ['tpm', 'snp'] as const) if (isRecord(report[part])) unread.push(...keysOutside(report[part], PART_FIELDS[part]).map((k) => `${part}.${k}`));
  if (report.tpm === undefined && report.snp === undefined && report.token === undefined) return { error: 'the report holds nothing signed' };
  return {
    ...(report.tpm === undefined ? {} : { tpm: isRecord(report.tpm) ? report.tpm : {} }),
    ...(report.snp === undefined ? {} : { snp: isRecord(report.snp) ? report.snp : {} }),
    ...(report.token === undefined ? {} : { token: report.token }), unread,
  };
}

/** The report as the plain JSON a file would hold, or why it can't be read. */
function plainJson(report: unknown): { value: unknown } | { error: string } {
  let text: string | undefined;
  try { text = JSON.stringify(report); } catch { text = undefined; }
  if (text === undefined) return { error: 'the report is not JSON' };
  return text.length > MAX_REPORT_CHARS ? { error: 'the report is too large to be a hardware report' } : { value: JSON.parse(text) as unknown };
}

/** One part's result. A part no verifier could get through (a key of an unknown kind, say) is a failed part. */
async function partOrFailed(kind: HardwarePartKind, platform: string, check: () => HardwarePartResult | Promise<HardwarePartResult>): Promise<HardwarePartResult> {
  try { return await check(); } catch {
    return { kind, platform, signed_by: 'nobody: the report could not be read', verified: false, checks: [{ check: 'report_format', ok: false, detail: 'the report holds something that could not be read' }], not_checked: [] };
  }
}

/**
 * Check a report against the nonce you chose. Never throws for a bad report, only for a nonce or a time
 * that cannot be read. `verified` is true only when every check of every part passed.
 */
export async function verifyHardwareReport(report: HardwareReportInput | unknown, options: VerifyHardwareReportOptions): Promise<HardwareReportVerification> {
  const nonce = attestationNonce(options.nonce), nowMs = options.now ?? Date.now(), trust = options.trust ?? {};
  if (!Number.isFinite(nowMs)) throw new TypeError('now must be a time in milliseconds');
  const result = (reason: string, parts: readonly HardwarePartResult[], notChecked: readonly HardwareNotChecked[]): HardwareReportVerification => ({
    verified: parts.length > 0 && parts.every((p) => p.verified), reason, nonce: nonce.toString('hex'), checked_at_ms: nowMs, parts, not_checked: notChecked,
  });
  const plain = plainJson(report);
  const given = 'error' in plain ? plain : partsOf(plain.value);
  if ('error' in given) return result(given.error, [], []);

  const get = guardedFetcher(options.fetch, options.resolveHost);
  const parts: HardwarePartResult[] = [];
  const { tpm, snp, token } = given;
  if (tpm) parts.push(await partOrFailed('tpm2_quote', 'TPM 2.0', () => verifyTpm(tpm, nonce, nowMs, trust)));
  if (snp) parts.push(await partOrFailed('amd_sev_snp', 'AMD SEV-SNP virtual machine', () => verifySnpReport({ report: strictBase64(snp.report), vcek: snp.vcek }, { nonce, nowMs, anchors: trust.amdRoots })));
  if (token !== undefined) parts.push(await partOrFailed('gcp_confidential_token', 'Google Confidential Computing', () => verifyToken(token, nonce, nowMs, options.audience ?? DEFAULT_ATTEST_AUDIENCE, (url) => get(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }))));

  const notChecked: HardwareNotChecked[] = [
    { item: 'work', why: 'a report says what the machine is. It does not say what ran on it, or that any work was good' },
    ...(parts.length > 1 ? [{ item: 'same_machine', why: 'each part answers your nonce by itself; nothing in them proves they come from one machine' }] : []),
    ...given.unread.map((k) => ({ item: k, why: 'not a part this version knows' })),
  ];
  const failed = parts.flatMap((p) => p.checks.filter((c) => !c.ok).map((c) => `${p.kind}: ${c.check}: ${c.detail}`))[0];
  return result(failed ?? 'verified', parts, notChecked);
}
