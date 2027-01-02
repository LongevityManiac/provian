import { readFileSync } from 'node:fs';
import { ZeroAddress, ZeroHash, getAddress, getCreateAddress, isAddress, sha256 } from 'ethers';
import { breakInstitutionLeaf, breakOwnerLeaf } from './break-snapshot.mjs';
import { poolRecordTypes, poolStateLeaf } from './pool-snapshot.mjs';
import { merkle, verifyProof } from './snapshot.mjs';
import {
  PVT11_CREATION_ORDER,
  pvt11CustodySeedPlan,
  pvt11EconomicSeedPlan,
  remapPVT11Balances,
  successionImports,
  verifySuccessionMembership,
} from './pvt11-succession.mjs';
import { reconcileCustody } from './pvt11-custody-inventory.mjs';
import {
  address,
  check,
  coder,
  creation,
  digest,
  institutionImmutables,
  json,
  live,
  manifestHash,
  old,
  pointer,
  registryCreation,
  retirementMarkers,
  roles,
  runtimeHash,
  unsigned,
} from './pvt11-replacement-runtime.mjs';

const rule = JSON.parse(readFileSync(new URL('../../config/policy/recourse-membership.signed.json', import.meta.url)));
const historyName = 'ProvianRecoveryHistory',
  breakName = 'ProvianBreakRecoveryHistory';
const guard = 'ProvianKernelOwnerGuard',
  proof = 'ProvianOwnerProofVerifier',
  importer = 'ProvianSuccessionImporter';
const settler = 'ProvianX402FeeSettler',
  account = 'ProvianHashAccount';
const [kernel, verifier, , escrow, promises, project, bonds, court, pool, settlement, auth, registry, validation] = roles;
const historyContract = emergency => (emergency ? breakName : historyName);
const sum = (rows, field = 'amount') => rows.reduce((n, row) => n + BigInt(row[field]), 0n);
const lower = x => x.toLowerCase();
const child = from => getCreateAddress({ from, nonce: 1 }).toLowerCase();
export const accountRoles = [
  'admin',
  'identityAttestor',
  'submitter',
  'batchApprover',
  'escrowFeeWallet',
  'promisesFeeWallet',
  'projectFeeWallet',
  'bondTechWallet',
  'operator',
  'feeRecipient',
];

export function requireBatchApprover(value) {
  const approver = isAddress(value) && getAddress(value);
  check(approver && approver !== ZeroAddress, 'batch_approver');
  return approver.toLowerCase();
}

export function validatePrior({ emergency, registry: current, priorRegistry = emergency ? ZeroAddress : old[11] }) {
  check(address(current) === old[11], 'registry_mismatch');
  if (emergency) check(priorRegistry === ZeroAddress, 'emergency_nonzero_prior');
  else check(priorRegistry === ZeroAddress || lower(priorRegistry) === old[11], 'ordinary_wrong_prior');
}

export function treasuryAddresses(state) {
  return [
    ...new Set(
      [state, ...state.schedules.filter(s => s.treasuriesSet)].flatMap(s => [
        address(s.provianTreasury),
        address(s.foundationTreasury),
      ]),
    ),
  ].sort();
}

function commitments(accounts) {
  check(
    accounts && accounts.treasuries && Object.keys(accounts).every(k => accountRoles.includes(k) || k === 'treasuries'),
    'accounts_required',
  );
  const result = {};
  for (const k of accountRoles) result[k] = accounts[k];
  for (const prev of Object.keys(accounts.treasuries).sort()) {
    const key = 'treasury:' + address(prev);
    check(!Object.hasOwn(result, key), 'duplicate_treasury');
    result[key] = accounts.treasuries[prev];
  }
  const seen = new Set();
  for (const [role, value] of Object.entries(result)) {
    check(
      typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value) && lower(value) !== ZeroHash,
      role === 'identityAttestor' ? 'emergency_non_hash_attestor' : 'curve_authority:' + role,
    );
    check(!seen.has(lower(value)), 'duplicate_commitment');
    result[role] = lower(value);
    seen.add(result[role]);
  }
  return result;
}

export function replacementLocations({ stage, deployer, nonce, accounts }) {
  const emergency = stage === 'emergency';
  const keys = emergency ? commitments(accounts) : {};
  const order = [
    ...Object.keys(keys),
    ...PVT11_CREATION_ORDER.filter(n => n !== 'ProvianOwnerSnapshot' && (emergency || n !== registry)).map(n =>
      n === historyName ? historyContract(emergency) : n,
    ),
  ];
  check(Number.isSafeInteger(nonce) && nonce >= 0, 'nonce');
  const addresses = Object.fromEntries(
    order.map((name, i) => [name, lower(getCreateAddress({ from: deployer, nonce: nonce + i }))]),
  );
  const destinations = Object.fromEntries(old.slice(3, 9).map((a, i) => [a, addresses[roles[i + 3]]]));
  return { keys, order, addresses, destinations };
}

function checkSeeds(positions, seeds) {
  for (const kind of ['bond', 'escrow']) {
    const rows = kind === 'bond' ? seeds.bonds : seeds.escrows;
    const carried = positions.filter(p => p.kind === kind && p.disposition === 'carried');
    check(rows.length === carried.length, 'seed_population:' + kind);
    for (const [i, seed] of rows.entries()) {
      const p = carried[i];
      const fields =
        kind === 'bond'
          ? ['amount', 'autonomyLevel', 'createdAt', 'lastRenewalAt', 'renewalDeadline', 'requiredAtPost']
          : ['amount', 'fee', 'autoReleaseAt', 'status', 'disputeDeadline'];
      check(
        fields.every(k => String(seed[k] ?? 0) === String(p[k])) &&
          (kind === 'bond'
            ? address(seed.agent) === address(p.id) && BigInt(p.healthFloor) === BigInt(p.amount) && BigInt(p.generation) === 0n
            : seed.escrowId === p.id &&
              address(seed.depositor) === p.parties[0] &&
              address(seed.recipient) === p.parties[1] &&
              seed.currency === Number(p.currency === 'PVT')),
        'seed_mismatch:' + kind,
      );
    }
  }
}

function reconcile(input, emergency) {
  const { snapshot: s, custody, pool: p, owners, curveParties } = input;
  for (const item of [custody, p, owners]) check(item.block === s.block && item.blockHash === s.blockHash, 'cutoff');
  check(
    address(s.predecessor) === old[0] &&
      address(p.kernel) === old[0] &&
      address(p.pool) === old[8] &&
      address(owners.registry) === old[11] &&
      address(owners.authorization) === old[10],
    'domain',
  );
  const balances = new Map(s.balances.map(b => [address(b.previousOwner), BigInt(b.amount)]));
  check(balances.size && balances.size === s.balances.length && sum(s.balances) === BigInt(s.supply), 'supply');
  const balance = a => balances.get(a) ?? 0n;
  const positions = [],
    blockers = [];
  const { digest: pin, ...body } = custody;
  check(body.inventory.length === 5 && pin === digest(body), 'inventory');
  for (const [i, row] of body.inventory.entries()) {
    check(row.source === old[i + 3] && row.name === roles[i + 3] && balance(row.source) === BigInt(row.PVT), 'custody_balance');
    reconcileCustody(row);
    for (const position of row.positions) positions.push(position);
  }
  checkSeeds(positions, custody.seeds);
  for (const loss of p.indirectLosses ?? []) {
    positions.push({
      kind: 'loss_eligibility',
      source: old[8],
      id: loss.request,
      parties: [loss.binding],
      evidenceDigest: loss.digest,
      amount: 0n,
      held: 0n,
      currency: 'PVT',
      disposition: 'blocked',
      action:
        'The transaction does not provide verifiable loss evidence. Its approval cannot be imported. Obtain a fresh attestation on the successor.',
    });
  }
  for (const intent of owners.entries.filter(e => e.kind === 'intent')) {
    positions.push({
      kind: 'restoration_intent',
      source: old[10],
      id: intent.request,
      parties: [emergency ? intent.identity : address(intent.destination)],
      amount: intent.maximumLoss,
      currency: 'PVT',
      held: 0n,
      disposition: emergency ? 'carried' : 'blocked',
      action: emergency
        ? 'The intent pays the recovered hash account after owner recovery.'
        : input.stage === 'replace'
        ? 'The retired kernel and the successor guard cannot execute this intent. Have the owner sign a fresh intent on the successor with a new request ID and an unbound destination.'
        : 'The successor guard cannot execute this intent. Please execute it before retirement, or have the owner sign a new one afterwards with a new request ID and an unbound destination.',
    });
  }
  const poolBindings = new Map();
  check(p.entries.length > 0 && p.entries[0].kind === 0 && balance(old[8]) === BigInt(p.balance), 'pool_balance');
  const leaves = p.entries.map(({ kind, data, proof }) => {
    const leaf = poolStateLeaf(old[8], s.block, kind, data);
    check(verifyProof(leaf, proof, p.root), 'pool_proof');
    if (kind === 7) {
      const [a, id] = coder.decode(poolRecordTypes[kind], data);
      check(!poolBindings.has(address(a)), 'duplicate_binding');
      poolBindings.set(address(a), id);
    }
    if (kind === 5) {
      const [id, a] = coder.decode(poolRecordTypes[kind], data);
      if (!a.withdrawn)
        positions.push({
          source: old[8],
          kind: 'allocation',
          id,
          parties: [a.identity],
          currency: 'PVT',
          amount: a.amount,
          held: a.amount,
          disposition: 'carried',
        });
    }
    return leaf;
  });
  check(merkle(leaves).root === p.root && p.entries[1]?.kind === 1, 'pool_population');
  verifySuccessionMembership(rule, p);
  const [allocated, backing] = coder.decode(poolRecordTypes[0], p.entries[0].data);
  const surplus = balance(old[8]) - allocated - backing;
  check(surplus >= 0n && sum(positions.filter(x => x.kind === 'allocation')) === allocated, 'reserve_totals');
  for (const [kind, amount] of [
    ['reserve', backing],
    ['surplus', surplus],
  ])
    if (amount)
      positions.push({
        kind,
        source: old[8],
        parties: [old[8]],
        currency: 'PVT',
        amount,
        held: amount,
        disposition: kind === 'reserve' ? 'carried' : 'unallocated',
      });
  const bindings = new Map();
  const owned = owners.entries.filter(e => e.kind === 'owner');
  for (const o of owned) {
    check(
      o.accounts.length &&
        sum(o.accounts) === BigInt(o.amount) &&
        o.commitment !== ZeroHash &&
        o.signingRoot !== ZeroHash &&
        o.leaf === breakOwnerLeaf(old[0], s.block, o.identity, o.amount, o.commitment),
      'owner_amount',
    );
    for (const a of o.accounts) {
      const who = address(a.account);
      check(!bindings.has(who) && poolBindings.get(who) === o.identity && balance(who) === BigInt(a.amount), 'binding_mismatch');
      bindings.set(who, o.identity);
    }
  }
  check(
    owners.terminal.bindings.length &&
      bindings.size &&
      bindings.size === poolBindings.size &&
      owners.terminal.bindings.every(b => bindings.get(address(b.account)) === b.identity),
    'owner_snapshot_bindings_missing',
  );
  const institutions = owners.entries.filter(e => e.kind === 'institution');
  const custodyBalance = old.slice(3, 9).reduce((n, a) => n + balance(a), 0n);
  check(
    new Set(institutions.map(e => e.source)).size === institutions.length &&
      institutions.every(e => old.slice(3, 9).includes(e.source) && balance(e.source) === BigInt(e.amount)) &&
      sum(institutions) === custodyBalance,
    'institution_population',
  );
  for (const [who, amount] of balances) {
    if (old.slice(3, 9).includes(who)) continue;
    const bound = bindings.has(who);
    positions.push({
      kind: emergency && !bound ? 'unbound_holder' : 'holder',
      address: who,
      parties: [emergency && bound ? bindings.get(who) : who],
      amount,
      held: amount,
      currency: 'PVT',
      disposition: emergency && !bound ? 'blocked' : 'carried',
      action: !emergency
        ? input.stage === 'replace'
          ? 'Import balance. Old PVT transfers and burns are closed.'
          : 'Import balance'
        : bound
        ? 'Locked until owner recovery'
        : 'No proof of ownership after a break',
    });
  }
  const bound = sum(owned),
    excluded = sum(positions.filter(p => p.kind === 'unbound_holder'));
  check(
    sum(
      positions.filter(p => p.currency === 'PVT'),
      'held',
    ) === BigInt(s.supply) &&
      bound + custodyBalance === BigInt(owners.snapshotBalance) &&
      bound + custodyBalance + BigInt(owners.unboundBalance) === BigInt(s.supply) &&
      (!emergency || excluded === BigInt(owners.unboundBalance)),
    'supply_reconciliation',
  );
  for (const position of positions) {
    if (position.disposition === 'blocked') blockers.push(position);
    if (emergency && position.disposition === 'carried') {
      const parties = position.parties.filter(a => curveParties.includes(a));
      if (parties.length)
        blockers.push({
          ...position,
          kind: 'curve_party',
          position: position.kind,
          curveParties: parties,
          action: 'The successor retains these curve addresses. Owner recovery does not change the named parties.',
        });
    }
  }
  const totals = Object.fromEntries(
    ['PVT', 'USDC'].map(unit => [
      unit,
      sum(
        blockers.filter(p => p.currency === unit),
        'held',
      ),
    ]),
  );
  return {
    accounting: positions,
    blockers,
    blockerTotals: totals,
    blockerDigest: digest(blockers),
    supply: {
      previous: s.supply,
      atActivation: emergency ? custodyBalance : s.supply,
      pendingRecovery: emergency ? bound : 0n,
      excluded,
    },
  };
}

function restorationTree(owners, destinations, hashes, block) {
  const entries = owners.entries.map(row => {
    if (row.kind !== 'institution') return row;
    const destination = destinations[row.source],
      runtimeHash = hashes[destination];
    return {
      ...row,
      destination,
      runtimeHash,
      leaf: breakInstitutionLeaf(old[0], block, row.source, destination, row.amount, runtimeHash),
    };
  });
  const tree = merkle(entries.map(r => r.leaf));
  return { root: tree.root, entries: entries.map((e, i) => ({ ...e, proof: tree.proofs[i] })) };
}

function breakImports(entries, operation) {
  const counts = entries.filter(e => e.kind.endsWith('-count'));
  check(counts.length === 2, 'break_counts');
  const calls = [];
  for (const e of [...counts, ...entries.filter(e => !counts.includes(e))]) {
    const add = (method, ...args) => calls.push(operation(auth, method, [...args, e.proof]));
    switch (e.kind) {
      case 'institution-count':
        add('commitInstitutionHistory', e.count, e.amount);
        break;
      case 'reversal-count':
        add('commitReversalHistory', e.count);
        break;
      case 'institution':
        add('importInstitutionBalance', e.source, e.destination, e.amount, e.runtimeHash);
        break;
      case 'intent':
        add('importRestorationIntent', e);
        break;
      case 'reversal':
        add('importReversalHistory', e.request, e);
        break;
      case 'owner':
        break; // Recovery requires the owner's proof after publication.
      default:
        throw Error('replacement_unknown_restoration');
    }
  }
  return calls;
}

function publish({ pointerState, artifacts }, targets, runtimes) {
  return unsigned(
    'pointer:publish',
    'pointerAuthority',
    pointerState.authority,
    pointer,
    artifacts.ProvianProtocolPointerV2.iface.encodeFunctionData('publish', [pointerState.revision, targets, runtimes]),
  );
}

function retirementSteps(input) {
  const { artifacts, deployer, config: c, deployed = {} } = input;
  const reg = registryCreation(artifacts, deployer, c.identityAttestor, old[11]);
  const markers = retirementMarkers(artifacts, deployer);
  const calls = [],
    hashes = {};
  for (const tx of [reg, ...markers.calls]) {
    hashes[tx.address] = tx.runtimeHash;
    if (Object.hasOwn(deployed, tx.address)) check(deployed[tx.address] === tx.runtimeHash, 'address_occupied');
    else calls.push(tx);
  }
  const stop = (i, method) =>
    calls.push(
      unsigned('retire:' + roles[i] + ':' + method, 'admin', c.admin, old[i], artifacts[roles[i]].iface.encodeFunctionData(method)),
    );
  if (!c.kernelHeld) stop(0, 'placeAdministrativeHold');
  if (!c.verifierHeld) stop(1, 'placeAdministrativeHold');
  if (c.minter !== ZeroAddress) stop(0, 'revokeOperationalMinter');
  if (c.currentApprover !== ZeroAddress) stop(1, 'revokeBatchApprover');
  calls.push(publish(input, markers.targets, markers.hashes));
  const nextNonce = input.nonce + calls.filter(tx => tx.from === deployer).length;
  return { reg, markers, calls, hashes, nextNonce };
}

// The reader needs the CREATE2 pins and the nonce after the remaining calls.
export function retirementLayout(input) {
  const { hashes, nextNonce } = retirementSteps(input);
  return { hashes, nextNonce };
}

function seal(input, report, details) {
  const plan = JSON.parse(
    json({
      ...report,
      deployer: address(input.deployer),
      nonce: input.nonce,
      acknowledge: input.acknowledge,
      expectedRevision: input.pointerState.revision + 1,
      ...details,
    }),
  );
  return { ...plan, digest: digest(plan) };
}

export function buildReplacement(input) {
  const { stage, snapshot: s, config: c, checkpoint, pointerState, priorRegistry, acknowledge } = input;
  const emergency = stage === 'emergency',
    replace = stage === 'replace';
  check(emergency || replace || ['survey', 'retire'].includes(stage), 'stage');
  validatePrior({ emergency, registry: c.registry, priorRegistry });
  if (stage === 'retire') check(s.state, 'prior_required');
  if (pointerState.revision === live.revision) {
    check(!replace, 'stale_revision');
    const hashes = roles.map(name => (name ? live.contracts[name].runtimeHash : ZeroHash));
    check(pointerState.manifest === manifestHash(live.revision, old, hashes), 'pointer_manifest');
  } else {
    check((replace || emergency) && pointerState.revision === live.revision + 1, 'stale_revision');
    if (emergency) check(pointerState.manifest === retirementMarkers(input.artifacts, input.deployer).manifest, 'pointer_manifest');
  }
  if (replace) {
    check(
      checkpoint?.block === s.block &&
        checkpoint.blockHash === s.blockHash &&
        checkpoint.registry === registryCreation(input.artifacts, input.deployer, c.identityAttestor, old[11]).address &&
        checkpoint.manifest === pointerState.manifest &&
        checkpoint.authority === pointerState.authority &&
        /^0x[0-9a-f]{64}$/i.test(checkpoint.transaction),
      'checkpoint',
    );
  }
  const report = {
    schema: 'provian.pvt11-replacement.v1',
    chainId: 8453,
    mode: emergency ? 'emergency' : 'ordinary',
    stage,
    pointer,
    revision: pointerState.revision,
    authority: pointerState.authority,
    authorityCommitment: input.authorityCommitment,
    predecessor: old[0],
    cutoff: { number: s.block, hash: s.blockHash, ...(replace ? { transaction: checkpoint.transaction } : {}) },
    predecessorSettings: {
      minter: c.minter,
      batchApprover: c.currentApprover,
      kernelHeld: c.kernelHeld,
      verifierHeld: c.verifierHeld,
      ...input.settingsHistory,
    },
    ...reconcile(input, emergency),
    owners: input.owners,
    pool: input.pool,
    custody: input.custody,
  };
  if (acknowledge !== undefined) check(stage !== 'survey' && acknowledge === report.blockerDigest, 'wrong_acknowledgement');
  report.blocked = report.blockers.length > 0 && acknowledge === undefined;
  if (stage === 'survey' && !s.state) return noCalls(report);
  if (!emergency) {
    check(address(c.activeAdmin) === c.admin && c.identityAttestor !== c.restorationAuthority, 'admin');
    check(c.bondExecutor === ZeroAddress || c.bondExecutor === c.admin, 'bond_executor');
  }
  if (stage === 'retire' || stage === 'survey') {
    const { reg, markers, calls, hashes, nextNonce } = retirementSteps(input);
    // Encode the whole successor against the projected shutdown. No receipt
    // exists yet and none of these successor calls may leave the preview.
    encodeSuccessor({
      ...input,
      stage: 'replace',
      config: { ...c, kernelHeld: true, verifierHeld: true, minter: ZeroAddress, currentApprover: ZeroAddress },
      pointerState: { ...pointerState, revision: pointerState.revision + 1, manifest: markers.manifest },
      nonce: nextNonce,
      // Nonzero encoding stand-in only. The operator chooses the actual approver at replace.
      batchApprover: input.deployer,
    });
    if (report.blocked || stage === 'survey') return noCalls(report);
    return seal(input, report, {
      calls,
      addresses: { [registry]: reg.address },
      components: markers.targets,
      componentRuntimeHashes: markers.hashes,
      runtimeHashes: hashes,
      postImportChecks: [
        'Deploy the registry first. Verify the registry was mined in an earlier block than marker publication. The checkpoint checks its code in the preceding block.',
        'Check registry ancestry, marker code, both holds and both revocations. Repeat custody survey immediately before publication.',
        'Use only the finalized marker publication receipt as the replacement cutoff.',
      ],
    });
  }
  return encodeSuccessor(input, report);
}

function noCalls(report) {
  return JSON.parse(json({ ...report, calls: [] }));
}

function encodeSuccessor(input, report) {
  const { artifacts, stage, snapshot: s, config: c, pointerState, nonce } = input;
  const emergency = stage === 'emergency';
  const deployer = address(input.deployer);
  const { keys, order, addresses: a, destinations } = replacementLocations({ ...input, deployer });
  const calls = [],
    hashes = {};
  if (!emergency) {
    check(
      pointerState.revision === live.revision + 1 && pointerState.manifest === retirementMarkers(artifacts, deployer).manifest,
      'pointer_manifest',
    );
    check(
      c.kernelHeld && c.verifierHeld && c.minter === ZeroAddress && c.currentApprover === ZeroAddress && s.state.administrativeHold,
      'shutdown',
    );
    const reg = registryCreation(artifacts, deployer, c.identityAttestor, old[11]);
    a[registry] = reg.address;
    hashes[reg.address] = reg.runtimeHash;
  }
  const w = emergency
    ? { ...c, ...Object.fromEntries(accountRoles.map(k => [k, a[k]])), restorationAuthority: a.admin, bondExecutor: a.admin }
    : { ...c, batchApprover: requireBatchApprover(input.batchApprover) };
  const recoveries = emergency
    ? treasuryAddresses(s.state).map(previous => ({ previous, successor: a['treasury:' + previous] }))
    : [];
  if (emergency) {
    check(
      recoveries.every(r => r.successor) && Object.keys(keys).length === accountRoles.length + recoveries.length,
      'missing_treasury_recovery',
    );
    check(!Object.values(keys).includes(lower(input.authorityCommitment)), 'duplicate_commitment');
  }
  if (report?.blocked) return noCalls(report);
  check(
    s.chainId === 8453 &&
      s.mode === (emergency ? 'cryptographic-break' : 'ordinary') &&
      s.state.beneficiaryVerifier.verifier === ZeroAddress &&
      address(s.state.eligibilityVerifier.verifier) === old[1] &&
      s.state.epochs.length === Number(s.state.lastOpenedEpoch),
    'snapshot',
  );
  check(s.historyCount > 0 && s.counts.claims > 0 && BigInt(s.counts.claims) === BigInt(s.state.nextCursor), 'history_count');
  const carried = remapPVT11Balances(s, destinations);
  // Only nonce-derived addresses can move. The ordinary CREATE2 registry
  // keeps its own balance like any other holder.
  const factory = emergency ? child(a[auth]) : ZeroAddress;
  a.RecourseStandingConsent = child(a[pool]);
  const moving = new Set(order.map(name => a[name]));
  moving.add(a.RecourseStandingConsent);
  if (emergency) moving.add(factory);
  check(!carried.balances.some(b => moving.has(b.previousOwner)), 'occupied_destination');
  const { admin, identityAttestor, submitter, batchApprover } = w;
  const history = historyContract(emergency),
    token = a[kernel];
  const hashAccountCodeHash = runtimeHash(artifacts[account], {});
  const state = { ...s.state, administrativeHold: true };
  const recovered = who => (emergency ? a['treasury:' + address(who)] : who);
  const economics = pvt11EconomicSeedPlan({ state, predecessor: old[0], block: s.block, artifact: artifacts[history] });
  const seeds = input.custody.seeds;
  const custody = Object.fromEntries(
    [
      [escrow, 1, 3, seeds.escrows],
      [bonds, 2, 6, seeds.bonds],
    ].map(([name, kind, i, rows]) => [
      name,
      pvt11CustodySeedPlan({ kernel: token, predecessor: old[i], block: s.block, blockHash: s.blockHash, kind, seeds: rows }),
    ]),
  );
  const values = {};
  for (const name of roles.slice(3, 9)) {
    values[name] = institutionImmutables(name, token, custody, a[name]);
    hashes[a[name]] = runtimeHash(artifacts[name], values[name]);
  }
  const restoration = emergency ? restorationTree(input.owners, destinations, hashes, s.block) : null;
  const root = emergency ? restoration.root : carried.balanceRoot;
  const total = emergency ? input.owners.snapshotBalance : s.supply;
  const previousAuthorization = emergency ? ZeroAddress : old[10];
  const poolState = {
    predecessor: old[8],
    blockNumber: s.block,
    root: input.pool.root,
    entries: input.pool.entries.length,
    afterBreak: emergency,
  };
  const v = state.eligibilityVerifier;
  const params = {
    [registry]: [pointer, identityAttestor, true, ZeroAddress],
    [history]: [old[0], s.block, s.historyRoot, s.historyCount, economics.state, emergency ? recoveries : false],
    [proof]: [],
    [validation]: [],
    [guard]: [token, old[0], pointer, a[proof], hashAccountCodeHash],
    [auth]: [token, root, old[0], s.block, emergency, hashAccountCodeHash, 0, previousAuthorization],
    [kernel]: [
      {
        authority: admin,
        root,
        previousKernel: old[0],
        snapshotBlock: s.block,
        snapshotTotal: total,
        history: a[history],
        pointer,
        registry: a[registry],
        afterCryptographicBreak: emergency,
        authorization: a[auth],
        claimValidation: a[validation],
        ownerGuard: a[guard],
      },
    ],
    [verifier]: [token, v.configurationId, v.version],
    [escrow]: [admin, w.escrowFeeWallet, c.usdc, token, token, token, custody[escrow].manifest],
    [promises]: [admin, w.promisesFeeWallet, c.usdc, token, token],
    [project]: [admin, w.projectFeeWallet, c.usdc, token, token],
    [bonds]: [admin, w.bondTechWallet, token, token, token, custody[bonds].manifest, seeds.bps],
    [court]: [admin, a[escrow], token, token, token],
    [pool]: [token, pointer, coder.decode(poolRecordTypes[1], input.pool.entries[1].data)[1], poolState],
    [settlement]: [submitter, pointer],
    [importer]: [a[history], a[auth]],
    [settler]: [c.usdc, w.operator, w.feeRecipient, c.permit2Proxy, token],
  };
  Object.assign(values, {
    [registry]: { pointer, identityAttestor, previousRegistry: ZeroAddress, afterCryptographicBreak: true },
    [history]: {
      predecessor: old[0],
      lastGoodBlock: s.block,
      root: s.historyRoot,
      entryCount: s.historyCount,
      readPredecessor: false,
      economicRoot: economics.state.economicRoot,
      economicEntryCount: economics.rows.length,
      historicalEpochCount: state.lastOpenedEpoch,
      ...(emergency
        ? {
            hashAccountCodeHash,
            treasuryRecoveryHash: sha256(coder.encode([artifacts[history].iface.deploy.inputs[5]], [recoveries])),
          }
        : {}),
    },
    [guard]: {
      kernel: token,
      protocolPointer: pointer,
      predecessorSource: old[0],
      proofVerifier: a[proof],
      hashAccountCodeHash,
      _priorOwnerAuth: live.contracts[guard].address,
    },
    [auth]: {
      kernel: token,
      restorationRoot: root,
      predecessor: old[0],
      lastGoodBlock: s.block,
      cryptographicBreak: emergency,
      pendingBreakAmount: 0,
      hashAccountCodeHash,
      hashAccountFactory: factory,
      previousAuthorization,
    },
    [kernel]: {
      predecessorHistory: a[history],
      snapshotBalance: total,
      ownerGuard: a[guard],
      protocolPointer: pointer,
      _initialAuthorization: a[auth],
      _initialRegistry: a[registry],
      _initialClaimValidation: a[validation],
      _inheritedEpochCount: state.lastOpenedEpoch,
    },
    [verifier]: { KERNEL: token, DEPLOYMENT_CHAIN_ID: 8453, CONFIGURATION_ID: v.configurationId, CONFIGURATION_VERSION: v.version },
    [settlement]: { pointer, submitter },
    [importer]: { history: a[history], authorization: a[auth] },
    [settler]: { usdc: c.usdc, operator: w.operator, feeRecipient: w.feeRecipient, permit2Proxy: c.permit2Proxy, pvt: token },
  });
  if (emergency) hashes[factory] = runtimeHash(artifacts.ProvianHashAccountFactory, {});
  hashes[a.RecourseStandingConsent] = runtimeHash(artifacts.RecourseStandingConsent, { pool: a[pool] });
  for (const [i, name] of order.entries()) {
    const artifact = artifacts[keys[name] ? account : name];
    const data = creation(artifact, keys[name] ? [keys[name]] : params[name]);
    hashes[a[name]] = runtimeHash(artifact, values[name] ?? {});
    calls.push(
      unsigned('deploy:' + name, 'deployer', deployer, null, data, {
        nonce: nonce + i,
        address: a[name],
        runtimeHash: hashes[a[name]],
      }),
    );
  }
  const operation = (name, method, args = [], from = deployer) =>
    unsigned(
      name + ':' + method,
      from === admin ? 'admin' : 'deployer',
      from,
      a[name],
      artifacts[name].iface.encodeFunctionData(method, args),
    );
  const batches = successionImports({
    carried: emergency ? { ...carried, balances: [] } : carried,
    artifacts,
    a: { ...a, [historyName]: a[history] },
    deployer,
    operation,
  });
  const counts = [0, 0, 0, 0];
  for (const row of carried.history) counts[row.type === 'batch' ? 3 : row.kind]++;
  check(
    ['claims', 'anchors', 'wallets', 'batches'].every((key, i) => counts[i] > 0 && counts[i] === s.counts[key]),
    'history_count',
  );
  for (const tx of [...batches.historyBatches, ...batches.balanceBatches])
    calls.push(unsigned(tx.label, 'deployer', deployer, tx.to, tx.data));
  for (const e of economics.rows)
    calls.push(
      operation(history, 'importEconomicEntry', [e.index, e.data, e.proof]),
      operation(history, 'applyEconomicEntry', [token, e.index]),
    );
  if (emergency) for (const call of breakImports(restoration.entries, operation)) calls.push(call);
  for (const [name, plan] of Object.entries(custody))
    for (const row of plan.rows) calls.push(operation(name, 'importCustodySeed', [row.index, row.data, row.proof]));
  for (const e of input.pool.entries) calls.push(operation(pool, 'importPoolState', [e.kind, e.data, e.proof]));
  calls.push(operation(pool, 'activatePoolHistory'));
  const configure = (name, method, ...args) => calls.push(operation(name, method, args, admin));
  configure(escrow, 'setCourtContract', a[court]);
  configure(bonds, 'setCourtContract', a[court]);
  if (w.bondExecutor !== ZeroAddress) configure(bonds, 'setExecutor', w.bondExecutor);
  configure(court, 'setBondPool', a[bonds]);
  configure(verifier, 'appointBatchApprover', batchApprover);
  configure(kernel, 'appointOperationalMinter', a[settlement]);
  if (w.restorationAuthority !== admin) configure(kernel, 'appointRestorationAuthority', w.restorationAuthority);
  configure(kernel, 'armEpochZero', {
    epochZeroStartsAt: state.epochZeroStartsAt,
    genesisStartsAt: state.genesisStartsAt,
    genesisEndsAt: state.genesisEndsAt,
    initialMintRate: state.mintRate,
    provianTreasury: recovered(state.provianTreasury),
    foundationTreasury: recovered(state.foundationTreasury),
    eligibilityVerifier: { ...v, verifier: a[verifier] },
    initialFinalizedCursor: state.nextCursor,
    combinedCapMode: 1,
    genesisCap: state.genesisCap,
    fixedCombinedCap: state.combinedCap,
  });
  const targets = roles.map(name => (name ? a[name] : ZeroAddress));
  check(new Set(targets).size === 13 && targets.every((t, i) => i === 2 || !old.includes(t)), 'reused_role');
  const runtimes = targets.map(t => (t === ZeroAddress ? ZeroHash : hashes[t]));
  calls.push(publish(input, targets, runtimes));
  configure(kernel, 'resumeFromAdministrativeHold');
  if (!report) return;
  return seal(input, report, {
    calls,
    addresses: a,
    components: targets,
    componentRuntimeHashes: runtimes,
    runtimeHashes: hashes,
    configuration: w,
    commitments: keys,
    recoveries,
    restoration,
    restorationRoot: root,
    custodySeeds: custody,
    snapshot: {
      ...carried,
      deployedHistoryState: { ...state, economicRoot: economics.state.economicRoot, economicCount: economics.state.economicCount },
    },
    postImportChecks: [
      'Compare every runtime and authority, including live hash account commitments. Require the expected pointer revision.',
      'Check every imported monetary record, history root, count and completion, epoch state, and restoration readiness.',
      'Reconcile supply, every destination, owner proof, custody seed, membership record and reserve total.',
      'Confirm the armed kernel is held. Publish and verify all thirteen roles. The last call ends the hold. Omit the last call to keep settlement held.',
    ],
  });
}
