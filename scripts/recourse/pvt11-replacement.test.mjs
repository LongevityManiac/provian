import { beforeAll, describe, expect, test, vi } from 'vitest';
import {
  computeAddress,
  getBytes,
  getCreateAddress,
  Interface,
  MaxUint256,
  sha256,
  SigningKey,
  ZeroAddress,
  ZeroHash,
  id,
} from 'ethers';
import {
  recoveryCommitment,
  recoverySigningRoot,
  signRecoveryIntent,
} from '../../provian-agent-sdk/src/recourse-hash-authorization.ts';
import { stack, addr, hash } from './test-support/replacement-stack.mjs';
import { buildReplacement } from './pvt11-replacement.mjs';
import { readOwnerSnapshot, replacementInputs, retirementCheckpointV2 } from './pvt11-replacement-inputs.mjs';
import {
  coder,
  creation,
  digest,
  live,
  old,
  replacementArtifacts,
  roles,
  runtimeHash,
  unsigned,
} from './pvt11-replacement-runtime.mjs';
import { localFork, minedReceipt, rehearse } from './pvt11-replacement-fork.mjs';
import { main, outputPath, replacementFailure } from './pvt11-replacement-cli.mjs';
import { parseEvents } from './pvt11-custody-inventory.mjs';
import { buildPoolSnapshot } from './pool-snapshot.mjs';

let testChain, options, artifacts, emergency, retire, replace, tx;
vi.mock('./snapshot-cli.mjs', () => ({ snapshotRpcPort: () => options.port }));
const copy = ({ artifacts, ...input }) => ({ ...structuredClone(input), artifacts });
const input = (stage, changes = {}) =>
  replacementInputs({ ...options, stage, batchApprover: stage === 'replace' ? addr(79) : undefined, ...changes });
const approved = data => buildReplacement({ ...data, acknowledge: buildReplacement(data).blockerDigest });
beforeAll(async () => {
  artifacts = replacementArtifacts();
  testChain = await stack(artifacts);
  options = testChain.options;
  retire = await input('retire');
  emergency = await input('emergency');
  const save = await testChain.rpc('evm_snapshot');
  try {
    for (const call of buildReplacement(retire).calls) tx = await testChain.send(call);
    replace = await input('replace', { cutoffTx: tx.transactionHash });
  } finally {
    await testChain.rpc('evm_revert', save);
  }
}, 30000);

test('only the deployed authority runtime passes, including across compiler graphs', async () => {
  const { port } = options;
  const authority = retire.pointerState.authority;
  const withCode = code =>
    input('survey', {
      port: {
        ...port,
        code: (a, h) => (a.toLowerCase() === authority ? code : port.code(a, h)),
      },
    });
  const deployed = await port.code(authority, (await port.finalizedBlock()).hash);
  expect((await withCode(deployed)).pointerState.authority).toBe(authority);
  for (const code of ['0x', deployed + '00', artifacts.ProvianHashAccount.deployedBytecode.object])
    await expect(withCode(code)).rejects.toThrow('authority_runtime');
});

test('log scans stay within the ten-address provider limit', async () => {
  const { port } = options,
    sizes = [];
  const logs = async (targets, ...args) => {
    if (Array.isArray(targets)) {
      if (targets.length > 10) throw Error('provider_address_limit');
      sizes.push(targets.length);
    }
    return port.logs(targets, ...args);
  };
  const result = await input('retire', { port: { ...port, logs } });
  expect(sizes).toEqual([10, 4]);
  expect(buildReplacement(result)).toEqual(buildReplacement(retire));
});

test('replace requires the exact post-retirement blocker acknowledgement', () => {
  const data = copy(replace);
  const { digest: previous, ...custody } = data.custody;
  const row = custody.inventory[0];
  row.USDC = '1';
  row.positions.push({
    source: row.source,
    kind: 'usdc_escrow',
    id: id('late'),
    currency: 'USDC',
    parties: [addr(1), addr(2)],
    amount: '1',
    held: '1',
    disposition: 'blocked',
  });
  data.custody.digest = digest(custody);
  const blocked = buildReplacement(data);
  expect(blocked.blocked).toBe(true);
  expect(blocked.calls).toEqual([]);
  expect(blocked.digest).toBeUndefined();
  expect(() => buildReplacement({ ...data, acknowledge: ZeroHash })).toThrow('wrong_acknowledgement');
  const plan = buildReplacement({ ...data, acknowledge: blocked.blockerDigest });
  expect(plan.acknowledge).toBe(digest(plan.blockers));
  expect(plan.blockers).toEqual(row.positions);
  expect(plan.blockerTotals).toEqual({ USDC: '1', PVT: '0' });
  expect(plan.calls.at(-2).label).toBe('pointer:publish');
  expect(plan.digest).toBeDefined();
});

test('survey refuses even an exact acknowledgement', async () => {
  const stage = 'survey';
  const data = { ...retire, stage };
  await expect(main([stage, '--acknowledge', buildReplacement(data).blockerDigest])).rejects.toThrow('arguments');
  expect(() => buildReplacement({ ...data, acknowledge: buildReplacement(data).blockerDigest })).toThrow('wrong_acknowledgement');
});

test('ordinary preserves an unwired bond pool and emergency appoints its new admin', async () => {
  const api = artifacts[roles[6]].iface;
  const executor = api.getFunction('executor').selector;
  const port = {
    ...options.port,
    call: (a, data, h) => (a === old[6] && data === executor ? ZeroHash : options.port.call(a, data, h)),
  };
  const { config } = await input('retire', { port });
  expect(config.bondExecutor).toBe(ZeroAddress);
  const find = plan => plan.calls.find(c => c.label === roles[6] + ':setExecutor');
  expect(find(buildReplacement({ ...replace, config: { ...replace.config, bondExecutor: config.bondExecutor } }))).toBeUndefined();
  const plan = approved({ ...emergency, config });
  expect(api.decodeFunctionData('setExecutor', find(plan).data)[0].toLowerCase()).toBe(plan.configuration.admin);
  expect(plan.configuration.admin).not.toBe(config.admin);
});

test('a non-admin bond executor fails in both the planner and a fresh pool', async () => {
  const other = addr(80),
    config = { ...replace.config, bondExecutor: other };
  expect(() => buildReplacement({ ...replace, config })).toThrow('bond_executor');
  const pool = artifacts[roles[6]],
    { rpc, send } = testChain;
  const snapshot = await rpc('evm_snapshot');
  try {
    const manifest = [ZeroAddress, 0, ZeroHash, ZeroHash, 0, 0];
    const data = creation(pool, [config.admin, config.bondTechWallet, old[0], old[0], old[0], manifest, []]);
    const { contractAddress: to } = await send({ from: addr(81), data });
    const set = who =>
      rpc('eth_call', { from: config.admin, to, data: pool.iface.encodeFunctionData('setExecutor', [who]) }, 'latest');
    await expect(set(config.admin)).resolves.toBe('0x');
    await expect(set(other)).rejects.toMatchObject({ data: pool.iface.getError('InvalidAddress').selector });
  } finally {
    await rpc('evm_revert', snapshot);
  }
});

test('receipt polling tolerates mining lag and bounds a missing receipt', async () => {
  vi.useFakeTimers();
  try {
    const receipt = { status: '0x1', gasUsed: '0x100' };
    const rpc = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(receipt).mockResolvedValue(null);
    const mined = minedReceipt(rpc, hash(1), 'activation');
    await vi.advanceTimersByTimeAsync(200);
    expect(await mined).toEqual(receipt);
    const timeout = expect(minedReceipt(rpc, hash(2), 'publish')).rejects.toThrow('publish status=missing gas=missing');
    await vi.advanceTimersByTimeAsync(120000);
    await timeout;
  } finally {
    vi.useRealTimers();
  }
});

test.each([
  ['0x0', '0x99'],
  ['0x1', '0x1000001'],
])('receipt failure reports label, status %s and gas %s', async (status, gasUsed) => {
  const error = await minedReceipt(async () => ({ status, gasUsed }), hash(1), 'deploy:registry').catch(e => e);
  expect(replacementFailure(error)).toContain('deploy:registry status=' + status + ' gas=' + gasUsed);
});

test('RPC diagnostics discard endpoints and provider text even through a cause', () => {
  const error = Object.assign(Error('provider refused https://example.invalid/secret'), {
    snapshotRpcDiagnostic: { method: 'eth_getLogs', httpStatus: 429, rpcErrorCode: -32005 },
  });
  expect(replacementFailure(Error('nested', { cause: error }))).toBe('RPC failed method=eth_getLogs HTTP=429 RPC=-32005');
  expect(replacementFailure(Error(error.message))).not.toMatch(/provider refused|example.invalid/);
});

test('original ordinary changeover plan matches the pre-extraction byte digest', () => {
  expect(testChain.initialDigest).toBe('0x9476ac0b55392a5f9ab00cbfcfbd91a52e1dc3d3ad334d6e5f7c47b23e7f64d9');
});

test('ordinary deploys registry first, uses distinct markers and accepts zero as implicit live prior', () => {
  const plan = buildReplacement({ ...retire, priorRegistry: ZeroAddress });
  expect(plan.calls[0].label).toBe('deploy:registry');
  expect(new Set(plan.calls.slice(1, 13).map(c => c.address)).size).toBe(12);
  expect(plan.calls.at(-1).label).toBe('pointer:publish');
  expect(plan.expectedRevision).toBe(2);
  expect(plan.components[2]).toBe(ZeroAddress);
  expect(plan.calls.map(c => c.label)).not.toContain('pointer:registerLegacyRetirements');
});

test.each(['ordinary', 'emergency'])('%s is deterministic, complete and digest bound', mode => {
  const build = () => (mode === 'ordinary' ? buildReplacement(replace) : approved({ ...emergency, priorRegistry: ZeroAddress }));
  const { digest: commit, ...plan } = build();
  expect(commit).toBe(digest(plan));
  expect(JSON.stringify(build())).toBe(JSON.stringify({ ...plan, digest: commit }));
  expect(plan.expectedRevision).toBe(mode === 'ordinary' ? 3 : 2);
  expect(plan.calls.at(-2).label).toBe('pointer:publish');
  expect(plan.calls.at(-1).label).toMatch(/resumeFromAdministrativeHold$/);
  expect(plan.snapshot.counts).toMatchObject({ claims: 2, batches: 2, wallets: 1, anchors: 1 });
  expect(plan.accounting.find(p => p.kind === 'surplus' && p.source === old[6]).amount).toBe('1');
  expect(plan.addresses.ProvianOwnerSnapshot).toBeUndefined();
  expect(plan.owners.terminal.bindings).toHaveLength(1);
  expect(plan.owners.changes).toHaveLength(2);
  expect(plan.owners.counts).toMatchObject({ reversals: 1, pendingIntents: 0 });
  expect(plan.owners.recoveries[0]).toMatchObject({ restored: true });
  expect(plan.calls.length).toBeGreaterThan(30);
  expect(plan.calls.every(c => BigInt(c.gasLimit) <= 16777216n && c.data.startsWith('0x'))).toBe(true);
  const { atActivation, pendingRecovery, excluded, previous } = plan.supply;
  expect(BigInt(atActivation) + BigInt(pendingRecovery) + BigInt(excluded)).toBe(BigInt(previous));
});

test('emergency blockers bind every unbound balance and curve bond party before any calls', () => {
  const result = buildReplacement(emergency);
  expect(result.calls).toEqual([]);
  expect(result.digest).toBeUndefined();
  expect(result.blockers.map(x => x.kind)).toEqual(['curve_party', 'unbound_holder', 'unbound_holder', 'unbound_holder']);
  expect(result.blockerDigest).toBe(digest(result.blockers));
  expect(result.blockerTotals.PVT).toBe('1510');
  expect(result.supply).toEqual({ previous: '10000', atActivation: '1500', pendingRecovery: '7990', excluded: '510' });
});

test.each([
  ['ordinary_wrong_prior', false, i => (i.priorRegistry = old[10])],
  ['registry_mismatch', false, i => (i.config.registry = old[10])],
  ['emergency_nonzero_prior', true, i => (i.priorRegistry = old[11])],
  ['emergency_non_hash_attestor', true, i => (i.accounts.identityAttestor = addr(1))],
  ['curve_authority', true, i => (i.accounts.batchApprover = addr(2))],
  ['duplicate_commitment', true, i => (i.accounts.submitter = i.accounts.admin)],
  ['missing_treasury_recovery', true, i => delete i.accounts.treasuries[addr(39)]],
  ['stale_revision', false, i => i.pointerState.revision++],
  ['wrong_acknowledgement', true, i => (i.acknowledge = ZeroHash)],
  ['checkpoint', false, i => i.checkpoint.block++],
  ['shutdown', false, i => (i.config.kernelHeld = false)],
  ['shutdown', false, i => (i.config.verifierHeld = false)],
  ['shutdown', false, i => (i.config.currentApprover = addr(77))],
  ['shutdown', false, i => (i.config.minter = old[9])],
  ['history_count', false, i => (i.snapshot.counts.batches = 0)],
  ['duplicate_commitment', true, i => (i.accounts.operator = i.authorityCommitment)],
  ['cutoff', false, i => i.pool.block++],
  ['supply', false, i => (i.snapshot.supply = '0')],
  ['owner_snapshot_bindings_missing', false, i => (i.owners.terminal.bindings = [])],
  ['binding_mismatch', true, i => (i.owners.entries[0].accounts[0].account = addr(4))],
  ['history_count', false, i => (i.snapshot.counts.claims = 0)],
  ['history_population', false, i => (i.snapshot.history = [])],
  ['history_proof', false, i => i.snapshot.history[0].record.totalMinted++],
  ['pool_proof', false, i => (i.pool.entries[0].proof = [])],
  ['balance_proof', false, i => (i.snapshot.balances[0].proof = [])],
  ['pool_population', false, i => i.pool.entries.pop()],
])('refuses %s (emergency %s)', (code, isBreak, mutate) => {
  const data = copy(isBreak ? emergency : replace);
  mutate(data);
  if (isBreak && data.acknowledge === undefined) data.acknowledge = buildReplacement(emergency).blockerDigest;
  expect(() => buildReplacement(data)).toThrow(code);
});

test.each([
  ['seed_population', s => (s.bonds = [])],
  ['seed_mismatch', s => (s.bonds[0].amount = '1')],
])('refuses %s even with a fresh custody digest', (code, mutate) => {
  const data = copy(replace);
  const { digest: previous, ...body } = data.custody;
  mutate(body.seeds);
  data.custody.digest = digest(body);
  expect(() => buildReplacement(data)).toThrow(code);
});

test.each([
  ['custody_balance', 'PVT'],
  ['USDC_balance', 'USDC'],
  ['encumbrance', 'encumberedPVT'],
])('refuses inconsistent %s even with recomputed inventory digest', (code, key) => {
  const data = copy(replace);
  const { digest: previous, ...body } = data.custody;
  body.inventory[3][key] = '12';
  data.custody.digest = digest(body);
  expect(() => buildReplacement(data)).toThrow(code);
});

test.each([
  ['history_mismatch', p => (p.historyRoot = ZeroHash)],
  ['history_mismatch', p => (p.predecessor = addr(44))],
  ['artifact_required', p => p.history.pop()],
  ['proof_invalid', p => (p.history[0].proof = [])],
  ['prior_domain', p => (p.blockHash = ZeroHash)],
  ['prior_entry_invalid', p => (p.history[1].value = '0')],
  ['population_incomplete', p => (p.history[0].leaf = ZeroHash)],
])('refuses prior snapshot %s', async (code, change) => {
  const prior = structuredClone(options.prior);
  change(prior);
  await expect(input('emergency', { prior })).rejects.toThrow(code);
});

test.each([
  ['complete', false, 'history_mismatch'],
  ['readPredecessor', true, 'prior_forwarding'],
  ['genesisWalletGrossIssued', 0, 'wallet_regressed'],
])('authenticates inherited %s', async (method, value, reason) => {
  const api = artifacts[method === 'genesisWalletGrossIssued' ? roles[0] : 'ProvianRecoveryHistory'].iface;
  const port = {
    ...options.port,
    call: (to, data, h) =>
      data.startsWith(api.getFunction(method).selector)
        ? api.encodeFunctionResult(method, [value])
        : options.port.call(to, data, h),
  };
  await expect(input('emergency', { port })).rejects.toThrow(reason);
});

test('pinned snapshot shortcut avoids historical claim re-reads and rereads cumulative wallet totals', async () => {
  const reads = [];
  const api = artifacts[roles[0]].iface;
  const port = {
    ...options.port,
    call: (to, data, h) => {
      if (to.toLowerCase() === old[0]) reads.push(api.parseTransaction({ data }));
      return options.port.call(to, data, h);
    },
  };
  await input('emergency', { port });
  expect(reads.filter(e => e.name === 'claimSettled').map(e => e.args[0])).toEqual([hash('new claim')]);
  expect(reads.some(e => e.name === 'genesisWalletGrossIssued' && e.args[0] === hash(2))).toBe(true);
});

test('owner constructor cannot be truncated or reconciled with a missing getter', async () => {
  const { port } = options;
  const blockHash = (await port.finalizedBlock()).hash;
  const broken = { ...port, transaction: async h => ({ ...(await port.transaction(h)), input: '0x01' }) };
  await expect(readOwnerSnapshot(broken, artifacts, blockHash)).rejects.toThrow('owner_creation');
  const bad = {
    ...port,
    call: (to, data, h) => (data.startsWith(id('ownerOf(address)').slice(0, 10)) ? ZeroHash : port.call(to, data, h)),
  };
  await expect(readOwnerSnapshot(bad, artifacts, blockHash)).rejects.toThrow('owner_getter');
});

test('unfinalized last-good block and an unproved retirement receipt are refused', async () => {
  for (const lastGoodBlock of [live.activation.block - 1, options.lastGoodBlock + 1])
    await expect(input('emergency', { lastGoodBlock })).rejects.toThrow('unfinalized_cutoff');
  await expect(
    retirementCheckpointV2(
      { ...options.port, receipt: async () => ({ ...tx, status: '0x0' }) },
      artifacts,
      tx.transactionHash,
      await options.port.finalizedBlock(),
    ),
  ).rejects.toThrow('receipt');
});

test('unknown event is not an empty log population', () => {
  expect(() =>
    parseEvents(
      artifacts[roles[3]].iface,
      [{ address: old[3], blockNumber: 2, logIndex: 0, topics: [ZeroHash], data: '0x' }],
      old[3],
      1,
      2,
    ),
  ).toThrow('unknown_event');
});
test('unknown immutable is refused', () => {
  expect(() => runtimeHash({ ...artifacts[roles[3]], definitions: new Map() }, {})).toThrow('unknown_immutable');
});
test('oversize initcode, runtime and calldata fail closed', () => {
  const a = artifacts.ProvianRetiredRole;
  expect(() => creation({ ...a, bytecode: { object: '0x' + 'ff'.repeat(49153) } }, [])).toThrow('initcode_too_large');
  expect(() => runtimeHash({ ...a, deployedBytecode: { object: '0x' + 'ff'.repeat(24577) } }, {})).toThrow('runtime_too_large');
  expect(() => unsigned('oversize', 'deployer', addr(1), old[1], '0x' + 'ff'.repeat(1048576))).toThrow('gas_limit');
});
test('CLI rejects paths inside the checkout', () => expect(() => outputPath('result.json')).toThrow('output_inside_repository'));
test('fork transport refuses invalid port before any request', async () => {
  await expect(localFork('localhost')).rejects.toThrow('loopback_port');
});

test.each([
  ['geth', '0x2105', true, 'anvil_base_required'],
  ['anvil', '0x1', true, 'anvil_base_required'],
  ['anvil', '0x2105', false, 'anvil_fork_required'],
])('fork refuses node %s chain %s fork %s before any mutation', async (client, chain, fork, reason) => {
  const values = {
    web3_clientVersion: client,
    eth_chainId: chain,
    anvil_nodeInfo: { forkConfig: fork ? { forkBlockNumber: 1000 } : null },
  };
  vi.stubGlobal('fetch', async (url, { body, redirect }) => {
    expect(url).toBe('http://127.0.0.1:9999');
    expect(redirect).toBe('error');
    const row = JSON.parse(body);
    expect(Object.keys(values)).toContain(row.method);
    return { ok: true, json: () => ({ jsonrpc: '2.0', id: row.id, result: values[row.method] }) };
  });
  try {
    await expect(localFork(9999)).rejects.toThrow(reason);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('refuse a wrong factory and a receipt with a substituted log', async () => {
  const { port } = options;
  const { POINTER_CREATE2_FACTORY } = await import('./permanent-pointer-plan.mjs');
  await expect(
    input('retire', { port: { ...port, code: (a, h) => (a === POINTER_CREATE2_FACTORY ? '0x' : port.code(a, h)) } }),
  ).rejects.toThrow('factory_runtime');
  const receipt = { ...tx, logs: tx.logs.map(l => ({ ...l, transactionHash: ZeroHash })) };
  await expect(
    retirementCheckpointV2(
      { ...port, receipt: async () => receipt, blockHash: async () => tx.blockHash },
      artifacts,
      tx.transactionHash,
      { number: Number(tx.blockNumber) },
    ),
  ).rejects.toThrow('receipt');
});

// Exercise all scenarios without a listener. Adapt only the node-control
// methods and USDC mint fixture. Every protocol call runs in the real EVM.
test('ordinary and emergency, empty and funded custody, prove and revert all calls', async () => {
  const { rpc } = testChain;
  const branch = await options.port.finalizedBlock();
  let failAfter = 3;
  const local = async ({ method, params, id: requestId }) => {
    if (method === 'eth_sendTransaction' && --failAfter === 0)
      return { jsonrpc: '2.0', id: requestId, error: { code: -32000, message: 'simulated node failure' } };
    const respond = result => ({ jsonrpc: '2.0', id: requestId, result });
    if (method === 'web3_clientVersion') return respond('anvil/test');
    if (method === 'anvil_nodeInfo') return respond({ forkConfig: { forkBlockNumber: branch.number } });
    if (method === 'anvil_getAutomine') return respond(true);
    if (method === 'eth_accounts') return respond([addr(52)]);
    if (method === 'eth_call' && params[0].data === id('masterMinter()').slice(0, 10))
      return respond('0x' + addr(64).slice(2).padStart(64, '0'));
    if (method === 'eth_sendTransaction' && params[0].data.startsWith(id('configureMinter(address,uint256)').slice(0, 10)))
      params[0] = { ...params[0], to: addr(62), data: '0x' };
    try {
      return respond(await rpc(method.replace('anvil_', 'hardhat_'), ...params));
    } catch (e) {
      return { jsonrpc: '2.0', id: requestId, error: { code: -32000, message: e.message, data: e.data } };
    }
  };
  vi.stubGlobal('fetch', async (url, { body }) => {
    expect(url).toBe('http://127.0.0.1:9999');
    const rows = JSON.parse(body);
    return { ok: true, json: () => (Array.isArray(rows) ? Promise.all(rows.map(local)) : local(rows)) };
  });
  try {
    const scans = vi.spyOn(options.port, 'logs');
    const run = mode => rehearse({ portNumber: 9999, urls: [], prior: options.prior, mode });
    await expect(run('other')).rejects.toThrow('fork_mode');
    await expect(run()).rejects.toThrow('retire:marker:1 status=missing gas=missing');
    expect(await options.port.finalizedBlock()).toEqual(branch);
    for (const [mode, count] of [
      [undefined, 6],
      ['ordinary', 3],
      ['emergency', 3],
    ]) {
      scans.mockClear();
      expect(await run(mode)).toBe(count);
      expect(scans.mock.calls.filter(([targets]) => Array.isArray(targets)).map(([targets]) => targets.length)).toEqual([10, 4]);
      expect(scans.mock.calls.some(([target]) => target === old[0])).toBe(false);
      expect(await options.port.finalizedBlock()).toEqual(branch);
    }
    options.port.withHistoricalSnapshot = async () => {};
    await expect(run()).rejects.toThrow('empty_rehearsal');
  } finally {
    options.port.logs.mockRestore();
    delete options.port.withHistoricalSnapshot;
    vi.unstubAllGlobals();
  }
}, 60000);

const scoped = async fn => {
  const save = await testChain.rpc('evm_snapshot');
  try {
    return await fn();
  } finally {
    await testChain.rpc('evm_revert', save);
  }
};
const execute = async plan => {
  expect(plan.calls.length).toBeGreaterThan(0);
  let last;
  for (const call of plan.calls) last = await testChain.send(call);
  return last.transactionHash;
};
function successor(plan) {
  const api = name => artifacts[name].iface;
  const read = async (name, method, ...args) => {
    const to = plan.addresses[name],
      data = api(name).encodeFunctionData(method, args);
    const value = api(name).decodeFunctionResult(method, await testChain.rpc('eth_call', { to, data }, 'latest'));
    return value.length === 1 ? value[0] : value;
  };
  const act = (from, name, method, ...args) =>
    testChain.send({ from, to: plan.addresses[name], data: api(name).encodeFunctionData(method, args), label: method });
  return { api, read, act };
}
const adminCall = (slot, method, ...args) =>
  testChain.send({ from: addr(2), to: old[slot], data: artifacts[roles[slot]].iface.encodeFunctionData(method, args) });

const predecessor = () => successor({ addresses: Object.fromEntries(roles.map((name, i) => [name, old[i]])) });

test('retirement requires the registry in an earlier block than publication', () =>
  scoped(async () => {
    const plan = buildReplacement(retire);
    expect(plan.postImportChecks.join(' ')).toMatch(/registry.*earlier block.*marker publication/i);
    const cutoffTx = await execute(plan);
    const { port } = options;
    const before = await port.blockHash((await port.finalizedBlock()).number - 1);
    const code = (a, h) => (a === plan.addresses[roles[11]] && h === before ? '0x' : port.code(a, h));
    await expect(input('replace', { cutoffTx, port: { ...port, code } })).rejects.toThrow('retirement_registry');
  }));

test('carried positions describe the old exits only once the pointer has retired', () =>
  scoped(async () => {
    await predecessor().act(testChain.holder, roles[3], 'createEscrow', ZeroHash, old[5], 1, MaxUint256, 1);
    const stopping = buildReplacement(await input('retire'));
    const cutoffTx = await execute(stopping);
    const plan = buildReplacement(await input('replace', { cutoffTx }));
    const action = (p, kind) => p.accounting.find(b => b.kind === kind).action;
    expect(action(stopping, 'escrow')).toBe('Import escrow seed');
    expect(action(stopping, 'bond')).toBe('Import bond seed');
    expect(action(stopping, 'holder')).toBe('Import balance');
    expect(action(plan, 'escrow')).toMatch(/import.*old escrow.*closed/i);
    expect(action(plan, 'bond')).toMatch(/import.*cannot withdraw/i);
    expect(action(plan, 'holder')).toMatch(/import.*transfers and burns.*closed/i);
  }));

test.each(['before', 'after'])('one unit at the fixed registry %s retirement planning survives activation', when =>
  scoped(async () => {
    const initial = buildReplacement(retire);
    const registry = initial.addresses[roles[11]];
    await predecessor().act(testChain.holder, roles[0], 'transfer', registry, 1);
    const stopping = when === 'before' ? buildReplacement(await input('retire')) : initial;
    const cutoffTx = await execute(stopping);
    const plan = buildReplacement(await input('replace', { cutoffTx }));
    expect(plan.snapshot.balances).toContainEqual(
      expect.objectContaining({ previousOwner: registry, destination: registry, amount: '1' }),
    );
    await execute(plan);
    const { read } = successor(plan);
    expect(await read(roles[0], 'balanceOf', registry)).toBe(1n);
    expect(await read(roles[0], 'totalSupply')).toBe(BigInt(plan.snapshot.supply));
    expect(await read(roles[0], 'administrativeHold')).toBe(false);
  }),
);

test('nonce-derived deployments including the standing consent child still refuse existing PVT', async () => {
  const ordinary = buildReplacement(replace);
  for (const destination of [ordinary.components[0], ordinary.addresses.RecourseStandingConsent]) {
    await scoped(async () => {
      await predecessor().act(testChain.holder, roles[0], 'transfer', destination, 1);
      const data = await input('retire');
      expect(() => buildReplacement(data)).toThrow('occupied_destination');
      const cutoffTx = await execute(buildReplacement(retire));
      const next = await input('replace', { cutoffTx });
      expect(() => buildReplacement(next)).toThrow('occupied_destination');
      expect(buildReplacement(await input('replace', { cutoffTx, deployer: addr(88) })).calls.length).toBeGreaterThan(0);
    });
  }
  const { components } = approved(emergency);
  for (const destination of [components[11], getCreateAddress({ from: components[10], nonce: 1 })]) {
    await scoped(async () => {
      await predecessor().act(testChain.holder, roles[0], 'transfer', destination, 1);
      const data = await input('emergency', { lastGoodBlock: (await options.port.finalizedBlock()).number });
      expect(() => approved(data)).toThrow('occupied_destination');
    });
  }
});

const seedLimit = (1n << 128n) - 1n;
async function createLargeEscrows() {
  const { act } = predecessor();
  const create = (key, amount, currency) =>
    act(testChain.holder, roles[3], 'createEscrow', key, testChain.holder, amount, MaxUint256, currency);
  // Default fee multiplies by five before division. The next amount overflows on creation.
  const maximum = MaxUint256 / 5n;
  for (const unit of [0, 1]) {
    await expect(create(hash('too large'), maximum + 1n, unit)).rejects.toThrow();
    for (let i = 0; i < 6; i++) await create(hash([unit, i]), maximum, unit);
    await create(hash(['over', unit]), seedLimit + 1n, unit);
    await create(hash(['limit', unit]), seedLimit, unit);
  }
  await create(ZeroHash, 1n, 1);
}
function checkLargeEscrows(data) {
  const blocked = buildReplacement(data);
  expect(blocked.calls).toEqual([]);
  const large = blocked.blockers.filter(b => b.source === old[3] && b.kind !== 'curve_party');
  expect(large).toHaveLength(14);
  for (const currency of ['USDC', 'PVT']) {
    expect(large.filter(b => b.currency === currency).map(b => BigInt(b.amount))).toEqual([
      ...Array(6).fill(MaxUint256 / 5n),
      seedLimit + 1n,
    ]);
  }
  for (const b of large) {
    expect(b).toMatchObject({ disposition: 'blocked', held: '0', status: 0 });
    expect(b.action).toMatch(/can never be funded.*left behind/i);
  }
  expect(blocked.custody.seeds.escrows.map(e => e.escrowId)).toEqual([hash(['limit', 0]), hash(['limit', 1]), ZeroHash]);
  return buildReplacement({ ...data, acknowledge: blocked.blockerDigest });
}
async function checkEscrowImports(plan) {
  await execute(plan);
  const { read } = successor(plan);
  for (const key of [hash(['limit', 0]), hash(['limit', 1]), ZeroHash]) {
    const escrow = await read(roles[3], 'escrows', key);
    expect(escrow.amount).toBe(key === ZeroHash ? 1n : seedLimit);
    expect(escrow.autoReleaseAt).toBe(MaxUint256);
  }
  expect((await read(roles[3], 'escrows', hash([0, 0]))).depositor).toBe(ZeroAddress);
}
test.each(['before', 'after'])('oversized unfunded escrows created %s retirement planning', when =>
  scoped(async () => {
    const initial = buildReplacement(retire);
    await createLargeEscrows();
    const stopping = when === 'before' ? checkLargeEscrows(await input('retire')) : initial;
    const cutoffTx = await execute(stopping);
    const plan = checkLargeEscrows(await input('replace', { cutoffTx }));
    expect(plan.blockerTotals).toEqual({ PVT: '0', USDC: '0' });
    await checkEscrowImports(plan);
  }),
);

test.each(['live', 'retired'])('emergency skips oversized unfunded escrows with the pointer %s', state =>
  scoped(async () => {
    await createLargeEscrows();
    if (state === 'retired') await execute(buildReplacement(retire));
    const lastGoodBlock = (await options.port.finalizedBlock()).number;
    await checkEscrowImports(checkLargeEscrows(await input('emergency', { lastGoodBlock })));
  }),
);

test('retired exits match old promise, project, escrow and bond calls even with a pre-retirement emergency cutoff', () =>
  scoped(async () => {
    const { act, read } = predecessor();
    const who = testChain.holder;
    const usdc = await read(roles[3], 'usdc');
    const api = new Interface(['function approve(address,uint256)', 'function transfer(address,uint256)']);
    const token = (method, ...args) => testChain.send({ from: who, to: usdc, data: api.encodeFunctionData(method, args) });
    const call = (i, method, ...args) => act(who, roles[i], method, ...args);
    const deadline = Number((await testChain.rpc('eth_getBlockByNumber', 'latest', false)).timestamp) + 1000;
    for (const slot of [3, 4, 5]) {
      await call(0, 'approve', old[slot], MaxUint256);
      await token('approve', old[slot], MaxUint256);
    }
    await call(0, 'transferFrom', ZeroAddress, addr(100), 0n);
    await call(0, 'burnFrom', ZeroAddress, 0n);
    for (const destination of old.slice(3, 9)) await call(0, 'transfer', destination, 1n);
    await token('transfer', old[3], 1n);
    for (const unit of [0, 1]) {
      await call(4, 'createPromise', hash(['cancel', unit]), 1, 1, MaxUint256, unit);
      await call(4, 'createPromise', hash(unit), 1, 1, deadline, unit);
      await call(4, 'fundPromise', hash(unit));
      await call(5, 'createPool', hash(unit), who, 10, deadline, unit);
      await call(5, 'contribute', hash(unit), 1);
      await call(5, 'withdrawContribution', hash(unit));
      await call(5, 'contribute', hash(unit), 1);
      await call(5, 'contribute', hash(unit), 1);
    }
    await call(3, 'createEscrow', ZeroHash, who, 1, MaxUint256, 0);
    await call(3, 'fundEscrow', ZeroHash, false);
    await call(6, 'coverClaim', addr(12), hash('coverage'), [addr(13), addr(14), addr(15)]);
    const data = await input('retire');
    const pre = buildReplacement(data);
    expect(pre.blockers.find(b => b.kind === 'usdc_escrow').action).toMatch(/before retirement/);
    const cutoffTx = await execute(approved(data));
    const next = await input('replace', { cutoffTx });
    const post = buildReplacement(next);
    const emergencyPlan = buildReplacement(await input('emergency', { lastGoodBlock: data.snapshot.block }));
    for (const p of [post, emergencyPlan]) {
      const action = (kind, unit, status) =>
        p.accounting.find(b => b.kind === kind && b.currency === unit && (status === undefined || Number(b.status) === status))
          .action;
      expect(action('usdc_escrow', 'USDC')).toMatch(/locked/i);
      expect(action('project_contribution', 'USDC')).toMatch(/old.*withdrawContribution/i);
      expect(action('project_contribution', 'PVT')).toMatch(/refundPool.*credit.*cannot/i);
      expect(action('open_promise', 'PVT', 0)).toMatch(/cancel.*old/i);
      expect(action('open_promise', 'USDC', 1)).toMatch(/settlePromise.*false/i);
      expect(action('open_promise', 'PVT', 1)).toMatch(/cannot settle.*markDefault/i);
      expect(action('claim_coverage', 'PVT')).toMatch(/cannot withdraw/i);
      expect(action('bond', 'PVT')).toMatch(/cannot withdraw/i);
      expect(JSON.stringify(p.custody)).not.toMatch(/before retirement/);
      expect(p.custody.inventory[0].positions.find(b => b.currency === 'USDC' && b.kind === 'surplus').action).toMatch(/locked/i);
    }
    expect(post.blockerDigest).not.toBe(pre.blockerDigest);
    await expect(call(3, 'releaseEscrow', ZeroHash)).rejects.toThrow();
    await expect(call(6, 'withdrawBond')).rejects.toThrow();
    await expect(call(4, 'settlePromise', hash(1), false)).rejects.toThrow();
    await call(4, 'settlePromise', hash(0), false);
    for (const unit of [0, 1]) await call(4, 'cancelPromise', hash(['cancel', unit]));
    await call(5, 'withdrawContribution', hash(0));
    await expect(call(5, 'withdrawContribution', hash(1))).rejects.toThrow();
    await adminCall(5, 'refundPool', hash(1));
    expect(await read(roles[5], 'pendingRefunds', hash(1), who)).toBe(2n);
    await expect(call(5, 'claimPendingRefund', hash(1))).rejects.toThrow();
    await testChain.rpc('evm_setNextBlockTimestamp', deadline);
    await call(4, 'markDefault', hash(1));
    await execute(approved(await input('replace', { cutoffTx })));
  }));

test('a large inventory of closed exits never becomes a variadic call', () => {
  const data = copy(replace);
  const { digest: previous, ...custody } = data.custody;
  const positions = custody.inventory[1].positions;
  const entry = { kind: 'open_promise', disposition: 'blocked', held: '0', currency: 'PVT' };
  for (let i = 0; i < 131072; i++) positions.push({ ...entry, id: String(i) });
  data.custody.digest = digest(custody);
  expect(buildReplacement(data).blockers).toHaveLength(positions.length);
});

async function lossAdmission() {
  const { read, api } = predecessor();
  const rule = await read(roles[8], 'monthlyRuleAt', 0);
  const d = [hash('loss'), hash('owner'), hash('occurrence'), 1, hash('evidence'), 0, 1, options.lastGoodBlock, 1];
  const evidence = [d, rule.signedRuleHash, 0, 1, 0];
  const encode = proof => api(roles[8]).encodeFunctionData('admitLossEligibility', [proof, '0x' + 'ab'.repeat(65)]);
  const normal = encode(evidence);
  const short = normal.slice(0, -31 * 2);
  const admit = (data = normal) => testChain.send({ from: addr(40), to: old[8], data });
  return { d, evidence, encode, normal, short, admit };
}

test.each(['short', 'normal then short', 'short then normal'])('loss admission carries once with %s calldata', order =>
  scoped(async () => {
    const loss = await lossAdmission();
    for (const form of order.split(' then ')) {
      const receipt = await loss.admit(loss[form]);
      expect(receipt.status).toBe('0x1');
      expect((await options.port.transaction(receipt.transactionHash)).input).toBe(loss[form]);
    }
    const plan = buildReplacement(await input('retire'));
    expect(plan.blockers).toEqual([]);
    expect(plan.pool.entries.filter(r => r.kind === 11)).toHaveLength(1);
  }),
);

async function poolArgs(port) {
  const pin = live.contracts[roles[8]];
  const { number: block, hash: blockHash } = await port.finalizedBlock();
  return {
    port,
    pool: old[8],
    kernel: old[0],
    block,
    blockHash,
    deploymentBlock: pin.deployment.block,
    expectedRuntimeHash: pin.runtimeHash,
  };
}

test.each(['undecodable', 'truncated signature', 'invalid length', 'request', 'identity', 'digest'])(
  'loss admission fault (%s) blocks until verified',
  fault =>
    scoped(async () => {
      const { port } = options;
      const { d, evidence, encode, normal, short, admit } = await lossAdmission();
      const receipt = await admit();
      const digest = await predecessor().read(roles[8], 'lossEligibilityDigest', evidence);
      const changed = structuredClone(evidence);
      if (fault === 'request') changed[0][0] = hash('other request');
      if (fault === 'identity') changed[0][1] = hash('other identity');
      if (fault === 'digest') changed[3] = 2;
      let data = encode(changed);
      if (fault === 'undecodable') data = '0x01';
      if (fault === 'truncated signature') data = short.slice(0, -4);
      // Ethers defers this error until the signature argument is read.
      if (fault === 'invalid length') data = normal.slice(0, -256) + 'ff'.repeat(32) + normal.slice(-192);
      const altered = {
        ...port,
        transaction: async h => {
          const tx = await port.transaction(h);
          return h === receipt.transactionHash ? { ...tx, input: data } : tx;
        },
      };
      if (fault === 'digest') await expect(buildPoolSnapshot(await poolArgs(altered))).rejects.toThrow('pool_snapshot_loss_digest');
      const plan = buildReplacement(await input('retire', { port: altered }));
      expect(plan.blockers).toMatchObject([{ kind: 'loss_eligibility', id: d[0], parties: [d[1]], evidenceDigest: digest }]);
      expect(plan.blockers[0].action).not.toMatch(/intermediary/i);
      expect(plan.calls).toEqual([]);
      expect(plan.pool.entries.filter(r => r.kind === 11)).toHaveLength(0);
      await admit();
      const verified = buildReplacement(await input('retire', { port: altered }));
      expect(verified.blockers).toEqual([]);
      expect(verified.pool.entries.filter(r => r.kind === 11)).toHaveLength(1);
    }),
);

test('loss admission padding recovery is opt-in and propagates digest RPC failures', () =>
  scoped(async () => {
    const { port } = options;
    const { short, admit } = await lossAdmission();
    await admit(short);
    const args = await poolArgs(port);
    await expect(buildPoolSnapshot(args)).rejects.toThrow('data out-of-bounds');
    const failure = Error('digest RPC unavailable');
    const selector = artifacts[roles[8]].iface.getFunction('lossEligibilityDigest').selector;
    const call = async (to, data, h) => {
      if (to === old[8] && data.startsWith(selector)) throw failure;
      return port.call(to, data, h);
    };
    await expect(buildPoolSnapshot({ ...args, port: { ...port, call }, reportIndirectLosses: true })).rejects.toBe(failure);
  }));

test('an indirect loss admission blocks only until its exact evidence is available', () =>
  scoped(async () => {
    const { read } = predecessor();
    const { port } = options;
    const { d, evidence, admit } = await lossAdmission();
    const receipt = await admit();
    // Model an intermediary whose outer transaction does not expose the pool arguments.
    const indirect = {
      ...port,
      transaction: async h => {
        const tx = await port.transaction(h);
        return h === receipt.transactionHash ? { ...tx, to: addr(72), input: '0x' } : tx;
      },
    };
    const missing = { ...port, transaction: h => (h === receipt.transactionHash ? null : port.transaction(h)) };
    await expect(input('retire', { port: missing })).rejects.toThrow('pool_snapshot_loss_transaction');
    const data = await input('retire', { port: indirect });
    expect(buildReplacement(data).blockers).toMatchObject([
      {
        kind: 'loss_eligibility',
        id: d[0],
        held: '0',
        evidenceDigest: await read(roles[8], 'lossEligibilityDigest', evidence),
      },
    ]);
    await scoped(async () => {
      const cutoffTx = await execute(approved(data));
      const replacement = await input('replace', { cutoffTx, port: indirect });
      expect(buildReplacement(replacement).calls).toEqual([]);
      await execute(approved(replacement));
    });
    await admit();
    const direct = buildReplacement(await input('retire'));
    const repeated = buildReplacement(await input('retire', { port: indirect }));
    expect(repeated.blockers).toEqual([]);
    expect(repeated.pool.entries.filter(r => r.kind === 11)).toHaveLength(1);
    expect(repeated.pool.root).toBe(direct.pool.root);
  }));

test('retire requires prior history, while a plain survey remains available', async () => {
  const data = await input('survey', { prior: undefined });
  expect(buildReplacement(data).calls).toEqual([]);
  expect(data.snapshot.state).toBeUndefined();
  await expect(input('retire', { prior: undefined })).rejects.toThrow('prior_required');
  expect(() => buildReplacement({ ...data, stage: 'retire' })).toThrow('prior_required');
});

test.each(['retire', 'survey', 'replace'])('%s with prior rejects a future automatic cap', stage =>
  scoped(async () => {
    await adminCall(0, 'scheduleCapPolicy', 12, 0, 10n ** 18n, 0);
    const cutoffTx = stage === 'replace' ? await execute(buildReplacement(retire)) : undefined;
    await expect(input(stage, { cutoffTx })).rejects.toThrow('snapshot_future_fixed_cap_required');
  }),
);

test.each(['retire', 'survey'])('%s runs the complete replacement encoder', stage => {
  const data = { ...retire, stage, snapshot: { ...retire.snapshot, history: [] } };
  expect(() => buildReplacement(data)).toThrow('history_population');
  const name = roles[3],
    contract = artifacts[name];
  data.snapshot = retire.snapshot;
  data.artifacts = { ...artifacts, [name]: { ...contract, bytecode: { object: '0x' + 'ff'.repeat(49153) } } };
  expect(() => buildReplacement(data)).toThrow('initcode_too_large');
});

test('executed restoration intents do not block ordinary retirement', () => {
  expect(retire.owners.terminal.intents[0].request).toBe(retire.owners.terminal.reversals[0].request);
  expect(retire.owners.counts.pendingIntents).toBe(0);
  expect(buildReplacement(retire).blockers).toEqual([]);
});

test('replacement requires an explicit nonzero batch approver', () =>
  scoped(async () => {
    const cutoffTx = await execute(buildReplacement(retire));
    for (const batchApprover of [undefined, ZeroAddress]) {
      await expect(input('replace', { cutoffTx, batchApprover })).rejects.toThrow('batch_approver');
      expect(() => buildReplacement({ ...replace, batchApprover })).toThrow('batch_approver');
    }
  }));

test('revocations and pre-existing holds are reported without reappointing the revoked approver', () =>
  scoped(async () => {
    const revoked = await adminCall(1, 'revokeBatchApprover');
    const kernel = await adminCall(0, 'placeAdministrativeHold');
    const verifier = await adminCall(1, 'placeAdministrativeHold');
    const stopping = buildReplacement(await input('retire'));
    const cutoffTx = await execute(stopping);
    const plan = buildReplacement(await input('replace', { cutoffTx }));
    expect(plan.configuration.batchApprover).toBe(addr(79));
    expect(plan.predecessorSettings.batchApproverRevocations).toEqual([{ address: addr(9), block: Number(revoked.blockNumber) }]);
    expect(plan.predecessorSettings.holds).toEqual({
      kernel: [Number(kernel.blockNumber)],
      verifier: [Number(verifier.blockNumber)],
    });
    expect(stopping.predecessorSettings).toMatchObject({
      minter: old[9],
      batchApprover: ZeroAddress,
      kernelHeld: true,
      verifierHeld: true,
    });
    expect(buildReplacement(retire).predecessorSettings.batchApprover).toBe(addr(9));
    expect(plan.postImportChecks.join(' ')).toMatch(/omit.*last call.*held/i);
    await execute({ ...plan, calls: plan.calls.slice(0, -1) });
    const { read } = successor(plan);
    expect((await read(roles[1], 'batchApprover')).toLowerCase()).toBe(addr(79));
    expect(await read(roles[0], 'administrativeHold')).toBe(true);
    await testChain.send(plan.calls.at(-1));
  }));

test('only known hash account code exempts an emergency bond party', async () => {
  const { port } = options;
  const pinned = await port.code(retire.pointerState.authority, retire.snapshot.blockHash);
  for (const [code, unsafe] of [
    ['0x60016000f3', true],
    ['0xef0100' + addr(12).slice(2), true],
    [pinned, false],
    [artifacts.ProvianHashAccount.deployedBytecode.object, false],
  ]) {
    const data = await input('emergency', {
      port: { ...port, code: (a, h) => (a.toLowerCase() === testChain.holder ? code : port.code(a, h)) },
    });
    const bonds = buildReplacement(data).blockers.filter(b => b.position === 'bond');
    expect(bonds.map(b => b.curveParties)).toEqual(unsafe ? [[testChain.holder]] : []);
  }
});

test('emergency rejects foreign markers even at the retirement revision', () =>
  scoped(async () => {
    const plan = buildReplacement(retire);
    const targets = [...plan.components];
    [targets[0], targets[1]] = [targets[1], targets[0]];
    const data = artifacts.ProvianProtocolPointerV2.iface.encodeFunctionData('publish', [
      live.revision,
      targets,
      plan.componentRuntimeHashes,
    ]);
    await execute({ ...plan, calls: [...plan.calls.slice(0, -1), { ...plan.calls.at(-1), data }] });
    await expect(input('emergency')).rejects.toThrow('pointer_roles');
  }));

test.each(['before', 'after'])('emergency can use a finalized cutoff %s retirement', when =>
  scoped(async () => {
    await execute(buildReplacement(retire));
    await testChain.rpc('evm_mine');
    const lastGoodBlock = when === 'before' ? options.lastGoodBlock : (await options.port.finalizedBlock()).number;
    await testChain.rpc('evm_mine');
    const data = await input('emergency', { lastGoodBlock });
    expect(() => buildReplacement({ ...data, pointerState: { ...data.pointerState, manifest: ZeroHash } })).toThrow(
      'pointer_manifest',
    );
    expect(() => buildReplacement({ ...data, pointerState: { ...data.pointerState, revision: live.revision + 2 } })).toThrow(
      'stale_revision',
    );
    const plan = approved(data);
    expect(plan.expectedRevision).toBe(live.revision + 2);
    expect(plan.cutoff.number).toBe(lastGoodBlock);
    await execute(plan);
  }),
);

test('retirement skips matching public deployments and refuses other code', () =>
  scoped(async () => {
    const first = buildReplacement(retire);
    for (const c of first.calls.slice(0, 2)) await testChain.send({ ...c, from: addr(55) });
    const resumed = buildReplacement(await input('retire'));
    expect(resumed.calls).toEqual(first.calls.slice(2));
    expect(resumed.runtimeHashes).toEqual(first.runtimeHashes);
    await scoped(async () => {
      const cutoffTx = await execute(resumed);
      await execute(buildReplacement(await input('replace', { cutoffTx })));
    });
    await testChain.rpc('hardhat_setCode', first.calls[1].address, '0x6000');
    await testChain.rpc('evm_mine');
    await expect(input('retire')).rejects.toThrow('address_occupied');
  }));

test('CLI requires a nonzero replacement approver and accepts retirement acknowledgement', async () => {
  const replaceArgs = ['replace', '--cutoff-tx', hash('cutoff')];
  for (const value of [[], ['--batch-approver', ZeroAddress], ['--batch-approver', 'invalid']])
    await expect(main([...replaceArgs, ...value])).rejects.toThrow('batch_approver');
  await expect(main([...replaceArgs, '--batch-approver', addr(9)])).rejects.toThrow('output_required');
  await expect(main(['retire', '--acknowledge', ZeroHash])).rejects.toThrow('output_required');
  await expect(main(['survey', '--batch-approver', addr(9)])).rejects.toThrow('arguments');
});

describe('pending restoration', () => {
  const identity = hash('owner'),
    request = hash('pending'),
    seed = getBytes(hash('test signing seed'));
  const recoverySecret = hash('test recovery');
  const guard = 'ProvianKernelOwnerGuard';
  const ownerKey = new SigningKey(hash('test consent signer'));

  let raw;
  beforeAll(async () => {
    // This stack has a pre-cutoff owner with a known test signer and an unexecuted request.
    const saved = { live: structuredClone(live), old: [...old], testChain, options };
    const root = await recoverySigningRoot(seed);
    const commitment = recoveryCommitment(getBytes(recoverySecret), root);
    testChain = await stack(artifacts, { root, commitment }, computeAddress(ownerKey).toLowerCase());
    options = testChain.options;
    raw = await input('retire');
    return () => {
      Object.assign(live, saved.live);
      old.splice(0, old.length, ...saved.old);
      testChain = saved.testChain;
      options = saved.options;
    };
  }, 30000);

  test('ordinary pending intent blocks and explains how to replace it', () => {
    const plan = buildReplacement(raw);
    expect(() => buildReplacement({ ...raw, snapshot: { ...raw.snapshot, history: [] } })).toThrow('history_population');
    expect(plan.blockers).toHaveLength(1);
    expect(plan.blockers[0]).toMatchObject({ kind: 'restoration_intent', id: request, disposition: 'blocked', held: '0' });
    expect(plan.blockers[0].action).toContain('execute it before retirement, or have the owner sign a new one afterwards');
    expect(plan.blockers[0].action).toMatch(/new request.*unbound/i);
    expect(plan.calls).toEqual([]);
  });

  test('a retired intent only offers a new signature on the successor', () =>
    scoped(async () => {
      const cutoffTx = await execute(approved(raw));
      const blocked = buildReplacement(await input('replace', { cutoffTx }));
      expect(blocked.blockers[0].action).toMatch(/cannot execute.*new request.*unbound/i);
      expect(blocked.blockers[0].action).not.toMatch(/before retirement/);
      expect(blocked.blockerDigest).not.toBe(buildReplacement(raw).blockerDigest);
    }));

  test('retire and replace independently require the exact acknowledgement', () =>
    scoped(async () => {
      let data = raw;
      for (const stage of ['retire', 'replace']) {
        const blocked = buildReplacement(data);
        expect(() => buildReplacement({ ...data, acknowledge: ZeroHash })).toThrow('wrong_acknowledgement');
        const plan = buildReplacement({ ...data, acknowledge: blocked.blockerDigest });
        expect(blocked.blocked).toBe(true);
        expect(blocked.calls).toEqual([]);
        expect(blocked.digest).toBeUndefined();
        expect(plan.acknowledge).toBe(digest(plan.blockers));
        expect(plan.blockers.map(b => b.id)).toEqual([request]);
        expect(plan.blockerTotals).toEqual({ PVT: '0', USDC: '0' });
        const cutoffTx = await execute(plan);
        if (stage === 'retire') data = await input('replace', { cutoffTx, batchApprover: addr(9) });
      }
    }));

  test('break intent waits for a recovered hash account and never retains a curve payee', () =>
    scoped(async () => {
      const data = await input('emergency');
      const report = buildReplacement(data);
      expect(report.blockers.some(b => b.position === 'restoration_intent')).toBe(false);
      const intent = report.accounting.find(p => p.kind === 'restoration_intent');
      expect(intent).toMatchObject({ disposition: 'carried', parties: [identity] });
      expect(intent.action).toMatch(/recovered hash account/i);
      const plan = buildReplacement({ ...data, acknowledge: report.blockerDigest });
      await execute(plan);
      const intentState = await successor(plan).read(guard, 'kernelIntents', request);
      expect(Array.from(intentState)).toEqual([identity, ZeroAddress, 3n, 0n, false]);
    }));

  async function ordinarySuccessor() {
    const cutoffTx = await execute(approved(raw));
    const plan = approved(await input('replace', { cutoffTx }));
    await execute(plan);
    return { plan, ...successor(plan) };
  }
  const [kernel, , , , , , , , pool, , auth, registry] = roles;
  test('a previously bound owner can renew standing consent', () =>
    scoped(async () => {
      const { plan, read, act } = await ordinarySuccessor();
      const { rpc, holder } = testChain;
      const now = Number((await rpc('eth_getBlockByNumber', 'latest', false)).timestamp);
      expect(await read(registry, 'ownerOf', holder)).toBe(identity);
      const standing = 'RecourseStandingConsent';
      const month = await read(pool, 'calendarMonth', now);
      const rule = await read(pool, 'monthlyRule', month);
      const consent = [
        [identity, holder, 1, true, plan.expectedRevision, rule.signedRuleHash, now + 240],
        false,
        0,
        0,
        rule.earningsBps,
        hash('new exit'),
        hash('new salt'),
        month,
        [],
      ];
      const consentHash = await read(standing, 'standingConsentDigest', consent);
      await expect(act(holder, standing, 'setStandingConsent', consent, '0x01', '0x01')).rejects.toThrow('setStandingConsent');
      await act(holder, standing, 'setStandingConsent', consent, ownerKey.sign(consentHash).serialized, '0x01');
      expect((await read(pool, 'addressConsent', identity)).nonce).toBe(2n);
    }));

  test.each(['direct consent', 'fresh intent'])(
    'a pre-cutoff owner can authorize a reversal by %s',
    mode =>
      scoped(async () => {
        const { plan, api, read, act } = await ordinarySuccessor();
        const { rpc, holder } = testChain;
        const token = plan.components[0],
          revision = plan.expectedRevision;
        const nonce = hash('bind');
        const expires = (Number((await rpc('eth_getBlockByNumber', 'latest', false)).timestamp) + 240) * 1000;
        expect(await read(registry, 'ownerOf', holder)).toBe(identity);
        expect(await read(guard, 'ownerAuthorizationNonce', identity)).toBe(1n);
        const proofFor = async op => {
          const nextCommitment = hash('next commitment'),
            nextSigningRoot = hash('next root');
          const message = await read(guard, 'ownerAuthorizationDigest', identity, op, nextCommitment, nextSigningRoot);
          const signed = await signRecoveryIntent(seed, message, { reserve: async () => {} });
          return { ...signed, recoverySecret, nextCommitment, nextSigningRoot };
        };
        const executeIntent = api(auth).getFunction('executeRestorationIntent');
        const reversalType = executeIntent.inputs[0];
        const source = addr(4);
        const restorationRevision = await read(auth, 'restorationRevision');
        const reversalFor = (request, destination) => ({
          request,
          identity,
          destination,
          sources: [source],
          amounts: [2],
          sourceSequences: [0],
          observationAccounts: [source],
          observationSequences: [0],
          poolShortfall: 0,
          evidenceHash: hash('loss evidence'),
          restorationRevision,
        });
        const admit = operation =>
          act(
            holder,
            registry,
            'admitTheftEvidence',
            [token, operation, identity, holder, raw.snapshot.block, hash('checkpoint'), hash('membership'), revision, 0, 1],
            '0x01',
          );
        const restore = call => act(plan.configuration.restorationAuthority, guard, 'executeRestoration', call);
        const payload = (type, value) =>
          coder.encode([type, 'uint256', 'bytes32', 'uint256', 'bytes'], [value, revision, nonce, expires, '0x01']);
        if (mode === 'direct consent') {
          const reversal = reversalFor(hash('direct'), holder);
          const operation = sha256(coder.encode(['string', reversalType], ['Provian theft reversal', reversal]));
          const proof = await proofFor(operation);
          const body = coder.encode(['uint8', 'bytes'], [0, payload(reversalType, reversal)]);
          const call = api(auth).encodeFunctionData('execute', [identity, operation, proof, body]);
          await admit(operation);
          await restore(call);
          expect(await read(auth, 'reversalExecuted', reversal.request)).toBe(true);
          expect(await read(guard, 'ownerAuthorizationNonce', identity)).toBe(2n);
          return;
        }
        const inherited = await read(auth, 'restorationIntent', request);
        expect(inherited.identity).toBe(identity);
        expect(inherited.destination.toLowerCase()).toBe(holder);
        for (const [method, key] of [
          ['restorationIntent', request],
          ['recoveredDestination', identity],
        ]) {
          const data = api(auth).encodeFunctionData(method, [key]);
          await expect(rpc('eth_call', { to: live.contracts[guard].address, data }, 'latest')).rejects.toThrow();
        }
        // Only the fresh destination and attestor use the test ERC-1271 responder.
        const destination = addr(75);
        await rpc('hardhat_setCode', destination, await rpc('eth_getCode', addr(5), 'latest'));
        const fresh = sha256(identity).slice(0, 34) + hash('new request').slice(34);
        const intent = [fresh, identity, destination, hash('loss'), 3];
        const type = api(auth).getFunction('restorationIntent').outputs[0];
        const op = sha256(coder.encode(['string', type], ['Provian bounded restoration intent', intent]));
        await act(
          holder,
          auth,
          'execute',
          identity,
          op,
          await proofFor(op),
          coder.encode(['uint8', 'bytes'], [3, payload(type, intent)]),
        );
        expect(await read(guard, 'ownerAuthorizationNonce', identity)).toBe(2n);
        expect((await read(pool, 'primaryAddress', identity)).toLowerCase()).toBe(destination);
        const reverse = async (request, op) => {
          const reversal = reversalFor(request, destination);
          const operation = sha256(
            coder.encode(['string', 'bytes32', reversalType], ['Provian scoped theft reversal', op, reversal]),
          );
          await admit(operation);
          await restore(api(auth).encodeFunctionData(executeIntent, [reversal, revision, nonce, 0, '0x']));
        };
        const priorOp = sha256(coder.encode(['string', type], ['Provian bounded restoration intent', inherited]));
        await expect(reverse(request, priorOp)).rejects.toThrow('executeRestoration');
        await reverse(fresh, op);
        expect(await read(auth, 'reversalExecuted', fresh)).toBe(true);
        expect(await read(auth, 'reversalExecuted', request)).toBe(false);
        expect(await read(kernel, 'balanceOf', destination)).toBe(2n);
      }),
    30000,
  );
});
