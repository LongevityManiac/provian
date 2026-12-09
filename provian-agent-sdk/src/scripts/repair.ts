#!/usr/bin/env node
/**
 * repair — `npx @provian/agent-sdk@1.21.14 repair`: re-point the observer service and the global git
 * hook of a machine set up through npm or npx at the signed, self-updating Provian runtime in
 * `~/.provian/agent.js`, and verify that every path they name resolves.
 *
 * The runtime comes from the release channel and is written only when its manifest carries a valid
 * Provian release signature and its bytes are exactly the ones that manifest names; otherwise nothing
 * is changed and the reason is printed. Works on a machine whose npx cache was cleared (npx fetches
 * this package again; the service then no longer depends on that cache). Identity is untouched: no
 * wallet, no credentials, no PE.
 */
import { isDirectCliEntry } from './cli-entry';

export async function runRepairCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('\nUsage: npx @provian/agent-sdk@1.21.14 repair\n\nRe-points the observer service and the git hook at the signed Provian runtime in ~/.provian/agent.js, which updates itself, and checks they resolve.\n');
    return 0;
  }
  const { repairInstall, renderRepairOutcome, linuxObserverCommand } = await import('../repair-install.js');
  const { installService, restartService, isObserverRunning } = await import('../observer/service.js');
  const { installGlobal } = await import('../hook-install.js');
  const { OTLP_DEFAULT_PORT } = await import('../observer/plugins/OTelPlugin.js');
  const { relayReleaseFetchers } = await import('../observer/hosted-runtime.js');
  const { loadCredentials } = await import('./credentials.js');
  const { DEFAULT_RELAY_URL } = await import('../installed-agent.js');
  let relayUrl = process.env.PROVIAN_RELAY_URL || DEFAULT_RELAY_URL;
  try { relayUrl = loadCredentials()?.relayUrl || relayUrl; } catch { /* no credentials: the default relay */ }
  const outcome = await repairInstall({
    installService,
    restartService,
    runningObserverCommand: () => linuxObserverCommand(isObserverRunning),
    installGlobalHook: installGlobal,
    otlpPort: OTLP_DEFAULT_PORT,
    hostedBundle: { fetchers: () => relayReleaseFetchers(relayUrl) },
  });
  const view = renderRepairOutcome(outcome);
  for (const l of view.lines) console.log(l);
  return view.exitCode;
}

if (isDirectCliEntry(module)) {
  runRepairCli().then((code) => process.exit(code), (err) => {
    console.error(`Unexpected error: ${err}`);
    process.exit(1);
  });
}
