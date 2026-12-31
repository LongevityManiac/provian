#!/usr/bin/env node
/**
 * act - run one act verb (`act-verbs.ts`) from the npm package: `agent-sdk receipt-publish …`. The
 * hosted bundle runs the same verbs itself.
 */
import { runActVerbCli } from '../act-verbs';
import { isDirectCliEntry } from './cli-entry';

if (isDirectCliEntry(module)) {
  const [verb, ...args] = process.argv.slice(2);
  void runActVerbCli(verb ?? 'help', args).then((code) => process.exit(code));
}
