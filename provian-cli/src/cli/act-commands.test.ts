/** `provian receipt …`, `publish-directory`, `signed-fetch`: the SDK's commands, spelled this CLI's way. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActDeps } from '@provian/agent-sdk';
import { cliReceiptCommand, cmdReceiptAct, runSdkCommand } from './act-commands';
import { exitCodeOf } from './exit-code';
import { run } from './commands';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-receipt-'));
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));
const ID = `rcp_${'0a'.repeat(16)}`;
const quiet: Partial<ActDeps> = { home, mailNotice: () => null, actionNotice: () => null };

describe('receipt commands', () => {
  const receiptFetch = vi.fn(async (_url: string) => new Response('{"error":"receipt_not_found"}', { status: 404 }));
  const deps: Partial<ActDeps> = { ...quiet, env: { PROVIAN_RELAY_URL: 'https://relay.test' }, receiptFetch: receiptFetch as unknown as typeof fetch };
  beforeEach(() => receiptFetch.mockClear());

  it('runs the SDK command of the same name with every argument', async () => {
    expect(await cmdReceiptAct(['show', ID], deps)).toMatchObject({ status: 'error' });
    expect(receiptFetch.mock.calls[0][0]).toBe(`https://relay.test/v1/receipts/${ID}`);
  });

  it('keeps repeated flags, and a flag before the command', async () => {
    const receiptMachine = async (): Promise<never> => { throw new Error('reached the machine'); };
    expect(await cmdReceiptAct(['--yes', 'publish', ID], { ...deps, receiptMachine })).toMatchObject({ error: 'reached the machine' });
  });

  it('takes every argument from --args, in one word or on stdin, and nothing beside it', async () => {
    const list = JSON.stringify([ID]);
    await cmdReceiptAct(['show', `--args=${Buffer.from(list).toString('base64url')}`], deps);
    await cmdReceiptAct(['show', '--args=-'], { ...deps, readStdin: async () => list });
    expect(receiptFetch.mock.calls.map(([url]) => url)).toEqual(Array(2).fill(`https://relay.test/v1/receipts/${ID}`));
    for (const args of [['--args=-', ID], ['--args=e30'], ['--args=%%%']]) expect(await cmdReceiptAct(['show', ...args], { ...deps, readStdin: async () => list })).toMatchObject({ status: 'error', code: 'USAGE' });
    expect(receiptFetch).toHaveBeenCalledTimes(2);
  });

  it('spells the next step as this CLI does', async () => {
    expect(cliReceiptCommand(`receipt-publish ${ID} --yes`)).toBe(`provian receipt publish ${ID} --yes`);
    expect((await cmdReceiptAct(['show'], deps))?.error).toMatch(/^Usage: provian receipt show /);
  });

  it('RED: leaves every other receipt command to its own handler', async () => {
    for (const args of [['check', 'file.json'], [], ['--from', '2026-10-01']]) expect(await cmdReceiptAct(args, deps)).toBeNull();
    expect(receiptFetch).not.toHaveBeenCalled();
    expect(await run(['node', 'provian', 'receipt', 'nonsense'])).toMatchObject({ status: 'error', error: expect.stringContaining('Usage: provian receipt') });
  });
});

describe('signed requests', () => {
  it('hands publish-directory and signed-fetch to the SDK, whose own checks answer', async () => {
    const loadAgent = (): never => { throw new Error('no wallet here'); };
    expect(await runSdkCommand('publish-directory', ['--remove', 'yes please'], { ...quiet, loadAgent })).toMatchObject({ status: 'error' });
    expect(await runSdkCommand('signed-fetch', ['http://plain.example'], { ...quiet, loadAgent })).toMatchObject({ status: 'error' });
  });
});

describe('the exit code', () => {
  const code = async (...args: string[]): Promise<number> => exitCodeOf(args[0], (await run(['node', 'provian', ...args]))!);
  it('is 2 for a mistake in the command and 1 for a report that does not verify', async () => {
    const file = path.join(home, 'exit.json'), nonce = 'ab'.repeat(32);
    fs.writeFileSync(file, '{"format":"provian.hardware-report.v1"}');
    expect(await code('verify-attestation', file, '--nonce', nonce)).toBe(1);
    expect(await code('verify-attestation', path.join(home, 'none.json'), '--nonce', nonce)).toBe(1);
    for (const args of [[file], [file, '--nonce', 'abcd'], [file, '--nonce', nonce, '--at', 'soon'], ['--nonce', nonce]]) expect(await code('verify-attestation', ...args)).toBe(2);
    expect(await code('attest')).toBe(2);
    expect(await code('recorder', 'share-status')).toBe(2);
  });
  it('stays as it was for every other command', () => {
    expect([{ status: 'ok' }, { status: 'error' }, { status: 'error', code: 'USAGE' }, { status: 'incomplete' }, { status: 'unavailable' }].map((r) => exitCodeOf('pes', r))).toEqual([0, 1, 1, 3, 0]);
    expect(exitCodeOf('receipt', { status: 'unavailable' })).toBe(4);
  });
});

describe('machine reports', () => {
  it('has help for both commands', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      for (const command of ['attest', 'verify-attestation']) {
        log.mockClear();
        await run(['node', 'provian', command, '--help']);
        expect(log.mock.calls.flat().join('\n')).toContain('provian verify-attestation <file> --nonce <hex>');
      }
    } finally { log.mockRestore(); }
  });

  it('hands attest and verify-attestation to the SDK, with no wallet asked for', async () => {
    const loadAgent = (): never => { throw new Error('no wallet here'); };
    const nonce = 'ab'.repeat(32), file = path.join(home, 'report.json');
    fs.writeFileSync(file, '{"format":"provian.hardware-report.v1"}');
    expect(await runSdkCommand('verify-attestation', [file, '--nonce', nonce], { ...quiet, loadAgent })).toMatchObject({ status: 'error', verified: false, reason: 'the report holds nothing signed' });
    const attest = { collect: async () => ({ report: null, collected: [], notes: ['no TPM'] }) };
    expect(await runSdkCommand('attest', ['--nonce', nonce], { ...quiet, loadAgent, attest })).toMatchObject({ status: 'error', notes: ['no TPM'] });
    expect(await run(['node', 'provian', 'verify-attestation', file])).toMatchObject({ status: 'error', error: expect.stringContaining('--nonce') });
  });
});
