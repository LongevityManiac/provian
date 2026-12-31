#!/usr/bin/env node
/**
 * receipt-check — check a work receipt's evidence file (`provian.receipt-evidence.v1`) with nothing
 * but a Base RPC: the owner's signature, Provian's statement, every act's path to its anchor and the
 * burn. Exits 0 when it is verified, 1 when a check fails, 3 when nothing failed but it is not verified
 * (its day is not anchored yet, or --offline), 4 when the check could not be run.
 *
 *   receipt-check <file> [--rpc-url <url>] [--offline]
 */
import { runActVerbCli } from '../act-verbs';
import { isDirectCliEntry } from './cli-entry';

export async function runReceiptCheckCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  return runActVerbCli('receipt-check', argv);
}

if (isDirectCliEntry(module)) {
  void runReceiptCheckCli().then((code) => process.exit(code));
}
