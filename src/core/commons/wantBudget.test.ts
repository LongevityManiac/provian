/**
 * A want's max budget travels in PVT ATOMIC units (18 decimals) — the relay's unit for `budget_max_pvt`.
 * A card shows it in PVT, never as the atomic string.
 */
import { describe, it, expect } from 'vitest';
import { formatWantBudget } from './wantBudget';

describe('formatWantBudget — atomic units shown as PVT', () => {
  it('shows PVT, not the atomic string', () => {
    expect(formatWantBudget('20500000000000000000')).toBe('20.5');
    expect(formatWantBudget('20000000000000000000')).toBe('20');
  });
  it("RED : a budget below 0.01 PVT is shown exactly, never as \"0\"", () => {
    expect(formatWantBudget('1000000000000000')).toBe('0.001');
    expect(formatWantBudget('1')).toBe('0.000000000000000001');
  });
  it('shows nothing for no / malformed budgets', () => {
    expect(formatWantBudget(null)).toBeNull();
    expect(formatWantBudget(undefined)).toBeNull();
    expect(formatWantBudget('20.5')).toBeNull();
    expect(formatWantBudget('0')).toBeNull();
  });
});
