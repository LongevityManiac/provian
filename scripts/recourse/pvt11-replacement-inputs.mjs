import { POINTER_CREATE2_FACTORY, POINTER_CREATE2_FACTORY_HASH } from './permanent-pointer-plan.mjs';
import { matchesPlannedCall } from '../../provian-backend/src/core/onchain/builder-code.ts';
import { ZeroAddress, ZeroHash, keccak256 } from 'ethers';
import { buildSuccessionSnapshot } from './snapshot.mjs';
import { buildPoolSnapshot } from './pool-snapshot.mjs';
import { readOwnershipInventory } from './break-snapshot.mjs';
import { custodyInventory, parseEvents } from './pvt11-custody-inventory.mjs';
import {
  address,
  check,
  coder,
  groups,
  json,
  live,
  manifestHash,
  old,
  pointer,
  registryCreation,
  replacementArtifacts,
  retirementMarkers,
  roles,
  runtimeHash,
} from './pvt11-replacement-runtime.mjs';
import { accountRuntimeHash } from './pvt11-authority-pin.mjs';
import {
  buildReplacement,
  replacementLocations,
  requireBatchApprover,
  retirementLayout,
  validatePrior,
} from './pvt11-replacement.mjs';

const authorityName = 'ProvianProtocolPointerV2';
const guardName = 'ProvianKernelOwnerGuard';
const snapshotName = 'ProvianOwnerSnapshot';
const settlerName = 'ProvianX402FeeSettler';
const hashAccount = 'ProvianHashAccount';
const ref = name => live.contracts[name];
const normalized = values => Array.from(values, v => v.toLowerCase());
const equal = (a, b) => json(a) === json(b);

function reader(port, artifacts, blockHash) {
  return (name, target = ref(name).address) =>
    async (method, ...args) => {
      const iface = artifacts[name].iface;
      const result = iface.decodeFunctionResult(method, await port.call(target, iface.encodeFunctionData(method, args), blockHash));
      return result.length === 1 ? result[0] : result;
    };
}

async function receiptAt(port, hash) {
  check(/^0x[0-9a-f]{64}$/i.test(hash), 'receipt_hash');
  const receipt = await port.receipt(hash);
  check(
    receipt &&
      receipt.transactionHash === hash &&
      Number(receipt.status) === 1 &&
      receipt.blockHash === (await port.blockHash(Number(receipt.blockNumber))) &&
      receipt.logs.every(
        l =>
          !l.removed &&
          l.blockHash === receipt.blockHash &&
          l.transactionHash === hash &&
          Number(l.blockNumber) === Number(receipt.blockNumber),
      ),
    'receipt',
  );
  return receipt;
}

export async function readPointer(port, artifacts, blockHash, expectedRevision) {
  check(keccak256(await port.code(pointer, blockHash)) === live.pointer.runtimeHash, 'pointer_code');
  const read = reader(port, artifacts, blockHash)(authorityName, pointer);
  const [current, manifest, targets, hashes] = await read('current');
  const revision = Number(current);
  check(revision === live.revision || revision === live.revision + 1, 'stale_revision');
  check(expectedRevision === undefined || revision === expectedRevision, 'stale_revision');
  check(manifestHash(current, targets, hashes) === manifest, 'pointer_manifest');
  const authority = address(await read('authority'));
  const expected = revision === live.revision ? old : retirementMarkers(artifacts, authority).targets;
  check(equal(normalized(targets), expected), 'pointer_roles');
  await groups(
    roles.map((_, i) => i),
    async i => {
      check((await read('component', i)).toLowerCase() === expected[i], 'component_slot:' + i);
      if (i === 2) return check(hashes[i] === ZeroHash && targets[i] === ZeroAddress, 'beneficiary');
      const expectedHash =
        revision === live.revision ? ref(roles[i]).runtimeHash : keccak256(artifacts.ProvianRetiredRole.deployedBytecode.object);
      check(
        hashes[i] === expectedHash &&
          keccak256(await port.code(targets[i], blockHash)) === expectedHash &&
          !(await read('retired', targets[i])),
        'component:' + i,
      );
      if (revision !== live.revision)
        check(
          (await read('retired', old[i])) && address(await read('componentForKernel', old[0], i)) === old[i],
          'retirement_missing:' + i,
        );
    },
  );
  return { revision, manifest, authority };
}

export async function retirementCheckpointV2(port, artifacts, hash, finalized) {
  const receipt = await receiptAt(port, hash),
    block = Number(receipt.blockNumber),
    blockHash = receipt.blockHash;
  check(Number.isSafeInteger(block) && block > live.activation.block && block <= finalized.number, 'unfinalized_retirement');
  const beforeHash = await port.blockHash(block - 1);
  const before = await readPointer(port, artifacts, beforeHash, live.revision);
  const after = await readPointer(port, artifacts, blockHash, live.revision + 1);
  const markers = retirementMarkers(artifacts, before.authority);
  const [event, ...others] = parseEvents(
    artifacts[authorityName].iface,
    receipt.logs.filter(l => l.address.toLowerCase() === pointer),
    pointer,
    block,
    block,
  ).filter(e => e.name === 'DeploymentChanged');
  check(
    event &&
      !others.length &&
      event.args.revision === BigInt(after.revision) &&
      after.authority === before.authority &&
      event.args.manifestHash === after.manifest &&
      after.manifest === markers.manifest &&
      equal(normalized(event.args.components), markers.targets) &&
      equal(Array.from(event.args.runtimeHashes), markers.hashes),
    'retirement_event',
  );
  const read = reader(port, artifacts, blockHash);
  const identityAttestor = address(await read(roles[11])('identityAttestor'));
  const registry = registryCreation(artifacts, before.authority, identityAttestor, old[11]);
  check(
    keccak256(await port.code(registry.address, beforeHash)) === registry.runtimeHash &&
      keccak256(await port.code(registry.address, blockHash)) === registry.runtimeHash,
    'retirement_registry',
  );
  check((await port.blockHash(block)) === blockHash && (await port.blockHash(block - 1)) === beforeHash, 'retirement_reorg');
  return { block, blockHash, beforeHash, transaction: hash, registry: registry.address, ...after };
}

// The snapshot emits no logs. Bind the complete constructor encoding, including
// the historical key order, to the pinned direct creation and deployed getters.
export async function readOwnerSnapshot(port, artifacts, blockHash) {
  const pin = ref(snapshotName),
    { hash, block } = pin.deployment;
  const [receipt, tx, code] = await Promise.all([receiptAt(port, hash), port.transaction(hash), port.code(pin.address, blockHash)]);
  const artifact = artifacts[snapshotName],
    prefix = artifact.bytecode.object;
  check(
    tx?.hash === hash &&
      tx.to === null &&
      tx.blockHash === receipt.blockHash &&
      Number(receipt.blockNumber) === block &&
      address(receipt.contractAddress) === pin.address &&
      tx.input.startsWith(prefix) &&
      keccak256(code) === pin.runtimeHash,
    'owner_creation',
  );
  const args = coder.decode(artifact.iface.deploy.inputs, '0x' + tx.input.slice(prefix.length));
  check(
    matchesPlannedCall(tx.input, prefix + artifact.iface.encodeDeploy(args).slice(2)) &&
      address(args[0]) === pointer &&
      args[5] === BigInt(live.snapshot.number) &&
      args[6] === live.snapshot.hash,
    'owner_domain',
  );
  const read = reader(port, artifacts, blockHash)(snapshotName);
  const expect = async (method, expected, ...params) => {
    const actual = await read(method, ...params);
    check(equal(actual, expected), 'owner_getter:' + method);
  };
  await Promise.all(
    ['pointer', 'kernel', 'previousAuthorization', 'BOOTSTRAP_ADMIN', 'pool', 'lastGoodBlock', 'snapshotHash'].map((name, i) =>
      expect(name, args[i]),
    ),
  );
  check(
    address(await read('ownerGuard')) === pin.address &&
      (await read('previousRegistry')) === ZeroAddress &&
      (await read('breakOrigin')) === ZeroAddress &&
      (await read('reversalHistoryReady')),
    'owner_terminal',
  );
  const state = args.state;
  check(state.bindings.length && state.changes.length, 'owner_snapshot_bindings_missing');
  const last = new Map(state.changes.map(k => [k.identity, k]));
  await groups(state.bindings, async b => {
    check(last.has(b.identity), 'owner_keys_missing');
    await Promise.all([expect('ownerOf', b.identity, b.account), expect('boundBlock', b.height, b.account)]);
  });
  await groups(state.changes, k =>
    Promise.all([
      expect('ownerUsedRecoveryCommitment', true, k.identity, k.commitment),
      expect('ownerUsedSigningRoot', true, k.identity, k.root),
    ]),
  );
  await groups([...last.values()], k => {
    const r = state.recoveries.find(e => e.identity === k.identity);
    return Promise.all([
      expect('ownerRecoveryCommitment', k.commitment, k.identity),
      expect('ownerSigningRoot', k.root, k.identity),
      expect('ownerAuthorizationNonce', k.nonce, k.identity),
      expect('snapshotRecoveryPending', false, k.identity),
      expect('recoveredDestination', r?.destination ?? ZeroAddress, k.identity),
      expect('restoredIdentity', r?.restored ?? false, k.identity),
    ]);
  });
  for (const t of state.intents) await expect('restorationIntent', t, t.request);
  for (const r of state.reversals) {
    await expect('reversalExecuted', true, r.request);
    await expect('reversalEvidence', r.evidence, r.request);
  }
  const plain = Object.fromEntries(
    Object.entries(state.toObject()).map(([k, rows]) => [
      k,
      rows.map(r => (k === 'reversals' ? { request: r.request, evidence: r.evidence.toObject() } : r.toObject())),
    ]),
  );
  return { address: pin.address, state: JSON.parse(json(plain)) };
}

async function ownerKeys(port, artifacts, block, blockHash, terminal) {
  const guard = ref(guardName),
    read = reader(port, artifacts, blockHash)(roles[10]);
  const events = parseEvents(
    artifacts[guardName].iface,
    await port.logs(guard.address, guard.deployment.block, block),
    guard.address,
    guard.deployment.block,
    block,
  );
  const changes = [...terminal.state.changes];
  for (const { name, args: a } of events)
    if (name.startsWith('OwnerAuthorization')) {
      changes.push({
        identity: a.identity,
        commitment: a.nextCommitment ?? a.commitment,
        root: a.nextSigningRoot ?? a.signingRoot,
        nonce: String(name === 'OwnerAuthorizationConsumed' ? a.nonce + 1n : 0n),
      });
    }
  const latest = new Map();
  for (const k of changes) {
    check(BigInt(k.nonce) === (latest.has(k.identity) ? BigInt(latest.get(k.identity).nonce) + 1n : 0n), 'owner_nonce');
    latest.set(k.identity, k);
  }
  await groups(changes, async k =>
    check(
      (await read('ownerUsedRecoveryCommitment', k.identity, k.commitment)) &&
        (await read('ownerUsedSigningRoot', k.identity, k.root)),
      'owner_used_key',
    ),
  );
  const recoveries = await groups([...latest.values()], async k => {
    const id = k.identity;
    const [commitment, root, nonce, destination, restored] = await Promise.all(
      ['ownerRecoveryCommitment', 'ownerSigningRoot', 'ownerAuthorizationNonce', 'recoveredDestination', 'restoredIdentity'].map(
        n => read(n, id),
      ),
    );
    check(k.commitment === commitment && k.root === root && BigInt(k.nonce) === nonce, 'owner_key');
    return { identity: id, destination, restored };
  });
  return { changes, recoveries };
}

// One bounded log scan for the complete deployed graph. Keep transaction,
// address, ordering and block checks in each consumer.
async function eventPort(port, artifacts, block, blockHash) {
  const companion = address(await reader(port, artifacts, blockHash)(roles[8])('standingMembership'));
  const pins = [...roles.filter(Boolean), guardName].map(ref);
  const start = Math.min(...pins.map(p => p.deployment.block));
  const interfaces = new Map([...roles.filter(Boolean), guardName].map(n => [ref(n).address, artifacts[n].iface]));
  interfaces.set(companion, artifacts.RecourseStandingConsent.iface);
  const targets = [...interfaces.keys()],
    scans = [];
  for (let i = 0; i < targets.length; i += 10) scans.push(port.logs(targets.slice(i, i + 10), start, block));
  const rows = (await Promise.all(scans))
    .flat()
    .sort((a, b) => Number(a.blockNumber) - Number(b.blockNumber) || Number(a.logIndex) - Number(b.logIndex));

  const holds = { kernel: [], verifier: [] },
    batchApproverRevocations = [];
  for (const row of rows) {
    const target = row.address.toLowerCase();
    const iface = interfaces.get(target);
    const event = iface?.getEvent(row.topics[0]);
    check(event && !row.removed && Number(row.blockNumber) >= start && Number(row.blockNumber) <= block, 'unknown_event');
    if (target !== old[0] && target !== old[1]) continue;
    const height = Number(row.blockNumber);
    if (event.name === 'AdministrativeHoldPlaced') holds[target === old[0] ? 'kernel' : 'verifier'].push(height);
    if (target === old[1] && event.name === 'BatchApproverRevoked') {
      const { previousApprover } = iface.parseLog(row).args;
      if (previousApprover !== ZeroAddress) batchApproverRevocations.push({ address: address(previousApprover), block: height });
    }
  }
  return {
    ...port,
    settingsHistory: { holds, batchApproverRevocations },
    async logs(target, from, to, topics) {
      const keys = normalized([target].flat());
      if (topics || from < start || to > block || keys.some(k => !interfaces.has(k))) return port.logs(target, from, to, topics);
      return rows.filter(
        l => keys.includes(l.address.toLowerCase()) && Number(l.blockNumber) >= from && Number(l.blockNumber) <= to,
      );
    },
  };
}

async function wiring(port, artifacts, blockHash, retired) {
  const read = reader(port, artifacts, blockHash);
  const kernel = read(roles[0]),
    verifier = read(roles[1]),
    registry = read(roles[11]),
    settler = read(settlerName);
  const links = [
    [0, 'registryOperator', old[11]],
    [0, 'ownerAuthorization', old[10]],
    [0, 'protocolPointer', pointer],
    [0, 'ownerGuard', ref(guardName).address],
    [0, 'predecessorHistory', ref('ProvianRecoveryHistory').address],
    [0, 'claimValidation', old[12]],
    [1, 'KERNEL', old[0]],
    [3, 'courtContract', old[7]],
    [6, 'courtContract', old[7]],
    [7, 'escrowContract', old[3]],
    [7, 'bondPool', old[6]],
    [8, 'pointer', pointer],
    [9, 'pointer', pointer],
    [10, 'kernel', old[0]],
    [10, 'previousAuthorization', ref(snapshotName).address],
    [11, 'pointer', pointer],
    [11, 'previousRegistry', ref(snapshotName).address],
  ];
  await groups(links, async ([i, method, target]) => check(address(await read(roles[i])(method)) === target, 'link:' + method));
  check(
    (await read(roles[10])('breakOrigin')) === ZeroAddress &&
      (await read(roles[10])('reversalHistoryReady')) &&
      !(await registry('afterCryptographicBreak')) &&
      address(await settler('pvt')) === old[0],
    'lineage',
  );
  const admin = address(await kernel('BOOTSTRAP_ADMIN'));
  const kernelHeld = await kernel('administrativeHold'),
    verifierHeld = await verifier('administrativeHold');
  const minter = (await kernel('operationalMinter')).toLowerCase();
  const currentApprover = (await verifier('batchApprover')).toLowerCase();
  if (retired) check(kernelHeld && verifierHeld && minter === ZeroAddress && currentApprover === ZeroAddress, 'shutdown');
  return {
    admin,
    activeAdmin: await kernel('activeAdmin'),
    restorationAuthority: address(await kernel('restorationAuthority')),
    kernelHeld,
    verifierHeld,
    minter,
    currentApprover,
    registry: address(await kernel('registryOperator')),
    identityAttestor: address(await registry('identityAttestor')),
    submitter: address(await read(roles[9])('submitter')),
    escrowFeeWallet: address(await read(roles[3])('feeWallet')),
    promisesFeeWallet: address(await read(roles[4])('feeWallet')),
    projectFeeWallet: address(await read(roles[5])('feeWallet')),
    bondExecutor: (await read(roles[6])('executor')).toLowerCase(),
    bondTechWallet: address(await read(roles[6])('provianTechWallet')),
    usdc: address(await settler('usdc')),
    operator: address(await settler('operator')),
    feeRecipient: address(await settler('feeRecipient')),
    permit2Proxy: address(await settler('permit2Proxy')),
  };
}

// Project only the four reads changed by shutdown. All other snapshot reads
// (including the verifier identity) still come from the same finalized block.
function projectedShutdown(port, artifacts, blockHash) {
  const overrides = new Map();
  for (const [i, role] of ['operationalMinter', 'batchApprover'].entries()) {
    const api = artifacts[roles[i]].iface;
    for (const [method, value] of [
      ['administrativeHold', true],
      [role, ZeroAddress],
    ])
      overrides.set(old[i] + api.encodeFunctionData(method), api.encodeFunctionResult(method, [value]));
  }
  return {
    ...port,
    call(to, data, hash) {
      const result = overrides.get(to.toLowerCase() + data);
      return hash === blockHash && result !== undefined ? result : port.call(to, data, hash);
    },
  };
}

async function surveyBalances(port, artifacts, block, blockHash) {
  const read = reader(port, artifacts, blockHash)(roles[0]),
    from = ref(roles[0]).deployment.block;
  const events = parseEvents(artifacts[roles[0]].iface, await port.logs(old[0], from, block), old[0], from, block);
  const holders = new Map();
  for (const { name, args } of events)
    if (name === 'Transfer') {
      for (const [who, delta] of [
        [args.from, -args.value],
        [args.to, args.value],
      ]) {
        if (who === ZeroAddress) continue;
        const amount = (holders.get(who) ?? 0n) + delta;
        check(amount >= 0n, 'transfer_history');
        holders.set(who, amount);
      }
    }
  const balances = await groups([...holders.entries()].sort(), async ([who, amount]) => {
    check((await read('balanceOf', who)) === amount, 'holder_balance');
    return { previousOwner: address(who), amount: String(amount) };
  });
  return {
    predecessor: old[0],
    block,
    blockHash,
    supply: String(await read('totalSupply')),
    balances: balances.filter(b => b.amount !== '0'),
  };
}

export async function replacementInputs({
  port,
  stage,
  artifacts = replacementArtifacts(),
  prior,
  accounts,
  deployer,
  lastGoodBlock,
  cutoffTx,
  batchApprover,
  priorRegistry,
  log = () => {},
}) {
  check(['survey', 'retire', 'replace', 'emergency'].includes(stage), 'stage');
  const emergency = stage === 'emergency',
    replace = stage === 'replace';
  const preview = stage === 'retire' || (stage === 'survey' && prior !== undefined);
  const full = stage !== 'survey' || preview;
  if (stage === 'retire') check(prior, 'prior_required');
  if (replace) batchApprover = requireBatchApprover(batchApprover);
  if (full) check(prior?.block === live.snapshot.number && prior.blockHash === live.snapshot.hash, 'prior_domain');
  const head = await port.finalizedBlock();
  const checkpoint = replace ? await retirementCheckpointV2(port, artifacts, cutoffTx, head) : null;
  const block = emergency ? lastGoodBlock : checkpoint?.block ?? head.number;
  check(Number.isSafeInteger(block) && block >= live.activation.block && block <= head.number, 'unfinalized_cutoff');
  const blockHash = await port.blockHash(block);
  const current = await readPointer(port, artifacts, head.hash, emergency ? undefined : live.revision + Number(replace));
  if (head.hash !== blockHash) {
    const atCutoff = await readPointer(port, artifacts, blockHash, emergency ? undefined : current.revision);
    check(atCutoff.authority === current.authority && atCutoff.revision <= current.revision, 'pointer_changed');
  }
  const get = reader(port, artifacts, head.hash);
  if (preview)
    check(keccak256(await port.code(POINTER_CREATE2_FACTORY, head.hash)) === POINTER_CREATE2_FACTORY_HASH, 'factory_runtime');
  if (replace && head.hash !== blockHash) {
    const kernel = get(roles[0]),
      verifier = get(roles[1]);
    check(
      (await kernel('administrativeHold')) &&
        (await verifier('administrativeHold')) &&
        (await kernel('operationalMinter')) === ZeroAddress &&
        (await verifier('batchApprover')) === ZeroAddress,
      'shutdown',
    );
  }
  check(keccak256(await port.code(current.authority, head.hash)) === accountRuntimeHash, 'authority_runtime');
  const authorityCommitment = await get(hashAccount, current.authority)('keyCommitment');
  check(authorityCommitment !== ZeroHash, 'authority_commitment');
  const origin = await receiptAt(port, ref(snapshotName).deployment.hash);
  const sender = address(deployer ?? origin.from);
  const nonce = await port.nonce(sender, head.hash);
  check(Number.isSafeInteger(nonce) && nonce >= 0, 'nonce');

  const collect = async scoped => {
    const read = reader(scoped, artifacts, blockHash);
    await groups([...roles.filter(Boolean), snapshotName, guardName, settlerName, 'ProvianRecoveryHistory'], async name => {
      const {
        address: target,
        runtimeHash,
        deployment: { block: n },
      } = ref(name);
      check(
        keccak256(await scoped.code(target, blockHash)) === runtimeHash &&
          (await scoped.code(target, await scoped.blockHash(n - 1))) === '0x' &&
          keccak256(await scoped.code(target, await scoped.blockHash(n))) === runtimeHash,
        'deployment:' + name,
      );
    });
    log('Reading deployment logs through ' + block);
    const source = await eventPort(scoped, artifacts, block, blockHash);
    const config = await wiring(source, artifacts, blockHash, replace);
    validatePrior({ emergency, registry: config.registry, priorRegistry });
    if (replace && head.hash !== blockHash)
      check(address(await get(roles[0])('BOOTSTRAP_ADMIN')) === config.admin, 'predecessor_admin_changed');
    const deployed = {};
    let successorNonce = nonce;
    if (preview) {
      const retirement = { artifacts, config, deployer: sender, nonce, pointerState: current, deployed };
      const { hashes } = retirementLayout(retirement);
      await groups(Object.keys(hashes), async target => {
        const code = await scoped.code(target, head.hash);
        if (code !== '0x') deployed[target] = keccak256(code);
      });
      successorNonce = retirementLayout(retirement).nextNonce;
    }
    const layout = replacementLocations({ stage, accounts, deployer: sender, nonce: successorNonce });
    if (emergency)
      await groups(Object.values(layout.keys), async key =>
        check(!(await get(hashAccount, current.authority)('usedCommitment', key)), 'duplicate_commitment'),
      );
    if (full)
      await groups(Object.values(layout.addresses), async target =>
        check((await scoped.code(target, head.hash)) === '0x', 'address_occupied'),
      );
    const epoch = await read(roles[0])('currentEpoch');
    const args = { port: source, block, blockHash };
    log('Reconciling custody, registry and membership');
    const [custody, pool, terminal] = await Promise.all([
      custodyInventory({ ...args, artifacts, usdc: config.usdc, epoch, retired: current.revision !== live.revision }),
      buildPoolSnapshot({
        ...args,
        reportIndirectLosses: true,
        kernel: old[0],
        pool: old[8],
        deploymentBlock: ref(roles[8]).deployment.block,
        expectedRuntimeHash: ref(roles[8]).runtimeHash,
      }),
      readOwnerSnapshot(source, artifacts, blockHash),
    ]);
    const [owners, keys] = await Promise.all([
      readOwnershipInventory({
        ...args,
        predecessor: old[0],
        expectedKernelRuntimeHash: ref(roles[0]).runtimeHash,
        registryDeploymentBlock: ref(roles[11]).deployment.block,
        expectedRegistryRuntimeHash: ref(roles[11]).runtimeHash,
        authorizationDeploymentBlock: ref(roles[10]).deployment.block,
        ownerSnapshot: terminal,
      }),
      ownerKeys(source, artifacts, block, blockHash, terminal),
    ]);
    log('Reconciling balances and issuance');
    const snapshot = full
      ? await buildSuccessionSnapshot({
          ...args,
          port: preview ? projectedShutdown(source, artifacts, blockHash) : source,
          kernelAbi: artifacts[roles[0]].abi,
          predecessor: old[0],
          mode: emergency ? 'cryptographic-break' : 'ordinary',
          deploymentBlock: ref(roles[0]).deployment.block,
          expectedRuntimeHash: ref(roles[0]).runtimeHash,
          institutions: old.slice(3, 9),
          destinations: layout.destinations,
          verifierDestinations: { [old[1]]: layout.addresses[roles[1]] },
          historyPin: { ...ref('ProvianRecoveryHistory'), iface: artifacts.ProvianRecoveryHistory.iface },
          priorSnapshot: prior,
        })
      : await surveyBalances(source, artifacts, block, blockHash);
    const parties = [
      ...new Set(custody.inventory.flatMap(r => r.positions.filter(p => p.disposition === 'carried').flatMap(p => p.parties))),
    ];
    const knownAccounts = [accountRuntimeHash, runtimeHash(artifacts[hashAccount], {})];
    const curveParties = emergency
      ? (await groups(parties, async a => (knownAccounts.includes(keccak256(await source.code(a, blockHash))) ? null : a))).filter(
          Boolean,
        )
      : [];
    return {
      artifacts,
      stage,
      deployer: sender,
      nonce,
      accounts,
      priorRegistry,
      pointerState: current,
      authorityCommitment,
      checkpoint,
      batchApprover,
      deployed,
      settingsHistory: source.settingsHistory,
      config,
      snapshot,
      custody,
      pool,
      owners: { ...owners, ...keys, terminal: terminal.state },
      curveParties,
    };
  };
  const input = port.withHistoricalSnapshot
    ? await port.withHistoricalSnapshot({ block, blockHash }, collect)
    : await collect(port);
  check((await port.blockHash(block)) === blockHash && (await port.blockHash(head.number)) === head.hash, 'cutoff_changed');
  return input;
}

export async function planReplacement(options) {
  const input = await replacementInputs(options);
  options.log?.('Encoding ' + options.stage + ' plan');
  return buildReplacement({ ...input, acknowledge: options.acknowledge });
}
