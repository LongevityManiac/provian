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
 * It also refuses more than the relay does: a token for another audience or from a debug image, a quote
 * signed over SHA-1, raw PCR values that do not hash to the quoted digest.
 *
 * It fails closed: anything missing, unreadable or unknown is a failed check, never a pass. It proves what
 * the machine is and that it answered your nonce. It says nothing about the work done on it.
 */
import crypto from 'crypto';
import { guardedFetcher } from '../guarded-fetch';
import type { HostResolver } from '../egress-guard';
import { Checks, isRecord, strictBase64, type HardwareMachine, type HardwareNotChecked, type HardwarePartResult, type HardwareReportVerification, type HardwareTrust, type TokenFields } from './evidence';
import { verifyGcpConfidential } from './gcp-confidential';
import { gceIdentityOf } from './gce-identity';
import { decodeJwt, str } from './jwt';
import { GCP_CONFIDENTIAL_ISSUER, rootsForScheme, shippedIntermediatesFor } from './roots';
import { verifySnpReport } from './snp';
import { parseTpmsAttestQuote, parseTpmtPublic, parseTpmtSignature, verifyTpm2Quote } from './tpm2';
import type { HardwareVerifyContext, HardwareWitnessInput } from './types';
import { parseCertificate, spkiSha256, spkiSha256OfKey, verifyChainToPinnedRoot } from './x509';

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

const FETCH_TIMEOUT_MS = 10_000;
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

function verifyTpm(input: Record<string, unknown>, nonce: Buffer, nowMs: number, trust: HardwareTrust): HardwarePartResult {
  const checks = new Checks();
  const notChecked: HardwareNotChecked[] = [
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
  const done = (extra: Partial<HardwarePartResult> = {}): HardwarePartResult => ({ ...base, ...extra, verified: checks.ok, checks: checks.list, not_checked: notChecked });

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
  checks.add('certificate_chain', path.ok, path.ok ? `reaches the ${own ? 'root you named' : 'pinned Google EK/AK CA Root'} in ${path.depth} step${path.depth === 1 ? '' : 's'}` : path.reason);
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

  const registers = quotedRegisters(quote.pcrSelection).reduce((n, q) => n + q.registers.length, 0);
  checks.add('pcr_selection', registers > 0, registers > 0 ? `quotes ${quote.pcrSelection}` : 'quotes no PCR');
  let values: PcrValues | undefined;
  if (input.pcrs === undefined) notChecked.push({ item: 'pcr_values', why: 'the raw PCR values were not given, so only their digest is known' });
  else {
    const got = digestOfPcrs(quote.pcrSelection, sig.hash, input.pcrs);
    const same = 'digest' in got && got.digest.equals(quote.pcrDigest);
    checks.add('pcr_values', same, 'error' in got ? got.error : same ? 'the given values hash to the quoted digest' : 'the given values do not hash to the quoted digest');
    if (same && 'values' in got) values = got.values;
  }

  const identity = gceIdentityOf(leaf.raw);
  if (identity === null) notChecked.push({ item: 'machine_identity', why: 'the certificate does not name a machine' });
  else {
    const named = identity !== 'malformed' && identity.production !== false;
    checks.add('machine_identity', named, identity === 'malformed' ? 'the machine named in the certificate could not be read'
      : named ? `${identity.instance_name}, project ${identity.project_id}, ${identity.zone}` : 'Google marks this machine as not production');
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

const seconds = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v * 1000 : null);

async function verifyToken(raw: unknown, nonce: Buffer, nowMs: number, audience: string, fetchImpl: HardwareVerifyContext['fetch']): Promise<HardwarePartResult> {
  const checks = new Checks();
  const notChecked: readonly HardwareNotChecked[] = [
    { item: 'hardware_evidence', why: 'Google checked the machine\'s own evidence and says so in the token; the evidence itself is not in it' },
    { item: 'image_policy', why: 'the container image digest is given under token.image_digest; it was not compared with an expected value' },
    { item: 'support_status', why: 'whether Google still supports this image version was not judged' },
  ];
  const base = { kind: 'gcp_confidential_token' as const, signed_by: 'Google: its Confidential Computing attestation service' };
  const done = (platform: string, extra: Partial<HardwarePartResult> = {}): HardwarePartResult => ({ ...base, platform, ...extra, verified: checks.ok, checks: checks.list, not_checked: notChecked });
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

  const sub = (v: unknown, k: string): Record<string, unknown> => (isRecord(v) && isRecord(v[k]) ? v[k] : {});
  const gce = sub(p.submods, 'gce'), software = str(p.swname);
  const named: Array<[keyof HardwareMachine, string | null]> = [['project_id', str(gce.project_id)], ['project_number', str(gce.project_number)], ['zone', str(gce.zone)], ['instance_id', str(gce.instance_id)], ['instance_name', str(gce.instance_name)]];
  const fields: TokenFields = {
    issued_at_ms: seconds(p.iat), expires_at_ms: expires, audience: str(p.aud), hardware_model: model, software,
    software_version: str(p.swversion) ?? (Array.isArray(p.swversion) ? str(p.swversion[0]) : null),
    secure_boot: typeof p.secboot === 'boolean' ? p.secboot : null, image_digest: str(sub(p.submods, 'container').image_digest),
  };
  return done(software === 'CONFIDENTIAL_SPACE' ? 'Google Confidential Space' : 'Google Confidential VM', {
    machine: Object.fromEntries(named.filter(([, v]) => v !== null)) as HardwareMachine, token: fields,
    ...(verdict.fields ? { signer_key_sha256: verdict.fields.signer_key_sha256 } : {}),
  });
}

/** A file's parts, or why it holds none. */
function partsOf(report: unknown): { tpm?: Record<string, unknown>; snp?: Record<string, unknown>; token?: unknown; unread: string[] } | { error: string } {
  if (!isRecord(report)) return { error: 'the report is not a JSON object' };
  if (report.scheme !== undefined) {
    if (report.scheme === 'tpm2_quote') return { tpm: report, unread: [] };
    if (report.scheme === 'gcp_confidential_space') return { token: report.token ?? null, unread: [] };
    return { error: `reports of the kind ${String(report.scheme).slice(0, 40)} are not verified here` };
  }
  if (report.format !== HARDWARE_REPORT_FORMAT) return { error: `the format is not ${HARDWARE_REPORT_FORMAT}` };
  const known = ['format', 'nonce', 'collected_at_ms', 'tpm', 'snp', 'token'];
  const unread = Object.keys(report).filter((k) => !known.includes(k)).map((k) => k.slice(0, 40));
  if (report.tpm === undefined && report.snp === undefined && report.token === undefined) return { error: 'the report holds nothing signed' };
  return {
    ...(report.tpm === undefined ? {} : { tpm: isRecord(report.tpm) ? report.tpm : {} }),
    ...(report.snp === undefined ? {} : { snp: isRecord(report.snp) ? report.snp : {} }),
    ...(report.token === undefined ? {} : { token: report.token }), unread,
  };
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
  const given = partsOf(report);
  if ('error' in given) return result(given.error, [], []);

  const get = guardedFetcher(options.fetch, options.resolveHost);
  const parts: HardwarePartResult[] = [];
  if (given.tpm) parts.push(verifyTpm(given.tpm, nonce, nowMs, trust));
  if (given.snp) parts.push(verifySnpReport({ report: strictBase64(given.snp.report), vcek: given.snp.vcek }, { nonce, nowMs, anchors: trust.amdRoots }));
  if (given.token !== undefined) parts.push(await verifyToken(given.token, nonce, nowMs, options.audience ?? DEFAULT_ATTEST_AUDIENCE, (url) => get(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })));

  const notChecked: HardwareNotChecked[] = [
    { item: 'work', why: 'a report says what the machine is. It does not say what ran on it, or that any work was good' },
    ...(parts.length > 1 ? [{ item: 'same_machine', why: 'each part answers your nonce by itself; nothing in them proves they come from one machine' }] : []),
    ...given.unread.map((k) => ({ item: k, why: 'not a part this version knows' })),
  ];
  const failed = parts.flatMap((p) => p.checks.filter((c) => !c.ok).map((c) => `${p.kind}: ${c.check}: ${c.detail}`))[0];
  return result(failed ?? 'verified', parts, notChecked);
}
