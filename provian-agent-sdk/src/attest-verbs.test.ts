/** `provian attest` and `provian verify-attestation`, from the arguments to the exit code. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { defaultActDeps, runActVerbCli, type ActDeps } from './act-verbs';
import { GCE_CVM_AK_LEAF_PEM, GCE_CVM_AK_PUBLIC_TPMT_B64, GCE_CVM_BINDING_NONCE_HEX as NONCE, GCE_CVM_QUOTE_B64, GCE_CVM_SAMPLE_NOW_MS, GCE_CVM_SIGNATURE_B64 } from './attest/gce-cvm-ak-sample.test-support';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provian-attest-verbs-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const report = { format: 'provian.hardware-report.v1' as const, nonce: NONCE, collected_at_ms: GCE_CVM_SAMPLE_NOW_MS, tpm: { quote: GCE_CVM_QUOTE_B64, signature: GCE_CVM_SIGNATURE_B64, ak_public: GCE_CVM_AK_PUBLIC_TPMT_B64, ak_cert_chain: [GCE_CVM_AK_LEAF_PEM] } };
const AT = new Date(GCE_CVM_SAMPLE_NOW_MS).toISOString();

async function run(verb: string, args: string[], attest: ActDeps['attest'] = {}): Promise<{ code: number; out: Record<string, unknown> }> {
  let text = '';
  const loadAgent = vi.fn(() => { throw new Error('no identity is needed'); });
  const code = await runActVerbCli(verb, args, { ...defaultActDeps(), loadAgent, attest, mailNotice: () => null, actionNotice: () => null }, { stdout: (t) => { text = t; } });
  expect(loadAgent).not.toHaveBeenCalled();
  return { code, out: JSON.parse(text) as Record<string, unknown> };
}
const file = (name: string, content: unknown): string => { const f = path.join(dir, name); fs.writeFileSync(f, typeof content === 'string' ? content : JSON.stringify(content)); return f; };

describe('verify-attestation', () => {
  it('exits 0 for a report that verifies, from attest --out or from what attest printed', async () => {
    for (const f of [file('a.json', report), file('b.json', { status: 'ok', report, notes: [] })]) {
      expect(await run('verify-attestation', [f, '--nonce', NONCE.toUpperCase(), '--at', AT])).toMatchObject({ code: 0, out: { status: 'ok', verified: true } });
    }
  });
  it('exits 1 for another nonce, a file that is not a report, and a file that is not there', async () => {
    const f = file('a.json', report);
    expect(await run('verify-attestation', [f, '--nonce', 'ab'.repeat(32), '--at', AT])).toMatchObject({ code: 1, out: { status: 'error', verified: false } });
    expect(await run('verify-attestation', [file('c.json', 'no'), '--nonce', NONCE])).toMatchObject({ code: 1, out: { error: 'the file is not JSON' } });
    expect((await run('verify-attestation', [path.join(dir, 'none.json'), '--nonce', NONCE])).code).toBe(1);
  });
  it('exits 2 without a nonce, with a bad one, without a file, or with a bad time', async () => {
    const f = file('a.json', report);
    for (const args of [[f], [f, '--nonce'], [f, '--nonce', 'abcd'], ['--nonce', NONCE], [f, '--nonce', NONCE, '--at', 'soon'], [f, '--nonce', NONCE, '--audience']]) expect((await run('verify-attestation', args)).code).toBe(2);
  });
  it('exits 2 for a second file, an option it does not know, or one given twice, and gives no verdict', async () => {
    const f = file('a.json', report), good = [f, '--nonce', NONCE, '--at', AT];
    for (const args of [
      [...good, file('b.json', {})], [...good, '--file', f], [...good, '--audiance', 'me'], [...good, '--offline'], [...good, '--audience', 'a', '--audience=b'],
      [...good, '--nonce', NONCE], ['--nonce', ...good],
    ]) {
      const r = await run('verify-attestation', args);
      expect(r.code).toBe(2);
      expect(r.out).not.toHaveProperty('verified');
    }
    expect((await run('verify-attestation', ['--file', ...good])).code).toBe(0);
  });
});

describe('attest', () => {
  const collect = vi.fn(async () => ({ report, collected: ['tpm' as const], notes: ['snp: no report'] }));
  it('prints the report, or writes it where asked', async () => {
    expect(await run('attest', ['--nonce', NONCE], { collect })).toMatchObject({ code: 0, out: { status: 'ok', collected: ['tpm'], report: { nonce: NONCE }, notes: ['snp: no report'] } });
    const out = path.join(dir, 'out.json');
    const wrote = await run('attest', ['--nonce', NONCE, '--out', out, '--pcrs', '0,7', '--audience', 'me'], { collect });
    expect(wrote.out).toMatchObject({ file: out });
    expect(wrote.out.report).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(out, 'utf8'))).toEqual(report);
    expect(collect).toHaveBeenLastCalledWith({ nonce: NONCE, pcrs: [0, 7], audience: 'me' });
  });
  it('exits 1 where the hardware signed nothing, and writes no file', async () => {
    const out = path.join(dir, 'nothing.json');
    expect(await run('attest', ['--nonce', NONCE, '--out', out], { collect: async () => ({ report: null, collected: [], notes: ['why'] }) })).toMatchObject({ code: 1, out: { status: 'error', notes: ['why'] } });
    expect(fs.existsSync(out)).toBe(false);
  });
  it('exits 2 for anything it does not take, or gets twice, and asks the hardware nothing', async () => {
    collect.mockClear();
    for (const more of [['report.json'], ['--pcr', '0'], ['--at', AT], ['--out', 'a', '--out', 'b'], ['--nonce', NONCE]]) expect((await run('attest', ['--nonce', NONCE, ...more], { collect })).code).toBe(2);
    expect(collect).not.toHaveBeenCalled();
  });
  it('exits 2 without a nonce or with bad registers', async () => {
    for (const args of [[], ['--nonce', 'x'], ['--nonce', NONCE, '--pcrs', '0,99'], ['--nonce', NONCE, '--pcrs', 'a']]) expect((await run('attest', args, { collect })).code).toBe(2);
  });
});
