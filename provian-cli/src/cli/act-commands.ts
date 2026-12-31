/**
 * Commands this CLI hands to the SDK whole: the receipt commands, `publish-directory` and
 * `signed-fetch`. One implementation, two front doors: the SDK's own command
 * runs the same code, reads the same ~/.provian and prints the same JSON.
 */
import { defaultActDeps, runActVerbCli, type ActDeps } from '@provian/agent-sdk';
import type { CommandResult } from './relay-http';

/** `receipt-publish rcp_…` as this CLI spells it. */
export const cliReceiptCommand = (sub: string): string => `provian ${sub.replace(/^receipt-/, 'receipt ')}`;

/** Run one SDK command on the arguments as they were typed. */
export async function runSdkCommand(verb: string, args: readonly string[], deps: Partial<ActDeps> = {}): Promise<CommandResult> {
  let out = '';
  await runActVerbCli(verb, args, { ...defaultActDeps(), receiptCommand: cliReceiptCommand, ...deps }, { stdout: (text) => { out = text; } });
  return JSON.parse(out) as CommandResult;
}

const RECEIPT_COMMANDS = ['draft', 'publish', 'show', 'evidence'];

/** `provian receipt draft|publish|show|evidence …`, or null for any other receipt command. */
export async function cmdReceiptAct(args: readonly string[], deps?: Partial<ActDeps>): Promise<CommandResult | null> {
  const at = args.findIndex((a) => !a.startsWith('--'));
  return at >= 0 && RECEIPT_COMMANDS.includes(args[at]) ? runSdkCommand(`receipt-${args[at]}`, [...args.slice(0, at), ...args.slice(at + 1)], deps) : null;
}

export const RECEIPT_ACT_HELP = `  provian receipt draft (--from <date> [--to <date>] | --project <name> | --pe <pe_id>…)
                        [--title "…"] [--client "…"] [--milestone "…"] [--note "…"]… [--figures] [--hide 2,5]
      Preview a receipt of your own work: every line in plain words, who saw it,
      and what is left out and why. Nothing is burned or published. The names and
      notes are encrypted, and only people with the whole link can read them.
  provian receipt draft <receipt_id> --hide 2,5
      Hide lines (--hide none shows them again). The receipt says how many are hidden.
  provian receipt publish <receipt_id> --yes
      Publish it: burns 5 PVT once from your own wallet, signs it and prints the link
      to give a client. If anything fails, run it again: it uses the same burn.
      An agent can also do it all in one command, with the options of draft and --yes.
  provian receipt show <receipt_id or link>
      Read a published receipt and the clients' answers. Free, no account.
  provian receipt evidence <receipt_id or link> [--out <file>] [--rpc-url <url>] [--offline]
      Download a receipt's evidence file and check it. Free, no account.
`;

export function printSignedRequestHelp(): void {
  console.log(`provian publish-directory, signed-fetch — requests any site can check are yours

  provian publish-directory [--host <name>]
      Publish your request key on your own provian.ai hostname (Web Bot Auth). The key
      is made and kept on this machine. Without --host you get a name made from your
      wallet id. To take it down: provian publish-directory --remove [--host <name>]
  provian signed-fetch <https url> [--method GET|POST] [--data "…"] [--header "K: V"]…
      Make a request signed with that key, under your name (User-Agent). It reads the
      site's robots.txt first: if a rule for your name disallows the page, nothing is sent.
      If a gate answers with a challenge, it stops and shows it. Add --yes to burn the
      tier's floor, present and retry in one step.
`);
}
