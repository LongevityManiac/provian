// In-memory Base EVM. No listener, private keys, RPC service or mainnet state.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { Interface, ZeroAddress, ZeroHash, keccak256, sha256, toQuantity } from 'ethers';
import { buildPVT11SuccessionPlan } from '../pvt11-succession.mjs';
import { LEGACY_INSTITUTIONS } from '../institution-snapshot.mjs';
import { balanceLeaf, batchLeaf, historyLeaf, merkle } from '../snapshot.mjs';
import { poolRecordTypes, poolStateLeaf } from '../pool-snapshot.mjs';
import { POINTER_CREATE2_FACTORY, POINTER_CREATE2_FACTORY_CODE, pointerRuntime } from '../permanent-pointer-plan.mjs';
import { address, coder, creation, digest, live, old, pointer, roles } from '../pvt11-replacement-runtime.mjs';
import { accountRoles } from '../pvt11-replacement.mjs';

const require = createRequire(import.meta.url);
const {
  createHardhatNetworkProvider,
} = require('../../../contracts/node_modules/hardhat/internal/hardhat-network/provider/provider');
export const addr = n => '0x' + (65536 + n).toString(16).padStart(40, '0');
export const hash = n => sha256(Buffer.from(String(n)));
const rule = JSON.parse(readFileSync(new URL('../../../config/policy/recourse-membership.signed.json', import.meta.url)));
function tree(entries) {
  const { root, proofs } = merkle(entries.map(e => e.leaf));
  return { root, rows: entries.map((e, i) => ({ ...e, proof: proofs[i] })) };
}

export async function stack(artifacts, pendingOwner, holder = addr(3)) {
  const provider = await createHardhatNetworkProvider(
    {
      hardfork: 'cancun',
      chainId: 8453,
      networkId: 8453,
      initialDate: new Date(1800100000000),
      blockGasLimit: 30000000,
      minGasPrice: 0n,
      automine: true,
      intervalMining: 0,
      mempoolOrder: 'fifo',
      chains: new Map(),
      genesisAccounts: [],
      allowUnlimitedContractSize: false,
      throwOnTransactionFailures: true,
      throwOnCallFailures: true,
      allowBlocksWithSameTimestamp: false,
      enableTransientStorage: true,
      enableRip7212: false,
    },
    { enabled: false },
  );
  const rpc = (method, ...params) => provider.request({ method, params });
  const at = hash => ({ blockHash: hash, requireCanonical: true });
  const port = {
    async blockHash(n) {
      return (await rpc('eth_getBlockByNumber', toQuantity(n), false)).hash;
    },
    async finalizedBlock() {
      const b = await rpc('eth_getBlockByNumber', 'latest', false);
      return { number: Number(b.number), hash: b.hash };
    },
    code: (a, h) => rpc('eth_getCode', a, at(h)),
    call: (to, data, h) => rpc('eth_call', { to, data }, at(h)),
    nonce: async (a, h) => Number(await rpc('eth_getTransactionCount', a, at(h))),
    logs: (address, from, to, topics) =>
      rpc('eth_getLogs', { address, fromBlock: toQuantity(from), toBlock: toQuantity(to), topics }),
    receipt: h => rpc('eth_getTransactionReceipt', h),
    transaction: h => rpc('eth_getTransactionByHash', h),
  };
  const send = async ({ from, to, data, label }) => {
    await rpc('hardhat_impersonateAccount', from);
    try {
      await rpc('hardhat_setBalance', from, toQuantity(10n ** 21n));
      return await port.receipt(await rpc('eth_sendTransaction', { from, to: to ?? undefined, data, gas: '0x1000000' }));
    } catch (e) {
      throw Error((label ?? to) + ' ' + e.message, { cause: e });
    } finally {
      await rpc('hardhat_stopImpersonatingAccount', from);
    }
  };
  const deployer = addr(1),
    admin = addr(2),
    other = addr(4),
    attestor = addr(5);
  const authority = (await send({ from: other, data: creation(artifacts.ProvianHashAccount, [hash('authority')]) }))
    .contractAddress;
  const usdcArtifact = require('../../../contracts/out/MockTokens.sol/MockUSDC.json');
  const usdc = (await send({ from: other, data: usdcArtifact.bytecode.object })).contractAddress;
  const usdcApi = new Interface(usdcArtifact.abi);
  await send({ from: other, to: usdc, data: usdcApi.encodeFunctionData('mint', [holder, 100000000]) });
  const ptr = pointerRuntime(artifacts.ProvianProtocolPointerV2, authority);
  await rpc('hardhat_setCode', pointer, ptr);
  await rpc('hardhat_setCode', POINTER_CREATE2_FACTORY, POINTER_CREATE2_FACTORY_CODE);
  // The synthetic older kernel and verifier expose only the shutdown reads.
  const predecessor = addr(10);
  const selector = artifacts.ProvianRecourseKernel.iface.getFunction('administrativeHold').selector.slice(2);
  await rpc('hardhat_setCode', predecessor, '0x60003560e01c63' + selector + '1460005260206000f3');
  await rpc('evm_mine');
  const { number: block, hash: blockHash } = await port.finalizedBlock();
  const contracts = Object.fromEntries(
    [...Object.keys(LEGACY_INSTITUTIONS), 'recoursePool'].map((key, i) => [key, { address: addr(20 + i) }]),
  );
  const deployment = {
    contracts,
    wiring: { admin, pvt: predecessor, usdc, executor: admin, feeWallet: addr(7), provianTechWallet: addr(8) },
  };
  const id = hash('owner'),
    amount = '1000000000000000000';
  const ownerSnapshot = {
    block,
    blockHash,
    kernel: predecessor,
    authorization: addr(33),
    state: {
      bindings: [{ account: holder, identity: id, height: block }],
      changes: [{ identity: id, commitment: hash('commitment'), root: hash('key'), nonce: 0 }],
      recoveries: [],
      intents: [],
      reversals: [],
    },
  };
  const state = {
    epochZeroStartsAt: '1800000000',
    genesisStartsAt: '1790000000',
    genesisEndsAt: '1800000000',
    genesisClosed: true,
    genesisCutoff: '1800000000',
    lastOpenedEpoch: '0',
    nextCursor: '1',
    administrativeHold: true,
    mintRate: amount,
    agentFoundationBps: '50',
    genesisCap: amount,
    combinedCap: amount,
    epochGenesisIssued: '0',
    epochTotalIssued: '9000',
    schedules: [],
    epochs: [],
    provianTreasury: addr(37),
    foundationTreasury: addr(38),
    eligibilityVerifier: { verifier: predecessor, configurationId: hash('config'), version: 1 },
    beneficiaryVerifier: { verifier: ZeroAddress, configurationId: ZeroHash, version: 0 },
  };
  const balances = tree(
    [
      [holder, 7000],
      [other, 500],
      [addr(23), 1001],
      [addr(25), 499],
    ].map(([a, n]) => ({ previousOwner: a, destination: a, amount: String(n), leaf: balanceLeaf(predecessor, block, a, a, n) })),
  );
  const record = {
    settled: true,
    lane: 0,
    epoch: 0,
    finalizedCursorStart: 0,
    finalizedCursorEnd: 1,
    policyHash: hash('policy'),
    claimsHash: hash('claims'),
    settlementDigest: hash('settlement'),
    grossInput: 9000,
    totalMinted: 9000,
    contributorTotal: 8900,
    provianTotal: 50,
    foundationTotal: 50,
    recipientCount: 1,
    claimCount: 1,
  };
  const type = artifacts.ProvianRecoveryHistory.iface.getFunction('importBatch').inputs[1];
  const history = tree([
    {
      type: 'batch',
      key: hash('batch'),
      record,
      leaf: batchLeaf(predecessor, block, hash('batch'), coder.encode([type], [record])),
    },
    ...[0, 1, 2].map(kind => ({
      type: 'entry',
      kind,
      key: hash(kind),
      value: '1',
      leaf: historyLeaf(predecessor, block, kind, hash(kind), 1),
    })),
  ]);
  const snapshot = {
    format: 'provian-succession-snapshot',
    mode: 'ordinary',
    chainId: 8453,
    predecessor,
    block,
    blockHash,
    state,
    supply: '9000',
    balanceRoot: balances.root,
    balances: balances.rows,
    historyCount: 4,
    history: history.rows,
    historyRoot: history.root,
  };
  const pool = tree(
    [
      [0, [0, 499]],
      [
        1,
        [0, [0, rule.rule.participationBurnAtomic, rule.rule.noEarningsContributionAtomic, rule.rule.earningsBps, rule.ruleHash]],
      ],
      [2, [id, [1, 1, true], holder, 0, 0, 0, false]],
      [4, [id, 1, [block, 0]]],
      [7, [holder, id]],
      [9, [id, [1, 1, 1, 1, 0, 1, hash('exit'), hash('salt'), true]]],
      [10, [id, 1, [1, 0]]],
    ].map(([kind, values]) => {
      const data = coder.encode(poolRecordTypes[kind], values);
      return { kind, data, leaf: poolStateLeaf(addr(25), block, kind, data) };
    }),
  );
  const poolSnapshot = {
    pool: addr(25),
    kernel: predecessor,
    block,
    blockHash,
    balance: '499',
    entries: pool.rows,
    root: pool.root,
  };
  const institutions = {
    block,
    blockHash,
    inventory: Object.entries(LEGACY_INSTITUTIONS).map(([key, name]) => ({
      key,
      name,
      address: contracts[key].address,
      pvtBalance: key === 'bondPool' ? '1001' : '0',
      unallocated: key === 'bondPool' ? '1' : '0',
      usdcBalance: '0',
    })),
    seedEscrows: [],
    seedBonds: [
      {
        agent: holder,
        amount: 1000,
        autonomyLevel: 2,
        createdAt: 1,
        lastRenewalAt: 2,
        renewalDeadline: 1900000000,
        requiredAtPost: 1000,
      },
    ],
    seedBps: [{ param: 1, bps: 0 }],
  };
  institutions.digest = digest(institutions);
  const firstChangeover = () =>
    buildPVT11SuccessionPlan({
      artifacts,
      snapshot,
      ownerSnapshot,
      poolSnapshot,
      institutions,
      deployment,
      rule,
      deployer,
      nonce: 0,
      identityAttestor: attestor,
      submitter: addr(6),
      batchApprover: addr(9),
      pointerPlan: { pointer, authority },
      feeSettler: {
        chain_id: 8453,
        constructor_args: { pvt: predecessor, usdc, operator: addr(40), feeRecipient: addr(41), permit2Proxy: addr(42) },
      },
    });
  const initialDigest = firstChangeover().digest;
  // These records exist only in constructor calldata, with no emitted logs.
  ownerSnapshot.state.changes.push({ identity: id, commitment: hash('rotation'), root: hash('root 2'), nonce: 1, ...pendingOwner });
  ownerSnapshot.state.recoveries.push({ identity: id, destination: holder, restored: true });
  ownerSnapshot.state.intents.push({
    request: hash('pending'),
    identity: id,
    destination: holder,
    lossHash: hash('loss'),
    maximumLoss: 3,
  });
  ownerSnapshot.state.reversals.push({
    request: hash(pendingOwner ? 'done' : 'pending'),
    evidence: { identity: id, shortfall: 1, evidenceHash: hash('evidence') },
  });
  const prior = firstChangeover();
  // Rebuilt with the pinned compiler input in contracts/deployments/pvt10-kernel.
  const runtime = readFileSync(new URL('./pointer-authority-runtime.hex', import.meta.url), 'utf8').trim();
  await rpc('hardhat_setCode', authority, runtime);
  // Test-local deployment records, never written to disk.
  live.snapshot = { number: block, hash: blockHash };
  live.pointer.runtimeHash = keccak256(ptr);
  for (const tx of prior.creations) {
    const r = await send(tx);
    const name = tx.label.slice(7);
    live.contracts[name] = {
      address: address(r.contractAddress),
      runtimeHash: keccak256(await port.code(r.contractAddress, r.blockHash)),
      deployment: { hash: r.transactionHash, block: Number(r.blockNumber) },
    };
  }
  for (const tx of [
    ...prior.historyBatches,
    ...prior.balanceBatches,
    ...prior.custodyImports,
    ...prior.poolImports,
    ...prior.configuration,
  ])
    await send(tx);
  const hashes = roles.map(n => (n ? live.contracts[n].runtimeHash : ZeroHash));
  old.splice(0, 13, ...prior.components);
  await send({
    from: authority,
    to: pointer,
    data: artifacts.ProvianProtocolPointerV2.iface.encodeFunctionData('publish', [0, old, hashes]),
  });
  live.activation.block = Number((await send(prior.activation)).blockNumber);
  // An ERC-1271 test attestor and a real settlement supply an additional
  // batch that must be recovered from the adapter transaction, not the file.
  await rpc('hardhat_setCode', attestor, '0x631626ba7e60e01b60005260206000f3');
  const api = i => artifacts[roles[i]].iface;
  const get = async (i, method, ...args) =>
    api(i).decodeFunctionResult(
      method,
      await rpc('eth_call', { to: old[i], data: api(i).encodeFunctionData(method, args) }, 'latest'),
    )[0];
  const policy = await get(0, 'getEpochPolicy', 0);
  const args = [hash('new batch'), 0, policy.policyHash, 1, 2, [[holder, 1, 1]], [[hash('new claim'), 1000]]];
  const approval = await send({ from: addr(9), to: old[1], data: api(1).encodeFunctionData('approveStandardBatch', args) });
  const settlementDigest = api(1).parseLog(approval.logs[0]).args.settlementDigest;
  const context = [args[0], 0, 0, args[2], settlementDigest, 1, await get(8, 'calendarMonth', 1800100000), rule.ruleHash];
  await send({
    from: addr(6),
    to: old[9],
    data: api(9).encodeFunctionData('settleMemberBatch', [
      api(0).encodeFunctionData('settleStandardPEBatch', args),
      context,
      [[holder, 1000, 990, 0, 1, false]],
      '0x01',
    ]),
  });
  await send({ from: admin, to: old[0], data: api(0).encodeFunctionData('scheduleTreasuryDestinations', [3, addr(37), addr(39)]) });
  const accounts = {
    ...Object.fromEntries(accountRoles.map(k => [k, hash(k)])),
    treasuries: {
      [state.provianTreasury]: hash('treasury1'),
      [state.foundationTreasury]: hash('treasury2'),
      [addr(39)]: hash('treasury3'),
    },
  };
  return {
    options: { artifacts, port, prior: prior.snapshot, accounts, deployer, lastGoodBlock: (await port.finalizedBlock()).number },
    rpc,
    send,
    holder,
    initialDigest,
  };
}
