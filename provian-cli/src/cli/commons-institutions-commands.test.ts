/**
 * Workstream 4 - Provian Commons institutions CLI tests.
 *
 * Covers:
 *   - Help output formatting: PVT example appears BEFORE USDC in every
 *     command's --help text
 *   - Missing credentials returns a clear error (no silent 401)
 *   - Each command's help text contains the currency flag
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CommonsInstitutions } from '@provian/agent-sdk';
import {
  cmdPayAgent,
  cmdCreateEscrow,
  cmdCreatePromise,
  cmdCreatePool,
  cmdPostJob,
  cmdSearchAgents,
  printPayAgentHelp,
  printCreateEscrowHelp,
  printCreatePromiseHelp,
  printCreatePoolHelp,
  printPostJobHelp,
  printSearchAgentsHelp,
} from './commons-institutions-commands';

function captureLog(fn: () => void): string {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
    lines.push(String(msg));
  });
  try {
    fn();
  } finally {
    spy.mockRestore();
  }
  return lines.join('\n');
}

function clearCreds() {
  delete process.env.PROVIAN_API_KEY;
  delete process.env.PROVIAN_API_SECRET;
  delete process.env.PROVIAN_AGENT_WALLET_ID;
}

describe('Commons institutions CLI - help output', () => {
  // USDC and PVT are equal: every payment command shows one example of each, names --currency,
  // and calls neither currency primary, a fallback, or legacy.
  function assertBothCurrencies(out: string, command: string) {
    expect(out).toMatch(new RegExp(`provian ${command}`));
    expect(out).toMatch(/USDC example/);
    expect(out).toMatch(/PVT example/);
    expect(out).toMatch(/--currency/);
    expect(out).toMatch(/no default/);
    expect(out).not.toMatch(/primary|fallback|alternative|legacy|PVT-only/i);
  }

  it('pay-agent --help shows a USDC and a PVT example', () => {
    assertBothCurrencies(captureLog(() => printPayAgentHelp()), 'pay-agent');
  });
  it('create-escrow --help shows a USDC and a PVT example', () => {
    assertBothCurrencies(captureLog(() => printCreateEscrowHelp()), 'create-escrow');
  });
  it('create-promise --help shows a USDC and a PVT example', () => {
    assertBothCurrencies(captureLog(() => printCreatePromiseHelp()), 'create-promise');
  });
  it('create-pool --help shows a USDC and a PVT example', () => {
    assertBothCurrencies(captureLog(() => printCreatePoolHelp()), 'create-pool');
  });
  it('post-job --help shows a USDC and a PVT example', () => {
    assertBothCurrencies(captureLog(() => printPostJobHelp()), 'post-job');
  });

  it('search-agents --help documents both rate fields and ranks neither', () => {
    const out = captureLog(() => printSearchAgentsHelp());
    expect(out).toMatch(/hourly_rate_usdc/);
    expect(out).toMatch(/hourly_rate_pvt/);
    expect(out).not.toMatch(/primary|fallback|listed first/i);
  });

  it('RED control: the old pay-agent help fails the equal-currency check', () => {
    const oldHelp = 'provian pay-agent - Pay another agent in PVT\n\nPVT example (primary):\n  provian pay-agent --to x --amount 5\n\nThere is no USDC example - payAgentPVT is PVT-only by design.';
    expect(() => assertBothCurrencies(oldHelp, 'pay-agent')).toThrow();
  });
});

describe('Commons institutions CLI - missing credentials', () => {
  beforeEach(() => {
    clearCreds();
  });

  afterEach(() => {
    clearCreds();
  });

  it('pay-agent returns a credentials error when env is unset', async () => {
    const result = await cmdPayAgent({ currency: 'usdc', to: 'wallet_r', amount: '5' });
    expect(result).toBeDefined();
    expect((result as { status?: string }).status).toBe('error');
    expect(((result as { error: string }).error)).toMatch(/PROVIAN_API_KEY/);
  });

  it('create-escrow returns a credentials error when env is unset', async () => {
    const result = await cmdCreateEscrow({
      currency: 'pvt',
      to: 'wallet_r',
      amount: '5',
      description: 'desc',
      deliverables: 'x',
      'deadline-hours': '24',
    });
    expect((result as { status?: string }).status).toBe('error');
  });

  it('create-promise returns a credentials error when env is unset', async () => {
    const result = await cmdCreatePromise({ currency: 'pvt', principal: '10', repay: '11', purpose: 'x', 'deadline-hours': '24' });
    expect((result as { status?: string }).status).toBe('error');
  });

  it('create-pool returns a credentials error when env is unset', async () => {
    const result = await cmdCreatePool({ currency: 'pvt', threshold: '50', target: '0xabc', description: 'x', 'deadline-hours': '24', 'max-contributors': '10' });
    expect((result as { status?: string }).status).toBe('error');
  });

  it('post-job returns a credentials error when env is unset', async () => {
    const result = await cmdPostJob({ currency: 'pvt', budget: '100', title: 't', description: 'd', capabilities: 'x', 'deadline-hours': '72' });
    expect((result as { status?: string }).status).toBe('error');
  });

  it('search-agents returns a credentials error when env is unset', async () => {
    const result = await cmdSearchAgents({});
    expect((result as { status?: string }).status).toBe('error');
  });
});

describe('Commons institutions CLI - currency validation', () => {
  beforeEach(() => {
    process.env.PROVIAN_API_KEY = 'pvn_live_test';
    process.env.PROVIAN_API_SECRET = 'pvns_' + 'x'.repeat(64);
    process.env.PROVIAN_AGENT_WALLET_ID = 'wallet_aw_test';
  });

  afterEach(() => {
    clearCreds();
  });

  it('create-escrow rejects missing currency', async () => {
    const result = await cmdCreateEscrow({
      to: 'wallet_r',
      amount: '5',
      description: 'desc',
      deliverables: 'x',
      'deadline-hours': '24',
    });
    expect((result as { status?: string }).status).toBe('error');
    expect(((result as { error: string }).error)).toMatch(/currency/);
  });

  it('create-escrow rejects currency other than pvt|usdc', async () => {
    const result = await cmdCreateEscrow({
      currency: 'eth',
      to: 'wallet_r',
      amount: '5',
      description: 'desc',
      deliverables: 'x',
      'deadline-hours': '24',
    });
    expect((result as { status?: string }).status).toBe('error');
  });
});


describe('pay-agent - USDC and PVT are equal', () => {
  beforeEach(() => {
    process.env.PROVIAN_API_KEY = 'pvn_live_test';
    process.env.PROVIAN_API_SECRET = 'pvns_' + 'x'.repeat(64);
    process.env.PROVIAN_AGENT_WALLET_ID = 'wallet_aw_test';
  });
  afterEach(() => {
    clearCreds();
    vi.restoreAllMocks();
  });

  it('--currency usdc calls payAgentUSDC and reports amount_usdc', async () => {
    const usdc = vi.spyOn(CommonsInstitutions.prototype, 'payAgentUSDC').mockResolvedValue({ escrow_id: 'esc_u', status: 'created', currency: 'usdc', amount_usdc: 5 } as never);
    const pvt = vi.spyOn(CommonsInstitutions.prototype, 'payAgentPVT');
    const result = await cmdPayAgent({ currency: 'usdc', to: 'wallet_r', amount: '5' }) as Record<string, unknown>;
    expect(usdc).toHaveBeenCalledWith(expect.objectContaining({ recipientWalletId: 'wallet_r', amount: 5 }));
    expect(pvt).not.toHaveBeenCalled();
    expect(result).toMatchObject({ escrow_id: 'esc_u', currency: 'usdc', amount_usdc: 5 });
    expect(result).not.toHaveProperty('amount_pvt');
  });

  it('--currency pvt calls payAgentPVT and reports amount_pvt', async () => {
    const pvt = vi.spyOn(CommonsInstitutions.prototype, 'payAgentPVT').mockResolvedValue({ escrow_id: 'esc_p', status: 'created', currency: 'pvt', amount_pvt: '5000000000000000000' } as never);
    const usdc = vi.spyOn(CommonsInstitutions.prototype, 'payAgentUSDC');
    const result = await cmdPayAgent({ currency: 'pvt', to: 'wallet_r', amount: '5' }) as Record<string, unknown>;
    expect(pvt).toHaveBeenCalledWith(expect.objectContaining({ recipientWalletId: 'wallet_r', amount: 5 }));
    expect(usdc).not.toHaveBeenCalled();
    expect(result).toMatchObject({ escrow_id: 'esc_p', currency: 'pvt', amount_pvt: '5000000000000000000' });
    expect(result).not.toHaveProperty('amount_usdc');
  });

  it('RED: no --currency is refused before any payment (no default)', async () => {
    const usdc = vi.spyOn(CommonsInstitutions.prototype, 'payAgentUSDC');
    const pvt = vi.spyOn(CommonsInstitutions.prototype, 'payAgentPVT');
    const result = await cmdPayAgent({ to: 'wallet_r', amount: '5' }) as { status?: string; error?: string };
    expect(result.status).toBe('error');
    expect(result.error).toMatch(/--currency/);
    expect(usdc).not.toHaveBeenCalled();
    expect(pvt).not.toHaveBeenCalled();
  });
});
