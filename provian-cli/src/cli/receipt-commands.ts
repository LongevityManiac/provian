/**
 * `provian receipt` — work receipts.
 *
 * provian receipt check <file>   check an evidence file against Base through one RPC. Free, with no
 *                                account and no Provian server: the SDK's `verifyReceiptFile`.
 *
 * `draft`, `publish`, `show` and `evidence` are in act-commands.ts.
 */
import {
  receiptStatusOf,
  verifyReceiptFile,
  RECEIPT_DEFAULT_RPC_URL,
  type ReceiptCheckOptions,
  type ReceiptReport,
} from '@provian/agent-sdk';
import { RECEIPT_ACT_HELP } from './act-commands';

type CommandResult = Record<string, unknown>;
type Flags = Record<string, string | boolean>;

export interface ReceiptCliDeps {
  checkReceipt: (file: string, options: ReceiptCheckOptions) => Promise<ReceiptReport & { readonly file: string }>;
  env: NodeJS.ProcessEnv;
}

const CHECK_USAGE = 'Usage: provian receipt check <file> [--rpc-url <url>] [--offline]';
const USAGE = 'Usage: provian receipt draft|publish|show|evidence|check. Run provian receipt --help';

export async function cmdReceipt(positionals: readonly string[], flags: Flags, depsIn: Partial<ReceiptCliDeps> = {}): Promise<CommandResult | null> {
  if (flags.help) {
    printReceiptHelp();
    return null;
  }
  const deps: ReceiptCliDeps = { checkReceipt: verifyReceiptFile, env: process.env, ...depsIn };
  if (positionals[0] !== 'check') return { status: 'error', error: USAGE };
  const file = positionals[1] ?? (typeof flags.file === 'string' ? flags.file : null);
  if (!file) return { status: 'error', error: CHECK_USAGE };
  const offline = flags.offline === true || flags.offline === 'true';
  const rpcUrl = typeof flags['rpc-url'] === 'string' && flags['rpc-url'].length > 0
    ? flags['rpc-url']
    : ((deps.env.PROVIAN_BASE_RPC_URL ?? '').trim() || RECEIPT_DEFAULT_RPC_URL);
  try {
    const report = await deps.checkReceipt(file, offline ? { offline } : { rpcUrl });
    // `incomplete`: nothing failed, and it is not verified. The bin exits 3.
    return { status: receiptStatusOf(report.verdict), ...report };
  } catch (err) {
    // Not a verdict. The bin exits 4.
    return { status: 'unavailable', error: `could not check ${file}: ${(err as Error).message}` };
  }
}

export function printReceiptHelp(): void {
  console.log(`provian receipt — work receipts

${RECEIPT_ACT_HELP}  provian receipt check <file> [--rpc-url <url>] [--offline]
      Check a receipt's evidence file: the owner's signature, Provian's statement,
      every act's path to its anchor and the burn. Reads Base through one public
      RPC and contacts no Provian server. Free, with no account and no wallet.
      Exits 0 when verified, 1 when a check fails, 3 when nothing failed but it
      is not verified (its day is not anchored on Base yet, or --offline skipped
      the Base reads), 4 when the check could not be run.
`);
}
