/**
 * cli-command — the ONE place that renders a Provian CLI command for the runtime it is in.
 *
 * Two artifacts print commands to a person or an agent, and they run different programs:
 * - the hosted single-file bundle (`curl -fsSL https://provian.ai/install.sh | … sh` → `~/.provian/agent.js`),
 * whose installed command is the `~/.provian/bin/provian` wrapper (it execs the runtime that
 * wrote it on the bundle — see provian-shim.ts);
 * - the npm-installed SDK (`npx @provian/agent-sdk@1.21.14 …`).
 * the curl line is canonical and its quirks are bugs — the hosted path never
 * names an npx or npm command (npm is unpublished until the flip, so `npx @provian/agent-sdk@1.21.14 …`
 * E404s there).
 *
 * The choice is made at BUNDLE BUILD TIME: `scripts/build-bootstrap-bundle.mjs` defines
 * `__PROVIAN_HOSTED_BUNDLE__` as `true`, so esbuild folds `HOSTED_BUNDLE` to a constant and
 * eliminates every npm-side literal from the bundle (bundle-no-npm.test.ts reads the built bundle
 * and asserts it). tsc / vitest the identifier is undeclared, so `HOSTED_BUNDLE` is false.
 * Every function takes an explicit `hosted` override so both renderings are unit-testable.
 */

declare const __PROVIAN_HOSTED_BUNDLE__: boolean | undefined;

/** True only inside the hosted bundle (a build-time constant there; false in the npm package). */
export const HOSTED_BUNDLE: boolean =
  typeof __PROVIAN_HOSTED_BUNDLE__ !== 'undefined' && __PROVIAN_HOSTED_BUNDLE__ === true;

/**
 * The hosted wrapper, by ABSOLUTE path ( , defect 5): `~/.provian/bin` is never
 * put on PATH, and a hosted box may have no bare `node`, so this path is the one that always
 * resolves. Quoted so it pastes into any POSIX shell.
 */
export const HOSTED_CLI_PREFIX = '"$HOME/.provian/bin/provian"';

/**
 * The same wrapper on Windows: `provian.cmd`, called with PowerShell's call operator so the line
 * pastes into PowerShell as printed (`$HOME` expands there). The installer also puts the folder on
 * the user's PATH, so `provian <verb>` works in a new PowerShell or cmd window.
 */
export const HOSTED_CLI_PREFIX_WINDOWS = '& "$HOME\\.provian\\bin\\provian.cmd"';

/**
 * The npm package's command prefix. Gated on `HOSTED_BUNDLE` itself (not only on the `hosted`
 * parameter) so the literal folds away in the bundle, where the parameter is not a constant.
 */
const NPM_CLI_PREFIX: string = HOSTED_BUNDLE ? HOSTED_CLI_PREFIX : 'npx @provian/agent-sdk@1.21.14';
const npmUpgrade = HOSTED_BUNDLE ? () => '' : (published: string | null) =>
  published && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(published)
    ? ['npm', 'i', '--save-exact', '@provian/agent-sdk@' + published].join(' ')
    : 'npm i --save-exact @provian/agent-sdk@1.21.14';

/** The command prefix for this runtime (and, for the hosted wrapper, this platform). */
export function cliPrefix(hosted: boolean = HOSTED_BUNDLE, plat: NodeJS.Platform = process.platform): string {
  if (!hosted) return NPM_CLI_PREFIX;
  return plat === 'win32' ? HOSTED_CLI_PREFIX_WINDOWS : HOSTED_CLI_PREFIX;
}

/** `<prefix> <sub>` — e.g. `cliCommand('doctor')`. */
export function cliCommand(sub: string, hosted: boolean = HOSTED_BUNDLE, plat: NodeJS.Platform = process.platform): string {
  return `${cliPrefix(hosted, plat)} ${sub}`;
}

/**
 * How to get newer SDK code. The hosted install updates itself from the signed release channel
 * (self-update is default-on); its `update` verb does that check now. Never the install line: an
 * old one carries a used connection code, and running it starts setup again.
 */
export function sdkUpgradeHint(hosted: boolean = HOSTED_BUNDLE, plat: NodeJS.Platform = process.platform, published: string | null = null): string {
  return hosted
    ? `the hosted install updates itself from the signed release channel; to update now, run ${cliCommand('update', true, plat)}`
    : npmUpgrade(published);
}
