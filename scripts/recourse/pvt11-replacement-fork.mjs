#!/usr/bin/env -S node --import ./provian-backend/node_modules/tsx/dist/loader.mjs
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Interface, ZeroAddress, keccak256, toQuantity } from 'ethers';
import { snapshotRpcPort } from './snapshot-cli.mjs';
import { historicalReadBatcher, checkedHistoricalBatch } from './snapshot-historical-reads.mjs';
import { readPrior, replacementFailure } from './pvt11-replacement-cli.mjs';
import { replacementInputs } from './pvt11-replacement-inputs.mjs';
import { accountRoles, buildReplacement, treasuryAddresses } from './pvt11-replacement.mjs';
import {
  address,
  check,
  creation,
  digest,
  groups,
  live,
  old,
  pointer,
  replacementArtifacts,
  roles,
} from './pvt11-replacement-runtime.mjs';
import { proveImports } from './pvt11-replacement-proof.mjs';

const usdc = new Interface([
  'function masterMinter() view returns(address)',
  'function configureMinter(address,uint256)',
  'function mint(address,uint256)',
  'function approve(address,uint256)',
  'function balanceOf(address) view returns(uint256)',
]);
const progress = message => console.error(message);
const id = label => digest(['rehearsal only', label]);
const wrong = emergency => (emergency ? 'emergency_nonzero_prior' : 'ordinary_wrong_prior');

export async function localFork(portNumber) {
  check(Number.isInteger(portNumber) && portNumber > 0 && portNumber <= 65535, 'loopback_port');
  let sequence = 0;
  const post = async body => {
    const response = await fetch('http://127.0.0.1:' + portNumber, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120000),
    });
    check(response.ok, 'anvil_transport');
    return response.json();
  };
  const request = (method, params) => ({ jsonrpc: '2.0', id: ++sequence, method, params });
  const rpc = async (method, ...params) => {
    const row = request(method, params),
      answer = await post(row);
    check(answer.id === row.id && answer.jsonrpc === '2.0', 'anvil_response');
    if (answer.error) throw Object.assign(Error('anvil_' + method + ' failed'), { data: answer.error.data });
    return answer.result;
  };
  check(
    /^anvil(?:[ /v-]|$)/i.test(await rpc('web3_clientVersion')) && (await rpc('eth_chainId')) === '0x2105',
    'anvil_base_required',
  );
  const fork = (await rpc('anvil_nodeInfo')).forkConfig;
  const number = Number(fork?.forkBlockNumber);
  check(Number.isSafeInteger(number) && number >= live.activation.block, 'anvil_fork_required');
  const batch = historicalReadBatcher(async (_, requests) => {
    const rows = requests.map(r => request(r.method, r.params));
    return checkedHistoricalBatch(rows, await post(rows)).map(r => {
      check(!r.error, 'anvil_batch');
      return r.result;
    });
  });
  return { rpc, number, batch };
}

async function scoped(rpc, fn) {
  const snapshot = await rpc('evm_snapshot');
  check(snapshot != null, 'anvil_snapshot');
  try {
    return await fn();
  } finally {
    check((await rpc('evm_revert', snapshot)) === true, 'anvil_revert');
  }
}

// Only pinned historical reads reach the upstream port. Fork transactions and
// impersonation use the single loopback transport checked above.
function forkPort({ rpc, number, batch }, upstream) {
  const cache = new Map(),
    historical = new Set(),
    localTransactions = new Set();
  const cached = (key, fn) => {
    if (!cache.has(key)) cache.set(key, fn());
    return cache.get(key);
  };
  const byNumber = n => rpc('eth_getBlockByNumber', toQuantity(n), false);
  const tag = blockHash => ({ blockHash, requireCanonical: true });
  const state = (method, params, hash, prior) =>
    cached(JSON.stringify([method, params, hash]), () =>
      historical.has(hash) ? prior() : batch('local', method, [params, tag(hash)]),
    );
  return {
    localTransactions,
    async finalizedBlock() {
      const b = await byNumber(await rpc('eth_blockNumber'));
      return { number: Number(b.number), hash: b.hash };
    },
    async blockHash(n) {
      if (n > number) return (await byNumber(n)).hash;
      const hash = await cached('block:' + n, () => upstream.blockHash(n));
      historical.add(hash);
      return hash;
    },
    nonce: async (a, h) => Number(await rpc('eth_getTransactionCount', a, tag(h))),
    code: (a, h) => state('eth_getCode', a, h, () => upstream.code(a, h)),
    call: (to, data, h) => state('eth_call', { to, data }, h, () => upstream.call(to, data, h)),
    transaction: hash =>
      localTransactions.has(hash) ? rpc('eth_getTransactionByHash', hash) : cached('tx:' + hash, () => upstream.transaction(hash)),
    receipt: hash =>
      localTransactions.has(hash)
        ? rpc('eth_getTransactionReceipt', hash)
        : cached('receipt:' + hash, () => upstream.receipt(hash)),
    async logs(address, from, to, topics) {
      const rows =
        from > number
          ? []
          : await cached(JSON.stringify(['logs', address, from, Math.min(number, to), topics]), () =>
              upstream.logs(address, from, Math.min(number, to), topics),
            );
      for (const row of rows) historical.add(row.blockHash);
      const local =
        to <= number
          ? []
          : await rpc('eth_getLogs', {
              address,
              fromBlock: toQuantity(Math.max(from, number + 1)),
              toBlock: toQuantity(to),
              topics,
            });
      for (const row of local) localTransactions.add(row.transactionHash);
      return [...rows, ...local];
    },
  };
}

export async function minedReceipt(rpc, hash, label) {
  const deadline = Date.now() + 120_000;
  let receipt;
  do {
    receipt = await rpc('eth_getTransactionReceipt', hash);
    if (receipt !== null) break;
    await new Promise(resolve => setTimeout(resolve, 200));
  } while (Date.now() < deadline);
  const quantity = value => (/^0x[0-9a-f]+$/i.test(value) ? value : 'missing');
  const status = quantity(receipt?.status),
    gas = quantity(receipt?.gasUsed);
  check(Number(status) === 1 && Number(gas) <= 16777216, 'execution:' + label + ' status=' + status + ' gas=' + gas);
  return receipt;
}

function rehearsal({ rpc }, port, artifacts, prior, deployer) {
  const iface = i => artifacts[roles[i]].iface;
  const ptr = artifacts.ProvianProtocolPointerV2.iface;
  const read = async (api, to, method, ...args) => {
    const result = api.decodeFunctionResult(
      method,
      await rpc('eth_call', { to, data: api.encodeFunctionData(method, args) }, 'latest'),
    );
    return result.length === 1 ? result[0] : result;
  };
  const send = async ({ from, to, data, nonce, label, gasLimit }) => {
    if (nonce !== undefined) assert.equal(Number(await rpc('eth_getTransactionCount', from, 'latest')), nonce);
    await rpc('anvil_impersonateAccount', from);
    try {
      await rpc('anvil_setBalance', from, toQuantity(10n ** 21n));
      const hash = await rpc('eth_sendTransaction', { from, to: to ?? undefined, data, gas: toQuantity(gasLimit ?? 16777216) });
      port.localTransactions.add(hash);
      return await minedReceipt(rpc, hash, label);
    } catch (cause) {
      if (cause.message?.startsWith('replacement_execution:')) throw cause;
      throw Error('replacement_execution:' + label + ' status=missing gas=missing', { cause });
    } finally {
      await rpc('anvil_stopImpersonatingAccount', from);
    }
  };
  const act = (from, to, api, name, ...args) => send({ from, to, data: api.encodeFunctionData(name, args), label: name });
  const refused = async (tx, selector) => {
    await assert.rejects(rpc('eth_call', tx, 'latest'), e => String(e.data).startsWith(selector));
  };
  const mustRejectPrior = async (input, emergency, attestor) => {
    const wrongPrior = old[10];
    assert.throws(() => buildReplacement({ ...input, priorRegistry: wrongPrior }), new RegExp(wrong(emergency)));
    await refused(
      { from: deployer, data: creation(artifacts[roles[11]], [pointer, attestor, emergency, wrongPrior]) },
      iface(11).getError('InvalidBinding').selector,
    );
  };
  const execute = async (plan, input) => {
    check(plan.digest && !plan.blocked && plan.calls.length, 'no_plan');
    const retiring = plan.stage === 'retire';
    let last,
      proof,
      maxGas = 0;
    const publication = plan.calls.findIndex(c => c.label === 'pointer:publish');
    assert.equal(publication, plan.calls.length - (retiring ? 1 : 2));
    if (!retiring) assert.equal(plan.calls.at(-1).label, roles[0] + ':resumeFromAdministrativeHold');
    for (const [i, c] of plan.calls.entries()) {
      if (i === publication) {
        if (retiring) {
          for (const slot of [0, 1]) assert(await read(iface(slot), old[slot], 'administrativeHold'));
          assert.equal(await read(iface(0), old[0], 'operationalMinter'), ZeroAddress);
          assert.equal(await read(iface(1), old[1], 'batchApprover'), ZeroAddress);
        } else {
          progress('Checking every import before publication');
          proof = await proveImports(plan, artifacts, port, (await port.finalizedBlock()).hash, progress);
        }
      }
      if (c.label === 'deploy:' + roles[11]) await mustRejectPrior(input, true, plan.configuration.identityAttestor);
      last = await send(c);
      maxGas = Math.max(maxGas, Number(last.gasUsed));
      if (c.address) {
        if (!c.to) assert.equal(address(last.contractAddress), c.address);
        assert.equal(keccak256(await rpc('eth_getCode', c.address, 'latest')), c.runtimeHash, c.label);
      }
      if (i === publication) {
        const [revision, , targets, hashes] = await read(ptr, pointer, 'current');
        assert.equal(Number(revision), plan.expectedRevision);
        assert.deepEqual(
          Array.from(targets, t => t.toLowerCase()),
          plan.components,
        );
        assert.deepEqual(Array.from(hashes), plan.componentRuntimeHashes);
        await groups(
          old.map((_, i) => i),
          async i => assert.equal((await read(ptr, pointer, 'component', i)).toLowerCase(), plan.components[i]),
        );
        if (!retiring) assert(await read(iface(0), plan.components[0], 'administrativeHold'));
      }
      if (i % 100 === 99) progress('Executed ' + (i + 1) + ' of ' + plan.calls.length + ' calls');
    }
    if (!retiring) {
      const token = plan.components[0],
        settlement = plan.components[9];
      assert.equal(await read(iface(0), token, 'administrativeHold'), false);
      const holder = plan.snapshot.balances.find(b => !old.includes(b.previousOwner));
      await refused(
        {
          from: holder.previousOwner,
          to: old[0],
          data: iface(0).encodeFunctionData('transferCurrent', [deployer, 1, live.revision]),
        },
        ptr.getError('StaleRevision').selector,
      );
      await refused(
        { from: holder.previousOwner, to: old[0], data: iface(0).encodeFunctionData('transfer', [deployer, 1]) },
        iface(0).getError('InvalidRestoration').selector,
      );
      // A cutoff can precede a weekly boundary. Advance only the rehearsal
      // state after proving activation, so the replay reaches claim validation.
      let epoch = await read(iface(0), token, 'lastOpenedEpoch');
      while (epoch < (await read(iface(0), token, 'currentEpoch'))) {
        await act(deployer, token, iface(0), 'openNextEpoch');
        assert.equal(await read(iface(0), token, 'lastOpenedEpoch'), ++epoch);
      }
      const policy = await read(iface(0), token, 'getEpochPolicy', epoch);
      const cursor = await read(iface(0), token, 'nextFinalizedCursor');
      const claim = plan.snapshot.history.find(e => e.kind === 0);
      const args = [id('fresh batch'), epoch, policy.policyHash, cursor, cursor + 1n, [[deployer, 1, 1]], [[claim.key, 1]]];
      const replay = iface(0).encodeFunctionData('settleStandardPEBatch', args);
      const duplicate = iface(0).getError('ClaimAlreadySettled').selector;
      await refused({ from: settlement, to: token, data: replay }, duplicate);
      // Exercise both caller checks with the planned contract addresses.
      // The reverting probe installs transient tickets without signing anything.
      const approval = await rpc(
        'eth_call',
        {
          from: plan.configuration.batchApprover,
          to: plan.components[1],
          data: iface(1).encodeFunctionData('approveStandardBatch', args),
        },
        'latest',
      );
      const [settlementDigest] = iface(1).decodeFunctionResult('approveStandardBatch', approval);
      const pool = plan.components[8],
        time = (await rpc('eth_getBlockByNumber', 'latest', false)).timestamp;
      const month = await read(iface(8), pool, 'calendarMonth', time);
      const rule = await read(iface(8), pool, 'monthlyRule', month);
      const context = [args[0], 0, epoch, policy.policyHash, settlementDigest, plan.expectedRevision, month, rule.signedRuleHash];
      const data = iface(9).encodeFunctionData('probeMemberBatch', [replay, context, [[deployer, 1, 1, 0, 0, false]]]);
      await assert.rejects(rpc('eth_call', { from: plan.configuration.submitter, to: settlement, data }, 'latest'), e => {
        const error = iface(9).parseError(e.data);
        return error?.name === 'ProbeResult' && !error.args.success && error.args.result === duplicate;
      });
      progress(JSON.stringify({ stage: plan.stage, calls: plan.calls.length, maxGas, proof, replay: 'ClaimAlreadySettled' }));
    }
    return last.transactionHash;
  };
  const createCustody = async survey => {
    const who = survey.accounting.find(p => p.kind === 'holder' && BigInt(p.amount) >= 2000n).parties[0];
    const token = await read(iface(3), old[3], 'usdc');
    const deadline = Number((await rpc('eth_getBlockByNumber', 'latest', false)).timestamp) + 86400;
    const amount = 1000n;
    const master = await read(usdc, token, 'masterMinter');
    await act(master, token, usdc, 'configureMinter', deployer, amount * 2n);
    await act(deployer, token, usdc, 'mint', who, amount * 2n);
    for (const currency of [0, 1]) {
      for (const i of [3, 5]) await act(who, currency ? old[0] : token, currency ? iface(0) : usdc, 'approve', old[i], amount);
      await act(who, old[3], iface(3), 'createEscrow', id('escrow' + currency), deployer, amount, deadline, currency);
      await act(who, old[3], iface(3), 'fundEscrow', id('escrow' + currency), false);
      await act(who, old[5], iface(5), 'createPool', id('project' + currency), deployer, amount * 2n, deadline, currency);
      await act(who, old[5], iface(5), 'contribute', id('project' + currency), amount);
    }
    return { who, token, amount };
  };
  const get = (stage, args = {}) => replacementInputs({ stage, port, artifacts, deployer, prior, log: progress, ...args });
  let initial, beforeCustody;
  return async (emergency, scenario) => {
    const lateEscrow = scenario === 'late escrow';
    const seeded = scenario === 'custody' || lateEscrow;
    // Every scenario starts at the same fork block after reverting the previous one.
    initial ??= await get('retire');
    beforeCustody ??= buildReplacement(initial);
    check(beforeCustody.cutoff.hash === (await port.finalizedBlock()).hash, 'anvil_not_restored');
    check(!beforeCustody.blocked, 'baseline_blockers');
    const seed = seeded && (await createCustody(beforeCustody));
    let input, plan, escrowBlocker;
    const registry = beforeCustody.addresses[roles[11]];
    let registryBalance;
    if (seeded) {
      const refused = buildReplacement(await get('retire'));
      assert(!refused.digest && !refused.calls.length);
      assert.deepEqual(
        refused.blockers.map(b => [b.kind, b.id, b.currency, b.held]),
        [
          ['usdc_escrow', id('escrow0'), 'USDC', String(seed.amount)],
          ['project_contribution', id('project1'), 'PVT', String(seed.amount)],
        ],
      );
      escrowBlocker = refused.blockers[0];
      if (!emergency) {
        if (!lateEscrow) await act(seed.who, old[3], iface(3), 'releaseEscrow', id('escrow0'));
        await act(seed.who, old[5], iface(5), 'withdrawContribution', id('project1'));
        if (lateEscrow) {
          registryBalance = (await read(iface(0), old[0], 'balanceOf', registry)) + 1n;
          await act(seed.who, old[0], iface(0), 'transfer', registry, 1n);
        }
      }
    }
    if (emergency) {
      const lastGoodBlock = (await port.finalizedBlock()).number;
      if (scenario === 'retired') await execute(beforeCustody, initial);
      const accounts = Object.fromEntries(accountRoles.map(k => [k, id(k)]));
      accounts.treasuries = Object.fromEntries(treasuryAddresses(initial.snapshot.state).map(t => [t, id(t)]));
      input = await get('emergency', { accounts, lastGoodBlock });
      const blocked = buildReplacement(input);
      check(blocked.blocked && !blocked.digest && !blocked.calls.length, 'ack_control');
      plan = buildReplacement({ ...input, acknowledge: blocked.blockerDigest });
    } else {
      const retire = seeded && !lateEscrow ? await get('retire') : initial;
      await mustRejectPrior(retire, false, retire.config.identityAttestor);
      const cutoffTx = await execute(retire === initial ? beforeCustody : buildReplacement(retire), retire);
      input = await get('replace', { cutoffTx, batchApprover: id('replacement approver').slice(0, 42) });
      plan = buildReplacement(input);
      if (lateEscrow) {
        assert(plan.blocked && !plan.digest && !plan.calls.length);
        const [locked] = plan.blockers;
        assert.match(locked.action, /permanently locked/i);
        assert.notEqual(locked.action, escrowBlocker.action);
        assert.deepEqual(plan.blockers, [{ ...escrowBlocker, action: locked.action }]);
        assert.deepEqual(plan.blockerTotals, { PVT: '0', USDC: String(seed.amount) });
        plan = buildReplacement({ ...input, acknowledge: plan.blockerDigest });
        assert.equal(plan.acknowledge, digest([locked]));
      }
    }
    assert.equal(plan.expectedRevision, live.revision + (emergency && scenario !== 'retired' ? 1 : 2));
    await execute(plan, input);
    if (lateEscrow) assert.equal(await read(iface(0), plan.components[0], 'balanceOf', registry), registryBalance);
    if (seeded) {
      assert(plan.custody.seeds.escrows.some(s => s.escrowId === id('escrow1') && s.status === 1 && s.currency === 1));
      const balance = a => read(usdc, seed.token, 'balanceOf', a);
      const before = await balance(seed.who);
      await act(seed.who, old[5], iface(5), 'withdrawContribution', id('project0'));
      assert.equal(await balance(seed.who), before + seed.amount);
      if (emergency || lateEscrow) {
        const locked = await balance(old[3]);
        assert(locked >= seed.amount);
        await refused(
          { from: seed.who, to: old[3], data: iface(3).encodeFunctionData('releaseEscrow', [id('escrow0')]) },
          iface(3).getError('CustodySeedsIncomplete').selector,
        );
        assert.equal(await balance(old[3]), locked);
      }
    }
  };
}

export async function rehearse({ portNumber, urls, prior, mode }) {
  check(mode === undefined || mode === 'ordinary' || mode === 'emergency', 'fork_mode');
  let count = 0;
  const local = await localFork(portNumber),
    { rpc, number } = local;
  const upstream = snapshotRpcPort(urls, {
    requestSpacingMs: 150,
    onLogRange: r => {
      if (r.through === r.target) progress('Verified ' + r.logs + ' upstream logs through ' + r.target);
    },
  });
  check(
    (await upstream.finalizedBlock()).number >= number &&
      (await upstream.blockHash(number)) === (await rpc('eth_getBlockByNumber', toQuantity(number), false)).hash,
    'fork_origin',
  );
  check(Number(await rpc('eth_blockNumber')) === number && (await rpc('anvil_getAutomine')), 'fresh_automining_fork_required');
  const deployer = address((await rpc('eth_accounts'))[0]);
  const scenarios = async source => {
    const port = forkPort(local, source);
    const run = rehearsal(local, port, replacementArtifacts(), prior, deployer);
    for (const name of mode ? [mode] : ['ordinary', 'emergency']) {
      const emergency = name === 'emergency';
      for (const scenario of ['baseline', 'custody', emergency ? 'retired' : 'late escrow']) {
        progress(name + ' ' + scenario);
        await scoped(rpc, () => run(emergency, scenario));
        check(Number(await rpc('eth_blockNumber')) === number, 'anvil_not_restored');
        count++;
      }
    }
  };
  if (upstream.withHistoricalSnapshot) {
    await upstream.withHistoricalSnapshot({ block: number, blockHash: await upstream.blockHash(number) }, scenarios);
  } else await scenarios(upstream);
  check(count > 0, 'empty_rehearsal');
  progress(count + ' fork rehearsals passed and reverted');
  return count;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--help')) {
    console.log(`Run from the checkout with node --import ./provian-backend/node_modules/tsx/dist/loader.mjs scripts/recourse/pvt11-replacement-fork.mjs
  --port NUMBER --prior FILE [--mode ordinary|emergency] [--upstream HTTPS_URL --upstream HTTPS_URL]
Both modes run by default. Use a separate Anvil instance for each concurrent run.
Use a fresh, automining Anvil fork of a finalized Base block at 127.0.0.1.
Upstream defaults to BASE_RPC_URL and BASE_RPC_URL_SECONDARY. The prior file can also be set with PVT11_PRIOR_SNAPSHOT.
Each scenario runs inside a local snapshot and reverts before returning.`);
    process.exit(0);
  }
  try {
    const { values } = parseArgs({
      options: {
        port: { type: 'string' },
        mode: { type: 'string' },
        upstream: { type: 'string', multiple: true },
        prior: { type: 'string' },
      },
    });
    await rehearse({
      portNumber: Number(values.port),
      mode: values.mode,
      urls: values.upstream ?? [process.env.BASE_RPC_URL, process.env.BASE_RPC_URL_SECONDARY],
      prior: readPrior(values.prior ?? process.env.PVT11_PRIOR_SNAPSHOT),
    });
  } catch (error) {
    console.error(replacementFailure(error));
    process.exitCode = 1;
  }
}
