import { describe, it, expect, afterEach } from '@jest/globals';
import { agentGenesisWhatEarns } from './agent-wallet-genesis-copy';

const end = Date.parse('2027-01-01T00:00:00Z');

describe('agent wallet creation: genesis.what_earns and the accrual end line', () => {
  const saved = process.env.PVT_ACCRUAL_END_MS;
  afterEach(() => {
    if (saved === undefined) delete process.env.PVT_ACCRUAL_END_MS;
    else process.env.PVT_ACCRUAL_END_MS = saved;
  });

  it('CONTROL: no end line → the armed Genesis grant is described', () => {
    delete process.env.PVT_ACCRUAL_END_MS;
    expect(agentGenesisWhatEarns(end - 1)).toContain('fixed gross grants of 75 PVT');
  });

  it.each([end, end + 1, NaN])('retires offers and preserves ordinary earning at %s', now => {
    delete process.env.PVT_ACCRUAL_END_MS;
    const copy = agentGenesisWhatEarns(now);
    expect(copy).not.toMatch(/75 PVT|25 PVT|admitting|is open/);
    expect(copy).toContain('Witnessed work continues to earn PVT');
    expect(copy).toContain('can still settle');
  });

  it('RED: past the end line no grant is claimed for the act just completed', () => {
    process.env.PVT_ACCRUAL_END_MS = '1';
    const copy = agentGenesisWhatEarns();
    expect(copy).toContain('Provian has ended PVT minting');
    expect(copy).not.toContain('75 PVT');
  });

  it('an end line still ahead changes nothing', () => {
    process.env.PVT_ACCRUAL_END_MS = String(end + 86_400_000);
    expect(agentGenesisWhatEarns(end - 1)).toContain('fixed gross grants of 75 PVT');
  });
});
