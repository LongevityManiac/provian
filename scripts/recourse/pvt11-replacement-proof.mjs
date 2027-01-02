import assert from 'node:assert/strict';
import { ZeroAddress, ZeroHash, keccak256 } from 'ethers';
import { verifyProof } from './snapshot.mjs';
import { poolRecordTypes } from './pool-snapshot.mjs';
import { address, check, coder, groups, json, old, roles } from './pvt11-replacement-runtime.mjs';

const eq = (actual, expected, label) => assert.equal(json(actual).toLowerCase(), json(expected).toLowerCase(), label);
const nonempty = (rows, label) => check(rows.length > 0, 'empty_' + label);

// A refreshed membership snapshot has a different domain, and after a break
// different primaries. Compare each stored field instead of comparing roots.
async function provePool(plan, read) {
  const pool = roles[8],
    emergency = plan.mode === 'emergency';
  const standing = await read(pool, 'standingMembership');
  const host = (name, ...args) => read(pool, name, ...args);
  const companion = (name, ...args) => read('RecourseStandingConsent', name, ...args);
  eq(standing, plan.addresses.RecourseStandingConsent, 'standing host');
  eq(await host('poolHistoryReady'), true);
  eq(await host('importedPoolEntries'), String(plan.pool.entries.length));
  const [source, block, root, count, afterBreak] = await host('poolSnapshot');
  eq(
    [source, block, root, count, afterBreak],
    [old[8], String(plan.cutoff.number), plan.pool.root, String(plan.pool.entries.length), emergency],
  );
  const seen = new Map();
  await groups(plan.pool.entries, async ({ kind, data }) => {
    seen.set(kind, (seen.get(kind) ?? 0) + 1);
    const [key, v, x, n, r, d, required] = coder.decode(poolRecordTypes[kind], data);
    switch (kind) {
      case 0:
        eq(await host('allocatedRestorations'), key);
        eq(await host('accountedBacking'), v);
        break;
      case 1:
        eq(await host('monthlyRuleAt', key), v);
        break;
      case 2:
        eq(await host('addressConsent', key), v);
        eq(await host('primaryAddress', key), emergency ? ZeroAddress : x);
        eq(await host('requiresSnapshotRecovery', key), emergency || required);
        eq(await host('recoveryNonce', key), emergency ? 0n : n);
        eq(await host('outcomeRevision', key), r);
        eq(await host('debitNonce', key), d);
        break;
      case 4:
        eq(await host('consentPeriods', key, v), x);
        break;
      case 5:
        eq(await host('restorationAllocations', key), v);
        break;
      case 7:
        eq(await host('ownerOf', key), v);
        break;
      case 8:
        eq(await host('determined', key), true);
        eq(await host('occurrenceDetermined', v, x), true);
        break;
      case 9: {
        const mandate = Array.from(v);
        if (await host('requiresSnapshotRecovery', key)) mandate[8] = false;
        eq(await companion('standingMandate', key), mandate);
        break;
      }
      case 10:
        eq(await companion('monthlyCollection', key, v), x);
        break;
      case 11:
        eq(await host('approvedLossEligibility', key), true);
        break;
      case 12:
        eq(await host('cancelledIssuanceBatch', key), true);
        break;
      default:
        throw Error('replacement_unknown_pool_record');
    }
  });
  for (const kind of [0, 1, 2, 7, 9]) check(seen.has(kind), 'empty_pool_kind_' + kind);
  return Object.fromEntries(seen);
}

export async function proveImports(plan, artifacts, port, blockHash, log = () => {}) {
  const emergency = plan.mode === 'emergency',
    a = plan.addresses,
    s = plan.snapshot;
  const [kernel, verifier, , escrow, , , bonds, , , , auth, registry] = roles;
  const history = emergency ? 'ProvianBreakRecoveryHistory' : 'ProvianRecoveryHistory';
  const read = async (name, method, ...args) => {
    const iface = artifacts[name].iface;
    const result = iface.decodeFunctionResult(method, await port.call(a[name], iface.encodeFunctionData(method, args), blockHash));
    return result.length === 1 ? result[0] : result;
  };
  const deployed = Object.entries(plan.runtimeHashes);
  nonempty(deployed, 'runtimes');
  await groups(deployed, async ([target, pin]) => eq(keccak256(await port.code(target, blockHash)), pin, 'runtime ' + target));
  for (const [key, value] of Object.entries(plan.commitments)) {
    const iface = artifacts.ProvianHashAccount.iface;
    eq(
      iface.decodeFunctionResult('keyCommitment', await port.call(a[key], iface.encodeFunctionData('keyCommitment'), blockHash))[0],
      value,
    );
  }
  for (const [name, method, expected] of [
    [kernel, 'administrativeHold', true],
    [kernel, 'epochZeroArmed', true],
    [kernel, 'operationalMinter', a[roles[9]]],
    [kernel, 'BOOTSTRAP_ADMIN', plan.configuration.admin],
    [kernel, 'restorationAuthority', plan.configuration.restorationAuthority],
    [kernel, 'totalSupply', plan.supply.atActivation],
    [kernel, 'restoredBalance', plan.supply.atActivation],
    [kernel, 'snapshotBalance', String(BigInt(plan.supply.atActivation) + BigInt(plan.supply.pendingRecovery))],
    [kernel, 'nextFinalizedCursor', String(s.state.nextCursor)],
    [verifier, 'batchApprover', plan.configuration.batchApprover],
    [registry, 'identityAttestor', plan.configuration.identityAttestor],
    [registry, 'previousRegistry', emergency ? ZeroAddress : old[11]],
    [auth, 'previousAuthorization', emergency ? ZeroAddress : old[10]],
    [auth, 'restorationRoot', plan.restorationRoot],
    [auth, 'successionReady', true],
    [history, 'readPredecessor', false],
    [history, 'afterCryptographicBreak', emergency],
    [history, 'complete', true],
    [history, 'entryCount', String(s.history.length)],
    [history, 'root', s.historyRoot],
    [history, 'importedCount', String(s.history.length)],
    [history, 'economicRoot', s.deployedHistoryState.economicRoot],
    [history, 'importedEconomicEntries', String(s.deployedHistoryState.economicCount)],
  ])
    eq(await read(name, method), expected, name + '.' + method);
  const config = plan.configuration;
  for (const [name, getter, expected] of [
    [roles[9], 'submitter', config.submitter],
    [escrow, 'feeWallet', config.escrowFeeWallet],
    [roles[4], 'feeWallet', config.promisesFeeWallet],
    [roles[5], 'feeWallet', config.projectFeeWallet],
    [bonds, 'provianTechWallet', config.bondTechWallet],
    [bonds, 'executor', config.bondExecutor],
    [escrow, 'courtContract', a[roles[7]]],
    [bonds, 'courtContract', a[roles[7]]],
    [roles[7], 'bondPool', a[bonds]],
    ['ProvianKernelOwnerGuard', 'predecessorSource', old[0]],
    ['ProvianX402FeeSettler', 'operator', config.operator],
    ['ProvianX402FeeSettler', 'feeRecipient', config.feeRecipient],
  ])
    eq(await read(name, getter), expected, name + '.' + getter);
  const treasury = previous => (emergency ? a['treasury:' + address(previous)] : previous);
  const policy = await read(kernel, 'getEpochPolicy', s.state.lastOpenedEpoch);
  for (const key of ['provianTreasury', 'foundationTreasury']) eq(policy[key], treasury(s.state[key]));
  for (const future of s.state.schedules)
    if (future.treasuriesSet) {
      eq(await read(kernel, 'scheduledTreasuries', future.epoch), [
        true,
        treasury(future.provianTreasury),
        treasury(future.foundationTreasury),
      ]);
    }
  for (const { param, bps } of plan.custody.seeds.bps) {
    const getter = ['activeDepositBurnBps', 'activeDepositFeeBps', 'activeRenewalBurnBps', 'activeRenewalFeeBps'][param];
    eq(await read(bonds, getter), [true, bps], getter);
  }
  nonempty(s.balances, 'balances');
  await groups(s.balances, async row => {
    const custody = old.slice(3, 9).includes(row.previousOwner);
    eq(await read(kernel, 'balanceOf', row.destination), emergency && !custody ? 0n : row.amount, 'balance ' + row.previousOwner);
    if (custody) eq(await read(kernel, 'balanceOf', row.previousOwner), 0n);
  });
  nonempty(plan.owners.changes, 'owner_keys');
  for (const k of plan.owners.changes)
    if (!emergency) {
      eq(await read(auth, 'ownerUsedSigningRoot', k.identity, k.root), true);
      eq(await read(auth, 'ownerUsedRecoveryCommitment', k.identity, k.commitment), true);
    }
  const owners = (plan.restoration ?? plan.owners).entries.filter(e => e.kind === 'owner');
  nonempty(owners, 'owners');
  await groups(owners, async o => {
    if (emergency) check(verifyProof(o.leaf, o.proof, plan.restorationRoot), 'owner_proof');
    else {
      eq(await read(auth, 'ownerRecoveryCommitment', o.identity), o.commitment);
      eq(await read(auth, 'ownerSigningRoot', o.identity), o.signingRoot);
    }
    for (const { account, height } of o.accounts) {
      eq(await read(registry, 'ownerOf', account), emergency ? ZeroHash : o.identity);
      eq(await read(registry, 'boundBlock', account), emergency ? 0n : height);
    }
  });
  if (!emergency) {
    for (const [identity, k] of new Map(plan.owners.changes.map(k => [k.identity, k])))
      eq(await read(auth, 'ownerAuthorizationNonce', identity), k.nonce);
    for (const { identity, destination, restored } of plan.owners.recoveries) {
      eq(await read(auth, 'recoveredDestination', identity), destination);
      eq(await read(auth, 'restoredIdentity', identity), restored);
    }
  }
  for (const e of plan.owners.entries) {
    if (e.kind === 'reversal') {
      eq(await read(auth, 'reversalExecuted', e.request), true);
      eq(await read(auth, 'reversalEvidence', e.request), [e.identity, e.shortfall, e.evidenceHash]);
    } else if (e.kind === 'intent') {
      eq(await read(auth, 'restorationIntent', e.request), [e.request, e.identity, e.destination, e.lossHash, e.maximumLoss]);
    }
  }
  const poolKinds = await provePool(plan, read);
  for (const name of [escrow, bonds]) {
    eq(await read(name, 'custodySeedsReady'), true);
    eq(await read(name, 'importedCustodySeeds'), String(plan.custodySeeds[name].rows.length));
    for (const row of plan.custodySeeds[name].rows) eq(await read(name, 'importedCustodyLeaf', row.index), row.leaf);
  }
  nonempty(plan.custody.seeds.bonds, 'bond_seeds');
  for (const seed of plan.custody.seeds.bonds) {
    const b = await read(bonds, 'bonds', seed.agent);
    for (const field of ['amount', 'autonomyLevel', 'createdAt', 'lastRenewalAt', 'renewalDeadline'])
      eq(b[field], String(seed[field]));
    eq([b.status, b.pendingClaims], [1n, 0n]);
    eq(await read(bonds, 'healthFloor', seed.agent), seed.amount);
    eq(await read(bonds, 'requiredAtPost', seed.agent), seed.requiredAtPost);
    eq(await read(bonds, 'bondGeneration', seed.agent), 0n);
  }
  for (const seed of plan.custody.seeds.escrows) {
    const e = await read(escrow, 'escrows', seed.escrowId);
    for (const field of ['depositor', 'recipient', 'amount', 'fee', 'autoReleaseAt', 'currency', 'status'])
      eq(e[field], String(seed[field] ?? 0));
    eq(await read(escrow, 'disputeDeadline', seed.escrowId), String(seed.disputeDeadline ?? 0));
  }
  const counts = [0, 0, 0, 0];
  const batch = artifacts[kernel].iface.getFunction('getBatchRecord').outputs[0];
  await groups(
    s.history,
    async e => {
      const kind = e.type === 'batch' ? 3 : e.kind;
      const value = await read(
        kernel,
        ['claimSettled', 'genesisAnchorUsed', 'genesisWalletGrossIssued', 'getBatchRecord'][kind],
        e.key,
      );
      if (kind === 3) eq(coder.encode([batch], [value]), coder.encode([batch], [e.record]), 'batch ' + e.key);
      else eq(value, kind === 2 ? e.value : true, 'monetary ' + e.key);
      counts[kind]++;
      const total = counts.reduce((n, x) => n + x);
      if (total % 2000 === 0) log('Checked ' + total + ' of ' + s.history.length + ' monetary entries');
    },
    48,
  );
  check(
    counts.every(n => n > 0),
    'empty_history_family',
  );
  eq(counts, [s.counts.claims, s.counts.anchors, s.counts.wallets, s.counts.batches]);
  return { counts, poolKinds, balances: s.balances.length, owners: owners.length, runtimes: deployed.length };
}
