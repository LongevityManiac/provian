import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AbiCoder, Interface, ZeroAddress, ZeroHash, getCreate2Address, getCreateAddress, keccak256, sha256, toUtf8Bytes } from 'ethers';
import { balanceLeaf, batchLeaf, historyLeaf, merkle, verifyProof } from './snapshot.mjs';
import { importLeafBound, importGasUpper, importGroupFits } from './import-gas-bound.mjs';
import { poolStateLeaf, poolRecordTypes } from './pool-snapshot.mjs';
import { V1 } from './pvt10-retirement.mjs';
import { LEGACY_INSTITUTIONS } from './institution-snapshot.mjs';
import { POINTER_CREATE2_FACTORY, pointerRuntime } from './permanent-pointer-plan.mjs';
import { assertBaseTransactionGasLimit, BASE_TRANSACTION_GAS_LIMIT } from './transaction-gas-limit.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const ensure = (v, code) => { if (!v) throw Error('pvt11_succession_' + code); };
const address = value => { ensure(typeof value === 'string' && /^0x[0-9a-f]{40}$/i.test(value) && value !== ZeroAddress, 'address_invalid'); return value.toLowerCase(); };
const stringify = value => JSON.stringify(value, (_, v) => typeof v === 'bigint' ? v.toString() : v);

export const PVT11_POINTER_COMPONENTS = Object.freeze([
  'kernel', 'eligibilityVerifier', 'beneficiaryVerifier', 'escrow',
  'promises', 'projectPool', 'bonds', 'court', 'recoursePool',
  'settlement', 'ownerAuthorization', 'ownershipRegistry', 'claimValidation',
]);

export const PVT11_CREATION_ORDER = Object.freeze([
  'ProvianOwnerSnapshot',
  'ProvianOwnershipRegistry',
  'ProvianRecoveryHistory',
  'ProvianOwnerProofVerifier',
  'RecourseClaimValidation',
  'ProvianKernelOwnerGuard',
  'ProvianRestorationAuthorization',
  'ProvianRecourseKernel',
  'ProvianRecourseEligibilityVerifier',
  'ProvianRecourseEscrow',
  'ProvianPromiseV3',
  'ProvianRecourseProjectPool',
  'ProvianRecourseBondPool',
  'ProvianRecourseCourt',
  'ProvianMemberRecoursePool',
  'ProvianMemberSettlement',
  'ProvianSuccessionImporter',
  'ProvianX402FeeSettler',
]);

const institutionNameMap = {
  escrowV4: 'ProvianRecourseEscrow',
  promiseV3: 'ProvianPromiseV3',
  poolV3: 'ProvianRecourseProjectPool',
  bondPool: 'ProvianRecourseBondPool',
  courtV2: 'ProvianRecourseCourt',
  recoursePool: 'ProvianMemberRecoursePool',
};

/** Compute deterministic CREATE2 deployment transaction & runtimeHash for ProvianProtocolPointerV2. */
export function pointerV2DeploymentPlan(authority, pointerArtifact) {
  authority = address(authority);
  const pointer = pointerArtifact ?? JSON.parse(readFileSync(resolve(rootDir, 'contracts/out/ProvianProtocolPointerV2.sol/ProvianProtocolPointerV2.json'), 'utf8'));
  const salt = sha256(toUtf8Bytes('Provian permanent protocol pointer v2'));
  const initCode = pointer.bytecode.object + new Interface(pointer.abi).encodeDeploy([authority]).slice(2);
  ensure((initCode.length - 2) / 2 <= 49152, 'pointer_initcode_too_large');
  const runtime = pointerRuntime(pointer, authority);
  const runtimeHash = keccak256(runtime);
  ensure((runtime.length - 2) / 2 <= 24576, 'pointer_runtime_too_large');
  const deployedAddress = getCreate2Address(POINTER_CREATE2_FACTORY, salt, keccak256(initCode)).toLowerCase();
  return {
    schema: 'provian.pointer-v2-plan.v1',
    chainId: 8453,
    factory: POINTER_CREATE2_FACTORY.toLowerCase(),
    salt,
    authority,
    pointer: deployedAddress,
    pointerRuntimeHash: runtimeHash,
    initCode,
    transaction: {
      label: 'deploy:CREATE2:ProvianProtocolPointerV2',
      to: POINTER_CREATE2_FACTORY.toLowerCase(),
      value: '0',
      data: salt + initCode.slice(2),
      address: deployedAddress,
      runtimeHash,
    },
  };
}

export function pvt11Locations(deployment, deployer, nonce) {
  deployer = address(deployer);
  ensure(Number.isSafeInteger(nonce) && nonce >= 0, 'nonce_invalid');
  const addresses = Object.fromEntries(
    PVT11_CREATION_ORDER.map((name, i) => [name, getCreateAddress({ from: deployer, nonce: nonce + i }).toLowerCase()]),
  );
  const destinations = Object.fromEntries(
    Object.entries(institutionNameMap)
      .filter(([key]) => deployment.contracts[key]?.address)
      .map(([key, successorName]) => [address(deployment.contracts[key].address), addresses[successorName]]),
  );
  return { addresses, destinations };
}

export function remapPVT11Balances(snapshot, destinations) {
  let total = 0n;
  const seen = new Set();
  const balances = snapshot.balances.map(row => {
    const previousOwner = address(row.previousOwner);
    ensure(!seen.has(previousOwner), 'duplicate_holder');
    seen.add(previousOwner);
    ensure(typeof row.amount === 'string' && /^[1-9][0-9]*$/.test(row.amount), 'amount_invalid');
    ensure(
      verifyProof(
        balanceLeaf(snapshot.predecessor, snapshot.block, row.previousOwner, row.destination, row.amount),
        row.proof,
        snapshot.balanceRoot,
      ),
      'balance_proof',
    );
    total += BigInt(row.amount);
    const destination = destinations[previousOwner] ?? previousOwner;
    return {
      ...row,
      previousOwner,
      destination,
      leaf: balanceLeaf(snapshot.predecessor, snapshot.block, previousOwner, destination, row.amount),
    };
  });
  ensure(total === BigInt(snapshot.supply), 'supply_mismatch');
  const tree = merkle(balances.map(row => row.leaf));
  return {
    ...snapshot,
    balanceRoot: tree.root,
    balances: balances.map((row, i) => ({ ...row, proof: tree.proofs[i] })),
  };
}

export function pvt11CustodySeedPlan({ kernel, predecessor, block, blockHash, kind, seeds }) {
  const abi = AbiCoder.defaultAbiCoder();
  const domain = sha256(abi.encode(
    ['string', 'uint256', 'address', 'uint8', 'address', 'uint256', 'bytes32'],
    ['Provian custody snapshot', 8453, kernel, kind, predecessor, block, blockHash],
  ));
  const tuple = kind === 1
    ? 'tuple(bytes32 escrowId,address depositor,address recipient,uint256 amount,uint256 fee,uint256 autoReleaseAt,uint8 currency)'
    : 'tuple(address agent,uint256 amount,uint8 autonomyLevel,uint256 createdAt,uint256 lastRenewalAt,uint256 renewalDeadline,uint256 requiredAtPost)';
  const rows = seeds.map((seed, index) => {
    const extended = kind===1 && seed.status!==undefined;
    if(extended)ensure(seed.currency===1 && [1,3].includes(seed.status) && BigInt(seed.amount)>=BigInt(seed.fee)
      && (BigInt(seed.disputeDeadline)>0n)===(seed.status===3),'escrow_seed');
    const data = extended ? abi.encode([tuple,'uint8','uint256'],[seed,seed.status,seed.disputeDeadline])
      : abi.encode([tuple], [seed]);
    return { index, data, leaf: sha256(abi.encode(['bytes32', 'uint256', 'bytes32'], [domain, index, sha256(data)])) };
  });
  const tree = merkle(rows.map(row => row.leaf));
  return {
    domain,
    manifest: {
      predecessor,
      cutoffBlock: block,
      cutoffHash: blockHash,
      root: rows.length ? tree.root : ZeroHash,
      count: rows.length,
      total: seeds.reduce((sum, s) => sum + BigInt(s.amount), 0n).toString(),
    },
    rows: rows.map((row, index) => ({ ...row, proof: tree.proofs[index] })),
  };
}

export function pvt11EconomicSeedPlan({ state, predecessor, block, artifact }) {
  const abi = AbiCoder.defaultAbiCoder();
  const type = new Interface(artifact.abi).deploy.inputs[4];
  const epochs = type.components.find(p => p.name === 'epochs').arrayChildren;
  const schedules = type.components.find(p => p.name === 'schedules').arrayChildren;
  const records = [
    ...state.epochs.map(v => abi.encode([epochs], [v])),
    ...state.schedules.map(v => abi.encode([schedules], [v])),
  ];
  const rows = records.map((data, index) => ({
    index,
    data,
    leaf: sha256(abi.encode(
      ['string', 'address', 'uint256', 'uint256', 'bytes32'],
      ['Provian economic history', predecessor, block, index, sha256(data)],
    )),
  }));
  const tree = merkle(rows.map(row => row.leaf));
  const economicRoot = rows.length ? tree.root : ZeroHash;
  return {
    state: { ...state, epochs: [], schedules: [], economicRoot, economicCount: rows.length },
    rows: rows.map((row, index) => ({ ...row, proof: tree.proofs[index] })),
  };
}

/** Intrinsic calldata + base gas upper bound helper so we verify Base 16,777,216 limit per tx. */
export function intrinsicCalldataGas(dataHex) {
  const hex = dataHex.startsWith('0x') ? dataHex.slice(2) : dataHex;
  let gas = 21_000n;
  for (let i = 0; i < hex.length; i += 2) {
    gas += hex.slice(i, i + 2) === '00' ? 4n : 16n;
  }
  return gas;
}

/** Build the complete unsigned PVT 10 -> PVT 11 succession plan (non-broadcasting). */
export function buildPVT11SuccessionPlan({
  snapshot,
  poolSnapshot,
  institutions,
  deployment,
  artifacts,
  pointerPlan,
  rule,
  deployer,
  nonce,
  identityAttestor,
  submitter,
  batchApprover,
  ownerSnapshot,
  legacyRetirements = [],
  feeSettler = JSON.parse(readFileSync(resolve(rootDir, 'contracts/deployments/base-x402-fee-settler.json'), 'utf8')),
  importBatchSize = 20,
  deployedRuntimeHashes = null,
}) {
  deployer = address(deployer);
  identityAttestor = address(identityAttestor);
  submitter = address(submitter);
  batchApprover = address(batchApprover);
  ensure(ownerSnapshot?.block === snapshot.block && ownerSnapshot.blockHash === snapshot.blockHash
    && address(ownerSnapshot.kernel) === address(snapshot.predecessor), 'owner_cutoff');

  const admin = address(deployment.wiring.admin);
  const pointer = address(pointerPlan.pointer);
  ensure(identityAttestor !== admin, 'attestor_is_authority');
  ensure(Number.isSafeInteger(nonce) && nonce >= 0, 'nonce_invalid');
  ensure(
    snapshot.format === 'provian-succession-snapshot' && snapshot.mode === 'ordinary'
      && snapshot.chainId === 8453 && snapshot.state.administrativeHold === true,
    'snapshot_mode',
  );
  ensure(address(snapshot.predecessor) === address(deployment.wiring.pvt), 'predecessor_mismatch');
  ensure(institutions.block === snapshot.block && institutions.blockHash === snapshot.blockHash, 'inventory_cutoff');
  const { digest, ...inventory } = institutions;
  ensure(digest === sha256(toUtf8Bytes(stringify(inventory))), 'inventory_digest');
  ensure(inventory.inventory.length === Object.keys(LEGACY_INSTITUTIONS).length, 'inventory_count');
  ensure(address(deployment.wiring.executor) === admin, 'bond_executor');
  ensure(feeSettler.chain_id === 8453 && address(feeSettler.constructor_args.pvt) === address(snapshot.predecessor)
    && address(feeSettler.constructor_args.usdc) === address(deployment.wiring.usdc), 'settler_domain');
  ensure(poolSnapshot?.entries?.length && address(poolSnapshot.pool) === address(deployment.contracts.recoursePool.address)
    && address(poolSnapshot.kernel) === address(snapshot.predecessor) && poolSnapshot.block === snapshot.block
    && poolSnapshot.blockHash === snapshot.blockHash, 'pool_cutoff');
  const balances = new Map(snapshot.balances.map(row => [address(row.previousOwner), BigInt(row.amount)]));
  ensure((balances.get(address(poolSnapshot.pool)) ?? 0n) === BigInt(poolSnapshot.balance), 'pool_balance');
  const poolLeaves = poolSnapshot.entries.map(({kind, data, proof}) => {
    const leaf = poolStateLeaf(poolSnapshot.pool, snapshot.block, kind, data);
    ensure(verifyProof(leaf, proof, poolSnapshot.root), 'pool_proof');
    return leaf;
  });
  ensure(merkle(poolLeaves).root === poolSnapshot.root, 'pool_population');
  verifySuccessionMembership(rule, poolSnapshot);

  const { addresses, destinations } = pvt11Locations(deployment, deployer, nonce);
  for (const [key, name] of Object.entries(LEGACY_INSTITUTIONS)) {
    const old = address(deployment.contracts[key].address);
    const row = institutions.inventory.find(r => r.key === key);
    ensure(row && row.name === name && row.address === old, 'inventory_address');
    const amount = balances.get(old) ?? 0n;
    ensure(amount === BigInt(row.pvtBalance) && BigInt(row.usdcBalance) === BigInt(row.retainedUnallocatedUsdc ?? 0), 'inventory_balance');
    const obligation = key === 'bondPool' ? institutions.seedBonds.reduce((sum, b) => sum + BigInt(b.amount), 0n)
      : key === 'escrowV4' ? institutions.seedEscrows.reduce((sum,e)=>sum+
        (e.status===undefined ? 0n : BigInt(e.amount)-BigInt(e.fee)),0n) : 0n;
    const unallocated = BigInt(row.unallocated ?? 0);
    ensure(unallocated >= 0n && amount === obligation + unallocated, 'custody_backing');
  }

  const carried = remapPVT11Balances(snapshot, destinations);
  const a = addresses;
  const kernel = a.ProvianRecourseKernel;
  const state = carried.state;
  const economicSeeds = pvt11EconomicSeedPlan({
    state,
    predecessor: carried.predecessor,
    block: carried.block,
    artifact: artifacts.ProvianRecoveryHistory,
  });
  const custodySeeds = {
    ProvianRecourseEscrow: pvt11CustodySeedPlan({
      kernel,
      predecessor: deployment.contracts.escrowV4.address,
      block: carried.block,
      blockHash: carried.blockHash,
      kind: 1,
      seeds: institutions.seedEscrows,
    }),
    ProvianRecourseBondPool: pvt11CustodySeedPlan({
      kernel,
      predecessor: deployment.contracts.bondPool.address,
      block: carried.block,
      blockHash: carried.blockHash,
      kind: 2,
      seeds: institutions.seedBonds,
    }),
  };

  const hashAccountCodeHash = keccak256(artifacts.ProvianHashAccount.deployedBytecode.object);
  const poolStruct = poolSnapshot?.entries?.length
    ? {
        predecessor: address(poolSnapshot.pool),
        blockNumber: poolSnapshot.block,
        root: poolSnapshot.root,
        entries: poolSnapshot.entries.length,
        afterBreak: false,
      }
    : { predecessor: ZeroAddress, blockNumber: 0, root: ZeroHash, entries: 0, afterBreak: false };

  const params = {
    ProvianOwnerSnapshot: [pointer, carried.predecessor, address(ownerSnapshot.authorization), admin, address(poolSnapshot.pool), carried.block, carried.blockHash, ownerSnapshot.state],
    ProvianOwnershipRegistry: [pointer, identityAttestor, false, a.ProvianOwnerSnapshot],
    ProvianRecoveryHistory: [carried.predecessor, carried.block, carried.historyRoot, carried.historyCount, economicSeeds.state, false],
    ProvianOwnerProofVerifier: [],
    RecourseClaimValidation: [],
    ProvianKernelOwnerGuard: [kernel, a.ProvianOwnerSnapshot, pointer, a.ProvianOwnerProofVerifier, hashAccountCodeHash],
    ProvianRestorationAuthorization: [kernel, carried.balanceRoot, carried.predecessor, carried.block, false, hashAccountCodeHash, 0, a.ProvianOwnerSnapshot],
    ProvianRecourseKernel: [{
      authority: admin,
      root: carried.balanceRoot,
      previousKernel: carried.predecessor,
      snapshotBlock: carried.block,
      snapshotTotal: carried.supply,
      history: a.ProvianRecoveryHistory,
      pointer,
      registry: a.ProvianOwnershipRegistry,
      afterCryptographicBreak: false,
      authorization: a.ProvianRestorationAuthorization,
      claimValidation: a.RecourseClaimValidation,
      ownerGuard: a.ProvianKernelOwnerGuard,
    }],
    ProvianRecourseEligibilityVerifier: [kernel, state.eligibilityVerifier.configurationId, state.eligibilityVerifier.version],
    ProvianRecourseEscrow: [admin, deployment.wiring.feeWallet, deployment.wiring.usdc, kernel, kernel, kernel, custodySeeds.ProvianRecourseEscrow.manifest],
    ProvianPromiseV3: [admin, deployment.wiring.feeWallet, deployment.wiring.usdc, kernel, kernel],
    ProvianRecourseProjectPool: [admin, deployment.wiring.feeWallet, deployment.wiring.usdc, kernel, kernel],
    ProvianRecourseBondPool: [admin, deployment.wiring.provianTechWallet, kernel, kernel, kernel, custodySeeds.ProvianRecourseBondPool.manifest, institutions.seedBps],
    ProvianRecourseCourt: [admin, a.ProvianRecourseEscrow, kernel, kernel, kernel],
    ProvianMemberRecoursePool: [
      kernel,
      pointer,
      [0, rule.rule.participationBurnAtomic, rule.rule.noEarningsContributionAtomic, rule.rule.earningsBps, rule.ruleHash],
      poolStruct,
    ],
    ProvianMemberSettlement: [submitter, pointer],
    ProvianX402FeeSettler: [feeSettler.constructor_args.usdc, address(feeSettler.constructor_args.operator),
      address(feeSettler.constructor_args.feeRecipient), address(feeSettler.constructor_args.permit2Proxy), kernel],
    ProvianSuccessionImporter: [a.ProvianRecoveryHistory, a.ProvianRestorationAuthorization],
  };

  const creations = PVT11_CREATION_ORDER.map((name, i) => {
    const compiled = artifacts[name];
    ensure(compiled && /^0x[0-9a-f]+$/i.test(compiled.bytecode.object), 'artifact_missing:' + name);
    ensure((compiled.deployedBytecode.object.length - 2) / 2 <= 24576, 'runtime_too_large:' + name);
    const data = compiled.bytecode.object + new Interface(compiled.abi).encodeDeploy(params[name]).slice(2);
    ensure((data.length - 2) / 2 <= 49152, 'initcode_too_large:' + name);
    assertBaseTransactionGasLimit(intrinsicCalldataGas(data));
    return { label: 'deploy:' + name, from: deployer, nonce: nonce + i, address: a[name], data, value: '0' };
  });

  const operation = (name, method, args, from = deployer) => ({
    label: `${name}:${method}`,
    from,
    to: a[name],
    value: '0',
    data: new Interface(artifacts[name].abi).encodeFunctionData(method, args),
  });

  const { balanceBatches, historyBatches } = successionImports({
    carried, artifacts, a, deployer, operation, importBatchSize,
  });

  const economicImports = economicSeeds.rows.flatMap(row => [
    operation('ProvianRecoveryHistory', 'importEconomicEntry', [row.index, row.data, row.proof]),
    operation('ProvianRecoveryHistory', 'applyEconomicEntry', [kernel, row.index]),
  ]);

  const custodyImports = Object.entries(custodySeeds).flatMap(([name, seedPlan]) =>
    seedPlan.rows.map(row => operation(name, 'importCustodySeed', [row.index, row.data, row.proof])),
  );

  const poolImports = poolSnapshot?.entries?.length
    ? [
        ...poolSnapshot.entries.map(entry => operation('ProvianMemberRecoursePool', 'importPoolState', [entry.kind, entry.data, entry.proof])),
        operation('ProvianMemberRecoursePool', 'activatePoolHistory', []),
      ]
    : [];

  const configuration = [
    operation('ProvianRecourseEscrow', 'setCourtContract', [a.ProvianRecourseCourt], admin),
    operation('ProvianRecourseBondPool', 'setCourtContract', [a.ProvianRecourseCourt], admin),
    operation('ProvianRecourseBondPool', 'setExecutor', [deployment.wiring.executor], admin),
    operation('ProvianRecourseCourt', 'setBondPool', [a.ProvianRecourseBondPool], admin),
    operation('ProvianRecourseEligibilityVerifier', 'appointBatchApprover', [batchApprover], admin),
    operation('ProvianRecourseKernel', 'appointOperationalMinter', [a.ProvianMemberSettlement], admin),
    ...(state.beneficiaryVerifier.verifier.toLowerCase() === ZeroAddress
      ? []
      : [operation('ProvianRecourseKernel', 'installRecoveredBeneficiaryVerifier', [state.beneficiaryVerifier], admin)]),
    operation('ProvianRecourseKernel', 'armEpochZero', [{
      epochZeroStartsAt: state.epochZeroStartsAt,
      genesisStartsAt: state.genesisStartsAt,
      genesisEndsAt: state.genesisEndsAt,
      initialMintRate: state.mintRate,
      provianTreasury: state.provianTreasury,
      foundationTreasury: state.foundationTreasury,
      eligibilityVerifier: { ...state.eligibilityVerifier, verifier: a.ProvianRecourseEligibilityVerifier },
      initialFinalizedCursor: state.nextCursor,
      combinedCapMode: 1,
      genesisCap: state.genesisCap,
      fixedCombinedCap: state.combinedCap,
    }], admin),
  ];

  // Construct 13-slot Pointer V2 publication + legacy retirement payloads for ProvianHashAccount.execute
  const componentArtifacts = [
    'ProvianRecourseKernel',
    'ProvianRecourseEligibilityVerifier',
    null,
    'ProvianRecourseEscrow',
    'ProvianPromiseV3',
    'ProvianRecourseProjectPool',
    'ProvianRecourseBondPool',
    'ProvianRecourseCourt',
    'ProvianMemberRecoursePool',
    'ProvianMemberSettlement',
    'ProvianRestorationAuthorization',
    'ProvianOwnershipRegistry',
    'RecourseClaimValidation',
  ];
  const components = componentArtifacts.map((name, i) =>
    i === 2 ? state.beneficiaryVerifier.verifier : a[name],
  );
  const resolveDeployedHash = (contractAddress, artifactName) => {
    const key = address(contractAddress);
    if (deployedRuntimeHashes) {
      const h = deployedRuntimeHashes[key] ?? deployedRuntimeHashes[contractAddress];
      ensure(/^0x[0-9a-f]{64}$/i.test(String(h ?? '')), `missing_deployed_runtime_hash:${artifactName}:${key}`);
      return String(h).toLowerCase();
    }
    return keccak256(artifacts[artifactName].deployedBytecode.object);
  };
  const componentRuntimeHashes = componentArtifacts.map((name, i) => {
    if (i === 2) {
      if (state.beneficiaryVerifier.verifier.toLowerCase() === ZeroAddress) return ZeroHash;
      if (deployedRuntimeHashes) {
        const key = address(components[i]);
        const h = deployedRuntimeHashes[key] ?? deployedRuntimeHashes[components[i]];
        ensure(/^0x[0-9a-f]{64}$/i.test(String(h ?? '')), `missing_deployed_runtime_hash:beneficiaryVerifier:${key}`);
        return String(h).toLowerCase();
      }
      return keccak256(artifacts.ProvianRecourseEligibilityVerifier.deployedBytecode.object);
    }
    return resolveDeployedHash(components[i], name);
  });

  const pointerIface = new Interface(artifacts.ProvianProtocolPointerV2.abi);
  const retireTargets = [...legacyRetirements.map(x => address(x.address)), a.ProvianSuccessionImporter];
  const retireHashes = [
    ...legacyRetirements.map(x => x.runtimeHash),
    resolveDeployedHash(a.ProvianSuccessionImporter, 'ProvianSuccessionImporter'),
  ];
  const registerRetirementsCall = {
    label: 'pointer:registerLegacyRetirements',
    to: pointer,
    value: '0',
    data: pointerIface.encodeFunctionData('registerLegacyRetirements', [retireTargets, retireHashes]),
  };
  const publishCall = {
    label: 'pointer:publish',
    to: pointer,
    value: '0',
    data: pointerIface.encodeFunctionData('publish', [0, components, componentRuntimeHashes]),
  };

  const plan = {
    schema: 'provian.pvt11-succession.v1',
    chainId: 8453,
    predecessor: carried.predecessor,
    cutoff: { number: carried.block, hash: carried.blockHash },
    deployer,
    nonce,
    admin,
    identityAttestor,
    submitter,
    batchApprover,
    pointer,
    pointerAuthority: pointerPlan.authority,
    ruleHash: rule.ruleHash,
    addresses,
    components,
    componentRuntimeHashes,
    pointerDeployment: pointerPlan.transaction,
    creations,
    balanceBatches,
    historyBatches,
    economicSeeds,
    economicImports,
    custodySeeds,
    custodyImports,
    poolImports,
    configuration,
    registerRetirementsCall,
    publishCall,
    retireAfterImport: [a.ProvianSuccessionImporter],
    runtimeHashesFinalized: Boolean(deployedRuntimeHashes),
    activation: operation('ProvianRecourseKernel', 'resumeFromAdministrativeHold', [], admin),
    snapshot: {
      ...carried,
      deployedHistoryState: {
        ...state,
        economicRoot: economicSeeds.state.economicRoot,
        economicCount: economicSeeds.state.economicCount,
      },
    },
  };
  const result = { ...plan, digest: '' };
  result.digest = sha256(toUtf8Bytes(stringify({ ...plan })));
  return result;
}

/** Populate live on-chain runtime hashes (immutable-patched bytecode) into pointer calls before signing. */
export async function finalizePVT11PointerCalls(plan, source, pointerV2Artifact) {
  const pointerIface = new Interface(pointerV2Artifact.abi);
  const fetchHash = async target => {
    const key = address(target);
    if (typeof source === 'function') return String(await source(key)).toLowerCase();
    if (source && typeof source.request === 'function') {
      const code = await source.request('eth_getCode', [key, 'latest']);
      ensure(typeof code === 'string' && code.length > 2 && code !== '0x', `undeployed_contract:${key}`);
      return keccak256(code).toLowerCase();
    }
    const h = source?.[key] ?? source?.[target];
    ensure(/^0x[0-9a-f]{64}$/i.test(String(h ?? '')), `missing_deployed_runtime_hash:${key}`);
    return String(h).toLowerCase();
  };

  const componentRuntimeHashes = await Promise.all(
    plan.components.map(async (target, i) => (
      i === 2 && String(target).toLowerCase() === ZeroAddress ? ZeroHash : fetchHash(target)
    )),
  );
  const [decodedTargets, decodedHashes] = pointerIface.decodeFunctionData(
    'registerLegacyRetirements',
    plan.registerRetirementsCall.data,
  );
  const retireTargets = Array.from(decodedTargets).map(address);
  const retireHashes = Array.from(decodedHashes).map(h => String(h).toLowerCase());
  const importerIndex = retireTargets.indexOf(address(plan.addresses.ProvianSuccessionImporter));
  ensure(importerIndex >= 0, 'missing_importer_retirement');
  retireHashes[importerIndex] = await fetchHash(plan.addresses.ProvianSuccessionImporter);

  const updated = {
    ...plan,
    componentRuntimeHashes,
    registerRetirementsCall: {
      ...plan.registerRetirementsCall,
      data: pointerIface.encodeFunctionData('registerLegacyRetirements', [retireTargets, retireHashes]),
    },
    publishCall: {
      ...plan.publishCall,
      data: pointerIface.encodeFunctionData('publish', [0, plan.components, componentRuntimeHashes]),
    },
    runtimeHashesFinalized: true,
  };
  const { digest: _ignore, ...forDigest } = updated;
  return { ...updated, digest: sha256(toUtf8Bytes(stringify(forDigest))) };
}

export function verifySuccessionMembership(rule, poolSnapshot) {
  ensure(rule.rule.chainId === 8453 && rule.rule.firstMonth === 0 && rule.rule.pointer === V1.pointer, 'membership_domain');
  const first = poolSnapshot.entries.find(entry => entry.kind === 1);
  ensure(first, 'membership_missing');
  const [index, tuple] = AbiCoder.defaultAbiCoder().decode(poolRecordTypes[1], first.data);
  ensure(index === 0n && tuple.firstMonth === 0n && tuple.signedRuleHash === rule.ruleHash
    && tuple.participationBurn === BigInt(rule.rule.participationBurnAtomic)
    && tuple.noEarningsContribution === BigInt(rule.rule.noEarningsContributionAtomic)
    && tuple.earningsBps === BigInt(rule.rule.earningsBps), 'membership_tuple');
  const signingBytes = 'Provian Recourse Pool membership rule\n' + JSON.stringify(rule.rule) + '\n';
  ensure(sha256(toUtf8Bytes(signingBytes)) === rule.ruleHash, 'membership_changed');
  return tuple;
}

export function successionImports({ carried, artifacts, a, deployer, operation, importBatchSize = 20 }) {
  const balanceCalls = carried.balances.map(row => operation('ProvianRestorationAuthorization', 'importBalance', [
    row.previousOwner, row.destination, row.amount, row.proof,
  ]));
  const importerIface = new Interface(artifacts.ProvianSuccessionImporter.abi);
  const balanceBatches = [];
  for (let start = 0; start < balanceCalls.length;) {
    let end = start, accepted = null;
    const leaves = [];
    while (end < balanceCalls.length && end - start < importBatchSize) {
      const cand = [...leaves, importLeafBound(balanceCalls[end], artifacts.ProvianRestorationAuthorization)];
      const data = importerIface.encodeFunctionData('importBalances', [balanceCalls.slice(start, end + 1).map(r => r.data)]);
      if (!importGroupFits(importGasUpper(cand, data), BASE_TRANSACTION_GAS_LIMIT)) break;
      leaves.push(cand[cand.length - 1]);
      accepted = data;
      ++end;
    }
    ensure(accepted && end > start, 'single_import_exceeds_gas_cap');
    balanceBatches.push({
      label: 'importBalances:' + start,
      from: deployer,
      to: a.ProvianSuccessionImporter,
      value: '0',
      data: accepted,
    });
    start = end;
  }

  // Never query live predecessor storage for settlement history. Each import
  // proves the complete batch record or the individual consumption key at cutoff.
  ensure(Array.isArray(carried.history) && carried.history.length > 0
    && carried.history.length === carried.historyCount && merkle(carried.history.map(e => e.leaf)).root === carried.historyRoot,
    'history_population');
  const history = new Interface(artifacts.ProvianRecoveryHistory.abi);
  const batchType = history.getFunction('importBatch').inputs[1];
  const historyBatches = [];
  const calls = [], bounds = [];
  function flushHistory() {
    // The gas bound grows with every appended leaf. Try the full group
    // first, then shrink to the same maximal prefix as incremental packing.
    for (let end = calls.length; end > 0; --end) {
      const data = importerIface.encodeFunctionData('importHistory', [calls.slice(0, end)]);
      if (!importGroupFits(importGasUpper(bounds.slice(0, end), data), BASE_TRANSACTION_GAS_LIMIT)) continue;
      historyBatches.push({label:'importHistory:' + historyBatches.length, from:deployer,
        to:a.ProvianSuccessionImporter, value:'0', data});
      calls.splice(0, end);
      bounds.splice(0, end);
      return;
    }
    ensure(false, 'history_gas');
  }
  for (const e of carried.history) {
    const batch = e.type === 'batch';
    ensure(batch || (e.type === 'entry' && [0,1,2].includes(e.kind)), 'history_kind');
    const leaf = batch
      ? batchLeaf(carried.predecessor, carried.block, e.key, AbiCoder.defaultAbiCoder().encode([batchType], [e.record]))
      : historyLeaf(carried.predecessor, carried.block, e.kind, e.key, e.value);
    ensure(leaf === e.leaf && verifyProof(leaf, e.proof, carried.historyRoot), 'history_proof');
    const data = batch ? history.encodeFunctionData('importBatch', [e.key, e.record, e.proof])
      : history.encodeFunctionData('importEntry', [e.kind, e.key, e.value, e.proof]);
    const bound = importLeafBound({data}, artifacts.ProvianRecoveryHistory, history);
    if (calls.length >= importBatchSize) flushHistory();
    bounds.push(bound); calls.push(data);
  }
  while (calls.length) flushHistory();

  return { balanceBatches, historyBatches };
}
