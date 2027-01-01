/** The collector, with the machine's hardware made up: what it gathers must verify, and what it cannot is said. */
import crypto from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { collectHardwareReport, verifyHardwareReport, type HardwareSources } from './index';
import { GCE_CVM_AK_LEAF_PEM, GCE_CVM_AK_PUBLIC_TPMT_B64, GCE_CVM_QUOTE_B64, GCE_CVM_SIGNATURE_B64 } from './gce-cvm-ak-sample.test-support';
import { readTsmReport, vcekFromTable, type TsmFs } from './collect';
import { makeCert, snpReport, snpWorld, tpmQuote, withTempDir, type SnpWorld, type TestCert } from './synthetic.test-support';
import { parseCertificate } from './x509';

const NONCE = 'c5'.repeat(32);
const tmp = withTempDir();
let world: SnpWorld, root: TestCert, ak: TestCert;
beforeAll(() => { world = snpWorld(tmp.dir); root = makeCert(tmp.dir, 'root', 'secp384r1', null); ak = makeCert(tmp.dir, 'ak', 'prime256v1', root); });
afterAll(() => tmp.remove());

const values = (fill = 1): Record<string, string> => Object.fromEntries([0, 1, 2, 3, 4, 5, 6, 7].map((n) => [n, Buffer.alloc(32, n + fill).toString('hex')]));
const bytes = (v: Record<string, string>): Buffer => Buffer.concat(Object.values(v).map((x) => Buffer.from(x, 'hex')));
const report = (data: Buffer, cpuid?: [number, number]): Buffer => snpReport({ nonce: data, chipId: world.chipId, tcb: world.tcb, ...(cpuid ? { cpuid } : {}) }, world.vcek.key);
const der = (): Buffer => parseCertificate(world.vcek.pem)!.raw;
const table = (cert: Buffer): Buffer => {
  const head = Buffer.alloc(72);
  Buffer.from('4ab7b379bbac4fe4a02f05aef327c782', 'hex').copy(head, 0); head.writeUInt32LE(72, 16); head.writeUInt32LE(0, 20);
  Buffer.from('63da758de6644564adc5f4b93be8accd', 'hex').copy(head, 24); head.writeUInt32LE(72, 40); head.writeUInt32LE(cert.length, 44);
  return Buffer.concat([head, cert]);
};
const none: HardwareSources = { quote: async () => null, pcrs: () => null, snp: () => null, cpu: () => null, vcek: async () => null, token: async () => null };
const quote: HardwareSources['quote'] = async (nonceHex) => ({ scheme: 'tpm2_quote', nonce_binding: 'body_sha256', ...tpmQuote(ak.key, Buffer.from(nonceHex, 'hex'), values()), ak_cert_chain: [ak.pem] });
const trust = (): { tpmRoots: string[]; amdRoots: SnpWorld['anchor'][] } => ({ tpmRoots: [root.pem], amdRoots: [world.anchor] });

describe('collectHardwareReport', () => {
  it('gathers a quote, its PCR values and the chip\'s report, which verify against the nonce', async () => {
    const got = await collectHardwareReport({ nonce: NONCE, now: () => 5, sources: { ...none, quote, pcrs: () => bytes(values()), snp: (d) => ({ report: report(d), certificates: table(der()) }) } });
    expect(got.collected).toEqual(['tpm', 'snp']);
    expect(got.report).toMatchObject({ format: 'provian.hardware-report.v1', nonce: NONCE, collected_at_ms: 5, tpm: { pcrs: { sha256: values() } } });
    const saved = JSON.parse(JSON.stringify(got.report)) as unknown;
    expect(await verifyHardwareReport(saved, { nonce: NONCE, trust: trust() })).toMatchObject({ verified: true });
    expect((await verifyHardwareReport(saved, { nonce: 'c6'.repeat(32), trust: trust() })).verified).toBe(false);
  });

  it('takes the quote again when a register changed in between, and leaves the values out when they never settle', async () => {
    let reads = 0;
    const settle = await collectHardwareReport({ nonce: NONCE, sources: { ...none, quote, pcrs: () => bytes(values((reads += 1) === 1 ? 9 : 1)) } });
    expect(reads).toBe(2);
    expect(settle.report?.tpm?.pcrs).toBeDefined();
    const never = await collectHardwareReport({ nonce: NONCE, sources: { ...none, quote, pcrs: () => bytes(values(9)) } });
    expect(never.report?.tpm).toBeDefined();
    expect(never.report?.tpm?.pcrs).toBeUndefined();
    expect(never.notes.join('\n')).toContain('kept changing');
  });

  it('fetches the issuer\'s certificate once, and says so when it is missing', async () => {
    const inter = makeCert(tmp.dir, 'inter', 'secp384r1', root), low = makeCert(tmp.dir, 'low', 'prime256v1', inter);
    const asked: Array<readonly string[] | undefined> = [];
    const from = (chain: string[]): HardwareSources['quote'] => async (nonceHex, _selection, issuers) => { asked.push(issuers); return { scheme: 'tpm2_quote', nonce_binding: 'body_sha256', ...tpmQuote(low.key, Buffer.from(nonceHex, 'hex'), values()), ak_cert_chain: chain }; };
    const whole = await collectHardwareReport({ nonce: NONCE, sources: { ...none, quote: from([low.pem, inter.pem]), pcrs: () => bytes(values(9)) } });
    expect(asked).toEqual([undefined, [inter.pem], [inter.pem]]);
    expect(whole.notes.join('\n')).not.toContain('issuer');
    const bare = await collectHardwareReport({ nonce: NONCE, sources: { ...none, quote: from([low.pem]), pcrs: () => bytes(values()) } });
    expect(bare.notes.join('\n')).toContain('cannot be verified until it is added to tpm.ak_cert_chain');
    // The one Google uses now comes with the checker.
    const google: HardwareSources['quote'] = async () => ({ scheme: 'tpm2_quote', nonce_binding: 'body_sha256', quote: GCE_CVM_QUOTE_B64, signature: GCE_CVM_SIGNATURE_B64, ak_public: GCE_CVM_AK_PUBLIC_TPMT_B64, ak_cert_chain: [GCE_CVM_AK_LEAF_PEM] });
    expect((await collectHardwareReport({ nonce: NONCE, sources: { ...none, quote: google } })).notes.join('\n')).toContain('can still be verified');
  });

  it('asks AMD for a certificate the host did not give, by the report\'s own processor or this machine\'s', async () => {
    const asked: string[] = [];
    const vcek = async (url: string): Promise<Buffer> => { asked.push(url); return der(); };
    const first = await collectHardwareReport({ nonce: NONCE, sources: { ...none, vcek, snp: (d) => ({ report: report(d, [0x19, 1]), certificates: null }) } });
    expect(asked[0]).toContain('https://kdsintf.amd.com/vcek/v1/Milan/');
    expect((await verifyHardwareReport(first.report, { nonce: NONCE, trust: trust() })).verified).toBe(true);
    const old = (d: Buffer): Buffer => snpReport({ nonce: d, chipId: world.chipId, tcb: world.tcb, version: 2 }, world.vcek.key);
    await collectHardwareReport({ nonce: NONCE, sources: { ...none, vcek, cpu: () => ({ family: 0x19, model: 0x11 }), snp: (d) => ({ report: old(d), certificates: null }) } });
    expect(asked[1]).toContain('/Genoa/');
    const lost = await collectHardwareReport({ nonce: NONCE, sources: { ...none, snp: (d) => ({ report: old(d), certificates: null }) } });
    expect(lost.report?.snp?.vcek).toBeUndefined();
    expect(lost.notes.join('\n')).toContain('certificate was not found');
  });

  it('asks the launcher for a token meant for the audience named', async () => {
    const asked: string[] = [];
    const token: HardwareSources['token'] = async (_n, audience) => { asked.push(audience); return { scheme: 'gcp_confidential_space', nonce_binding: 'body_sha256', token: 'a.b.c' }; };
    expect((await collectHardwareReport({ nonce: NONCE, sources: { ...none, token } })).report).toMatchObject({ token: 'a.b.c' });
    await collectHardwareReport({ nonce: NONCE, audience: 'https://console.example', sources: { ...none, token } });
    expect(asked).toEqual(['provian-attest', 'https://console.example']);
  });

  it('gives no report where the hardware signs nothing, and says why', async () => {
    const got = await collectHardwareReport({ nonce: NONCE, sources: { ...none, snp: () => { throw new Error('EACCES: permission denied'); } } });
    expect(got).toMatchObject({ report: null, collected: [] });
    expect(got.notes.join('\n')).toMatch(/plain Shielded VM[\s\S]*EACCES[\s\S]*token: none/);
  });

  it('refuses a bad nonce or register', async () => {
    await expect(collectHardwareReport({ nonce: 'ab', sources: none })).rejects.toThrow('16 to 32 bytes');
    await expect(collectHardwareReport({ nonce: NONCE, pcrs: [24], sources: none })).rejects.toThrow('0 to 23');
    await expect(collectHardwareReport({ nonce: NONCE, pcrs: [], sources: none })).rejects.toThrow('0 to 23');
  });
});

describe('the kernel\'s report interface', () => {
  const fake = (files: Record<string, string | Buffer>): { io: TsmFs; log: string[] } => {
    const log: string[] = [];
    const io = {
      existsSync: () => true,
      mkdirSync: (p: string) => { log.push(`mkdir ${p}`); },
      rmdirSync: (p: string) => { log.push(`rmdir ${p}`); },
      writeFileSync: (p: string, d: Buffer) => { log.push(`write ${p.split('/').pop()} ${d.length}`); },
      readFileSync: (p: string) => { const v = files[p.split('/').pop() as string]; if (v === undefined) throw new Error('ENOENT'); return v; },
    };
    return { io: io as unknown as TsmFs, log };
  };
  it('is asked in one entry, which is removed again, also after an error', () => {
    const ok = fake({ outblob: Buffer.from('r'), provider: 'sev_guest\n', auxblob: Buffer.from('c') });
    expect(readTsmReport(Buffer.alloc(64), ok.io, '/tsm')).toEqual({ report: Buffer.from('r'), certificates: Buffer.from('c') });
    expect(ok.log.map((l) => l.split(' ')[0])).toEqual(['mkdir', 'write', 'rmdir']);
    expect(ok.log[1]).toBe('write inblob 64');
    expect(ok.log[2].slice(6)).toBe(ok.log[0].slice(6));
    const broken = fake({});
    expect(() => readTsmReport(Buffer.alloc(64), broken.io, '/tsm')).toThrow('ENOENT');
    expect(broken.log.at(-1)).toMatch(/^rmdir /);
  });
  it('is not read as SEV-SNP when another kind of machine answers', () => {
    expect(readTsmReport(Buffer.alloc(64), fake({ outblob: Buffer.from('r'), provider: 'tdx_guest\n' }).io, '/tsm')).toBeNull();
    expect(readTsmReport(Buffer.alloc(64), fake({ outblob: Buffer.from('r'), provider: 'sev_guest' }).io, '/tsm')).toEqual({ report: Buffer.from('r'), certificates: null });
  });
  it('gives the chip\'s certificate from the host\'s table, never past its end', () => {
    const cert = crypto.randomBytes(100), t = table(cert);
    expect(vcekFromTable(t)).toEqual(cert);
    expect(vcekFromTable(t.subarray(0, t.length - 1))).toBeNull();
    expect(vcekFromTable(Buffer.alloc(48))).toBeNull();
    expect(vcekFromTable(Buffer.alloc(0))).toBeNull();
  });
});
