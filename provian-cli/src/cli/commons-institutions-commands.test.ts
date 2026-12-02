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
  cmdOfferPost,
  pvtDecimalToAtomic,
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
  // USDC and PVT are accepted on the same terms: every payment command shows one example of each, names --currency,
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


describe('pay-agent - USDC and PVT on the same terms', () => {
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
    expect(pvt).toHaveBeenCalledWith(expect.objectContaining({ recipientWalletId: 'wallet_r', amount: '5000000000000000000' }));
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


describe('PVT amounts: the relay\'s 18-decimal precision, and errors that name the command\'s own flags', () => {
  beforeEach(() => {
    process.env.PROVIAN_API_KEY = 'pvn_live_test';
    process.env.PROVIAN_API_SECRET = 'pvns_' + 'x'.repeat(64);
    process.env.PROVIAN_AGENT_WALLET_ID = 'wallet_aw_test';
  });
  afterEach(() => {
    clearCreds();
    vi.restoreAllMocks();
  });

  it('pvtDecimalToAtomic is exact to 18 decimals (no float rounding)', () => {
    expect(pvtDecimalToAtomic('5', 'price', 'price-atomic')).toBe('5000000000000000000');
    expect(pvtDecimalToAtomic('2.5', 'price', 'price-atomic')).toBe('2500000000000000000');
    expect(pvtDecimalToAtomic('0.000000000000000001', 'price', 'price-atomic')).toBe('1');
    expect(pvtDecimalToAtomic('123456789.123456789123456789', 'price', 'price-atomic')).toBe('123456789123456789123456789');
  });

  it('RED: more than 18 decimals, a sign, an exponent or junk is refused, naming only the given flags', () => {
    for (const bad of ['0.0000000000000000001', '-1', '1e3', '1.', '.5', 'five', '']) {
      expect(() => pvtDecimalToAtomic(bad, 'price', 'price-atomic')).toThrow(/--price\b[\s\S]*--price-atomic/);
    }
  });

  const offerFlags = { title: 'GPU hour', kind: 'model', model: 'm-1', currency: 'pvt', availability: 'weekdays' };

  it('offer-post accepts a fractional PVT price and sends its exact atomic units', async () => {
    const post = vi.spyOn(CommonsInstitutions.prototype, 'postMarketOffer').mockResolvedValue({ offer_id: 'moff_1' } as never);
    const result = await cmdOfferPost({ ...offerFlags, price: '1.5' }) as Record<string, unknown>;
    expect(result).toMatchObject({ offer_id: 'moff_1' });
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ currency: 'pvt', price_pvt: '1500000000000000000' }));
    expect(post.mock.calls[0][0]).not.toHaveProperty('price_usdc');
  });

  it('offer-post --price-atomic passes atomic units through', async () => {
    const post = vi.spyOn(CommonsInstitutions.prototype, 'postMarketOffer').mockResolvedValue({ offer_id: 'moff_2' } as never);
    await cmdOfferPost({ ...offerFlags, 'price-atomic': '7' });
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ price_pvt: '7' }));
  });

  it('RED: an offer-post price error names --price / --price-atomic, never a flag offer-post does not have', async () => {
    const post = vi.spyOn(CommonsInstitutions.prototype, 'postMarketOffer');
    const result = await cmdOfferPost({ ...offerFlags, price: '1.0000000000000000001' }) as { status?: string; error?: string };
    expect(result.status).toBe('error');
    expect(result.error).toMatch(/--price-atomic/);
    expect(result.error).not.toMatch(/--amount/);
    expect(post).not.toHaveBeenCalled();
  });

  it('RED: a zero PVT price is refused before any request', async () => {
    const post = vi.spyOn(CommonsInstitutions.prototype, 'postMarketOffer');
    const result = await cmdOfferPost({ ...offerFlags, price: '0' }) as { status?: string; error?: string };
    expect(result.status).toBe('error');
    expect(post).not.toHaveBeenCalled();
  });

  it('a USDC offer still sends a USD number', async () => {
    const post = vi.spyOn(CommonsInstitutions.prototype, 'postMarketOffer').mockResolvedValue({ offer_id: 'moff_3' } as never);
    await cmdOfferPost({ ...offerFlags, currency: 'usdc', price: '12.5' });
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ currency: 'usdc', price_usdc: 12.5 }));
    expect(post.mock.calls[0][0]).not.toHaveProperty('price_pvt');
  });

  it('post-job and create-pool PVT errors name their own flags', async () => {
    const job = await cmdPostJob({ currency: 'pvt', budget: '1.x', title: 't', description: 'd', 'deadline-hours': '72' }) as { error?: string };
    expect(job.error).toMatch(/--budget\b[\s\S]*--budget-atomic/);
    expect(job.error).not.toMatch(/--amount/);
    const pool = await cmdCreatePool({ currency: 'pvt', threshold: 'x', target: '0xabc', description: 'x', 'deadline-hours': '24', 'max-contributors': '10' }) as { error?: string };
    expect(pool.error).toMatch(/--threshold\b[\s\S]*--threshold-atomic/);
  });

  it('post-job and create-promise take fractional PVT', async () => {
    const job = vi.spyOn(CommonsInstitutions.prototype, 'postHumanJob').mockResolvedValue({ job_id: 'j' } as never);
    await cmdPostJob({ currency: 'pvt', budget: '0.25', title: 't', description: 'd', 'deadline-hours': '72' });
    expect(job).toHaveBeenCalledWith(expect.objectContaining({ budget_pvt: '250000000000000000' }));
    const promise = vi.spyOn(CommonsInstitutions.prototype, 'createPromise').mockResolvedValue({ promise_id: 'p' } as never);
    await cmdCreatePromise({ currency: 'pvt', principal: '10.5', repay: '11', purpose: 'x', 'deadline-hours': '24' });
    expect(promise).toHaveBeenCalledWith(expect.objectContaining({ principal_pvt: '10500000000000000000', repay_pvt: '11000000000000000000' }));
  });
});
