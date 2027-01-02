import { expect, test } from 'vitest';
import { id, ZeroAddress, ZeroHash } from 'ethers';
import { custodyPositions, reconcileCustody } from './pvt11-custody-inventory.mjs';
import { old } from './pvt11-replacement-runtime.mjs';

const [a, b, c] = old.slice(3, 6),
  key = id('position');
const event = (args, name = 'record') => ({ name, args });
async function inventory(slot, events, facts, { PVT = 0n, USDC = 0n, encumberedPVT = PVT, retired = false } = {}) {
  const seeds = { escrows: [], bonds: [], bps: [] };
  const read = async (name, ...args) => {
    if (name.startsWith('active') && !(name in facts)) return [false, 0n];
    if (!(name in facts)) throw Error('Missing fixture for ' + name);
    return typeof facts[name] === 'function' ? facts[name](...args) : facts[name];
  };
  const positions = await custodyPositions({
    slot,
    sources: { 3: [], 6: [], [slot]: events },
    read,
    seeds,
    epoch: 2n,
    PVT,
    USDC,
    retired,
  });
  reconcileCustody({ positions, PVT, USDC, encumberedPVT });
  return { positions, seeds };
}
const escrow = (status, currency, totals, overrides = {}) =>
  inventory(
    3,
    [event({ escrowId: key })],
    {
      escrows: { status, currency, depositor: a, recipient: b, amount: 100n, fee: 3n, autoReleaseAt: 82n },
      disputeDeadline: status === 3n ? 99n : 0n,
      feeWallet: c,
      pendingWithdrawal: 0n,
      pendingFee: 0n,
      pendingBeneficiary: ZeroAddress,
      ...overrides,
    },
    totals,
  );
test.each([
  [0n, 0n],
  [0n, 1n],
  [1n, 1n],
  [3n, 1n],
])('escrow status %s currency %s preserves the net obligation', async (status, unit) => {
  const held = status ? 97n : 0n;
  const { positions, seeds } = await escrow(status, unit, { PVT: held });
  expect(positions).toMatchObject([{ held, disposition: 'carried', parties: [a, b] }]);
  expect(seeds.escrows).toHaveLength(1);
  expect(seeds.escrows[0].status ?? 0).toBe(Number(status));
  expect(seeds.escrows[0].disputeDeadline ?? 0n).toBe(status === 3n ? 99n : 0n);
});
test.each([1n, 3n])('USDC escrow status %s permanently locks at publication', async status => {
  const { positions, seeds } = await escrow(status, 0n, { USDC: 100n });
  expect(positions).toMatchObject([{ kind: 'usdc_escrow', held: 100n, disposition: 'blocked', parties: [a, b, c] }]);
  expect(seeds.escrows).toEqual([]);
});
test.each([0n, 1n])('unpaid principal in currency %s blocks publication', async unit => {
  const { positions } = await escrow(4n, unit, unit ? { PVT: 97n } : { USDC: 97n }, {
    pendingWithdrawal: 97n,
    pendingBeneficiary: b,
  });
  expect(positions).toMatchObject([{ kind: 'pending_withdrawal', parties: [b], held: 97n, disposition: 'blocked' }]);
});
test('unpaid fee is an independent USDC creditor', async () => {
  const { positions } = await escrow(4n, 0n, { USDC: 3n }, { pendingFee: 3n });
  expect(positions).toMatchObject([{ kind: 'pending_fee', parties: [c], held: 3n, disposition: 'blocked' }]);
});
test('retired escrow credits and fees cannot be withdrawn', async () => {
  const { positions } = await escrow(
    4n,
    0n,
    { USDC: 100n, retired: true },
    {
      pendingWithdrawal: 97n,
      pendingBeneficiary: b,
      pendingFee: 3n,
    },
  );
  expect(positions.map(p => p.kind)).toEqual(['pending_withdrawal', 'pending_fee']);
  for (const p of positions) expect(p.action).toMatch(/locked.*withdraw/i);
});
test.each([0n, 1n])('retired project exits with a full contributor list, currency %s', async currency => {
  const contributors = Array.from({ length: 200 }, (_, i) => '0x' + (i + 1).toString(16).padStart(40, '0'));
  const events = [...contributors, contributors[0]].map(contributor => event({ poolId: ZeroHash, contributor }));
  const project = (status, amount) =>
    inventory(
      5,
      events,
      {
        pools: { currency, status, creator: a, target: a, totalContributed: 200n, threshold: 200n, fee: 1n },
        getContributorCount: 200n,
        getContributor: (_, i) => contributors[i],
        contributions: 1n,
        pendingRefunds: (_, who) => (status === 3n && who === contributors.at(-1) ? 1n : 0n),
      },
      { retired: true, PVT: currency ? amount : 0n, USDC: currency ? 0n : amount },
    );
  const { positions } = await project(1n, 200n);
  expect(positions).toHaveLength(200);
  expect(positions[0].action).toMatch(currency ? /cannot.*executePool/i : /old.*executePool/i);
  const pending = await project(3n, 1n);
  expect(pending.positions).toHaveLength(1);
  expect(pending.positions[0].action).toMatch(currency ? /claimPendingRefund.*cannot/i : /old.*claimPendingRefund/i);
});
test('USDC shortfall cannot be offset by PVT surplus', async () => {
  await expect(escrow(1n, 0n, { USDC: 99n, PVT: 1n })).rejects.toThrow('USDC_balance');
});
test.each([0n, 1n])('promise status %s has exposure but no custody', async status => {
  const { positions } = await inventory(4, [event({ promiseId: key })], {
    promises: {
      status,
      currency: 1n,
      principal: 5n,
      repayAmount: 8n,
      deadline: 100n,
      borrower: a,
      lender: status ? b : ZeroAddress,
    },
  });
  expect(positions).toMatchObject([{ kind: 'open_promise', held: 0n, amount: status ? 8n : 5n, disposition: 'blocked' }]);
});
for (const currency of [0n, 1n])
  test.each([0n, 1n, 2n, 3n])('project currency ' + currency + ' status %s', async status => {
    const { positions } = await inventory(
      5,
      [event({ poolId: key, contributor: a })],
      {
        pools: { currency, status, creator: b, target: c, totalContributed: 10n, threshold: 10n, deadline: 100n, fee: 0n },
        getContributorCount: 1n,
        getContributor: a,
        contributions: 10n,
        pendingRefunds: status >= 2n ? 10n : 0n,
      },
      currency ? { PVT: 10n } : { USDC: 10n },
    );
    expect(positions).toMatchObject([
      {
        kind: status < 2n ? 'project_contribution' : 'pending_refund',
        parties: [a],
        held: 10n,
        disposition: currency ? 'blocked' : 'claimable_at_predecessor',
      },
    ]);
    expect(positions[0].action).toContain(
      ['withdrawContribution', 'executePool', 'claimPendingRefund', 'claimPendingRefund'][status],
    );
  });
const bond = {
  status: 1n,
  pendingClaims: 0n,
  amount: 20n,
  autonomyLevel: 2n,
  createdAt: 1n,
  lastRenewalAt: 1n,
  renewalDeadline: 4n,
};
const facts = { bonds: bond, healthFloor: 20n, requiredAtPost: 20n, bondGeneration: 0n };
const carried = event({ agent: a }, 'BondCarried'),
  panel = id('panel');
const cover = { agent: a, claimant: b, claimId: key, panelHash: panel };
const coverage = event({ ...cover, toObject: () => cover }, 'ClaimCovered');
const claim = {
  ...facts,
  bonds: { ...bond, pendingClaims: 1n },
  claimExists: true,
  agreedPanel: panel,
  claims: { agent: a, claimant: b, filingFee: 2n, status: 0n },
};
test('pending claim and filing fee are both blocked alongside principal', async () => {
  const { positions, seeds } = await inventory(6, [carried, coverage], claim, { PVT: 22n });
  expect(positions.map(p => [p.kind, p.held, p.disposition])).toEqual([
    ['pending_claim', 0n, 'blocked'],
    ['filing_fee', 2n, 'blocked'],
    ['bond', 20n, 'blocked'],
  ]);
  expect(seeds.bonds).toHaveLength(0);
});
test('retired bonds cannot pay claims or release filing fees', async () => {
  const { positions } = await inventory(6, [carried, coverage], claim, { PVT: 22n, retired: true });
  expect(positions).toHaveLength(3);
  for (const p of positions) expect(p.action).toMatch(/cannot withdraw.*claim.*fee/i);
});
test('a seed would lose an agreed panel on a still-active bond', async () => {
  const { positions, seeds } = await inventory(
    6,
    [carried, coverage],
    { ...claim, bonds: bond, claims: { ...claim.claims, status: 2n } },
    { PVT: 20n },
  );
  expect(positions[0]).toMatchObject({ kind: 'agreed_panel', panel, disposition: 'blocked' });
  expect(positions.at(-1).reasons).toEqual(['agreed_panel']);
  expect(seeds.bonds).toHaveLength(0);
});
test('agreed panel must match the witnessed coverage', async () => {
  await expect(inventory(6, [carried, coverage], { ...claim, agreedPanel: ZeroHash })).rejects.toThrow('agreed_panel_mismatch');
});
test.each([
  ['generation', [event({ agent: a }, 'BondPosted')], { bondGeneration: 1n }],
  ['health_floor', [carried], { healthFloor: 19n }],
  ['coverage', [carried, coverage], { claimExists: false, agreedPanel: ZeroHash, claims: {} }],
])('bond with incompatible %s cannot be seeded', async (reason, events, patch) => {
  const { positions, seeds } = await inventory(6, events, { ...facts, ...patch }, { PVT: 20n });
  expect(positions.at(-1)).toMatchObject({ disposition: 'blocked', reasons: [reason] });
  expect(seeds.bonds).toHaveLength(0);
});
test('preserve active overrides and unallocated atomic units', async () => {
  const { positions, seeds } = await inventory(
    6,
    [carried, event({ effectiveEpoch: 2n }, 'RenewalFeeBpsScheduled')],
    { ...facts, activeRenewalFeeBps: [true, 60n] },
    { PVT: 21n, encumberedPVT: 20n },
  );
  expect(seeds.bps).toEqual([{ param: 3, bps: 60n }]);
  expect(positions.at(-1)).toMatchObject({ held: 1n, disposition: 'unallocated' });
});
test.each([
  [3, 'FeeBps'],
  [4, 'PrincipalCap'],
  [5, 'MaxContributors'],
  [6, 'RenewalFeeBps'],
  [6, 'SlashShares'],
  [7, 'Collateral'],
])('refuse a schedule without a successor import, slot %s policy %s', async (slot, policy) => {
  await expect(inventory(slot, [event({ effectiveEpoch: 3n }, policy + 'Scheduled')], {})).rejects.toThrow('unsupported_policy');
});
test.each([1, 2])('case family %s counts open case, collateral and uncollected rewards separately', async family => {
  const bondCase = family === 2;
  const { positions } = await inventory(
    7,
    [event(bondCase ? { claimId: key } : { escrowId: key })],
    {
      [bondCase ? 'bondDisputeExists' : 'disputeExists']: true,
      [bondCase ? 'getBondPanel' : 'getPanel']: [a, b, c],
      [bondCase ? 'getBondDisputeStatus' : 'getDisputeStatus']: 0n,
      getPanelPosting: { postedMask: 7n },
      [bondCase ? 'bondRewardSharePerSeat' : 'escrowRewardSharePerSeat']: 2n,
      escrowRewardSwept: false,
      getPostedAmount: (_family, _id, seat) => (seat === 1 ? 3n : 0n),
    },
    { PVT: 5n },
  );
  expect(positions.map(p => [p.kind, p.held, p.parties, p.disposition])).toEqual([
    ['court_case', 0n, [a, b, c], 'blocked'],
    ['court_collateral', 3n, [b], 'blocked'],
    ['court_reward', 2n, [b], 'blocked'],
  ]);
});
test('retired court actions distinguish case status from PVT settlement', async () => {
  const { positions } = await inventory(
    7,
    [event({ escrowId: ZeroHash })],
    {
      disputeExists: true,
      getPanel: [a, b, c],
      getDisputeStatus: 0n,
      getPanelPosting: { postedMask: 7n },
      escrowRewardSharePerSeat: 1n,
      escrowRewardSwept: false,
      getPostedAmount: () => 1n,
    },
    { PVT: 6n, retired: true },
  );
  expect(positions).toHaveLength(7);
  expect(positions[0].action).toMatch(/status.*cannot settle/i);
  for (const p of positions.slice(1)) expect(p.action).toMatch(/cannot.*pay.*burn/i);
});
