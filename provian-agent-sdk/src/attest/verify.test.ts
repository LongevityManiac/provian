/**
 * verifyHardwareReport, on two real reports (a Google Confidential VM's TPM quote, a Milan processor's
 * SEV-SNP report) and on made-up machines for the cases no real sample covers. Every check has a case
 * that fails it and it alone, from a report that passes otherwise.
 */
import crypto from 'crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AMD_ROOT_FINGERPRINTS, AMD_TRUST_ANCHORS, DEFAULT_ATTEST_AUDIENCE, verifyHardwareReport, type HardwareReportVerification, type VerifyHardwareReportOptions } from './index';
import { parseAmdAnchors } from './amd-roots';
import * as gce from './gce-cvm-ak-sample.test-support';
import { resetGcpDiscoveryForTests } from './gcp-confidential';
import { gceIdentityOf } from './gce-identity';
import { machineIdentityCheck, MAX_REPORT_CHARS } from './verify';
import { resetJwksCacheForTests } from './jwt';
import { GCP_CONFIDENTIAL_ISSUER, pinnedRootsFor, shippedIntermediatesFor } from './roots';
import * as snp from './snp-report-sample.test-support';
import { amdProductOf, parseSnpReport, snpTcbOf, vcekUrl } from './snp';
import { googleToken, makeCert, snpReport, snpWorld, tpmQuote, vcekExtensions, withTempDir, type SnpParts, type SnpWorld, type TestCert } from './synthetic.test-support';
import { certFingerprintSha256, parseCertificate, verifyChainToPinnedRoot } from './x509';

const FORMAT = 'provian.hardware-report.v1';
const NONCE = crypto.createHash('sha256').update('a nonce').digest();
const failures = (r: HardwareReportVerification): string[] => r.parts.flatMap((p) => p.checks.filter((c) => !c.ok).map((c) => c.check));
const flip = (b64: string, at: number): string => { const b = Buffer.from(b64, 'base64'); b[at] ^= 1; return b.toString('base64'); };

const tmp = withTempDir();
let world: SnpWorld;
beforeAll(() => { world = snpWorld(tmp.dir); });
afterAll(() => tmp.remove());

describe('a real quote from a Google Confidential VM', () => {
  const tpm = { quote: gce.GCE_CVM_QUOTE_B64, signature: gce.GCE_CVM_SIGNATURE_B64, ak_public: gce.GCE_CVM_AK_PUBLIC_TPMT_B64, ak_cert_chain: [gce.GCE_CVM_AK_LEAF_PEM, gce.GCE_CVM_AK_ISSUER_PEM] };
  const opts = { nonce: gce.GCE_CVM_BINDING_NONCE_HEX, now: gce.GCE_CVM_SAMPLE_NOW_MS };
  const check = (part: Record<string, unknown>, o: Partial<VerifyHardwareReportOptions> = {}): Promise<HardwareReportVerification> => verifyHardwareReport({ format: FORMAT, tpm: { ...tpm, ...part } }, { ...opts, ...o });

  it('is verified, and names the machine Google certified', async () => {
    const r = await check({});
    expect(r).toMatchObject({ verified: true, reason: 'verified' });
    expect(r.parts[0]).toMatchObject({
      kind: 'tpm2_quote', platform: 'Google Compute Engine virtual machine (vTPM)',
      machine: { project_id: 'provian-ai', project_number: '185909722463', zone: 'us-central1-b', instance_id: '1337250517445149647', instance_name: 'provian-tpm-proof', production: true },
      pcrs: { selection: 'sha256:0,1,2,3,4,5,6,7' },
    });
    expect(r.parts[0].not_checked.map((n) => n.item)).toEqual(['expected_machine', 'certificate_revocation', 'firmware_freshness', 'pcr_policy', 'event_log', 'pcr_values']);
    expect(r.not_checked.map((n) => n.item)).toEqual(['work']);
  });

  it('names no machine, registers or key when any check fails', async () => {
    const r = await check({}, { nonce: 'ab'.repeat(32) });
    for (const fact of ['machine', 'pcrs', 'root_fingerprint', 'signer_key_sha256']) expect(r.parts[0]).not.toHaveProperty(fact);
    // A machine in a certificate nobody vouches for is not repeated in a check's words either.
    expect(JSON.stringify(await check({}, { trust: { tpmRoots: [world.ark.pem] } }))).not.toContain('provian-tpm-proof');
  });

  it('is verified as a PE\'s hardware_witness slot, and with only its leaf certificate', async () => {
    expect((await verifyHardwareReport({ scheme: 'tpm2_quote', nonce_binding: 'body_sha256', ...tpm }, opts)).verified).toBe(true);
    expect((await check({ ak_cert_chain: [gce.GCE_CVM_AK_LEAF_PEM] })).verified).toBe(true);
  });

  it.each<[string, () => Promise<HardwareReportVerification>, string[]]>([
    ['another nonce', () => check({}, { nonce: 'ab'.repeat(32) }), ['nonce']],
    ['a changed quote', () => check({ quote: flip(tpm.quote, Buffer.from(tpm.quote, 'base64').length - 1) }), ['signature']],
    ['a changed signature', () => check({ signature: flip(tpm.signature, 40) }), ['signature']],
    ['a time after the certificate', () => check({}, { now: Date.UTC(2150, 0, 1) }), ['certificate_chain']],
    ['another root', () => check({}, { trust: { tpmRoots: [world.ark.pem] } }), ['certificate_chain']],
    ['no root at all', () => check({}, { trust: { tpmRoots: [] } }), ['certificate_chain']],
    ['PCR values that are not the quoted ones', () => check({ pcrs: { sha256: Object.fromEntries([0, 1, 2, 3, 4, 5, 6, 7].map((n) => [n, '00'.repeat(32)])) } }), ['pcr_values']],
    ['a missing signature', () => check({ signature: undefined }), ['report_format']],
    ['text that is not base64', () => check({ quote: `${tpm.quote}!` }), ['report_format']],
    ['an unreadable certificate beside the good ones', () => check({ ak_cert_chain: [...tpm.ak_cert_chain, 'nonsense'] }), ['report_format']],
  ])('is refused with %s', async (_name, run, want) => {
    const r = await run();
    expect(r.verified).toBe(false);
    expect(failures(r)).toEqual(want);
  });

  it('is refused when the quoting key is not the certified one', async () => {
    const other = makeCert(tmp.dir, 'other-ak', 'prime256v1', null);
    expect(failures(await check({ ak_public: tpmQuote(other.key, NONCE, { 0: '00'.repeat(32) }).ak_public }))).toEqual(['key_match']);
  });
});

describe('a TPM quote with its raw PCR values', () => {
  let root: TestCert, ak: TestCert;
  const values = { 0: '11'.repeat(32), 4: '22'.repeat(32), 7: '33'.repeat(32) };
  beforeAll(() => { root = makeCert(tmp.dir, 'tpm-root', 'secp384r1', null); ak = makeCert(tmp.dir, 'ak', 'prime256v1', root); });
  const check = (pcrs: unknown, quoteOpts: Parameters<typeof tpmQuote>[3] = {}, quoted: Record<string, string> = values, nonce = NONCE): Promise<HardwareReportVerification> =>
    verifyHardwareReport({ format: FORMAT, tpm: { ...tpmQuote(ak.key, nonce, quoted, quoteOpts), ak_cert_chain: [ak.pem], pcrs } }, { nonce: NONCE, trust: { tpmRoots: [root.pem] } });

  it('is verified when they hash to the quoted digest, and hands them back', async () => {
    const r = await check({ sha256: values });
    expect(r.reason).toBe('verified');
    expect(r.parts[0].pcrs?.values).toEqual({ sha256: values });
    // A certificate from elsewhere names no machine, and that is said.
    expect(r.parts[0].not_checked.map((n) => n.item)).toContain('machine_identity');
    expect(r.parts[0].platform).toBe('TPM 2.0');
  });

  it.each<[string, unknown]>([
    ['one value changed', { sha256: { ...values, 7: '34'.repeat(32) } }],
    ['one value missing', { sha256: { 0: values[0], 4: values[4] } }],
    ['a value for a register that was not quoted', { sha256: { ...values, 9: '44'.repeat(32) } }],
    ['a bank that was not quoted', { sha256: values, sha1: { 0: '00'.repeat(20) } }],
    ['a value of the wrong length', { sha256: { ...values, 0: '11' } }],
    ['a list', [values]],
    ['null', null],
  ])('is refused with %s', async (_name, pcrs) => {
    const r = await check(pcrs);
    expect(failures(r)).toEqual(['pcr_values']);
    expect(r.parts[0].pcrs?.values).toBeUndefined();
  });

  it('is refused when it quotes no boot register: a program can reset 16 and 23', async () => {
    const r = await check(undefined, {}, { 16: '00'.repeat(32), 23: '00'.repeat(32) });
    expect(failures(r)).toEqual(['pcr_selection']);
    expect((await check(undefined, {}, { 7: '00'.repeat(32), 23: '00'.repeat(32) })).verified).toBe(true);
  });

  it('is refused when signed over SHA-1, or when it quotes nothing', async () => {
    expect(failures(await check(undefined, { hash: 'sha1' }))).toEqual(['signature']);
    expect(failures(await check(undefined, {}, {}))).toEqual(['pcr_selection']);
  });

  it('is refused when the TPM did not make it itself, or it attests something other than registers', async () => {
    // A key that may sign outside data would sign these bytes too: only the TPM's own structures start with its mark.
    expect(failures(await check(undefined, { magic: 0x00544347 }))).toEqual(['report_format']);
    expect(failures(await check(undefined, { type: 0x8017 }))).toEqual(['report_format']);
  });

  it('is refused unless it carries the whole nonce and nothing else', async () => {
    const last = Buffer.from(NONCE); last[31] ^= 1;
    for (const nonce of [last, NONCE.subarray(0, 31), NONCE.subarray(0, 16), Buffer.concat([NONCE, Buffer.from([0])]), Buffer.alloc(0)]) {
      expect(failures(await check(undefined, {}, values, nonce))).toEqual(['nonce']);
    }
  });
});

describe('the machine in Google\'s certificate', () => {
  const OID = '1.3.6.1.4.1.11129.2.1.21';
  const tlv = (tag: number, value: Buffer): Buffer => Buffer.concat([Buffer.from([tag, value.length]), value]);
  const identity = (production: number): Buffer => tlv(0x30, Buffer.concat([
    tlv(0x0c, Buffer.from('zone-a')), tlv(2, Buffer.from([7])), tlv(0x0c, Buffer.from('proj')), tlv(2, Buffer.from([9])), tlv(0x0c, Buffer.from('vm')),
    tlv(0xa0, tlv(0x30, Buffer.concat([tlv(0xa0, tlv(2, Buffer.from([0]))), tlv(0xa1, tlv(1, Buffer.from([production])))]))),
  ]));
  it('must be a production machine, and must be readable', async () => {
    const root = makeCert(tmp.dir, 'id-root', 'secp384r1', null);
    const run = async (name: string, ext: Buffer): Promise<string[]> => {
      const ak = makeCert(tmp.dir, name, 'prime256v1', root, { [OID]: ext });
      return failures(await verifyHardwareReport({ format: FORMAT, tpm: { ...tpmQuote(ak.key, NONCE, { 0: '00'.repeat(32) }), ak_cert_chain: [ak.pem] } }, { nonce: NONCE, trust: { tpmRoots: [root.pem] } }));
    };
    expect(await run('id-good', identity(0xff))).toEqual([]);
    expect(await run('id-test', identity(0))).toEqual(['machine_identity']);
    expect(await run('id-bad', tlv(0x30, tlv(0x0c, Buffer.from('zone-a'))))).toEqual(['machine_identity']);
    expect(gceIdentityOf(parseCertificate(root.pem)!.raw)).toBeNull();
  });

  it('is required under Google\'s root, and called a production one in so many words', () => {
    const vm = { project_id: 'p', project_number: '1', zone: 'z', instance_id: '2', instance_name: 'vm' };
    expect(machineIdentityCheck({ ...vm, production: true }, false)).toEqual({ ok: true, detail: 'vm, project p, z' });
    for (const named of [null, 'malformed', vm, { ...vm, production: false }] as const) expect(machineIdentityCheck(named, false)).toMatchObject({ ok: false });
    // Under a root of the caller's own there may be nothing to read.
    expect(machineIdentityCheck(null, true)).toBeNull();
    expect(machineIdentityCheck(vm, true)).toMatchObject({ ok: true });
    // The real certificate says all of it.
    expect(machineIdentityCheck(gceIdentityOf(parseCertificate(gce.GCE_CVM_AK_LEAF_PEM)!.raw), false)).toMatchObject({ ok: true });
  });

  it('with a number longer than 64 bits is not read, so a made-up one costs no time', () => {
    const root = makeCert(tmp.dir, 'big-root', 'secp384r1', null);
    const withId = (n: Buffer): Buffer => tlv(0x30, Buffer.concat([tlv(0x0c, Buffer.from('z')), tlv(2, n), tlv(0x0c, Buffer.from('p')), tlv(2, Buffer.from([9])), tlv(0x0c, Buffer.from('vm'))]));
    const read = (name: string, n: Buffer): unknown => gceIdentityOf(parseCertificate(makeCert(tmp.dir, name, 'prime256v1', root, { [OID]: withId(n) }).pem)!.raw);
    expect(read('id-max', Buffer.concat([Buffer.from([0]), Buffer.alloc(8, 0xff)]))).toMatchObject({ project_number: '18446744073709551615' });
    expect(read('id-big', Buffer.alloc(10, 1))).toBe('malformed');
  });
});

describe('who may issue a certificate', () => {
  const leafOf = (c: TestCert) => parseCertificate(c.pem)!;
  const quoteFrom = (leaf: TestCert, chain: TestCert[], root: TestCert): Promise<HardwareReportVerification> => verifyHardwareReport(
    { format: FORMAT, tpm: { ...tpmQuote(leaf.key, NONCE, { 0: '00'.repeat(32) }), ak_cert_chain: [leaf, ...chain].map((c) => c.pem) } }, { nonce: NONCE, trust: { tpmRoots: [root.pem] } });

  it('is a CA: a certified signing key cannot certify another', async () => {
    const root = makeCert(tmp.dir, 'ca-root', 'secp384r1', null);
    const ak = makeCert(tmp.dir, 'ca-ak', 'prime256v1', root, {}, { basic: 'CA:FALSE' });
    const forged = makeCert(tmp.dir, 'ca-forged', 'prime256v1', ak, {}, { basic: 'CA:FALSE' });
    const r = await quoteFrom(forged, [ak], root);
    expect(failures(r)).toEqual(['certificate_chain']);
    expect(r.reason).toContain('issuer_is_not_a_ca');
    const ca = makeCert(tmp.dir, 'ca-inter', 'secp384r1', root, {}, { basic: 'CA:TRUE', usage: 'keyCertSign' });
    expect((await quoteFrom(makeCert(tmp.dir, 'ca-good', 'prime256v1', ca, {}, { basic: 'CA:FALSE', usage: 'digitalSignature' }), [ca], root)).verified).toBe(true);
  });

  it('keeps to its path length', () => {
    const root = makeCert(tmp.dir, 'pl-root', 'secp384r1', null);
    const last = makeCert(tmp.dir, 'pl-0', 'secp384r1', root, {}, { basic: 'CA:TRUE,pathlen:0' }), more = makeCert(tmp.dir, 'pl-1', 'secp384r1', root, {}, { basic: 'CA:TRUE,pathlen:1' });
    const chain = (top: TestCert, name: string) => {
      const mid = makeCert(tmp.dir, `${name}-mid`, 'secp384r1', top), leaf = makeCert(tmp.dir, `${name}-leaf`, 'prime256v1', mid, {}, { basic: 'CA:FALSE' });
      return verifyChainToPinnedRoot(leafOf(leaf), [leafOf(mid), leafOf(top)], [leafOf(root)], Date.now());
    };
    expect(chain(last, 'pl-a')).toMatchObject({ ok: false, reason: 'issuer_path_length_exceeded' });
    expect(chain(more, 'pl-b')).toMatchObject({ ok: true, depth: 3 });
    expect(verifyChainToPinnedRoot(leafOf(makeCert(tmp.dir, 'pl-direct', 'prime256v1', last)), [leafOf(last)], [leafOf(root)], Date.now())).toMatchObject({ ok: true, depth: 2 });
  });

  const DAY = 86_400_000;
  const ca = (name: string, issuer: TestCert | null, as: Parameters<typeof makeCert>[5] = {}): TestCert => makeCert(tmp.dir, name, 'secp384r1', issuer, {}, { basic: 'CA:TRUE', ...as });
  const end = (name: string, issuer: TestCert): TestCert => makeCert(tmp.dir, name, 'prime256v1', issuer, {}, { basic: 'CA:FALSE' });
  const reach = (leaf: TestCert, mids: TestCert[], root: TestCert, at = Date.now()) => verifyChainToPinnedRoot(leafOf(leaf), mids.map(leafOf), [leafOf(root)], at);

  it('signed it: a root or an intermediate of the same name and another key did not', () => {
    const root = ca('sg-root', null), impostor = ca('sg-root-2', null, { subject: 'sg-root' });
    expect(reach(end('sg-a', root), [], root)).toMatchObject({ ok: true, depth: 1 });
    expect(reach(end('sg-b', impostor), [], root)).toMatchObject({ ok: false, reason: 'chain_does_not_reach_pinned_root' });
    const mid = ca('sg-mid', root), fake = ca('sg-mid-2', impostor, { subject: 'sg-mid' });
    expect(reach(end('sg-c', mid), [mid], root)).toMatchObject({ ok: true, depth: 2 });
    expect(reach(end('sg-d', fake), [mid], root)).toMatchObject({ ok: false, reason: 'chain_does_not_reach_pinned_root' });
  });

  it('is valid itself at that time, whether intermediate or root', () => {
    const root = ca('va-root', null), mid = ca('va-mid', root, { days: 2 }), leaf = end('va-leaf', mid), later = Date.now() + 5 * DAY;
    expect(reach(leaf, [mid], root)).toMatchObject({ ok: true });
    expect(reach(leaf, [mid], root, later)).toMatchObject({ ok: false, reason: 'intermediate_not_valid_now' });
    const brief = ca('va-brief', null, { days: 2 }), direct = end('va-direct', brief);
    expect(reach(direct, [], brief)).toMatchObject({ ok: true });
    expect(reach(direct, [], brief, later)).toMatchObject({ ok: false, reason: 'root_not_valid_now' });
  });

  it('is at most eight certificates from the root', () => {
    const root = ca('dp-root', null), mids: TestCert[] = [];
    for (let n = 0; n < 9; n += 1) mids.push(ca(`dp-${n}`, mids[n - 1] ?? root));
    expect(reach(end('dp-a', mids[7]), mids, root)).toMatchObject({ ok: true, depth: 9 });
    expect(reach(end('dp-b', mids[8]), mids, root)).toMatchObject({ ok: false, reason: 'chain_too_deep' });
  });

  it('may have moved to a new key by a certificate issued to itself, which its path length does not count', () => {
    const root = ca('si-root', null), old = ca('si-old', root, { basic: 'CA:TRUE,pathlen:0', subject: 'si-ca' }), moved = ca('si-new', old, { basic: 'CA:TRUE,pathlen:0', subject: 'si-ca' });
    expect(reach(end('si-leaf', moved), [old, moved], root)).toMatchObject({ ok: true, depth: 3 });
  });

  it('a key certified only to decrypt may not sign a quote', async () => {
    const root = makeCert(tmp.dir, 'ku-root', 'secp384r1', null);
    const r = await quoteFrom(makeCert(tmp.dir, 'ku-ek', 'prime256v1', root, {}, { basic: 'CA:FALSE', usage: 'keyEncipherment' }), [], root);
    expect(r.reason).toContain('may not sign');
  });

  it('still takes the real chains: Google\'s by either intermediate it ships, and AMD\'s', () => {
    const leaf = parseCertificate(gce.GCE_CVM_AK_LEAF_PEM)!, at = gce.GCE_CVM_SAMPLE_NOW_MS, roots = pinnedRootsFor('tpm2_quote');
    for (const pool of [[parseCertificate(gce.GCE_CVM_AK_ISSUER_PEM)!], [...shippedIntermediatesFor('tpm2_quote')]]) expect(verifyChainToPinnedRoot(leaf, pool, roots, at)).toMatchObject({ ok: true, depth: 2 });
    for (const c of shippedIntermediatesFor('tpm2_quote')) expect(c.ca).toBe(true);
    const milan = parseAmdAnchors(AMD_TRUST_ANCHORS)[0];
    expect(verifyChainToPinnedRoot(parseCertificate(snp.SNP_VCEK_B64)!, [milan.ask], [milan.ark], snp.SNP_SAMPLE_NOW_MS)).toMatchObject({ ok: true, depth: 2 });
    for (const a of parseAmdAnchors(AMD_TRUST_ANCHORS)) expect([a.ark.ca, a.ask.ca]).toEqual([true, true]);
  });
});

describe('a real SEV-SNP report from a Milan processor', () => {
  const opts = { nonce: snp.SNP_NONCE_HEX, now: snp.SNP_SAMPLE_NOW_MS };
  const check = (part: Record<string, unknown> = {}, o: Partial<VerifyHardwareReportOptions> = {}): Promise<HardwareReportVerification> => verifyHardwareReport({ format: FORMAT, snp: { report: snp.SNP_REPORT_B64, vcek: snp.SNP_VCEK_B64, ...part } }, { ...opts, ...o });

  it('passes every check but one: its policy allows debugging, so it is refused', async () => {
    const r = await check();
    expect(r.verified).toBe(false);
    expect(r.parts[0].checks.map((c) => c.check)).toEqual(['report_format', 'signing_key', 'certificate_chain', 'chip_id', 'certified_firmware', 'signature', 'nonce', 'debug_disabled']);
    expect(failures(r)).toEqual(['debug_disabled']);
    // What a refused report claims is not handed on as if it were checked.
    for (const fact of ['snp', 'machine', 'root_fingerprint', 'signer_key_sha256']) expect(r.parts[0]).not.toHaveProperty(fact);
    const parsed = parseSnpReport(Buffer.from(snp.SNP_REPORT_B64, 'base64'))!;
    expect(parsed.measurement.toString('hex')).toBe('b07af9620f3b839b47996422ddec6058338951d984e312115131ea82705eaf5b6bdf8a9ece31a5a608eb0cf2e4872b01');
    expect([parsed.vmpl, snpTcbOf(parsed.reportedTcb, 'Milan')]).toEqual([0, { boot_loader: 2, tee: 0, snp: 5, microcode: 68 }]);
  });

  it.each<[string, () => Promise<HardwareReportVerification>, string[]]>([
    ['a changed measurement', () => check({ report: flip(snp.SNP_REPORT_B64, 0x90) }), ['signature', 'debug_disabled']],
    ['the debug bit cleared after signing', () => check({ report: (() => { const b = Buffer.from(snp.SNP_REPORT_B64, 'base64'); b[0x0a] &= ~0x08; return b.toString('base64'); })() }), ['signature']],
    ['another nonce', () => check({}, { nonce: 'ab'.repeat(32) }), ['nonce', 'debug_disabled']],
    ['no certificate', () => check({ vcek: undefined }), ['certificate_chain', 'signature', 'debug_disabled']],
    ['a time before the certificate', () => check({}, { now: Date.UTC(2021, 0, 1) }), ['certificate_chain', 'debug_disabled']],
  ])('is refused with %s', async (_name, run, want) => { expect(failures(await run())).toEqual(want); });

  it('is at the address AMD serves its certificate from', () => {
    const r = parseSnpReport(Buffer.from(snp.SNP_REPORT_B64, 'base64'))!;
    expect(vcekUrl(r, 'Milan')).toBe('https://kdsintf.amd.com/vcek/v1/Milan/3ac3fe21e13fb0990eb28a802e3fb6a29483a6b0753590c951bdd3b8e53786184ca39e359669a2b76a1936776b564ea464cdce40c05f63c9b610c5068b006b5d?blSPL=02&teeSPL=00&snpSPL=05&ucodeSPL=68');
  });
});

describe('an SEV-SNP report from a made-up chip', () => {
  const check = (p: Partial<SnpParts> = {}, o: { vcek?: string; key?: crypto.KeyObject } = {}): Promise<HardwareReportVerification> => verifyHardwareReport(
    { format: FORMAT, snp: { report: snpReport({ nonce: NONCE, chipId: world.chipId, tcb: world.tcb, ...p }, o.key ?? world.vcek.key).toString('base64'), vcek: o.vcek ?? world.vcek.pem } },
    { nonce: NONCE, trust: { amdRoots: [world.anchor] } },
  );

  it('is verified when everything holds', async () => {
    const r = await check();
    expect(r.reason).toBe('verified');
    expect(r.parts[0].snp).toMatchObject({ policy: { debug_allowed: false }, tcb: { reported: { boot_loader: 4, tee: 0, snp: 24, microcode: 219 } } });
    expect(r.parts[0].not_checked.map((n) => n.item)).toEqual(['expected_machine', 'certificate_revocation', 'firmware_freshness', 'measurement_policy', 'privilege_level']);
    // The caller's own root is not called AMD's.
    expect(r.parts[0].signed_by).toBe('the processor\'s own key (VCEK), certified by the root you named');
    expect(r.parts[0].checks.find((c) => c.check === 'certificate_chain')?.detail).toBe('VCEK, ASK, ARK-Milan: reaches the root you named');
  });

  it('says so when its policy allows a migration agent', async () => {
    const r = await check({ policy: 0x30000n | (1n << 18n) });
    expect(r.verified).toBe(true);
    expect(r.parts[0].not_checked.map((n) => n.item)).toContain('migration_agent');
  });

  it('is refused by the real AMD roots', async () => {
    const report = snpReport({ nonce: NONCE, chipId: world.chipId, tcb: world.tcb }, world.vcek.key).toString('base64');
    expect(failures(await verifyHardwareReport({ format: FORMAT, snp: { report, vcek: world.vcek.pem } }, { nonce: NONCE }))).toEqual(['certificate_chain']);
  });

  it.each<[string, Partial<SnpParts>, string[]]>([
    ['debugging allowed', { policy: 0x30000n | (1n << 19n) }, ['debug_disabled']],
    ['another chip\'s id', { chipId: Buffer.alloc(64, 7) }, ['chip_id']],
    ['the chip\'s id hidden', { chipId: Buffer.alloc(64), signer: 2 }, ['chip_id']],
    ['firmware its certificate does not name', { tcb: Buffer.from([3, 0, 0, 0, 0, 0, 24, 219]) }, ['certified_firmware']],
    ['a cloud\'s loaded key', { signer: 1 << 2 }, ['signing_key']],
    ['an unknown version', { version: 9 }, ['report_format']],
    ['another algorithm', { algo: 2 }, ['report_format']],
    ['a nonce followed by something else', { nonce: Buffer.concat([NONCE, Buffer.from([1])]) }, ['nonce']],
  ])('is refused with %s', async (_name, parts, want) => { expect(failures(await check(parts))).toEqual(want); });

  it('is refused when it says that the chip\'s id is hidden, whatever id it shows, or shows none', async () => {
    const r = await check({ signer: 2 });
    expect(failures(r)).toEqual(['chip_id']);
    const none = await check({ chipId: Buffer.alloc(64) });
    for (const hidden of [r, none]) expect(hidden.reason).toContain('hides the chip\'s id');
  });

  it('is refused when the certified key is not of the kind a processor has', async () => {
    // A signature of the same size, by a key on another curve.
    const odd = makeCert(tmp.dir, 'odd-curve', 'brainpoolP384r1', world.ask, vcekExtensions(world.chipId, { bl: 4, tee: 0, snp: 24, ucode: 219 }));
    expect(failures(await check({}, { vcek: odd.pem, key: odd.key }))).toEqual(['signature']);
  });

  it('is refused when its certificate comes from the root and not the intermediate, or the key is another', async () => {
    const direct = makeCert(tmp.dir, 'direct', 'secp384r1', world.ark, vcekExtensions(world.chipId, { bl: 4, tee: 0, snp: 24, ucode: 219 }));
    expect(failures(await check({}, { vcek: direct.pem, key: direct.key }))).toEqual(['certificate_chain']);
    expect(failures(await check({}, { key: direct.key }))).toEqual(['signature']);
  });

  it('reads Turin\'s versions and 8-byte chip id', async () => {
    const id = Buffer.from('0102030405060708', 'hex'), chipId = Buffer.concat([id, Buffer.alloc(56)]), tcb = Buffer.from([1, 2, 3, 4, 0, 0, 0, 5]);
    const vcek = makeCert(tmp.dir, 'turin', 'secp384r1', world.ask, vcekExtensions(id, { fmc: 1, bl: 2, tee: 3, snp: 4, ucode: 5 }));
    const run = (c: Buffer): Promise<HardwareReportVerification> => verifyHardwareReport(
      { format: FORMAT, snp: { report: snpReport({ nonce: NONCE, chipId: c, tcb, cpuid: [0x1a, 2] }, vcek.key).toString('base64'), vcek: vcek.pem } },
      { nonce: NONCE, trust: { amdRoots: [{ ...world.anchor, product: 'Turin' }] } },
    );
    const r = await run(chipId);
    expect(r.reason).toBe('verified');
    expect(r.parts[0].snp?.tcb.reported).toEqual({ fmc: 1, boot_loader: 2, tee: 3, snp: 4, microcode: 5 });
    expect(failures(await run(Buffer.concat([id, Buffer.alloc(56, 1)])))).toEqual(['chip_id']);
    expect(vcekUrl(parseSnpReport(snpReport({ nonce: NONCE, chipId, tcb }, vcek.key))!, 'Turin')).toBe('https://kdsintf.amd.com/vcek/v1/Turin/0102030405060708?fmcSPL=01&blSPL=02&teeSPL=03&snpSPL=04&ucodeSPL=05');
    expect(snpTcbOf(tcb, 'Milan')).toEqual({ boot_loader: 1, tee: 2, snp: 0, microcode: 5 });
  });
});

describe('the pinned AMD certificates', () => {
  it('have the fingerprints written beside them, and each ASK chains to its ARK', () => {
    const anchors = parseAmdAnchors(AMD_TRUST_ANCHORS);
    expect(anchors.map((a) => a.product)).toEqual(['Milan', 'Genoa', 'Turin']);
    for (const a of anchors) {
      expect({ ark: certFingerprintSha256(a.ark), ask: certFingerprintSha256(a.ask) }).toEqual(AMD_ROOT_FINGERPRINTS[a.product]);
      expect(a.ark.subject).toContain(`CN=ARK-${a.product}`);
      expect(a.ark.verify(a.ark.publicKey)).toBe(true);
      expect(a.ask.verify(a.ark.publicKey)).toBe(true);
      expect(a.ask.verify(a.ask.publicKey)).toBe(false);
    }
  });
  it('are told apart by processor family and model', () => {
    expect([[0x19, 1], [0x19, 0x11], [0x19, 0xa0], [0x1a, 2], [0x17, 1], [0x19, 0x50]].map(([f, m]) => amdProductOf(f, m))).toEqual(['Milan', 'Genoa', 'Genoa', 'Turin', null, null]);
  });
});

describe('a Google attestation token', () => {
  const google = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }), stranger = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const now = Date.UTC(2026, 11, 31, 12), s = Math.floor(now / 1000);
  const claims = {
    iss: GCP_CONFIDENTIAL_ISSUER, aud: DEFAULT_ATTEST_AUDIENCE, iat: s, nbf: s, exp: s + 3600, eat_nonce: NONCE.toString('hex'), dbgstat: 'disabled-since-boot', hwmodel: 'GCP_AMD_SEV', swname: 'CONFIDENTIAL_SPACE',
    swversion: ['240900'], secboot: true, submods: { container: { image_digest: `sha256:${'a'.repeat(64)}` }, gce: { project_id: 'proj', project_number: '1', zone: 'us-central1-a', instance_id: '2', instance_name: 'vm' } },
  };
  let asked: string[] = [];
  const fetchFn = (async (url: string | URL | Request) => {
    asked.push(String(url));
    const body = String(url).includes('openid-configuration')
      ? { issuer: GCP_CONFIDENTIAL_ISSUER, jwks_uri: 'https://www.googleapis.com/service_accounts/v1/metadata/jwk/signer' }
      : { keys: [{ ...google.publicKey.export({ format: 'jwk' }), kid: 'k1' }] };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  const check = (over: Record<string, unknown> = {}, o: Partial<VerifyHardwareReportOptions> & { key?: crypto.KeyObject } = {}): Promise<HardwareReportVerification> => {
    const { key, ...rest } = o;
    return verifyHardwareReport({ format: FORMAT, token: googleToken(key ?? google.privateKey, { ...claims, ...over }) }, { nonce: NONCE, now, fetch: fetchFn, resolveHost: async () => ['93.184.216.34'], ...rest });
  };
  beforeEach(() => { asked = []; resetGcpDiscoveryForTests(); resetJwksCacheForTests(); });

  it('is verified when everything holds', async () => {
    const r = await check();
    expect(r.reason).toBe('verified');
    expect(r.parts[0]).toMatchObject({ platform: 'Google Confidential Space', machine: { project_id: 'proj', zone: 'us-central1-a', instance_name: 'vm' }, token: { software_version: '240900', hardware_model: 'GCP_AMD_SEV', audience: DEFAULT_ATTEST_AUDIENCE } });
    expect(asked).toHaveLength(2);
    expect((await check({ aud: 'https://console.example' }, { audience: 'https://console.example' })).verified).toBe(true);
  });

  it.each<[string, Record<string, unknown>, string[]]>([
    ['another audience', { aud: 'https://api.provian.ai' }, ['audience']],
    ['no audience', { aud: undefined }, ['audience']],
    ['two audiences', { aud: [DEFAULT_ATTEST_AUDIENCE, 'https://elsewhere.example'] }, ['audience']],
    ['a debug image', { dbgstat: 'enabled' }, ['debug_disabled']],
    ['nothing said about debugging', { dbgstat: undefined }, ['debug_disabled']],
    ['a machine without confidential hardware', { hwmodel: 'GCP_SHIELDED_VM' }, ['hardware']],
    ['another nonce', { eat_nonce: 'ab'.repeat(32) }, ['nonce']],
    ['an expiry just past', { exp: s - 1 }, ['validity']],
    ['another issuer', { iss: 'https://accounts.google.com' }, ['issuer', 'signature', 'nonce']],
    ['a start more than five minutes from now', { nbf: s + 600 }, ['signature', 'validity', 'nonce']],
    ['more text than any token has', { padding: 'x'.repeat(64 * 1024) }, ['report_format']],
  ])('is refused with %s', async (_name, over, want) => { expect(failures(await check(over))).toEqual(want); });

  it('is refused when another key signed it, when Google\'s keys cannot be read, and when it is not a token', async () => {
    expect(failures(await check({}, { key: stranger.privateKey }))).toEqual(['signature', 'nonce']);
    resetGcpDiscoveryForTests(); resetJwksCacheForTests();
    expect(failures(await check({}, { fetch: (async () => { throw new Error('offline'); }) as typeof fetch }))).toEqual(['signature', 'nonce']);
    expect(failures(await verifyHardwareReport({ format: FORMAT, token: 'x.y' }, { nonce: NONCE }))).toEqual(['report_format']);
  });

  it('is refused when what says where Google\'s keys are is not Google\'s, or points elsewhere', async () => {
    const jwks_uri = 'https://www.googleapis.com/service_accounts/v1/metadata/jwk/signer';
    for (const found of [{ issuer: 'https://accounts.google.com', jwks_uri }, { jwks_uri }, { issuer: GCP_CONFIDENTIAL_ISSUER, jwks_uri: 'https://www.googleapis.com.evil.example/jwk' }, { issuer: GCP_CONFIDENTIAL_ISSUER, jwks_uri: 'https://evil.example/jwk' }]) {
      const reads: string[] = [];
      const other = (async (url: string | URL | Request) => { reads.push(String(url)); return String(url).includes('openid-configuration') ? Response.json(found) : fetchFn(url); }) as typeof fetch;
      expect(failures(await check({}, { fetch: other }))).toEqual(['signature', 'nonce']);
      expect(reads).toHaveLength(1);
    }
    expect((await check()).verified).toBe(true);
  });

  it('says that the machine was not compared with an expected one, and when the token names none', async () => {
    const items = async (submods: unknown): Promise<string[]> => { const r = await check({ submods }); expect(r.verified).toBe(true); return r.parts[0].not_checked.map((n) => n.item); };
    expect(await items(claims.submods)).toEqual(['expected_machine', 'hardware_evidence', 'image_policy', 'support_status']);
    for (const submods of [undefined, {}, { gce: {} }, { gce: 'x' }, { gce: { project_id: 7 } }]) expect(await items(submods)).toContain('machine_identity');
  });

  it('says so when secure boot was off, or is not mentioned', async () => {
    const items = async (secboot: unknown): Promise<string[]> => { const r = await check({ secboot }); expect(r.verified).toBe(true); return r.parts[0].not_checked.map((n) => n.item); };
    expect(await items(true)).not.toContain('secure_boot');
    for (const v of [false, undefined, 'yes']) expect(await items(v)).toContain('secure_boot');
  });

  it('claims nothing once refused', async () => {
    const r = await check({ aud: 'https://api.provian.ai' });
    for (const fact of ['machine', 'token', 'signer_key_sha256']) expect(r.parts[0]).not.toHaveProperty(fact);
  });

  it('is refused, not thrown on, with a time no date can hold', async () => {
    for (const exp of [1e300, 8.64e12 + 1, -1e300]) expect(failures(await check({ exp }))).toContain('validity');
  });

  it('counts on keys read before only for a while when Google\'s can\'t be read', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now });
    try {
      const down = (async () => { throw new Error('offline'); }) as typeof fetch;
      const later = async (hours: number): Promise<HardwareReportVerification> => { vi.setSystemTime(now + hours * 3_600_000); return check({}, { fetch: down }); };
      expect((await check()).verified).toBe(true);
      expect((await later(5)).verified).toBe(true);
      expect(failures(await later(7))).toEqual(['signature', 'nonce']);
    } finally { vi.useRealTimers(); }
  });

  it('finds a key Google has just begun to use, and asks no more than once a minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now });
    try {
      const fresh = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      let keys = [{ ...google.publicKey.export({ format: 'jwk' }), kid: 'k1' }], reads = 0;
      const rotating = (async (url: string | URL | Request) => {
        if (String(url).includes('openid-configuration')) return Response.json({ issuer: GCP_CONFIDENTIAL_ISSUER, jwks_uri: 'https://www.googleapis.com/service_accounts/v1/metadata/jwk/signer' });
        reads += 1;
        return Response.json({ keys });
      }) as typeof fetch;
      const ask = (key: crypto.KeyObject, kid: string) => verifyHardwareReport({ format: FORMAT, token: googleToken(key, claims, kid) }, { nonce: NONCE, now, fetch: rotating, resolveHost: async () => ['93.184.216.34'] });
      expect((await ask(google.privateKey, 'k1')).verified).toBe(true);
      keys = [...keys, { ...fresh.publicKey.export({ format: 'jwk' }), kid: 'k2' }];
      vi.setSystemTime(now + 61_000);
      expect((await ask(fresh.privateKey, 'k2')).verified).toBe(true);
      expect(reads).toBe(2);
      for (let n = 0; n < 5; n += 1) await ask(stranger.privateKey, `made-up-${n}`);
      expect(reads).toBe(2);
    } finally { vi.useRealTimers(); }
  });

  it('never asks a private address for the keys', async () => {
    const r = await check({}, { resolveHost: async () => ['169.254.169.254'] });
    expect(failures(r)).toEqual(['signature', 'nonce']);
    expect(asked).toEqual([]);
  });
});

describe('the report as a whole', () => {
  const real = { quote: gce.GCE_CVM_QUOTE_B64, signature: gce.GCE_CVM_SIGNATURE_B64, ak_public: gce.GCE_CVM_AK_PUBLIC_TPMT_B64, ak_cert_chain: [gce.GCE_CVM_AK_LEAF_PEM] };
  const opts = { nonce: gce.GCE_CVM_BINDING_NONCE_HEX, now: gce.GCE_CVM_SAMPLE_NOW_MS };

  it('needs every part to pass, and says that parts are not tied to one machine', async () => {
    const r = await verifyHardwareReport({ format: FORMAT, tpm: real, snp: { report: snp.SNP_REPORT_B64, vcek: snp.SNP_VCEK_B64 } }, opts);
    expect(r.parts.map((p) => p.verified)).toEqual([true, false]);
    expect(r.verified).toBe(false);
    expect(r.not_checked.map((n) => n.item)).toEqual(['work', 'same_machine']);
  });

  it('with a scheme, holds that one part: nothing else can sit in it unchecked', async () => {
    const slot = { scheme: 'tpm2_quote', nonce_binding: 'body_sha256', ...real };
    expect(await verifyHardwareReport(slot, opts)).toMatchObject({ verified: true, not_checked: [{ item: 'work' }] });
    for (const hidden of [{ format: FORMAT }, { snp: { report: 'AAAA', vcek: 'x' } }, { token: 'garbage' }, { tpm: { quote: 'bad' } }]) {
      const r = await verifyHardwareReport({ ...slot, ...hidden }, opts);
      expect(r).toMatchObject({ verified: false, parts: [] });
      expect(r.reason).toContain(`can't hold ${Object.keys(hidden)[0]} too`);
    }
    expect((await verifyHardwareReport({ scheme: 'gcp_confidential_space', token: 'a.b.c', quote: real.quote }, opts)).reason).toContain('can\'t hold quote too');
    // Anything else is named.
    expect((await verifyHardwareReport({ ...slot, tdx: 'AAAA' }, opts)).not_checked.map((n) => n.item)).toEqual(['work', 'tdx']);
  });

  it('is refused, never thrown on, when something in it can\'t be read', async () => {
    // A certificate whose key is of a kind OpenSSL does not know.
    const der = Buffer.from(parseCertificate(gce.GCE_CVM_AK_LEAF_PEM)!.raw);
    der[der.indexOf(Buffer.from('2a864886f70d010101', 'hex')) + 8] = 0x7f;
    const odd = der.toString('base64');
    for (const report of [
      { format: FORMAT, tpm: { ...real, ak_cert_chain: [odd] } }, { format: FORMAT, snp: { report: snp.SNP_REPORT_B64, vcek: odd } },
      { scheme: { toString: 1, valueOf: 1 } }, { scheme: null, ...real }, { scheme: 'toString', ...real }, { format: FORMAT, tpm: 1n }, undefined, () => 1,
    ]) {
      const r = await verifyHardwareReport(report, opts);
      expect(r.verified).toBe(false);
      expect(r.reason).not.toBe('verified');
    }
    const round: Record<string, unknown> = { format: FORMAT }; round.self = round;
    expect((await verifyHardwareReport(round, opts)).reason).toBe('the report is not JSON');
  });

  it('is no longer than the command reads', async () => {
    expect((await verifyHardwareReport({ format: FORMAT, tpm: real, padding: 'x'.repeat(MAX_REPORT_CHARS) }, opts)).reason).toBe('the report is too large to be a hardware report');
  });

  it('names what it does not know and never passes it over in silence', async () => {
    const r = await verifyHardwareReport({ format: FORMAT, tpm: real, tdx: { quote: 'AAAA' } }, opts);
    expect(r.verified).toBe(true);
    expect(r.not_checked.map((n) => n.item)).toEqual(['work', 'tdx']);
    // Inside a part too.
    const inside = await verifyHardwareReport({ format: FORMAT, tpm: { ...real, event_log: 'AAAA' }, snp: { report: snp.SNP_REPORT_B64, vcek: snp.SNP_VCEK_B64, auxblob: 'x' } }, opts);
    expect(inside.parts[0].verified).toBe(true);
    expect(inside.not_checked.map((n) => n.item)).toEqual(['work', 'same_machine', 'tpm.event_log', 'snp.auxblob']);
  });

  it.each<[string, unknown]>([
    ['nothing signed', { format: FORMAT, nonce: '00' }], ['another format', { format: 'x', tpm: real }], ['null', null], ['a list', []], ['text', 'hello'],
    ['a kind not verified here', { scheme: 'aws_nitro', document: 'AAAA' }], ['empty parts', { format: FORMAT, tpm: null, snp: 5, token: 7 }],
  ])('is not verified when it is %s', async (_name, report) => {
    const r = await verifyHardwareReport(report, opts);
    expect(r.verified).toBe(false);
    expect(r.reason).not.toBe('verified');
  });

  it('refuses a nonce too short to be fresh, or unreadable', async () => {
    for (const nonce of ['', 'zz'.repeat(16), 'ab'.repeat(15), 'ab'.repeat(33), 'abc']) await expect(verifyHardwareReport({ format: FORMAT, tpm: real }, { nonce })).rejects.toThrow('the nonce must be 16 to 32 bytes');
  });
});
