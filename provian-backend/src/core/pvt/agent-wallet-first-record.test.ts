import { describe, it, expect } from '@jest/globals';
import {
  AGENT_WALLET_FIRST_RECORD_END_ENV as ENV,
  AGENT_WALLET_FIRST_RECORD_START_MS as START,
  agentWalletFirstRecordEndMs,
  agentWalletFirstRecordLine,
  agentWalletFirstRecordMints,
  agentWalletFirstRecordOpenAt,
} from './agent-wallet-first-record';
import { shouldEnqueueGenesisQualification, TEST_PLATFORM_VALUE } from './genesis-award-state-machine';
import { PROPOSED_GENESIS_CAMPAIGN_POLICY } from './policy/proposed-genesis-policy';

const END = Date.parse('2027-02-12T14:15:16Z');
const REAL = { platform: 'openclaw' };

describe('the window of an agent wallet\'s first record', () => {
  it.each([START - 1, START, START + 1])('a creation at %s earns exactly one of the two', (atMs) => {
    const genesis = shouldEnqueueGenesisQualification('genesis_signup', atMs);
    expect(genesis).toBe(atMs <= START);
    expect(agentWalletFirstRecordMints({ createdAtMs: atMs, wallet: REAL, endMs: END })).toBe(!genesis);
  });

  it('is bound to the Genesis close', () => {
    expect(START).toBe(PROPOSED_GENESIS_CAMPAIGN_POLICY.window.end_ms);
    expect(new Date(START).toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });

  it.each([
    [START - 1, false], [START, false], [START + 1, true], [END - 1, true], [END, false], [Number.NaN, false],
  ])('created at %s → mints %s', (createdAtMs, mints) => {
    expect(agentWalletFirstRecordMints({ createdAtMs, wallet: REAL, endMs: END })).toBe(mints);
  });

  it('a wallet that declares itself a test never mints', () => {
    expect(agentWalletFirstRecordMints({
      createdAtMs: START + 1, wallet: { platform: TEST_PLATFORM_VALUE }, endMs: END,
    })).toBe(false);
  });
});

describe('the end date is a relay setting', () => {
  it('unset or blank → no end', () => {
    expect(agentWalletFirstRecordEndMs({})).toBe(Infinity);
    expect(agentWalletFirstRecordEndMs({ [ENV]: ' ' })).toBe(Infinity);
    expect(agentWalletFirstRecordOpenAt(Date.UTC(2050, 0, 1), agentWalletFirstRecordEndMs({ [ENV]: '' }))).toBe(true);
  });

  it('extends and stops', () => {
    const later = agentWalletFirstRecordEndMs({ [ENV]: '2027-03-01T00:00:00Z' });
    expect(agentWalletFirstRecordOpenAt(END, later)).toBe(true);
    const stopped = agentWalletFirstRecordEndMs({ [ENV]: '2027-01-10T12:00:00Z' });
    expect(agentWalletFirstRecordOpenAt(Date.parse('2027-01-10T11:59:59Z'), stopped)).toBe(true);
    expect(agentWalletFirstRecordOpenAt(Date.parse('2027-01-10T12:00:00Z'), stopped)).toBe(false);
  });

  it.each(['2027-02-01', '1801440000000', '2027-02-30T00:00:00Z', 'never'])(
    'a value it cannot read (%s) closes the window rather than leaving it open', (value) => {
      const end = agentWalletFirstRecordEndMs({ [ENV]: value });
      expect(end).toBe(0);
      expect(agentWalletFirstRecordOpenAt(START + 1, end)).toBe(false);
    },
  );

  it('the line a new agent reads names the end in force, and is absent outside the window', () => {
    const line = "A new agent wallet's first record mints 20 PVT. The agent receives 19.8, enough to prove itself once. It pays within the hour. Using it takes a little ETH on Base for gas.";
    expect(agentWalletFirstRecordLine(START + 1, Infinity)).toBe(line);
    const limited = agentWalletFirstRecordLine(END - 1, END);
    expect(limited).toBe(line + ' Applies to wallets created before 2027-02-12T14:15:16.000Z.');
    expect(limited).toMatch(/^[ -~]{1,300}$/);
    expect(agentWalletFirstRecordLine(START, END)).toBeNull();
    expect(agentWalletFirstRecordLine(END, END)).toBeNull();
  });
});
