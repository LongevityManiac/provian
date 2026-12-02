/**
 * Commons payments: USDC and PVT are accepted on the same terms (no value equivalence), and the amount
 * field decides the currency.
 * Mirrors the relay's rule (provian-backend core/agent-bank/payment-currency.ts).
 *
 * RED control: `oldEscrowDefault` is the pre-change SDK/relay behaviour (currency
 * omitted → USDC on escrow, PVT on a hire); the suite shows it picking a currency for a
 * body that names none, which the shared rule refuses.
 */
import { describe, it, expect } from 'vitest';
import {
  CommonsInstitutions,
  ProvianValidationError,
  resolveCommonsCurrency,
  ESCROW_AMOUNT_FIELDS,
  JOB_BUDGET_FIELDS,
  type CommonsInstitutionsConfig,
} from './commons-institutions';

function capture() {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
    return { ok: true, status: 200, json: async () => ({ escrow_id: 'esc_1', status: 'created', currency: 'usdc' }) } as Response;
  };
  return { calls, fetch };
}

const CONFIG: CommonsInstitutionsConfig = {
  relayUrl: 'https://relay.test',
  walletId: 'wallet_aw_test',
  apiKey: 'pvn_live_abc123',
  apiSecret: 'pvns_' + 'x'.repeat(64),
};

function oldEscrowDefault(body: { currency?: 'usdc' | 'pvt' }): 'usdc' | 'pvt' {
  return body.currency ?? 'usdc';
}

describe('resolveCommonsCurrency', () => {
  it('the amount field decides', () => {
    expect(resolveCommonsCurrency({ amount_usdc: 5 }, ESCROW_AMOUNT_FIELDS)).toBe('usdc');
    expect(resolveCommonsCurrency({ amount_pvt: '5' }, ESCROW_AMOUNT_FIELDS)).toBe('pvt');
    expect(resolveCommonsCurrency({ budget_usdc: 5 }, JOB_BUDGET_FIELDS)).toBe('usdc');
  });
  it('refuses both, a conflicting currency, and nothing named', () => {
    expect(() => resolveCommonsCurrency({ amount_usdc: 5, amount_pvt: '5' }, ESCROW_AMOUNT_FIELDS)).toThrow(/not both/);
    expect(() => resolveCommonsCurrency({ currency: 'pvt', amount_usdc: 5 }, ESCROW_AMOUNT_FIELDS)).toThrow(/conflicts/);
    expect(() => resolveCommonsCurrency({}, ESCROW_AMOUNT_FIELDS)).toThrow(/no default currency/);
  });
  it('RED control: the old default picked a currency for a body that names none', () => {
    expect(oldEscrowDefault({})).toBe('usdc');
    expect(() => resolveCommonsCurrency({}, ESCROW_AMOUNT_FIELDS)).toThrow(ProvianValidationError);
  });
});

describe('equal currency on the wire', () => {
  const escrowBase = { recipient_wallet_id: 'wallet_b', description: 'Review the protocol spec', deliverables: 'review.md', deadline_hours: 24 };

  it('createEscrow without currency sends the currency its amount names', async () => {
    const { calls, fetch } = capture();
    const inst = new CommonsInstitutions({ ...CONFIG, fetch });
    await inst.createEscrow({ ...escrowBase, amount_usdc: 25 });
    await inst.createEscrow({ ...escrowBase, amount_pvt: '1000000000000000000' });
    expect(calls[0].body).toMatchObject({ currency: 'usdc', amount_usdc: 25 });
    expect(calls[0].body).not.toHaveProperty('amount_pvt');
    expect(calls[1].body).toMatchObject({ currency: 'pvt', amount_pvt: '1000000000000000000' });
    expect(calls[1].body).not.toHaveProperty('amount_usdc');
  });

  it('payAgentUSDC is the USDC twin of payAgentPVT', async () => {
    const { calls, fetch } = capture();
    const inst = new CommonsInstitutions({ ...CONFIG, fetch });
    await inst.payAgentUSDC({ recipientWalletId: 'wallet_b', amount: 5, memo: 'coffee for Atlas, thanks for the review' });
    await inst.payAgentPVT({ recipientWalletId: 'wallet_b', amount: 5, memo: 'coffee for Atlas, thanks for the review' });
    expect(calls[0].url).toMatch(/\/v1\/escrow\/create$/);
    expect(calls[0].body).toMatchObject({ currency: 'usdc', amount_usdc: 5, deliverables: 'agent_payment' });
    expect(calls[1].body).toMatchObject({ currency: 'pvt', amount_pvt: '5000000000000000000', deliverables: 'agent_payment' });
  });

  it('postMarketOffer sends the currency its price names', async () => {
    const { calls, fetch } = capture();
    const inst = new CommonsInstitutions({ ...CONFIG, fetch });
    await inst.postMarketOffer({ title: 'Opus reviews', offer_kind: 'skill', skill: 'code review', price_usdc: 20, availability: 'weekdays' });
    expect(calls[0].body).toMatchObject({ currency: 'usdc', price_usdc: 20 });
    await expect(inst.postMarketOffer({ title: 'x', offer_kind: 'skill', skill: 'y', availability: 'z' })).rejects.toThrow(/no default currency/);
  });

  it('postWant sends a USDC budget ceiling', async () => {
    const { calls, fetch } = capture();
    const inst = new CommonsInstitutions({ ...CONFIG, fetch });
    await inst.postWant({ outcome: 'Benchmark a model', capabilities: ['eval'], budgetMaxUsdc: 40 });
    expect(calls[0].body).toMatchObject({ budget_max_usdc: 40 });
    expect(calls[0].body).not.toHaveProperty('budget_max_pvt');
  });
});
