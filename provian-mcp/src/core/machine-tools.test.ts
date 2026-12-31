/** Receipts, signed requests and one-step gate answers: run on this machine, or the exact command to run there. */
import { describe, expect, it, vi } from 'vitest';
import { callProvianTool } from './tools';
import type { InstalledProvianAnswer, ToolContext } from './types';

const ID = `rcp_${'0a'.repeat(16)}`;
const KEY = 'k'.repeat(43);
const TX = `0x${'cd'.repeat(32)}`;
const parse = (r: { content: Array<{ text: string }> }): Record<string, any> => JSON.parse(r.content[0].text) as Record<string, any>;

function machine(answer: InstalledProvianAnswer = { status: 'answered', result: { status: 'draft' } }, extra: Partial<ToolContext> = {}) {
  const runProvian = vi.fn(async (_args: readonly string[]) => answer);
  const fetchImpl = vi.fn(async () => new Response('{}', { status: 500 }));
  const ctx: ToolContext = { baseUrl: 'https://relay.test', fetchImpl: fetchImpl as unknown as typeof fetch, auth: null, mode: 'local', runProvian, ...extra };
  return { ctx, runProvian, fetchImpl };
}
const hosted = (extra: Partial<ToolContext> = {}) => {
  const m = machine();
  const { runProvian: _none, ...ctx } = m.ctx;
  return { ...m, ctx: { ...ctx, mode: 'remote' as const, ...extra } };
};

describe('make_receipt', () => {
  it('previews, then publishes, with every value kept as a value', async () => {
    const { ctx, runProvian } = machine();
    await callProvianTool('make_receipt', { from: '2026-12-01', pe_ids: ['pe_1', 'pe_2'], title: '--yes', notes: ["Dana's call", 'two'], hide: [2, 5] }, ctx);
    expect(runProvian.mock.calls[0][0]).toEqual(['receipt-draft', '--from=2026-12-01', '--pe=pe_1', '--pe=pe_2', '--title=--yes', "--note=Dana's call", '--note=two', '--hide=2,5']);
    await callProvianTool('make_receipt', { receipt_id: ID, publish: true, hide: [] }, ctx);
    expect(runProvian.mock.calls[1][0]).toEqual(['receipt-publish', ID, '--hide=none', '--yes=true']);
  });

  it("carries a person's address, burn and signature", async () => {
    const { ctx, runProvian } = machine();
    await callProvianTool('make_receipt', { receipt_id: ID, publish: true, address: `0x${'11'.repeat(20)}`, burn_tx: TX, burn_amount_atomic: '5', signature: '0xab' }, ctx);
    expect(runProvian.mock.calls[0][0]).toEqual(['receipt-publish', ID, `--address=0x${'11'.repeat(20)}`, `--burn-tx=${TX}`, '--burn-amount-atomic=5', '--signature=0xab', '--yes=true']);
  });

  it('RED: a preview never carries the word that burns', async () => {
    const { ctx, runProvian } = machine();
    for (const args of [{ from: '2026-12-01' }, { from: '2026-12-01', publish: false }, { receipt_id: ID }]) await callProvianTool('make_receipt', args, ctx);
    for (const [args] of runProvian.mock.calls) {
      expect(args[0]).toBe('receipt-draft');
      expect(args.join(' ')).not.toContain('yes');
    }
    expect(await callProvianTool('make_receipt', { from: '2026-12-01', publish: 'yes' }, ctx)).toMatchObject({ isError: true });
    expect(await callProvianTool('make_receipt', { from: '2026-12-01', burn_tx: TX, burn_amount_atomic: '5' }, ctx)).toMatchObject({ isError: true });
    expect(runProvian).toHaveBeenCalledTimes(3);
  });

  it('passes a failure on as one, and says a stopped run is safe to repeat', async () => {
    const failed = machine({ status: 'answered', result: { status: 'error', code: 'NEEDS_ETH', how_to_add_eth: ['…'] } });
    const out = await callProvianTool('make_receipt', { receipt_id: ID, publish: true }, failed.ctx);
    expect(out.isError).toBe(true);
    expect(parse(out)).toMatchObject({ code: 'NEEDS_ETH' });
    expect(parse(await callProvianTool('make_receipt', { receipt_id: ID, publish: true }, machine({ status: 'no_answer' }).ctx)).error).toContain('never burns a second time');
  });

  it('gives the exact command where Provian is not installed, quoted for the shell', async () => {
    const out = parse(await callProvianTool('make_receipt', { from: '2026-12-01', notes: ["Dana's $(call)"] }, machine({ status: 'not_installed' }).ctx));
    expect(out).toMatchObject({ status: 'run_this_command', done: false });
    if (process.platform !== 'win32') expect(out.run.hosted).toBe(`"$HOME/.provian/bin/provian" receipt-draft --from=2026-12-01 '--note=Dana'\\''s $(call)'`);
    expect(out.run.cli).toMatch(/^npx -y @provian\/cli@[\d.]+ receipt draft /);
  });

  it('on the hosted server returns the command and refuses the names without repeating them', async () => {
    const { ctx, fetchImpl } = hosted();
    expect(parse(await callProvianTool('make_receipt', { from: '2026-12-01' }, ctx))).toMatchObject({ status: 'run_this_command', done: false, names: expect.stringContaining('--client') });
    const refused = await callProvianTool('make_receipt', { from: '2026-12-01', client: 'Northwind' }, ctx);
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('client');
    expect(refused.content[0].text).not.toContain('Northwind');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('check_receipt', () => {
  const receipt = { receipt_id: ID, issuer: { kind: 'agent', address: '0x1' }, scope: { kind: 'range' }, hidden: [{ n: 2, leaf: '0x' }], lines: [{ n: 1, kind: 'note', witness: 'owner', salt: 'aa' }] };
  const served = (body: unknown) => vi.fn(async (_url: string) => new Response(JSON.stringify(body), { status: 200 }));
  const with_ = (fetchImpl: ReturnType<typeof served>, checkReceipt?: ToolContext['checkReceipt']) => machine(undefined, { fetchImpl: fetchImpl as unknown as typeof fetch, checkReceipt }).ctx;

  it('checks the evidence here and says the verdict', async () => {
    const fetchImpl = served({ receipt });
    const verified = await callProvianTool('check_receipt', { receipt: `https://provian.ai/receipt?id=${ID}#k=${KEY}` }, with_(fetchImpl, async () => ({ verdict: 'verified', checks: [], answers: [] })));
    expect(parse(verified)).toMatchObject({ status: 'verified', verified: true, hidden_count: 1, lines: [{ n: 1, kind: 'note', witness: 'owner' }] });
    expect(fetchImpl.mock.calls[0][0]).toBe(`https://relay.test/v1/receipts/${ID}/evidence`);
    expect(verified.content[0].text).not.toContain(KEY);
  });

  it('RED: a failed check, another receipt and a check that could not run are never verified', async () => {
    const failed = await callProvianTool('check_receipt', { receipt: ID }, with_(served({ receipt }), async () => ({ verdict: 'failed', checks: [], answers: [] })));
    expect([failed.isError, parse(failed).verified]).toEqual([true, false]);
    const other = await callProvianTool('check_receipt', { receipt: `rcp_${'0b'.repeat(16)}` }, with_(served({ receipt }), async () => ({ verdict: 'verified', checks: [], answers: [] })));
    expect(other.isError).toBe(true);
    const unread = await callProvianTool('check_receipt', { receipt: ID }, with_(served({ receipt }), async () => { throw new Error('base_rpc_unavailable'); }));
    expect([unread.isError, parse(unread).status]).toEqual([true, 'unavailable']);
  });

  it('on the hosted server shows what it says, gives no verdict and does not take the key', async () => {
    const fetchImpl = served({ receipt, status: 'confirmed', answers: [] });
    const out = parse(await callProvianTool('check_receipt', { receipt: `https://provian.ai/receipt?id=${ID}#k=${KEY}` }, hosted({ fetchImpl: fetchImpl as unknown as typeof fetch }).ctx));
    expect(out).toMatchObject({ status: 'not_checked', check_it_yourself: { cli: expect.stringContaining(`receipt evidence ${ID}`) }, note: expect.stringContaining('after #') });
    expect(out.verified).toBeUndefined();
    expect(JSON.stringify([out, fetchImpl.mock.calls])).not.toContain(KEY);
  });
});

describe('signed requests and gates', () => {
  const challenge = { audience: 'provian:commons', challenge: 'c'.repeat(32) };

  it('publishes the directory, signs a request, and burns only when told to', async () => {
    const { ctx, runProvian } = machine();
    await callProvianTool('publish_request_directory', {}, ctx);
    await callProvianTool('signed_request', { url: 'https://site.test/a?b=1', headers: { 'X-A': 'b c' }, data: '--yes' }, ctx);
    await callProvianTool('signed_request', { url: 'https://site.test/', answer_gate: true }, ctx);
    expect(runProvian.mock.calls.map(([a]) => a)).toEqual([
      ['publish-directory'], ['signed-fetch', 'https://site.test/a?b=1', '--data=--yes', '--header=X-A: b c'], ['signed-fetch', 'https://site.test/', '--yes=true'],
    ]);
    expect(await callProvianTool('signed_request', { url: 'http://site.test/' }, ctx)).toMatchObject({ isError: true });
    expect(parse(await callProvianTool('signed_request', { url: 'https://site.test/', headers: { Cookie: 'secret' } }, hosted().ctx)).error).not.toContain('secret');
  });

  it('answers a gate only after confirm, and never reads a file for it', async () => {
    const { ctx, runProvian } = machine({ status: 'answered', result: { token: 't' } });
    expect(parse(await callProvianTool('answer_gate', { challenge }, ctx))).toMatchObject({ status: 'confirm_needed', asked_by: 'provian:commons' });
    expect(await callProvianTool('answer_gate', { challenge: '@/etc/passwd', confirm: true }, ctx)).toMatchObject({ isError: true });
    expect(runProvian).not.toHaveBeenCalled();
    await callProvianTool('answer_gate', { challenge: JSON.stringify(challenge), confirm: true, tier: 'reputation' }, ctx);
    const [args] = runProvian.mock.calls[0];
    expect([args[0], JSON.parse(args[1].replace('--challenge-json=', '')), ...args.slice(2)]).toEqual(['respond', expect.objectContaining(challenge), '--tier=reputation', '--yes=true']);
    expect(parse(await callProvianTool('answer_gate', { challenge, confirm: true }, machine({ status: 'no_answer' }).ctx)).error).toContain('may have burned');
  });
});
