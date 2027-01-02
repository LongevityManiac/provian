import { Interface, ZeroAddress, ZeroHash, keccak256, zeroPadValue } from 'ethers';
import { address, check, coder, digest, groups, json, live, old, roles } from './pvt11-replacement-runtime.mjs';
import { verifyInstitutionRuntime } from './institution-snapshot.mjs';

const token = new Interface([
  'function balanceOf(address) view returns(uint256)',
  'event Transfer(address indexed from,address indexed to,uint256 value)',
]);
const bps = ['DepositBurnBps', 'DepositFeeBps', 'RenewalBurnBps', 'RenewalFeeBps'];
const maxUnfundedSeed = (1n << 128n) - 1n;
const unique = xs => [...new Set(xs)];
const ids = (events, key) => unique(events.map(e => e.args[key]).filter(Boolean));
const currency = row => {
  check(row.currency === 0n || row.currency === 1n, 'unknown_currency');
  return row.currency === 1n ? 'PVT' : 'USDC';
};

export function parseEvents(iface, logs, target, from, to) {
  let previous = -1n;
  return logs.map(log => {
    const pos = (BigInt(log.blockNumber) << 64n) + BigInt(log.logIndex);
    check(
      !log.removed &&
        log.address.toLowerCase() === target &&
        Number(log.blockNumber) >= from &&
        Number(log.blockNumber) <= to &&
        pos > previous,
      'event_domain',
    );
    previous = pos;
    const event = iface.parseLog(log);
    check(event, 'unknown_event:' + target);
    return event;
  });
}

export function reconcileCustody(row) {
  for (const unit of ['PVT', 'USDC']) {
    const positions = row.positions.filter(p => p.currency === unit);
    const sum = list => list.reduce((n, p) => n + BigInt(p.held), 0n);
    check(positions.every(p => BigInt(p.held) >= 0n) && sum(positions) === BigInt(row[unit]), unit + '_balance');
    if (unit === 'PVT')
      check(sum(positions.filter(p => p.disposition !== 'unallocated')) === BigInt(row.encumberedPVT), 'encumbrance:' + row.name);
  }
}

async function escrow({ events, read, position, seeds, feeWallet }) {
  for (const id of ids(events, 'escrowId')) {
    const [e, deadline, pending, fee, beneficiary] = await Promise.all(
      ['escrows', 'disputeDeadline', 'pendingWithdrawal', 'pendingFee', 'pendingBeneficiary'].map(n => read(n, id)),
    );
    const parties = [address(e.depositor), address(e.recipient)],
      unit = currency(e);
    const status = Number(e.status);
    if ([0, 1, 3].includes(status)) {
      const seed = {
        escrowId: id,
        depositor: e.depositor,
        recipient: e.recipient,
        amount: e.amount,
        fee: e.fee,
        autoReleaseAt: e.autoReleaseAt,
        currency: Number(e.currency),
      };
      // Even an unfunded seed adds its full face amount to the uint256 manifest total.
      if (status === 0 && e.amount > maxUnfundedSeed) {
        position('escrow', id, parties, unit, e.amount, 'blocked', 'This escrow can never be funded and is left behind.', {
          held: 0n,
          status,
          fee: e.fee,
          autoReleaseAt: e.autoReleaseAt,
          disputeDeadline: deadline,
        });
      } else if (status && unit === 'USDC') {
        const exit =
          status === 1
            ? 'Depositor can release now. Anyone can release at or after autoReleaseAt.'
            : 'Admin or court can resolve. Anyone can claim timeout at disputeDeadline without an active court case.';
        position(
          'usdc_escrow',
          id,
          [...parties, feeWallet],
          unit,
          e.amount,
          'blocked',
          exit + ' Withdraw all credits before retirement. Publication permanently locks escrow USDC.',
          { status, fee: e.fee, autoReleaseAt: e.autoReleaseAt, disputeDeadline: deadline },
        );
      } else {
        if (status) Object.assign(seed, { status, disputeDeadline: deadline });
        seeds.escrows.push(seed);
        position('escrow', id, parties, unit, e.amount, 'carried', 'Import escrow seed', {
          held: status ? e.amount - e.fee : 0n,
          fee: e.fee,
          status,
          autoReleaseAt: e.autoReleaseAt,
          disputeDeadline: deadline,
        });
      }
    }
    if (pending)
      position(
        'pending_withdrawal',
        id,
        [address(beneficiary)],
        unit,
        pending,
        'blocked',
        'Anyone can call withdrawResolvedFunds for the beneficiary before retirement',
      );
    if (fee)
      position(
        'pending_fee',
        id,
        [feeWallet],
        'USDC',
        fee,
        'blocked',
        'Anyone can call withdrawFee for the fee wallet before retirement',
      );
  }
}

async function promises({ events, read, position }) {
  for (const id of ids(events, 'promiseId')) {
    const p = await read('promises', id);
    if (p.status > 1n) continue;
    position(
      'open_promise',
      id,
      [p.borrower, p.lender].filter(a => a !== ZeroAddress),
      currency(p),
      p.status ? p.repayAmount : p.principal,
      'blocked',
      p.status
        ? 'Borrower must settle or either party can mark default at the deadline. Anyone can mark default after grace.'
        : 'Borrower must cancel before retirement',
      { held: 0n, principal: p.principal, repayAmount: p.repayAmount, deadline: p.deadline, status: p.status },
    );
  }
}

async function project({ events, read, position }) {
  for (const id of ids(events, 'poolId')) {
    const p = await read('pools', id),
      unit = currency(p);
    const active = p.status < 2n;
    const accounts = ids(
      events.filter(e => e.args.poolId === id),
      'contributor',
    );
    const list = await groups(
      Array.from({ length: Number(await read('getContributorCount', id)) }, (_, i) => i),
      i => read('getContributor', id, i),
    );
    check(list.every(a => accounts.includes(a)) && unique(list).length === list.length, 'project_contributors');
    const exit = [
      p.status === 0n && 'Contributor can withdrawContribution while open, including after the deadline',
      p.status === 1n &&
        'Creator or admin can executePool with false while funded, paying target and fee wallet and returning excess',
      'Admin can refundPool immediately while open or funded. Anyone can refundPool at or after the deadline',
    ]
      .filter(Boolean)
      .join('. ');
    let sum = 0n;
    for (const account of accounts) {
      const [amount, pending] = await Promise.all(['contributions', 'pendingRefunds'].map(n => read(n, id, account)));
      if (amount) {
        check(list.includes(account), 'project_contributor_missing');
        sum += amount;
      }
      const disposition = unit === 'PVT' ? 'blocked' : 'claimable_at_predecessor';
      const details = {
        creator: p.creator,
        target: p.target,
        deadline: p.deadline,
        status: p.status,
        threshold: p.threshold,
        fee: p.fee,
      };
      if (active && amount)
        position(
          'project_contribution',
          id,
          [account],
          unit,
          amount,
          disposition,
          (unit === 'PVT' ? 'Settle before retirement. ' : '') + exit,
          details,
        );
      if (pending)
        position(
          'pending_refund',
          id,
          [account],
          unit,
          pending,
          disposition,
          'Credited contributor can claimPendingRefund in any status' + (unit === 'PVT' ? ' before retirement' : ''),
          details,
        );
    }
    check(sum === p.totalContributed, 'project_total');
  }
}

async function bonds({ events, read, seeds, position }) {
  const filed = new Map(),
    claims = new Map(),
    generation = new Map(),
    coverage = [];
  for (const { name, args } of events) {
    if (name === 'BondPosted') generation.set(args.agent, (generation.get(args.agent) ?? 0n) + 1n);
    if (name === 'ClaimCovered') coverage.push({ ...args.toObject(), generation: generation.get(args.agent) ?? 0n });
  }
  for (const id of ids(events, 'claimId')) {
    const [exists, panel, c] = await Promise.all(['claimExists', 'agreedPanel', 'claims'].map(n => read(n, id)));
    if (!exists) {
      check(panel === ZeroHash, 'orphan_agreed_panel');
      continue;
    }
    check(
      coverage.some(
        x =>
          x.claimId === id &&
          x.agent === c.agent &&
          x.claimant === c.claimant &&
          x.panelHash === panel &&
          (c.status !== 0n || x.generation === generation.get(c.agent) || (!generation.has(c.agent) && x.generation === 0n)),
      ),
      'agreed_panel_mismatch',
    );
    filed.set(id, { claim: c, panel });
    if (c.status !== 0n) continue;
    claims.set(c.agent, (claims.get(c.agent) ?? 0n) + 1n);
    position('pending_claim', id, [c.agent, c.claimant], 'PVT', 0n, 'blocked', 'Close the claim and settle its agreed panel', {
      panel,
    });
    if (c.filingFee)
      position('filing_fee', id, [c.claimant], 'PVT', c.filingFee, 'blocked', 'Settle the filing fee with the claim');
  }
  for (const agent of ids(events, 'agent')) {
    const [b, floor, gen, requiredAtPost] = await Promise.all(
      ['bonds', 'healthFloor', 'bondGeneration', 'requiredAtPost'].map(n => read(n, agent)),
    );
    check(b.pendingClaims === (claims.get(agent) ?? 0n) && gen === (generation.get(agent) ?? 0n), 'bond_history');
    if (b.status !== 1n) continue;
    const reasons = [];
    if (b.pendingClaims) reasons.push('pending_claims');
    if (floor !== b.amount) reasons.push('health_floor');
    if (gen !== 0n) reasons.push('generation');
    if (
      !b.amount ||
      !requiredAtPost ||
      ![2n, 3n].includes(b.autonomyLevel) ||
      !b.createdAt ||
      b.lastRenewalAt < b.createdAt ||
      b.renewalDeadline < b.lastRenewalAt
    )
      reasons.push('invalid_seed');
    for (const x of coverage.filter(x => x.agent === agent && x.generation === gen)) {
      const record = filed.get(x.claimId);
      if (record) {
        if (record.claim.status !== 0n && record.claim.agent === agent && record.claim.claimant === x.claimant) {
          reasons.push('agreed_panel');
          position(
            'agreed_panel',
            x.claimId,
            [agent, x.claimant],
            'PVT',
            0n,
            'blocked',
            'Withdraw this bond. A new seed cannot preserve the agreed panel or the filed claim identifier.',
            { panel: record.panel, generation: gen },
          );
        }
        continue;
      }
      reasons.push('coverage');
      position(
        'claim_coverage',
        x.claimId,
        [agent, x.claimant],
        'PVT',
        0n,
        'blocked',
        'Agent must withdraw this bond to end the coverage',
        { panel: x.panelHash, generation: gen },
      );
    }
    if (!reasons.length)
      seeds.bonds.push({
        agent,
        amount: b.amount,
        autonomyLevel: b.autonomyLevel,
        createdAt: b.createdAt,
        lastRenewalAt: b.lastRenewalAt,
        renewalDeadline: b.renewalDeadline,
        requiredAtPost,
      });
    position(
      'bond',
      agent,
      [agent],
      'PVT',
      b.amount,
      reasons.length ? 'blocked' : 'carried',
      reasons.length ? 'Resolve outstanding claims and withdraw the incompatible bond' : 'Import bond seed',
      {
        healthFloor: floor,
        generation: gen,
        requiredAtPost,
        autonomyLevel: b.autonomyLevel,
        createdAt: b.createdAt,
        lastRenewalAt: b.lastRenewalAt,
        renewalDeadline: b.renewalDeadline,
        reasons,
      },
    );
  }
}

async function court({ events, read, position }, sources) {
  const cases = new Map();
  for (const family of [1, 2]) {
    const bond = family === 2,
      field = bond ? 'claimId' : 'escrowId';
    for (const id of ids([...sources[bond ? 6 : 3], ...events], field)) {
      const key = keccak256(coder.encode(['uint8', 'bytes32'], [family, id]));
      cases.set(key, { family, id, bond });
    }
  }
  const keys = unique([
    ...ids(events, 'caseKey'),
    ...ids(events, 'escrowId').map(id => keccak256(coder.encode(['uint8', 'bytes32'], [1, id]))),
    ...ids(events, 'claimId').map(id => keccak256(coder.encode(['uint8', 'bytes32'], [2, id]))),
  ]);
  for (const key of keys) {
    check(cases.has(key), 'unknown_court_case');
    const { id, family, bond } = cases.get(key),
      prefix = bond ? 'bond' : 'escrow';
    const exists = await read(bond ? 'bondDisputeExists' : 'disputeExists', id);
    const panel = exists ? await read(bond ? 'getBondPanel' : 'getPanel', id) : [];
    if (exists && (await read(bond ? 'getBondDisputeStatus' : 'getDisputeStatus', id)) !== 1n)
      position('court_case', id, Array.from(panel), 'PVT', 0n, 'blocked', 'Close the case before retirement', { family });
    const [posting, share, swept] = await Promise.all([
      read('getPanelPosting', family, id),
      read(prefix + 'RewardSharePerSeat', key),
      !bond && read('escrowRewardSwept', key),
    ]);
    for (let seat = 0; seat < 3; seat++) {
      const amount = await read('getPostedAmount', family, id, seat);
      const posted = Boolean(Number(posting.postedMask) & (1 << seat));
      const parties = panel[seat] ? [panel[seat]] : [old[7]];
      if (amount)
        position('court_collateral', id, parties, 'PVT', amount, 'blocked', 'Settle arbitrator collateral', { family, seat });
      if (share && (posted ? amount > 0n : !swept))
        position('court_reward', id, parties, 'PVT', share, 'blocked', 'Settle or sweep the outstanding seat reward', {
          family,
          seat,
        });
    }
  }
}

// A direct token transfer can add surplus. Count it independently, including
// transfers between institutions, before treating any residual as unallocated.
async function usdcLedger(port, usdc, from, block) {
  const accounts = old.slice(3, 8),
    topics = accounts.map(a => zeroPadValue(a, 32));
  const transfer = token.getEvent('Transfer').topicHash;
  const ledger = new Map(accounts.map(a => [a, 0n]));
  for (const [field, filter, sign] of [
    ['to', [transfer, null, topics], 1n],
    ['from', [transfer, topics], -1n],
  ]) {
    const events = parseEvents(token, await port.logs(usdc, from, block, filter), usdc, from, block);
    for (const { args } of events) {
      const who = args[field].toLowerCase();
      check(ledger.has(who), 'usdc_log_target');
      ledger.set(who, ledger.get(who) + sign * args.value);
    }
  }
  return ledger;
}

// The old kernel refuses every debit. Only escrow checks publication on
// every user call, so USDC and status-only exits elsewhere need separate treatment.
function retiredAction(p) {
  switch (p.kind) {
    case 'escrow':
      return p.disposition === 'carried' ? 'Import escrow seed. All old escrow exits are closed.' : p.action;
    case 'usdc_escrow':
    case 'pending_withdrawal':
    case 'pending_fee':
      return 'Funds are permanently locked. The old escrow rejects releases, dispute settlement and all withdrawals.';
    case 'surplus':
      return p.source === old[3] && p.currency === 'USDC' ? 'Surplus USDC is permanently locked in the old escrow.' : p.action;
    case 'open_promise':
      if (!p.status) return 'The borrower can still call cancelPromise at the old address.';
      return (
        (p.currency === 'PVT'
          ? 'The borrower cannot settle in retired PVT.'
          : 'The borrower can still call settlePromise with false for USDC at the old address.') +
        ' Either party can call markDefault at the deadline and anyone can do so after grace.'
      );
    case 'project_contribution':
    case 'pending_refund':
      if (p.currency === 'USDC') return 'Still available at the old project pool. ' + p.action;
      return p.kind === 'pending_refund'
        ? 'The old pool records the credit, but claimPendingRefund cannot transfer retired PVT.'
        : 'The old pool cannot pay through withdrawContribution or executePool. When allowed, refundPool records a credit that cannot be withdrawn.';
    case 'bond':
    case 'claim_coverage':
    case 'agreed_panel':
    case 'pending_claim':
    case 'filing_fee':
      return p.disposition === 'carried'
        ? 'Import bond seed. The agent cannot withdraw the old bond.'
        : 'The agent cannot withdraw the old bond. The old pool cannot settle claims, refund filing fees or burn them.';
    case 'court_case':
      return 'The old court can still record status changes, but cannot settle escrow or bond disputes that require escrow calls or PVT moves.';
    case 'court_collateral':
    case 'court_reward':
      return 'The old court cannot pay out or burn retired PVT collateral or rewards.';
    default:
      return p.action;
  }
}

export async function custodyPositions({ slot: i, sources, read, seeds, epoch, PVT, USDC, retired = false }) {
  const events = sources[i],
    name = roles[i],
    source = old[i];
  const positions = [];
  function position(kind, id, parties, currency, amount, disposition, action, extra = {}) {
    positions.push({
      source,
      kind,
      id,
      parties: parties.map(address),
      currency,
      amount,
      held: amount,
      disposition,
      action,
      ...extra,
    });
  }
  for (const e of events.filter(e => e.name.endsWith('Scheduled'))) {
    const policy = e.name.slice(0, -9);
    check(i === 6 && bps.includes(policy) && e.args.effectiveEpoch <= epoch, 'unsupported_policy:' + name + ':' + e.name);
  }
  if (i === 6)
    for (const [param, key] of bps.entries()) {
      const [exists, value] = await read('active' + key);
      if (exists) seeds.bps.push({ param, bps: value });
    }
  const handler = [escrow, promises, project, bonds, court][i - 3];
  await handler({ events, read, position, seeds, feeWallet: i === 3 ? address(await read('feeWallet')) : undefined }, sources);
  for (const [unit, total] of Object.entries({ PVT, USDC })) {
    const surplus = total - positions.filter(p => p.currency === unit).reduce((n, p) => n + p.held, 0n);
    check(surplus >= 0n, unit + '_balance');
    if (surplus)
      position(
        'surplus',
        source,
        [source],
        unit,
        surplus,
        'unallocated',
        unit === 'PVT'
          ? 'Move with custody balance'
          : i === 3
          ? 'Publication permanently locks escrow USDC'
          : 'No successor credit or withdrawal right',
      );
  }
  if (retired) for (const p of positions) p.action = retiredAction(p);
  return positions;
}

export async function custodyInventory({ port, artifacts, block, blockHash, usdc, epoch, retired }) {
  const slots = [3, 4, 5, 6, 7],
    sources = {},
    seeds = { escrows: [], bonds: [], bps: [] };
  const from = Math.min(...slots.map(i => live.contracts[roles[i]].deployment.block));
  const [logs, ledger] = await Promise.all([port.logs(old.slice(3, 8), from, block), usdcLedger(port, usdc, from, block)]);
  check(
    logs.every(l => old.slice(3, 8).includes(l.address.toLowerCase())),
    'custody_log_domain',
  );
  for (const i of slots)
    sources[i] = parseEvents(
      artifacts[roles[i]].iface,
      logs.filter(l => l.address.toLowerCase() === old[i]),
      old[i],
      live.contracts[roles[i]].deployment.block,
      block,
    );
  const inventory = [];
  for (const i of slots) {
    const name = roles[i],
      source = old[i],
      artifact = artifacts[name];
    const pin = live.contracts[name];
    const code = await port.code(source, blockHash);
    check(verifyInstitutionRuntime(artifact, code) === pin.runtimeHash, 'institution_runtime');
    const read = async (method, ...args) => {
      const result = artifact.iface.decodeFunctionResult(
        method,
        await port.call(source, artifact.iface.encodeFunctionData(method, args), blockHash),
      );
      return result.length === 1 ? result[0] : result;
    };
    for (const method of ['pvt', 'epochClock', 'issuanceIndex', 'usdc'])
      if (artifact.iface.hasFunction(method))
        check(address(await read(method)) === (method === 'usdc' ? usdc : old[0]), 'institution_link:' + method);
    if (artifact.iface.hasFunction('custodySeedsReady')) check(await read('custodySeedsReady'), 'incomplete_seeds');
    const balance = async to =>
      token.decodeFunctionResult('balanceOf', await port.call(to, token.encodeFunctionData('balanceOf', [source]), blockHash))[0];
    const [PVT, USDC, encumberedPVT] = await Promise.all([
      balance(old[0]),
      balance(usdc),
      artifact.iface.hasFunction('encumberedPVT') ? read('encumberedPVT') : 0n,
    ]);
    check(USDC === ledger.get(source), 'USDC_balance');
    const positions = await custodyPositions({ slot: i, sources, read, seeds, epoch, PVT, USDC, retired });
    const row = { name, source, PVT, USDC, encumberedPVT, positions };
    reconcileCustody(row);
    inventory.push(row);
  }
  const result = JSON.parse(json({ block, blockHash, inventory, seeds }));
  return { ...result, digest: digest(result) };
}
