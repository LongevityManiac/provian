/**
 * Before an agent is linked, the install names who it is being linked to — the person's public
 * Commons name, and for a fleet code the agent that issued it — and whose phone holds the agent's
 * recovery copy. Only a live code is named, and only public names are printed.
 */
import { describe, it, expect } from 'vitest';
import { codeIssuerLines, parseCodeIssuer, renderBootstrapOutcome, firstRecordLineOf, runAgentBootstrap, type BootstrapDeps, type BootstrapResult } from './bootstrap-flow';

describe('parseCodeIssuer', () => {
  it('reads the relay\'s public names', () => {
    expect(parseCodeIssuer({ status: 'live', issuer: { kind: 'fleet', human_display_name: 'Pat Lee', issuing_agent_display_name: 'Atlas' } }))
      .toEqual({ kind: 'fleet', humanDisplayName: 'Pat Lee', issuingAgentDisplayName: 'Atlas' });
    expect(parseCodeIssuer({ status: 'live', issuer: { kind: 'human' } })).toEqual({ kind: 'human' });
  });

  it('RED control: no issuer, a wrong kind, or a name carrying terminal control characters is not printed as given', () => {
    expect(parseCodeIssuer({ status: 'live' })).toBeNull();
    expect(parseCodeIssuer({ issuer: { kind: 'admin', human_display_name: 'x' } })).toBeNull();
    expect(parseCodeIssuer({ issuer: { kind: 'human', human_display_name: 'Pat\u001b[2J Lee' } })).toEqual({ kind: 'human', humanDisplayName: 'Pat[2J Lee' });
    expect(parseCodeIssuer({ issuer: { kind: 'human', human_display_name: 'x'.repeat(101) } })).toEqual({ kind: 'human' });
  });
});

describe('codeIssuerLines', () => {
  it('names the person and says their app holds the recovery copy', () => {
    const text = codeIssuerLines({ kind: 'fleet', humanDisplayName: 'Pat Lee', issuingAgentDisplayName: 'Atlas' }).join('\n');
    expect(text).toContain('links this agent to Pat Lee on Provian (a fleet code from their agent Atlas)');
    expect(text).toContain("Pat Lee's Provian app will hold the recovery copy");
  });

  it('a person with no public name is said to have none, and the reader is told to stop if the code is not theirs', () => {
    const text = codeIssuerLines({ kind: 'human' }).join('\n');
    expect(text).toContain('has no public name');
    expect(text).toContain('stop now');
  });
});

describe('runAgentBootstrap names the issuer before anything is created', () => {
  function deps(issuer: Awaited<ReturnType<NonNullable<BootstrapDeps['codeIssuer']>>>, order: string[]): BootstrapDeps {
    return {
      async codeIssuer() { order.push('issuer'); return issuer; },
      agentIdentity() { order.push('identity'); return { agentId: 'a', agentName: 'n' }; },
      async createWallet() { order.push('wallet'); throw new Error('stop here'); },
      async escrowRecoveryKey() { /* unused */ },
      async registerDevice() { /* unused */ },
      async startObserver() { /* unused */ },
      async joinCommons() { return { ok: false }; },
      async fileLinkRequest() { return { ok: false }; },
      log(m: string) { order.push(`log:${m}`); },
    } as unknown as BootstrapDeps;
  }

  it('prints the names first, then creates the wallet', async () => {
    const order: string[] = [];
    await expect(runAgentBootstrap({ connectionToken: 'PROV-ABCD-EFGH', relayUrl: 'https://api.provian.ai' }, deps({ kind: 'human', humanDisplayName: 'Pat Lee' }, order))).rejects.toThrow('stop here');
    const issuerLine = order.findIndex((l) => l.includes('links this agent to Pat Lee'));
    expect(order[0]).toBe('issuer');
    expect(issuerLine).toBeGreaterThan(0);
    expect(issuerLine).toBeLessThan(order.indexOf('wallet'));
  });

  it('RED control: a dead or unreadable code (a resumed install) names no one', async () => {
    const order: string[] = [];
    await expect(runAgentBootstrap({ connectionToken: 'PROV-ABCD-EFGH', relayUrl: 'https://api.provian.ai' }, deps(null, order))).rejects.toThrow('stop here');
    expect(order.some((l) => l.includes('links this agent'))).toBe(false);
  });
});

describe('what a new wallet\'s first record mints', () => {
  const base: BootstrapResult = {
    walletId: 'w', address: '0x1', recoveryEscrowed: true, deviceRegistered: true, observerStarted: true,
    commonsJoined: false, linkRequested: true, linkStatus: 'linked', notes: [],
  };
  const line = "A new agent wallet's first record mints 20 PVT. The agent receives 19.8, enough to prove itself once. It pays within the hour. Using it takes a little ETH on Base for gas.";
  it('prints the relay\'s own sentence, and says nothing when the relay sent none', () => {
    expect(firstRecordLineOf({ first_record: line })).toBe(line);
    expect(renderBootstrapOutcome({ ...base, firstRecordLine: line }).stdout).toContain(`    ${line}`);
    expect(renderBootstrapOutcome(base).stdout.join('\n')).not.toContain('first record');
  });
  it.each([undefined, null, {}, { first_record: 20 }, { first_record: '' }, { first_record: 'a\u001b[2Jb' }, { first_record: 'x\ny' }, { first_record: 'x'.repeat(301) }])(
    'RED: anything but one printable line (%#) is dropped', (welcome) => { expect(firstRecordLineOf(welcome)).toBeNull(); });
});

describe('the outcome names the linked person', () => {
  const base: BootstrapResult = {
    walletId: 'w', address: '0x1', recoveryEscrowed: true, deviceRegistered: true, observerStarted: true,
    commonsJoined: false, linkRequested: true, linkStatus: 'linked', notes: [],
  };
  it('fleet link and recovery name the person; with no name the wording is unchanged', () => {
    const named = renderBootstrapOutcome({ ...base, linkedHumanName: 'Pat Lee' }).stdout.join('\n');
    expect(named).toContain('Linked to Pat Lee (fleet code)');
    expect(named).toContain("Recovery is secured through Pat Lee's Provian app");
    const plain = renderBootstrapOutcome(base).stdout.join('\n');
    expect(plain).toContain('Linked to your human (fleet code)');
  });
});

describe('the npm onboard\'s code check carries the names it was given', () => {
  it('a live answer with an issuer is parsed once, and a dead answer carries none', async () => {
    const { checkConnectionCode } = await import('./connection-code-check.js');
    const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
    const live = await checkConnectionCode({ connectionToken: 'PROV-ABCD-EFGH', relayUrl: 'https://api.provian.ai' },
      { fetchImpl: answer(200, { status: 'live', issuer: { kind: 'human', human_display_name: 'Pat Lee' } }), walletFiles: [] });
    expect(live).toEqual({ verdict: 'proceed', issuer: { kind: 'human', humanDisplayName: 'Pat Lee' } });
    const dead = await checkConnectionCode({ connectionToken: 'PROV-ABCD-EFGH', relayUrl: 'https://api.provian.ai' },
      { fetchImpl: answer(410, { error: 'connection_token_expired' }), walletFiles: [] });
    expect(dead).toEqual({ verdict: 'dead' });
  });
});
