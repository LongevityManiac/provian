#!/usr/bin/env -S node --import ./provian-backend/node_modules/tsx/dist/loader.mjs
import { readFileSync, realpathSync, writeFileSync, existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { snapshotRpcPort } from './snapshot-cli.mjs';
import { planReplacement } from './pvt11-replacement-inputs.mjs';
import { accountRoles, requireBatchApprover } from './pvt11-replacement.mjs';
import { check } from './pvt11-replacement-runtime.mjs';

const usage = `Run from the checkout with node --import ./provian-backend/node_modules/tsx/dist/loader.mjs scripts/recourse/pvt11-replacement-cli.mjs
  survey [--prior FILE]
  retire --prior FILE [--acknowledge DIGEST]
  replace --cutoff-tx HASH --prior FILE --batch-approver ADDRESS [--acknowledge DIGEST]
  emergency --last-good-block NUMBER --prior FILE --accounts FILE [--acknowledge DIGEST]
With --prior, survey also checks whether replacement can follow retirement.
Use the exact blocker digest from the blocked stage. Replace checks again and needs its own acknowledgement.
Choose a nonzero batch approver for replace. Review revocations and holds before resuming settlement.
Every command takes --out FILE outside the repository. Optional --deployer ADDRESS defaults to the original creator.
Set BASE_RPC_URL and BASE_RPC_URL_SECONDARY to independent HTTPS operators.
The accounts file contains a distinct bytes32 public commitment per field
  ${accountRoles.join(', ')}
and a treasuries object keyed by every current and scheduled treasury address.
Never supply signing material. The prior file is the full monetary snapshot.`;

export function outputPath(file) {
  check(file, 'output_required');
  const directory = realpathSync(dirname(resolve(file)));
  for (let dir = directory; dir !== dirname(dir); dir = dirname(dir))
    check(!existsSync(join(dir, '.git')), 'output_inside_repository');
  return join(directory, basename(file));
}

export function readPrior(file) {
  check(file, 'prior_required');
  const value = JSON.parse(readFileSync(file, 'utf8'));
  return value.monetary ?? value.snapshot ?? value;
}

export async function main(argv) {
  if (argv.includes('--help')) return console.log(usage);
  const { values: v, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: Object.fromEntries(
      ['out', 'prior', 'deployer', 'cutoff-tx', 'batch-approver', 'last-good-block', 'accounts', 'acknowledge'].map(k => [
        k,
        { type: 'string' },
      ]),
    ),
  });
  const [stage] = positionals;
  check(positionals.length === 1 && ['survey', 'retire', 'replace', 'emergency'].includes(stage), 'usage');
  check(
    (stage === 'replace') === Boolean(v['cutoff-tx']) &&
      (stage === 'emergency' ? v.accounts && v['last-good-block'] : !v.accounts && !v['last-good-block']) &&
      (stage === 'replace' || v['batch-approver'] === undefined) &&
      (v.acknowledge === undefined || stage !== 'survey'),
    'arguments',
  );
  const batchApprover = stage === 'replace' ? requireBatchApprover(v['batch-approver']) : undefined;
  const out = outputPath(v.out);
  const prior = stage === 'survey' && v.prior === undefined ? undefined : readPrior(v.prior ?? process.env.PVT11_PRIOR_SNAPSHOT);
  const port = snapshotRpcPort([process.env.BASE_RPC_URL, process.env.BASE_RPC_URL_SECONDARY], { requestSpacingMs: 200 });
  const plan = await planReplacement({
    port,
    stage,
    deployer: v.deployer,
    cutoffTx: v['cutoff-tx'],
    acknowledge: v.acknowledge,
    lastGoodBlock: Number(v['last-good-block']),
    accounts: v.accounts && JSON.parse(readFileSync(v.accounts, 'utf8')),
    prior,
    batchApprover,
    log: console.error,
  });
  writeFileSync(out, JSON.stringify(plan) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(
    `${stage} at ${plan.cutoff.number}, ${plan.accounting.length} positions, ${plan.blockers.length} blockers, ${plan.calls.length} calls`,
  );
  if (plan.blockers.length) console.log('Blocker digest', plan.blockerDigest, plan.blockerTotals);
  if (plan.digest) console.log('Plan digest', plan.digest);
  if (plan.blocked) process.exitCode = 2;
}

export function replacementFailure(error) {
  for (let e = error; e; e = e.cause) {
    if (!e.snapshotRpcDiagnostic) continue;
    const { method, httpStatus, rpcErrorCode } = e.snapshotRpcDiagnostic;
    const number = n => (Number.isSafeInteger(n) ? n : 'unknown');
    const name = /^eth_[a-zA-Z0-9]+$/.test(method) ? method : 'unknown';
    return `RPC failed method=${name} HTTP=${number(httpStatus)} RPC=${number(rpcErrorCode)}`;
  }
  if (
    /^replacement_execution:[a-zA-Z0-9_:]+ status=\w+ gas=\w+$/.test(error.message) ||
    /^(replacement_|snapshot_|break_snapshot_|pool_snapshot_|pvt11_succession_)[a-zA-Z0-9_:]+$/.test(error.message)
  )
    return error.message;
  return 'Replacement refused. Check arguments, inputs and independent RPC configuration with --help.';
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main(process.argv.slice(2)).catch(e => {
    console.error(replacementFailure(e));
    process.exitCode = 1;
  });
