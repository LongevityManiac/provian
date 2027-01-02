import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  AbiCoder,
  Interface,
  ZeroAddress,
  ZeroHash,
  getAddress,
  getCreate2Address,
  getCreateAddress,
  keccak256,
  sha256,
  toBeHex,
} from 'ethers';
import { readCompiledArtifact } from './compiled-artifact.mjs';
import { verifyInstitutionRuntime } from './institution-snapshot.mjs';
import { POINTER_CREATE2_FACTORY } from './permanent-pointer-plan.mjs';
import { PVT11_CREATION_ORDER, PVT11_POINTER_COMPONENTS, intrinsicCalldataGas } from './pvt11-succession.mjs';
import { BASE_TRANSACTION_GAS_LIMIT, assertBaseTransactionGasLimit } from './transaction-gas-limit.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
export const live = JSON.parse(readFileSync(root + 'contracts/deployments/base-pvt11.json'));
export const roles = PVT11_POINTER_COMPONENTS.map(key => live.components[key]);
export const old = roles.map(name => (name ? live.contracts[name].address : ZeroAddress));
export const pointer = live.pointer.address;
export const coder = AbiCoder.defaultAbiCoder();
export const json = value => JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? String(v) : v));
export const digest = value => sha256(Buffer.from(json(value)));
export function check(ok, code) {
  if (!ok) throw Error('replacement_' + code);
}
export function address(value) {
  check(getAddress(value) !== ZeroAddress, 'zero_address');
  return value.toLowerCase();
}
export async function groups(values, fn, limit = 8) {
  const out = [];
  for (let i = 0; i < values.length; i += limit) out.push(...(await Promise.all(values.slice(i, i + limit).map(fn))));
  return out;
}

export function replacementArtifacts() {
  const names = [
    ...PVT11_CREATION_ORDER,
    'ProvianBreakRecoveryHistory',
    'ProvianProtocolPointerV2',
    'ProvianHashAccount',
    'ProvianHashAccountFactory',
    'ProvianRetiredRole',
    'RecourseStandingConsent',
    'RecourseOwnerAuthorization',
    'RecourseReserveAccounting',
    'RecoursePoolHistory',
    'RecourseInstitutionSeeds',
  ];
  const definitions = new Map(),
    sources = new Map();
  const artifacts = {};
  for (const name of names) {
    const a = readCompiledArtifact(root, name, 'out-pvt11');
    for (const [file, metadata] of Object.entries(a.metadata.sources)) {
      if (!sources.has(file)) sources.set(file, keccak256(readFileSync(root + 'contracts/' + file)));
      check(sources.get(file) === metadata.keccak256, 'source_drift:' + file);
    }
    for (const contract of a.ast.nodes)
      for (const node of contract.nodes ?? []) {
        if (node.mutability === 'immutable') definitions.set(String(node.id), node.name);
      }
    artifacts[name] = { ...a, definitions, iface: new Interface(a.abi) };
  }
  return artifacts;
}

export function runtimeHash(artifact, values) {
  let code = artifact.deployedBytecode.object;
  check((code.length - 2) / 2 <= 24576, 'runtime_too_large');
  const seen = new Set();
  for (const [id, refs] of Object.entries(artifact.deployedBytecode.immutableReferences ?? {})) {
    const name = artifact.definitions.get(id);
    check(name && Object.hasOwn(values, name) && !seen.has(name), 'unknown_immutable:' + (name ?? id));
    seen.add(name);
    const word = toBeHex(BigInt(values[name]), 32).slice(2);
    for (const { start, length } of refs) {
      const i = 2 + start * 2;
      check(length === 32 && code.slice(i, i + 64) === '0'.repeat(64), 'immutable_layout');
      code = code.slice(0, i) + word + code.slice(i + 64);
    }
  }
  return verifyInstitutionRuntime(artifact, code);
}

export function institutionImmutables(name, kernel, seeds, destination) {
  const seed = seeds[name];
  if (seed)
    return {
      epochClock: kernel,
      issuanceIndex: kernel,
      custodySeedDomain: seed.domain,
      custodySeedRoot: seed.manifest.root,
      custodySeedCount: seed.manifest.count,
      custodySeedTotal: seed.manifest.total,
    };
  if (name === roles[8])
    return { token: kernel, reserveToken: kernel, pointer, standingMembership: getCreateAddress({ from: destination, nonce: 1 }) };
  if (name === roles[7]) return { epochClock: kernel, issuanceIndex: kernel, pvt: kernel };
  return { epochClock: kernel };
}

export function creation(artifact, args) {
  const data = artifact.bytecode.object + artifact.iface.encodeDeploy(args).slice(2);
  check((data.length - 2) / 2 <= 49152, 'initcode_too_large');
  return data;
}
export function unsigned(label, sender, from, to, data, extra = {}) {
  const gas = intrinsicCalldataGas(data);
  assertBaseTransactionGasLimit(gas);
  return { label, sender, from: address(from), to, data, value: '0', gasLimit: String(BASE_TRANSACTION_GAS_LIMIT), ...extra };
}
function fixedCreation(artifact, label, args, values, deployer) {
  const salt = keccak256(
    coder.encode(['string', 'address', 'uint256', 'string'], ['Provian replacement', pointer, live.revision, label]),
  );
  const init = creation(artifact, args);
  const expected = getCreate2Address(POINTER_CREATE2_FACTORY, salt, keccak256(init)).toLowerCase();
  return unsigned(label, 'deployer', deployer, POINTER_CREATE2_FACTORY, salt + init.slice(2), {
    address: expected,
    runtimeHash: runtimeHash(artifact, values),
  });
}
export function registryCreation(artifacts, deployer, identityAttestor, prior) {
  return fixedCreation(
    artifacts[roles[11]],
    'deploy:registry',
    [pointer, identityAttestor, false, prior],
    { pointer, identityAttestor, afterCryptographicBreak: false, previousRegistry: old[11] },
    deployer,
  );
}
export function manifestHash(revision, targets, hashes) {
  return keccak256(
    coder.encode(['uint256', 'address', 'uint256', 'address[13]', 'bytes32[13]'], [8453, pointer, revision, targets, hashes]),
  );
}
export function retirementMarkers(artifacts, deployer) {
  const calls = [],
    targets = [],
    hashes = [];
  for (const [i, name] of roles.entries()) {
    if (!name) {
      targets.push(ZeroAddress);
      hashes.push(ZeroHash);
      continue;
    }
    const c = fixedCreation(artifacts.ProvianRetiredRole, 'retire:marker:' + i, [], {}, deployer);
    calls.push(c);
    targets.push(c.address);
    hashes.push(c.runtimeHash);
  }
  return { calls, targets, hashes, manifest: manifestHash(live.revision + 1, targets, hashes) };
}
