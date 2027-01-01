import { directoriesDueForRenewal, publishRequestDirectory } from '../web-bot-auth';
import { ensureRecourseBinding, type BindingHealOutcome } from '../recourse-binding-heal';
import type { RecourseConfig } from '../recourse';
import {startCommonsEvents,signalCommonsMailWaiting} from '../commons-events';
import { checkInInterval, onWorkResumed } from '../idle-cadence';
import {commonsRuntime} from '../commons-runtime';
/**
 * run-daemon — the Provian observer daemon runner, extracted from
 * scripts/start-observer so BOTH entrypoints share ONE implementation:
 *   - `scripts/start-observer.ts` — the `npx @provian/agent-sdk@1.33.1 observe` CLI, and
 *     the launchd/systemd/schtasks exec target for a normally-installed SDK.
 *   - the hosted onboarding bundle's `observe` subcommand
 *     (`node ~/.provian/agent.js observe`). Pre-publish the bundle IS the SDK, so
 *     the LaunchAgent runs the observer FROM the bundle instead of
 *     `npx @provian/agent-sdk@1.33.1 observe`, which E404s until the npm-publish flip and
 *     exited 78 (empty observer.log, service dead).
 * One source = no drift between the two (never redeclare the logic the other
 * entrypoint runs).
 */

import { ensureRecoveryEscrow, type EscrowHealInput, type EscrowHealOutcome } from '../recovery-escrow-heal';
import { ensureDaemonWritesLog } from './log-sink';
import { homedir } from 'os';
import * as path from 'path';
import { ProvianObserver } from './ProvianObserver';
import { ProcessPlugin } from './plugins/ProcessPlugin';
import { ProcessLanePlugin } from './plugins/process-lane/ProcessLanePlugin';
import { processLauncherPath } from './plugins/process-lane/launcher';
import { GitPlugin } from './plugins/GitPlugin';
import { registerBuiltInLane } from './built-in-lanes';
import { OTelPlugin } from './plugins/OTelPlugin';
import { ProviderSessionPlugin } from './plugins/transcript/ProviderSessionPlugin';
import { agentLanePath } from './agent-lane-claim';
import { wireAgentLane } from './agent-lane-wiring';
import { recognitionReports } from './transcript-health';
import { TranscriptPlugin } from './plugins/transcript/TranscriptPlugin';
import { sqliteAvailability } from './plugins/transcript/record-store';
import { buildCaptureHealthReport } from './capture-health';
import { LLMPlugin } from './plugins/LLMPlugin';
import { LLMSessionPlugin } from './plugins/llm-session/LLMSessionPlugin';
import { detectHarnessHomes, type SupervisionMethod } from './capture-health';
import { removeModelProxyFromExistingProfiles } from '../scripts/shell-profile';
import { migrateDeviceSecretOutOfProfiles } from '../scripts/device-secret-migration';
import { unrepointGrok } from '../grok-proxy-config';
import { FINAL_SUBMIT_BUDGET_MS } from './commit-budget';
import { runRetiredLanesCleanup, RetiredGrokHooksJournalPlugin, retiredGrokHooksJournalPath } from './retired-lanes-cleanup';
import { ModelProxyPlugin, resolveModelProxyConfig } from './plugins/ModelProxyPlugin';
import { MODEL_PROXY_DEFAULT_PORT } from './plugins/model-proxy/routing';
import { probeLocalInferenceRuntimes, describeLocalInferenceProbe } from './plugins/local-inference/runtimes';
import { parsePathList } from './parse-path-list';
import { ensureDaemonRunning, probeLoopbackPort, startDaemonForEnsure } from './ensure-running';
import {
  healRestartHook, restartHookInstalled, runningObserverEntry, probeCronDaemon,
  resolveRestartMechanism, restartHookFired, readInstallShellProbe,
} from './restart-hook';
import {
  PID_FILE, OBSERVER_LOG, SUPERVISOR_ENV, LAUNCHD_LABEL, writePidFile, isZombie, isObserverProcess, isLiveObserver, observerLockHolder, listOwnProcesses, type ListedProcess, publishSessionOtelEndpoint, claimObserverLock,
  releaseObserverLock, removeOwnPidFile, repointServiceNode, rewriteWindowsTaskIfLoud, WINDOWS_TASK_SUPERVISOR,
} from './service';
import { healWindowsStartupOnce } from './service';
import * as fs from 'fs';
import { spawn } from '../quiet-child';
import { ensureStoreCapableNodeRuntime, resolveStoreCapableNodeBin, SELFHEAL_FROM_ENV, SELFHEAL_GUARD_ENV } from './node-runtime-heal';
import { provianNodeBin } from './provian-node';
import { applyRuntimeEnvAtEntry, RUNTIME_ENV_REEXEC_GUARD } from '../runtime-env';
import { defaultPeOutboxDir } from '../pe-outbox';
import { defaultPeStoreRoot } from '../meter/pe-store';
import { agentMessagePublicKey, agentMessageSecretProvider } from '../meter/message-key';
import { CommonsInstitutions } from '../commons-institutions';
import { startCommonsMessageKeyHeal, startThreadDelivery, syncCommonsHeartbeatNotice } from '../commons-messaging';
import { healGlobalHook } from '../hook-install';
import { ensureProvianShim, provianShimPath } from '../provian-shim';
import { OTLP_DEFAULT_PORT } from './plugins/OTelPlugin';
import { loadCredentials, getCredentialsPath } from '../scripts/credentials';
import { loadAgentCredentialsFile } from '../scripts/agent-credentials-file';
import {
  awaitUsableAgentWallet,
  checkAtRestSecretHealth,
  describeAtRestSecretFailure,
  reportRecoveryAlarm,
  reportRecoveryHealthy,
} from '../at-rest-secret-health';
import {
  resolveSelfUpdateConfig,
  selfUpdateEntryFor,
  runSelfUpdateOnce,
  isTransientSelfUpdateOutcome,
  RELEASE_RETRY_INTERVAL_MS,
  selfUpdateOptedOut,
  SELF_UPDATE_ENABLE_ENV,
  type SelfUpdateConfig,
} from './self-update';
import { buildSelfUpdateIO, takeUpdateRequest, watchUpdateRequests, UPDATE_REQUEST_FILE } from './self-update-io';
import { moveToHostedBundle, runsFromPackage } from './hosted-runtime';
import { PeerAttributor } from './peer-process';
import { ProgramWitnessRegistry } from './program-witness';
import { cliCommand, HOSTED_BUNDLE } from '../cli-command';
import { ProvianClient } from '../ProvianClient';
import { DEFAULT_RELAY_URL } from '../installed-agent';
import { noteProjectActs } from '../recorder/acts';
import { recordCommit } from '../recorder/commits';
import { recorderConfigured } from '../recorder/home';
import { createRecorder } from '../recorder/reporter';
import { startSessionReader, type SessionReader } from '../recorder/session-reader';

export interface ParsedArgs {
  pid?: number;
  idleMs: number;
  maxSessionMs: number;
  tickIntervalMs: number;
  plugins: string[];
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  /** Exit 0 silently when a daemon already holds the pidfile (the cron supervisor's tick). */
  ifNotRunning?: boolean;
  /**
   * Make sure the daemon is up and its shim (`--ensure-port`) is listening,
   * bounded, then exit 0. Never runs a daemon itself. The retired Grok
   * SessionStart hook ran this (dropped the hooks lane); it stays accepted
   * because a hook file an earlier daemon wrote can still invoke it until the
   * updated daemon's first start removes that file.
   */
  ensureRunning?: boolean;
  ensurePort?: number;
  /** Who restarts this daemon, as its service passes it (`scheduled_task`: the Windows task). */
  supervisor?: string;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const args: ParsedArgs = {
    idleMs: 30_000,
    maxSessionMs: 15 * 60 * 1000,
    tickIntervalMs: 1000,
    plugins: ['process', 'process_lane', 'git', 'otel', 'transcript', 'provider_sessions', 'llm', 'llm_session'],
    logLevel: 'info',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i], next = argv[i + 1];
    if (arg === '--pid' && next) { args.pid = parseInt(next, 10); i++; }
    else if (arg === '--idle' && next) { args.idleMs = parseInt(next, 10); i++; }
    else if (arg === '--max-session' && next) { args.maxSessionMs = parseInt(next, 10); i++; }
    else if (arg === '--tick' && next) { args.tickIntervalMs = parseInt(next, 10); i++; }
    else if (arg === '--plugins' && next) { args.plugins = next.split(',').map(s => s.trim()).filter(Boolean); i++; }
    else if (arg === '--log-level' && next) { args.logLevel = next as ParsedArgs['logLevel']; i++; }
    else if (arg === '--if-not-running') { args.ifNotRunning = true; }
    else if (arg === '--ensure-running') { args.ensureRunning = true; }
    else if (arg === '--ensure-port' && next) { args.ensurePort = parseInt(next, 10); i++; }
    else if (arg === '--supervisor' && next) { args.supervisor = next; i++; }
    else if (arg === '--help' || arg === '-h') { printUsage(); process.exit(0); }
  }
  return args;
}

/**
 * Parse PROVIAN_GIT_REPOS into absolute repo paths for GitPlugin to watch.
 * Delegates to the shared parsePathList (one splitting-rule implementation for
 * PROVIAN_GIT_REPOS and PROVIAN_TRANSCRIPT_ROOTS). Empty/unset → no explicit
 * repos (GitPlugin still discovers a repo at cwd).
 */
export function parseGitRepoPaths(raw: string | undefined): string[] {
  return parsePathList(raw);
}

/** Requested plugins are filtered by prerequisites and the registered owner.
 * Tool-call witnesses and system process sampling run only on agent devices.
 * Human devices keep their existing commits, local inference and desktop chat.
 */
export function resolveActivePlugins(
  requested: string[],
  ctx: {
    ownerType: 'human' | 'agent';
    platform: string;
    hasLlmLog: boolean;
    /**
     * The startup probe found a local inference runtime (running OR installed)
     * — `probeLocalInferenceRuntimes().detected`. This is what keeps `llm` on
     * with NO env var: local model work on a registered machine is witnessed
     * on human AND agent devices alike. "Installed" counts so a runtime that
     * starts after the daemon (login-order race) is still picked up by the
     * plugin's own periodic re-probe.
     */
    localInferenceDetected: boolean;
  },
): Set<string> {
  const plugins = new Set(requested);
  if (!ctx.hasLlmLog && !ctx.localInferenceDetected) plugins.delete('llm');
  // LLMSessionPlugin ships native foreground helpers for macOS (darwin) and
  // Windows (win32) only.
  if (ctx.platform !== 'darwin' && ctx.platform !== 'win32') {
    plugins.delete('llm_session');
  }
  // The foreground AI-app observer is a HUMAN Desktop-daemon source only
  //. On an agent's machine it either does nothing
  // (headless) or records a human's or a computer-use agent's foreground screen
  // time as the AGENT's work — the wrong author on the PE. So an agent device
  // never runs it, whatever `--plugins` or `capture.llm_session_enabled` say;
  // an already-installed agent daemon drops it on its next start, which a
  // self-update's re-exec supplies.
  if (ctx.ownerType === 'agent') {
    plugins.delete('llm_session');
    plugins.delete('llm');
  }
  if (ctx.ownerType !== 'agent') {
    // A person's own AI coding turns are witnessed like an agent's (session files, the provider-format
    // lane, and a program the person set up on the proxy or OTel) and mint to the person's wallet.
    // 'process' is the CPU-telemetry ProcessPlugin (dormant on humans); 'process_lane' witnesses an
    // agent VM's own commands and must never record a human's screen as an agent's work.
    plugins.delete('process');
    plugins.delete('process_lane');
  }
  return plugins;
}

function printUsage(): void {
  console.log(`
Usage: start-observer [options]

Options:
  --pid <pid>           Watch a specific process (default: own process group)
  --idle <ms>           Idle threshold in ms (default: 30000)
  --max-session <ms>    Max session duration in ms (default: 900000)
  --tick <ms>           Tick interval in ms (default: 1000)
  --plugins <list>      Comma-separated plugin names (default: process,process_lane,git,otel,transcript,llm,llm_session)
                        Available: process, process_lane, git, otel, transcript, llm, llm_session
  --log-level <level>   debug | info | warn | error (default: info)
  --if-not-running      Exit 0 quietly if an observer is already running (cron supervision)
  --help, -h            Show this help

Plugins activate when their prerequisites are present:
  llm         : witnesses LOCAL model inference with no configuration — Ollama
                (:11434), LM Studio (:1234) and llama.cpp llama-server (:8080) are
                detected on loopback and their own request logs are tailed; each
                window of completed requests becomes an inference_session PE.
                Token counts are recorded only where the runtime exposes them
                (llama.cpp / LM Studio logs, or a JSONL log at PROVIAN_LLM_LOG);
                Ollama sessions carry request + model counts with tokens null.
                Log overrides: PROVIAN_OLLAMA_LOG, PROVIAN_LMSTUDIO_LOG,
                PROVIAN_LLAMA_SERVER_LOG.
  llm_session : captures desktop AI foreground sessions (macOS/Windows, consent-gated;
                human devices only — never runs on an agent device)
`);
}

export async function runObserverDaemon(argv: string[] = process.argv.slice(2)): Promise<void> {
  const args = parseArgs(argv);
  // Start the daemon if it is down and wait (≤ 4 s) for its shim, then exit 0 —
  // fail-open, never a daemon itself, never a claim (a retired Grok hook file
  // may still invoke this until the updated daemon removes it).
  if (args.ensureRunning) {
    const port = Number.isInteger(args.ensurePort) && (args.ensurePort as number) > 0
      ? args.ensurePort as number : MODEL_PROXY_DEFAULT_PORT;
    const entry = process.argv[1];
    await ensureDaemonRunning(port, {
      probe: (p) => probeLoopbackPort(p),
      start: () => (typeof entry === 'string' && entry.length > 0
        ? startDaemonForEnsure({ entry, launchdLabel: LAUNCHD_LABEL, supervisorEnv: SUPERVISOR_ENV, logFile: OBSERVER_LOG })
        : null),
      now: () => Date.now(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    });
    process.exit(0);
  }
  // The Windows task passes `--supervisor scheduled_task`: a self-update then exits for the task to
  // restart it, inside the task's headless console, instead of starting a successor outside it.
  if (process.platform === 'win32' && args.supervisor === WINDOWS_TASK_SUPERVISOR) process.env[SUPERVISOR_ENV] = WINDOWS_TASK_SUPERVISOR;
  // Started at login from the Run key (Task Scheduler refused the task): nothing restarts it within
  // the session, so a self-update starts its own successor.
  if (process.platform === 'win32' && args.supervisor === 'detached') process.env[SUPERVISOR_ENV] = 'detached';
  // A Windows task written before the quiet one ran the observer in a visible console. Rewrite it
  // first thing, before anything that can exit (a held lock, missing credentials), so every tick of
  // the old task retries; and only once the private Node runtime the quiet task starts is on disk
  // (a start that must fetch it rewrites after the fetch, below).
  if (process.platform === 'win32' && fs.existsSync(resolveStoreCapableNodeBin()) && rewriteLoudWindowsTask(args)) process.exit(0);
  // (F): a detached successor started by a self-update waits for its
  // predecessor to exit before it looks at the pidfile.
  //: claim the machine ATOMICALLY before anything
  // else — cron can launch two daemons at once, and a check-then-write pidfile
  // let both run. The pidfile is written immediately after the claim.
  const startClaim = await claimMachineAtStart();
  // A successor whose predecessor still runs (it ran the new bytes in place): that is the daemon.
  if (startClaim === 'stand_down') process.exit(0);
  const claim = startClaim;
  if (!claim.held) {
    // The cron supervisor (a box with no `systemctl --user`) runs
    // `observe --if-not-running` every minute; a live daemon is the expected
    // case there, so it exits 0 without a log line per minute.
    if (args.ifNotRunning) process.exit(0);
    console.error(`Observer already running${claim.holder ? ` (pid ${claim.holder})` : ' (starting)'}. See ${PID_FILE}.`);
    process.exit(1);
  }
  // follow-up: the daemon writes ~/.provian/observer.log itself, whoever started
  // it (an agent's shell included) — doctor and every log-derived check read that file.
  if (ensureDaemonWritesLog(OBSERVER_LOG) === 'teed') {
    console.log(`[observer] started with its output elsewhere; also writing ${OBSERVER_LOG}`);
  }
  // The run's first line: doctor reads this run's lanes from here on (they log before `started`).
  console.log(`[observer] starting (pid ${process.pid})`);
  writePidFile(process.pid);
  const releaseClaim = (): void => {
    removeOwnPidFile(process.pid);
    releaseObserverLock(process.pid);
  };
  // (C): the npm-installed observer (start-observer.js) is its own entry,
  // so it applies the recorded egress environment itself. Under the bundle the
  // dispatcher already did, and this is a no-op.
  applyRuntimeEnvAtEntry();

  // The device secret lives only in the 0600 credentials file. An install from an earlier
  // release also exported it from the shell startup files: on the first start after an update,
  // secure it in the credentials file and take it out of them. Never throws, never prints it.
  try {
    migrateDeviceSecretOutOfProfiles({ log: (line) => console.log(`[observer]${line}`) });
  } catch { /* the daemon starts regardless */ }

  const creds = loadCredentials();
  if (!creds && !recorderConfigured()) {
    console.error('Error: Device not registered.');
    console.error(`No credentials found in env or ${getCredentialsPath()}`);
    console.error(HOSTED_BUNDLE
      ? 'Generate a fresh code in the Provian app under "Connect an agent" and paste the install line again.'
      : `Run: ${cliCommand('register-device')}`);
    process.exit(1);
  }

  // Every start, including stale units and signed self-update successors, moves
  // onto the checksum-verified private installer Node22 before capture begins.
  // A failed fetch/handover stops startup. The healed child re-points old units.
  const healedFromNode = await prepareNodeRuntimeAtStart();
  // The loud-task rewrite again, for a first start that had to fetch the private runtime first.
  if (rewriteLoudWindowsTask(args)) { releaseClaim(); process.exit(0); }

  if (!creds) {
    // No wallet and no registered device: only the person's own activity record runs. No PE is made.
    await runRecorderOnly(healedFromNode, releaseClaim);
    return;
  }

  const ownerType = creds.ownerType ?? 'human';
  const isAgentDevice = ownerType === 'agent';


  // recovery pre-flight: an agent whose wallet keystore is present but
  // whose at-rest secret is GONE (or does not decrypt it) has an unusable and —
  // absent a phone escrow — UNRECOVERABLE key. the invariant: REFUSE to start
  // earning and ALARM, never silently keep accruing PVT it can no longer reach
  // (the exact failure that stranded Atlas's 508 PVT). The relay alarm surfaces
  // it in the Command Center; recovery (re-key / restore) rewrites the secret and
  // the next daemon start proceeds normally.
  if (isAgentDevice) {
    await awaitUsableAgentWallet({
      check: (previousFailure) => checkAtRestSecretHealth({ previousFailure }),
      wait: (ms) => new Promise(resolve => setTimeout(resolve, ms)),
      report: async (reason) => {
        console.error(`[observer] REFUSING TO EARN — ${describeAtRestSecretFailure(reason)}`);
        const agentCreds = loadAgentCredentialsFile();
        if (!agentCreds?.wallet_id || !agentCreds.api_key || !agentCreds.api_secret) {
          console.error('[observer] recovery alarm not reported: no agent API credentials on this machine.');
          return false;
        }
        const posted = await reportRecoveryAlarm({
          relayUrl: creds.relayUrl,
          walletId: agentCreds.wallet_id,
          apiKey: agentCreds.api_key,
          apiSecret: agentCreds.api_secret,
          reason,
        });
        console.error(`[observer] recovery alarm ${posted ? 'reported to the relay' : 'could not be reported (no reachable relay/creds)'}.`);
        return posted;
      },
    });
    // Clear any recovery alarm once the key works and resume the ordinary startup.
    const agentCreds = loadAgentCredentialsFile();
    if (agentCreds?.wallet_id && agentCreds.api_key && agentCreds.api_secret) {
      const agent = {
        relayUrl: creds.relayUrl, walletId: agentCreds.wallet_id, apiKey: agentCreds.api_key, apiSecret: agentCreds.api_secret,
      };
      if (await reportRecoveryHealthy(agent)) console.log('[observer] recovery alarm cleared — at-rest secret healthy again.');
      // The install never waits for a recovery anchor or a Recourse binding.
      startRecoveryEscrowHeal(agent);
      startRecourseBindingHeal(agent);
      startCommonsMessaging(agent);
      startDirectoryRenewal(agent);
    }
  }

  // Lever 1 (self-heal): on an agent device the OTLP receiver always starts, so
  // publish the endpoint session-wide on every daemon start. Because the daemon
  // is RunAtLoad, this re-publishes on every login/reboot — an agent launched
  // headless / under launchd / systemd (which sources no shell rc file) still
  // inherits OTEL_EXPORTER_OTLP_ENDPOINT and exports to the local receiver.
  // Best-effort and never throws; a failure degrades to `npx @provian/agent-sdk@1.33.1 run`.
  if (isAgentDevice) {
    try {
      const pub = publishSessionOtelEndpoint(OTLP_DEFAULT_PORT);
      if (pub.published) {
        console.log(`[observer] otel endpoint published session-wide (${pub.endpoint})`);
      } else if (pub.errors.length > 0) {
        console.log(`[observer] otel endpoint not published session-wide: ${pub.errors.join('; ')}`);
      }
    } catch { /* best-effort */ }
  }

  // : the Grok hooks lane, the local witness
  // endpoint and agent self-reporting are retired. BEFORE any lane is registered,
  // this start removes what an earlier daemon or installer left behind — the
  // Provian Grok hook file, the hooks lane's records (its decided-but-unsent
  // PEs are resubmitted once below, then its journal is deleted), the retired
  // PROVIAN_WITNESS_* lines in runtime.env, and the "# Provian PE Reporting"
  // section register-device appended to ~/.claude/CLAUDE.md. A self-update's
  // re-exec supplies this start on every installed box. The endpoint is never
  // constructed again (retired-lanes-cleanup.ts).
  const retired = runRetiredLanesCleanup({ instructionDirs: [process.cwd(), ...parseGitRepoPaths(process.env.PROVIAN_GIT_REPOS)] });
  if (retired.grokHookFile === 'removed') console.log('[observer] retired Grok hook file removed (~/.grok/hooks/provian.json)');
  else if (retired.grokHookFile === 'foreign') console.log('[observer] ~/.grok/hooks/provian.json is not Provian\'s; left in place');
  else if (retired.grokHookFile === 'error') console.warn('[observer] the retired Grok hook file could not be removed; the next start tries again');
  if (retired.recordsDeleted.length > 0) console.log(`[observer] retired Grok hooks records deleted (${retired.recordsDeleted.length})`);
  if (retired.runtimeEnvKeysRemoved.length > 0) console.log(`[observer] retired witness settings removed from runtime.env (${retired.runtimeEnvKeysRemoved.join(', ')})`);
  for (const f of retired.instructionFilesChanged) console.log(`[observer] removed the Provian PE Reporting section from ${f}`);
  if (retired.journal) {
    console.log(`[observer] retired Grok hooks journal: ${retired.journal.pending.length} decided PE(s) to resubmit, ${retired.journal.undecided} undecided turn(s) not minted`);
  }

  // Preserve human inference and desktop chat. Agent tool lanes consult the
  // machine-local fixed program registry; model calls alone never mint for agents.
  const localInference = await probeLocalInferenceRuntimes({ timeoutMs: 750 });
  const plugins = resolveActivePlugins(args.plugins, {
    ownerType,
    platform: process.platform,
    hasLlmLog: Boolean(process.env.PROVIAN_LLM_LOG),
    localInferenceDetected: localInference.detected,
  });
  console.log(`[observer] local inference: ${describeLocalInferenceProbe(localInference)}`);

  const observer = new ProvianObserver({
    targetPid: args.pid,
    idleThresholdMs: args.idleMs,
    maxSessionMs: args.maxSessionMs,
    tickIntervalMs: args.tickIntervalMs,
    plugins: Array.from(plugins),
    relayUrl: creds.relayUrl,
    credentials: creds,
    logLevel: args.logLevel,
    // PE meter : every PE is built, chained and kept on this machine
    // (one directory per device under ~/.provian/pe-store, or PROVIAN_PE_STORE_DIR); the batcher
    // sends one signed batch of act records a day. The legacy outbox is migrated in once.
    peOutboxDir: defaultPeOutboxDir(),
    peStoreDir: defaultPeStoreRoot(),
    meterBatching: true,
    // The mailbox (PEs sealed to this agent) opens only where the agent's keystore is readable.
    onProjectAct: (peId, projectRefs, atMs) => noteProjectActs(peId, projectRefs, atMs),
    ...(isAgentDevice ? { messageSecretKey: agentMessageSecretProvider(creds.agentWalletId) } : {}),
  });

  console.log(`[observer] owner_type=${ownerType}` +
    (isAgentDevice && creds.agentWalletId ? ` agent_wallet=${creds.agentWalletId}` : ''));

  // The retired hooks journal's decided PEs: handed to the observer once (its PE
  // outbox journals each before sending), under their turns' deterministic relay
  // keys; the journal file is deleted once each is submitted or journaled.
  if (retired.journal) {
    registerBuiltInLane(observer, new RetiredGrokHooksJournalPlugin({
      journalPath: retiredGrokHooksJournalPath(),
      pending: retired.journal.pending,
      log: (m) => console.log(`[observer] ${m}`),
    }));
  }

  if (plugins.has('process')) registerBuiltInLane(observer, new ProcessPlugin());
  // GitPlugin watches repos given via PROVIAN_GIT_REPOS (plus a repo at cwd).
  // Whatever it watches, it publishes to observer-git-repos so the post-commit
  // hook defers only for those repos and otherwise captures the commit itself.
  if (plugins.has('git')) {
    registerBuiltInLane(observer, new GitPlugin(parseGitRepoPaths(process.env.PROVIAN_GIT_REPOS), undefined, recordCommit));
  }
  // Keep the OTel reference so the capture-health heartbeat can report the OTel
  // witness lane's live state (active / listening / spans-ever-seen), which is
  // how a single-witness OpenClaw device reads as single-witness (item 5).
  const programs = new ProgramWitnessRegistry();
  const peerAttributor = new PeerAttributor({ identifyProgram: p => programs.identify(p) });
  // On a person's machine the proxy and OTel listen only for a program the person set up on them;
  // an agent's machine keeps both listening as before.
  const humanLaneConfigured = (lane: 'otel' | 'model_proxy'): boolean => {
    try { return programs.programs().some(p => p.lane === lane); } catch { return false; }
  };
  const otelPlugin = plugins.has('otel') && (isAgentDevice || humanLaneConfigured('otel')) ? new OTelPlugin({ forceActive: true, programRegistry: programs, peerAttributor }) : null;
  if (otelPlugin) registerBuiltInLane(observer, otelPlugin);
  // On an agent's machine its session files and its process lane never both mint. An agent already on
  // the process lane is claimed for it here, at start; the first time its session files (described or in
  // a provider's format) are recognized, the machine moves to them once, at a single cut.
  // The process lane is built below; the session-file lanes ask it, while running, which program launches the agent.
  const processLaneRef: { current: ProcessLanePlugin | null } = { current: null };
  const agentLane = isAgentDevice && plugins.has('process_lane')
    ? wireAgentLane({ claimFile: agentLanePath(), launcherFile: processLauncherPath(), registry: programs, platform: process.platform, warn: (m, d) => observer.log('warn', m, d), launcherNames: () => processLaneRef.current?.launcherNames() ?? [] })
    : null;
  // The person's own activity record, once they set the recorder up. The session lane feeds it.
  const recorder = createRecorder({ proof: true });
  const transcriptPlugin = plugins.has('transcript') ? new TranscriptPlugin({ registry: programs, projectOf: (cwd) => recorder.activity.projectOf('', cwd), ...(agentLane ? { agentLane: agentLane.sessionLane } : {}) }) : null;
  if (transcriptPlugin) registerBuiltInLane(observer, transcriptPlugin);
  // Tool-calling responses in any session store, by the providers' own formats (no description).
  const providerSessionPlugin = plugins.has('provider_sessions') ? new ProviderSessionPlugin({ registry: programs, activity: recorder.activity, ...(agentLane ? { agentLane: agentLane.sessionLane } : {}) }) : null;
  if (providerSessionPlugin) registerBuiltInLane(observer, providerSessionPlugin);
  if (plugins.has('llm')) registerBuiltInLane(observer, new LLMPlugin({ initialProbe: localInference }));
  if (plugins.has('llm_session')) registerBuiltInLane(observer, new LLMSessionPlugin());
  const modelProxyConfig = isAgentDevice || humanLaneConfigured('model_proxy') ? resolveModelProxyConfig(process.env) : null;
  const modelProxyPlugin = modelProxyConfig ? new ModelProxyPlugin({ ...modelProxyConfig, programRegistry: programs, peerAttributor }) : null;
  if (modelProxyPlugin) registerBuiltInLane(observer, modelProxyPlugin);
  // the process lane: an agent VM's own commands, read from the OS, for work no described
  // lane sees. Agent devices only (resolveActivePlugins drops it on humans).
  const processLanePlugin = isAgentDevice && plugins.has('process_lane') ? new ProcessLanePlugin({
    ...agentLane?.processLane,
    sessionRecordedSince: since => providerSessionPlugin?.recordedAgentToolSince(since) ?? false,
  }) : null;
  processLaneRef.current = processLanePlugin;
  if (processLanePlugin) registerBuiltInLane(observer, processLanePlugin);
  let otherSessions: SessionReader | null = null;
  const shutdown = async (signal: string) => {
    console.log(`[observer] received ${signal}, shutting down`);
    await stopObserverBounded({ stop: async () => { await Promise.all([observer.stop(), otherSessions?.stop()]); } });
    releaseClaim();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGHUP', () => void shutdown('SIGHUP'));
  // Never two daemons, whatever started them: a daemon whose machine lock names another live daemon
  // stands down (a pair left by an older release's self-update converges on its next check).
  startLockGuard(() => {
    console.log('[observer] another observer holds this machine; standing down');
    void shutdown('lock_held_elsewhere');
  }, {
    // The stray usually held the proxy and OTLP ports; those lanes take them back once it is gone.
    onStraysStopped: () => { modelProxyPlugin?.rebindIfWaiting(); otelPlugin?.rebindIfWaiting(); },
  });
  installFatalHandlers(process, {
    onFatal: (err) => {
      console.error(`[observer] fatal: ${err instanceof Error ? err.message : String(err)}`);
      releaseClaim();
    },
  });

  try {
    await observer.start();
    // FIRST after the plugins bind: the Grok proxy repoint (durable, in
    // ~/.grok/config.toml). Written only while the shim is verified listening AND
    // a supervisor restarts this daemon; a shim that is off or failed to bind, or
    // a daemon nothing restarts, REMOVES any repoint an earlier run left (a
    // repoint to a dead port breaks Grok), and PROVIAN_GROK_PROXY=0 removes it.
    const supervision = supervisionFacts(process.env);
    removeModelProxyFromExistingProfiles();
    try { unrepointGrok(); } catch { /* remove the old automatic harness repoint */ }
    console.log(`[observer] started (pid ${process.pid})`);
    recorder.start();
    // The sessions of programs on another lane, for the person's record alone.
    void startSessionReader({ activity: recorder.activity, otherLanes: true, log: (level, msg, extra) => { if (level === 'warn') observer.log('warn', msg, extra); } })
      .then((r) => { otherSessions = r; }).catch((err) => { console.warn(`[observer] recorder: other lanes' sessions are not read (${(err as Error).message})`); });
    startHeals(healedFromNode);
    startCaptureHealthHeartbeat(observer, transcriptPlugin, otelPlugin, modelProxyPlugin, processLanePlugin, undefined, { providerSessions: providerSessionPlugin });
    // daemon self-update — DEFAULT ON, opt-out (PROVIAN_SELF_UPDATE=0;
    // the operator , close). The fix lands on every machine with no user
    // action; an operator can still turn it off. It polls the Provian-SIGNED
    // release channel and applies ONLY bytes whose hash matches the signed
    // manifest, fail-closed at every step.
    // Only the hosted bundle is a swappable entry; an npm install's start-observer.js is not.
    const selfUpdate = resolveSelfUpdateConfig(process.env, selfUpdateEntryFor(HOSTED_BUNDLE, process.argv[1]));
    if (selfUpdate) startSelfUpdateLoop(observer, selfUpdate);
    else if (runsFromPackage(process.argv[1], HOSTED_BUNDLE) && !selfUpdateOptedOut(process.env[SELF_UPDATE_ENABLE_ENV])) {
      // A package install (npm, or npx's cache) cannot update itself: it moves onto the signed
      // hosted bundle in ~/.provian, which does.
      void moveToHostedBundle({ fetchers: { fetchManifest: () => observer.fetchReleaseManifest(), fetchBundle: () => observer.fetchReleaseBundle() } })
        .catch(() => undefined);
    }
  } catch (err) {
    console.error(`[observer] startup error: ${(err as Error).message}`);
    // A daemon that failed to come up has no listening shim.
    releaseClaim();
    process.exit(1);
  }
}

/**
 * What every start puts right on this machine, whichever mode it starts in: the restart hook, the git
 * hook, the `provian` command, and the units and login start that bring the observer back.
 */
function startHeals(healedFromNode: string | null): void {
  // on a box with no service manager (detached) or an unreliable cron, write/refresh the
  // shell-startup restart hook — so a self-updated daemon installs it with no user action — or
  // remove it when opted out. It restarts the daemon only; the Grok repoint decision below is
  // unchanged and does not read it.
  const entryForHook = runningObserverEntry();
  if (entryForHook) {
    const hook = healRestartHook({ method: supervisionFacts(process.env).method, entry: entryForHook });
    const changed = hook ? Object.entries(hook.rc).filter(([, o]) => o === 'written' || o === 'created' || o === 'removed') : [];
    const scriptChanged = (o: string | undefined): boolean => o === 'installed' || o === 'updated' || o === 'removed';
    if (hook && (scriptChanged(hook.script) || scriptChanged(hook.notice) || changed.length > 0)) {
      const what = hook.script === 'absent' ? 'notice hook' : 'restart hook';
      console.log(`[observer] ${what} ${hook.script === 'removed' ? 'removed' : 'in place'} (script ${hook.script}; notice ${hook.notice ?? 'n/a'}; ${changed.map(([f, o]) => `${f} ${o}`).join(', ') || 'rc files current'})`);
    }
  }
  // (D): a global commit hook baked before the absolute-node fix ran a
  // bare `node` that a private-runtime box does not have. Rewrite a stale one
  // (between its markers) so the self-update repairs boxes already installed.
  try {
    const healed = healGlobalHook();
    if (healed === 'healed') console.log('[observer] git commit hook refreshed (node path)');
  } catch (err) {
    console.warn(`[observer] git commit hook refresh skipped: ${(err as Error).message}`);
  }
  // the `provian` shell command for the act verbs, (re)written by the running
  // bundle so a self-updated install gets it. Never throws; a package install is skipped.
  const shim = ensureProvianShim(process.argv[1]);
  if (shim === 'installed' || shim === 'updated') console.log(`[observer] provian command ${shim} (${provianShimPath()})`);
  // a daemon healed onto ~/.provian/node re-points the service units
  // still baked with the node it came from, so the next restart starts there.
  repointUnitsAfterHeal(healedFromNode, process.execPath);
  // Windows: an install that never got a login start registers one now (once a day at most).
  healWindowsStartupOnce();
}

/**
 * The observer on a computer with no Provian credentials, for a person who connected an app by its
 * code. It is the same quiet service, on the same release channel, and does three things: read the AI
 * tools' session files into the person's own activity record, send the connected apps their figures,
 * and keep itself up to date. It has no device key, makes no PE and never sends the relay anything but
 * the release checks, which carry nothing about the person.
 *
 * It keeps its own reading state. When the person later turns proof on, the full observer starts with
 * none, so nothing read here can ever mint.
 */
async function runRecorderOnly(healedFromNode: string | null, releaseClaim: () => void): Promise<void> {
  const recorder = createRecorder({ proof: false });
  const log = (level: string, msg: string, extra?: Record<string, unknown>): void => {
    if (level !== 'debug') console.log(`[observer ${level}] ${msg}${extra ? ` ${JSON.stringify(extra)}` : ''}`);
  };
  let sessions: SessionReader | null = null;
  const running = {
    log,
    stop: async (): Promise<void> => { recorder.stop(); await sessions?.stop(); },
  };
  const shutdown = async (signal: string): Promise<void> => {
    console.log(`[observer] received ${signal}, shutting down`);
    await stopObserverBounded(running);
    releaseClaim();
    process.exit(0);
  };
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => void shutdown(signal));
  startLockGuard(() => {
    console.log('[observer] another observer holds this machine; standing down');
    void shutdown('lock_held_elsewhere');
  });
  installFatalHandlers(process, {
    onFatal: (err) => { console.error(`[observer] fatal: ${err instanceof Error ? err.message : String(err)}`); releaseClaim(); },
  });
  sessions = await startSessionReader({ activity: recorder.activity, otherLanes: false, log });
  recorder.start();
  startHeals(healedFromNode);
  console.log(`[observer] started (pid ${process.pid}), recorder only: no wallet on this computer, so no Provenance Envelopes`);
  const selfUpdate = resolveSelfUpdateConfig(process.env, selfUpdateEntryFor(HOSTED_BUNDLE, process.argv[1]));
  if (selfUpdate) {
    const releases = new ProvianClient({ relayUrl: process.env.PROVIAN_RELAY_URL ?? DEFAULT_RELAY_URL });
    startSelfUpdateLoop({ ...running, fetchReleaseManifest: () => releases.fetchReleaseManifest(), fetchReleaseBundle: () => releases.fetchReleaseBundle() }, selfUpdate);
  }
}

/**
 * a JS-level crash (an uncaught exception or an unhandled rejection —
 * both already ended the process) first runs `onFatal`, which takes the Grok
 * repoint with it, then exits 1 so the supervisor restarts the daemon (whose
 * start writes the repoint again). A hard kill (SIGKILL, OOM) runs nothing; the
 * supervisor's restart bounds how long Grok's calls fail (launchd at once,
 * systemd 10 s, cron and the Windows task within a minute).
 */
export function installFatalHandlers(
  proc: Pick<NodeJS.Process, 'on'>,
  deps: { onFatal: (err: unknown) => void; exit?: (code: number) => void },
): void {
  let handled = false;
  const exit = deps.exit ?? ((code: number) => { process.exit(code); });
  const fatal = (err: unknown): void => {
    if (handled) return;
    handled = true;
    try { deps.onFatal(err); } catch { /* the exit below still happens */ }
    exit(1);
  };
  proc.on('uncaughtException', fatal);
  proc.on('unhandledRejection', fatal);
}

/**
 * (F) / follow-up (: "applying a release never leaves the
 * observer stopped — the new bytes run in-process, no supervisor assumed"): how the
 * daemon hands over to verified new bytes.
 *
 * 1. `process.execve` (Node >= 22.15 — the pinned box runtime is v22.23.2): the new
 * bytes replace this process image IN PLACE — same pid, same parent (a sandbox's
 * process keeper, launchd, systemd), same stdio. Nothing has to relaunch anything,
 * and the observer lock (which names this pid) is re-claimed by the new image.
 * 2. No execve (an older node, Windows): a supervisor that PROVABLY relaunches — cron
 * (`PROVIAN_SUPERVISOR=cron`), launchd (`XPC_SERVICE_NAME` is our label) or systemd
 * (`INVOCATION_ID`) — gets a plain exit(0). Anything else, including an unset
 * marker (a daemon an agent's shell started), starts its own detached successor,
 * which waits for this pid (PROVIAN_WAIT_FOR_PID) and then claims the lock — so
 * there is never a second daemon, and never none.
 */
export function provenRelauncher(
  env: NodeJS.ProcessEnv,
  readCgroup: () => string = () => { try { return fs.readFileSync('/proc/self/cgroup', 'utf8'); } catch { return ''; } },
): 'cron' | 'launchd' | 'systemd' | 'scheduled_task' | null {
  if (env[SUPERVISOR_ENV] === 'cron') return 'cron';
  if (env[SUPERVISOR_ENV] === WINDOWS_TASK_SUPERVISOR) return 'scheduled_task';
  if (env[SUPERVISOR_ENV] === 'detached') return null;
  if (env.XPC_SERVICE_NAME === LAUNCHD_LABEL) return 'launchd';
  // INVOCATION_ID is inherited by every descendant of ANY unit (an agent harness running as a
  // service starts us from its shell): only OUR unit relaunches us, so the cgroup must name it.
  if (typeof env.INVOCATION_ID === 'string' && env.INVOCATION_ID.length > 0
    && /\/provian-observer\.service(\/|$)/m.test(readCgroup())) return 'systemd';
  return null;
}

type Execve = (file: string, args: string[], env: NodeJS.ProcessEnv) => never;

function nativeExecve(): Execve | null {
  const fn = (process as unknown as { execve?: unknown }).execve;
  return typeof fn === 'function' ? (fn as Execve).bind(process) : null;
}

function isReadableFile(p: string): boolean {
  try { fs.accessSync(p, fs.constants.R_OK); return fs.statSync(p).isFile(); } catch { return false; }
}

function isExecutable(p: string): boolean {
  try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; }
}

/**
 * the startup Node step. Runs the heal (which re-execs and never returns
 * when this runtime cannot read the harness stores), then, in a healed child,
 * returns the node it was healed FROM and removes both markers from the
 * environment so nothing this daemon starts (a self-update successor) inherits
 * the loop guard and skips its own heal.
 */
/**
 * On Windows, rewrite a task left by an earlier release (it opened a console window) to the quiet
 * one. True when it was rewritten: this daemon, started by the loud task, then exits and the quiet
 * task's next minute tick starts the observer with no window. Never on the quiet task's own start.
 */
export function rewriteLoudWindowsTask(
  args: { ensureRunning?: boolean; supervisor?: string },
  deps: { platform?: NodeJS.Platform; rewrite?: () => ReturnType<typeof rewriteWindowsTaskIfLoud>; log?: (line: string) => void } = {},
): boolean {
  if ((deps.platform ?? process.platform) !== 'win32' || args.ensureRunning || args.supervisor === WINDOWS_TASK_SUPERVISOR) return false;
  const log = deps.log ?? ((line: string) => console.log(line));
  const rewritten = (deps.rewrite ?? (() => rewriteWindowsTaskIfLoud()))();
  if (rewritten === 'rewritten') { log('[observer] the Windows task now starts the observer with no window; it restarts it within a minute'); return true; }
  if (rewritten === 'failed') log('[observer] the Windows task still opens a window and could not be rewritten; the next start tries again');
  return false;
}

export async function prepareNodeRuntimeAtStart(
  deps: { env?: NodeJS.ProcessEnv; ensure?: (env: NodeJS.ProcessEnv) => Promise<void> } = {},
): Promise<string | null> {
  const env = deps.env ?? process.env;
  await (deps.ensure ?? ((e) => ensureStoreCapableNodeRuntime({ env: e })))(env);
  const from = env[SELFHEAL_FROM_ENV] ?? null;
  delete env[SELFHEAL_FROM_ENV];
  delete env[SELFHEAL_GUARD_ENV];
  return from;
}

/** a healed daemon re-points the units still baked with the node it came from. */
export function repointUnitsAfterHeal(
  healedFrom: string | null,
  execPath: string,
  repoint: (from: string, to: string) => string[] = (f, t) => repointServiceNode(f, t),
  log: (line: string) => void = (line) => console.log(line),
): string[] {
  if (!healedFrom) return [];
  const repointed = repoint(healedFrom, execPath);
  if (repointed.length > 0) log(`[observer] node runtime: ${repointed.join(', ')} now start${repointed.length === 1 ? 's' : ''} on ${execPath} (was ${healedFrom})`);
  return repointed;
}

/**
 * The node to hand over to. A failed execve SYSCALL aborts the process (Node does not throw), so
 * the binary is checked BEFORE the call: the running one if it still exists (a Homebrew upgrade can
 * remove its versioned path), else the private runtime, else none.
 */
export function handoverNode(
  execPath: string,
  deps: { executable?: (p: string) => boolean; home?: string; pathEnv?: string } = {},
): string | null {
  const ok = deps.executable ?? isExecutable;
  // The restart hook's order (restart-hook.ts): the baked binary, the private runtime, then PATH —
  // a Homebrew upgrade removes the versioned Cellar path but leaves `node` on PATH.
  const exe = process.platform === 'win32' ? 'node.exe' : 'node';
  const onPath = (deps.pathEnv ?? process.env.PATH ?? '').split(path.delimiter).filter((d) => d.length > 0).map((d) => path.join(d, exe));
  const candidates = [execPath, provianNodeBin(deps.home ?? homedir()), ...onPath];
  for (const c of candidates) if (ok(c)) return c;
  return null;
}

export function selfUpdateReExec(
  env: NodeJS.ProcessEnv,
  deps: {
    spawnDetached?: (command: string, args: string[], env: NodeJS.ProcessEnv) => void;
    exit?: (code: number) => never;
    argv?: string[];
    execArgv?: string[];
    execPath?: string;
    pid?: number;
    /** null = this runtime has no execve (tests); undefined = use process.execve when present. */
    execve?: Execve | null;
    /** Test seam for the binary/entry pre-checks (default: the real filesystem). */
    executable?: (p: string) => boolean;
    log?: (line: string) => void;
  } = {},
): () => never {
  const exit = deps.exit ?? ((code: number) => process.exit(code) as never);
  const log = deps.log ?? ((line: string) => console.log(line));
  return () => {
    const argv = deps.argv ?? process.argv;
    const node = handoverNode(deps.execPath ?? process.execPath, { executable: deps.executable });
    const execve = deps.execve !== undefined ? deps.execve : nativeExecve();
    const entryOk = typeof argv[1] === 'string' && (deps.executable ?? isReadableFile)(argv[1]);
    const relauncher = provenRelauncher(env);
    const spawnDetached = deps.spawnDetached ?? ((command, args, childEnv) => {
      const out = fs.openSync(OBSERVER_LOG, 'a');
      const child = spawn(command, args, { detached: true, stdio: ['ignore', out, out], cwd: homedir(), env: childEnv });
      child.unref();
    });
    const startSuccessor = (): void => {
      try {
        log('[observer] self-update: starting a successor on the new bytes');
        spawnDetached(node!, [argv[1], 'observe', '--if-not-running'], successorEnv(env, deps.pid ?? process.pid));
      } catch { /* nothing more we can do; exit so the new bytes run at the next start */ }
    };

    // A failed execve SYSCALL aborts this process (Node does not throw), so the catch below — and
    // the successor it would start — NEVER runs on an abort. On a box with no proven supervisor
    // (a detached VM like the Grok bot's), that orphans the daemon: it applied the update, died in
    // the swap, and nothing relaunched it (down 11 days, 2026-10-09→20). So when nothing else will
    // relaunch us, queue the successor FIRST. It waits out this pid and uses `--if-not-running` +
    // the single-instance lock: a successful in-place execve keeps this pid and re-claims the lock,
    // so the successor finds a live daemon and exits — never two daemons, and (the point) never none.
    const guardWithSuccessor = relauncher === null && node !== null && typeof argv[1] === 'string';
    if (guardWithSuccessor) startSuccessor();

    if (execve && node !== null && entryOk) {
      try {
        log('[observer] self-update: running the new bytes in place (execve, same pid)');
        return execve(node, [node, ...(deps.execArgv ?? process.execArgv), ...argv.slice(1)], { ...env });
      } catch (err) {
        // Only a pre-syscall refusal lands here (Windows, argument checks); the binary was checked above.
        log(`[observer] self-update: execve unavailable (${(err as Error).message}); a successor takes over`);
      }
    }
    if (node === null) {
      log('[observer] self-update: no node binary to run the new bytes; the next start runs them');
      return exit(0);
    }
    if (relauncher !== null) {
      log(`[observer] self-update: exiting for ${relauncher} to relaunch on the new bytes`);
      return exit(0);
    }
    // No supervisor and no in-place execve: the pre-execve guard already started the successor.
    if (!guardWithSuccessor) startSuccessor();
    return exit(0);
  };
}

/** Env var naming the predecessor pid a detached successor waits out. */
export const WAIT_FOR_PID_ENV = 'PROVIAN_WAIT_FOR_PID';

/**
 * A self-update successor's environment: detached, waiting out `pid` and never carrying a
 * re-exec marker. With one, its lock claim took the machine over from its parent (the live daemon
 * it was meant to stand behind), and two daemons ran (follow-up, the Grok bot 89 → 90).
 */
export function successorEnv(env: NodeJS.ProcessEnv, pid: number): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, [SUPERVISOR_ENV]: 'detached', [WAIT_FOR_PID_ENV]: String(pid) };
  delete out[RUNTIME_ENV_REEXEC_GUARD];
  delete out[SELFHEAL_GUARD_ENV];
  return out;
}

/**
 * How a starting daemon claims the machine. A self-update successor (`WAIT_FOR_PID_ENV` set) first
 * waits out its predecessor and stands down if it still runs; then it claims without taking the
 * lock over from its parent (follow-up: two daemons on the Grok bot after 89 → 90).
 */
export async function claimMachineAtStart(
  deps: { env?: NodeJS.ProcessEnv; awaitPredecessor?: typeof awaitPredecessor; claim?: typeof claimDaemonLock } = {},
): Promise<'stand_down' | ReturnType<typeof claimObserverLock>> {
  const env = deps.env ?? process.env;
  const waitFor = Number.parseInt(env[WAIT_FOR_PID_ENV] ?? '', 10);
  const successor = Number.isInteger(waitFor) && waitFor > 0;
  if (successor) {
    delete env[WAIT_FOR_PID_ENV];
    if ((await (deps.awaitPredecessor ?? awaitPredecessor)(waitFor)) === 'stand_down') return 'stand_down';
  }
  return (deps.claim ?? claimDaemonLock)(successor);
}

/** How often a running daemon re-reads the machine lock. */
export const LOCK_RECHECK_MS = 60_000;

/** Does the machine lock name another live observer (so this one must stand down)? */
export function lockStandDownCheck(
  deps: { pid?: number; holder?: () => number | null; alive?: (pid: number) => boolean } = {},
): 'keep' | 'stand_down' {
  const pid = deps.pid ?? process.pid;
  const holder = (deps.holder ?? (() => observerLockHolder()))();
  if (holder === null || holder === pid) return 'keep';
  return (deps.alive ?? isLiveObserver)(holder) ? 'stand_down' : 'keep';
}

/** A process this young may still be stepping aside on its own (a start that finds the lock held, a successor). */
export const STRAY_MIN_AGE_MS = 120_000;

/**
 * The lock holder's side: other observer daemons of THIS install (same user, same entry file) that
 * are not this daemon, not a wrapper waiting on it, and older than `STRAY_MIN_AGE_MS`. A wrapper is a
 * parent in this process's own group (the runtime-env / node self-heal re-exec waits on its child
 * there); a self-update successor is started detached, in its own group, so the predecessor it was
 * queued by is NOT exempt — that is the pair the Grok bot ran (89 → 90). An older release's daemon
 * has no lock guard of its own, so only the holder can end a pair it left.
 */
export function strayObservers(
  procs: readonly ListedProcess[],
  self: { pid: number; entry: string },
  isObserver: (args: readonly string[]) => boolean = (args) => args.some((a) => a === 'observe' || a.endsWith('start-observer.js')),
): number[] {
  // /proc gives argv NUL-separated: the entry must be its own argument (never inside a `sh -c` string).
  // `ps` gives one space-joined line, so there the split is on whitespace.
  const argsOf = (command: string): string[] => (command.includes('\0') ? command.split('\0') : command.split(/\s+/)).filter((a) => a.length > 0);
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const ancestors = new Set<number>();
  for (let child = byPid.get(self.pid), n = 0; child !== undefined && n < 64; n++) {
    const parent = byPid.get(child.ppid);
    if (parent === undefined || parent.pid <= 1 || parent.pgid !== child.pgid) break;
    ancestors.add(parent.pid);
    child = parent;
  }
  return procs
    .filter((p) => p.pid !== self.pid && !ancestors.has(p.pid) && p.ageMs >= STRAY_MIN_AGE_MS)
    .filter((p) => { const args = argsOf(p.command); return args.includes(self.entry) && isObserver(args); })
    .map((p) => p.pid);
}

/** Re-check the lock every minute; on another live holder, stand down once; as the holder, stop strays. */
export function startLockGuard(
  onStandDown: () => void,
  deps: {
    check?: () => 'keep' | 'stand_down';
    every?: (fn: () => void, ms: number) => { unref?: () => void } & object;
    stop?: (h: unknown) => void;
    /** As the holder: the strays to stop (default: `strayObservers` over the process table). */
    strays?: () => number[];
    signal?: (pid: number) => void;
    holdsLock?: () => boolean;
    log?: (line: string) => void;
    /** After stopping strays: the lanes whose ports they held try them again. */
    onStraysStopped?: () => void;
    /** Seams for the defaults above (tests): the lock dir, the process table, this daemon. */
    lockDir?: string;
    listProcesses?: () => ListedProcess[];
    self?: { pid: number; entry: string };
  } = {},
): { unref?: () => void } & object {
  const every = deps.every ?? ((fn, ms) => setInterval(fn, ms));
  const stop = deps.stop ?? ((h) => clearInterval(h as NodeJS.Timeout));
  const self = deps.self ?? { pid: process.pid, entry: process.argv[1] ?? '' };
  const holdsLock = deps.holdsLock ?? (() => observerLockHolder(deps.lockDir) === self.pid);
  const strays = deps.strays ?? (() => strayObservers((deps.listProcesses ?? listOwnProcesses)(), self));
  const signal = deps.signal ?? ((pid) => { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } });
  const log = deps.log ?? ((line) => console.log(line));
  const handle = every(() => {
    if ((deps.check ?? lockStandDownCheck)() === 'stand_down') {
      stop(handle);
      onStandDown();
      return;
    }
    if (!holdsLock()) return;
    const found = strays();
    for (const pid of found) {
      log(`[observer] another observer (pid ${pid}) runs beside this one, which holds the machine; stopping it`);
      signal(pid);
    }
    if (found.length > 0) deps.onStraysStopped?.();
  }, LOCK_RECHECK_MS);
  handle.unref?.();
  return handle;
}

/** This daemon's claim on the machine; a self-update successor never takes it from its parent. */
export function claimDaemonLock(
  successor: boolean,
  deps: { pid?: number; ppid?: number; env?: NodeJS.ProcessEnv; claim?: typeof claimObserverLock } = {},
): ReturnType<typeof claimObserverLock> {
  return (deps.claim ?? claimObserverLock)({
    pid: deps.pid ?? process.pid, ppid: deps.ppid ?? process.ppid, env: deps.env ?? process.env, parentHandover: !successor,
  });
}

/**
 * A successor waits (bounded) for its predecessor. Gone: it starts. Still running as an observer
 * (the predecessor ran the new bytes in place, same pid): the daemon is up, and it stands down.
 */
export async function awaitPredecessor(
  pid: number,
  deps: { wait?: (pid: number) => Promise<void>; alive?: (pid: number) => boolean } = {},
): Promise<'proceed' | 'stand_down'> {
  await (deps.wait ?? ((p) => waitForPidExit(p)))(pid);
  const alive = deps.alive ?? ((p: number) => pidAlive(p) && isObserverProcess(p));
  return alive(pid) ? 'stand_down' : 'proceed';
}

/** Wait (bounded) until `pid` is gone — a detached successor's first step. */
export async function waitForPidExit(pid: number, timeoutMs = 60_000, alive: (p: number) => boolean = pidAlive): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (alive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  return !isZombie(pid);
}

/** Handle for a running self-update loop; `stop()` cancels the pending tick. */
export interface SelfUpdateLoopHandle {
  stop: () => void;
}

/**
 * Poll the signed release channel and apply a newer, signature- and hash-verified
 * bundle. Best-effort and fire-and-forget: the whole trust decision (and every
 * fail-closed exit) lives in `runSelfUpdateOnce`; this only owns the CADENCE. Re-exec
 * on a successful apply is `process.exit(0)` the KeepAlive supervisor relaunches
 * the daemon on the just-swapped bytes.
 *
 * (1B): the loop is SELF-SCHEDULING, not a fixed interval. A TRANSIENT
 * fail-close (the relay is mid-publish → `pending_bundle`; a bundle download or
 * hash check failed during a rolling deploy; the apply failed) schedules the NEXT
 * tick on the fast retry cadence with a bounded backoff, so a machine never rests on
 * an old release after a transient mismatch — it self-recovers within a minute, no
 * operator kickstart. Any terminal outcome (no newer release, node too old, a
 * signature/structure rejection) resets to the slow poll.
 *
 * Every wait runs on the clock (`RELEASE_CLOCK_TICK_MS`): a machine that was asleep or suspended
 * past its next check runs that check within one tick of waking.
 */
/**
 * item 2 (ops-dashboard build): the daemon's LAST self-update outcome, shared module-locally so
 * the capture-health heartbeat can report it to the relay (the relay cannot re-derive a daemon-only
 * fact). null until the self-update loop's first tick; order-independent between the two loops.
 */
let lastSelfUpdate: { outcome: string | null; atMs: number | null; version: number | null } = {
  outcome: null, atMs: null, version: null,
};
export function getLastSelfUpdate(): { outcome: string | null; atMs: number | null; version: number | null } {
  return lastSelfUpdate;
}

/** Until bound, how often the daemon checks its Recourse binding (a signature is valid five minutes). */
export const RECOURSE_BINDING_HEAL_INTERVAL_MS = 60 * 1000;

/**
 * Check this agent's Recourse ownership binding now and every minute until the relay
 * reports it bound, re-signing whenever the last signature has expired unsent.
 * Logs only when the outcome changes.
 */
/** While the key cannot be unlocked, how often the daemon checks again. */
export const RECOURSE_BINDING_LOCKED_INTERVAL_MS = 15 * 60 * 1000;
export function startRecourseBindingHeal(
  input: RecourseConfig,
  deps: { heal?: (i: RecourseConfig) => Promise<BindingHealOutcome>; intervalMs?: number; log?: (line: string) => void } = {},
): { stop: () => void; done: Promise<void> } {
  const heal = deps.heal ?? ((i: RecourseConfig) => ensureRecourseBinding(i));
  const log = deps.log ?? ((line: string) => console.log(line));
  let timer: NodeJS.Timeout | null = null, stopped = false, last: BindingHealOutcome | null = null;
  let failures = 0;
  let resolveDone: () => void = () => undefined;
  const done = new Promise<void>((r) => { resolveDone = r; });
  const run = async (): Promise<void> => {
    let outcome: BindingHealOutcome;
    try { outcome = await heal(input); } catch { outcome = 'failed'; }
    if (outcome !== last) {
      last = outcome;
      if (outcome === 'bound') log('[observer] Recourse binding confirmed on Base');
      else if (outcome === 'signed') log('[observer] Recourse binding signed; the relay is sending it');
      else if (outcome === 'failed') log('[observer] Recourse binding check failed; retrying');
      else if (outcome === 'no_passphrase') log('[observer] Recourse binding is not on chain and the wallet key cannot be unlocked to sign it again: '
        + 'set PROVIAN_KEYSTORE_PASSPHRASE for this daemon (checking again every 15 minutes)');
    }
    if (stopped || outcome === 'bound' || outcome === 'no_keystore') { resolveDone(); return; }
    const interval = deps.intervalMs ?? RECOURSE_BINDING_HEAL_INTERVAL_MS;
    failures = outcome === 'failed' ? Math.min(6, failures + 1) : 0;
    const retry = outcome === 'no_passphrase' ? Math.max(interval, RECOURSE_BINDING_LOCKED_INTERVAL_MS)
      : Math.min(60 * 60_000, interval * 2 ** failures);
    timer = setTimeout(() => { void run(); }, retry);
    if (typeof timer.unref === 'function') timer.unref();
  };
  void run();
  return { stop: () => { stopped = true; if (timer) clearTimeout(timer); resolveDone(); }, done };
}

/** While un-escrowed, how often the daemon asks whether its human's anchor has appeared. */
export const RECOVERY_ESCROW_HEAL_INTERVAL_MS = 15 * 60 * 1000;

/**
 * Check for the human's recovery anchor immediately, then back off to hourly
 * checks while it is unavailable. Stop once the wallet is escrowed.
 */
export function startRecoveryEscrowHeal(
  input: EscrowHealInput,
  deps: { heal?: (i: EscrowHealInput) => Promise<EscrowHealOutcome>; intervalMs?: number; log?: (line: string) => void } = {},
): { stop: () => void; done: Promise<void> } {
  const heal = deps.heal ?? ((i: EscrowHealInput) => ensureRecoveryEscrow(i));
  const log = deps.log ?? ((line: string) => console.log(line));
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let last: EscrowHealOutcome | null = null;
  let unready = 0;
  let resolveDone: () => void = () => undefined;
  const done = new Promise<void>((r) => { resolveDone = r; });
  const run = async (): Promise<void> => {
    let outcome: EscrowHealOutcome;
    try { outcome = await heal(input); } catch { outcome = 'failed'; }
    if (outcome !== last) {
      last = outcome;
      if (outcome === 'escrowed_now') log('[observer] recovery escrow sealed to your human\'s phone — only that phone can open it');
      else if (outcome === 'human_anchor_not_published') log('[observer] no recovery escrow yet: waiting for your human\'s phone to publish its recovery key (it happens once, in the Provian app). Earning continues meanwhile; escrow only lets your human restore this key if it is lost');
      else if (outcome === 'no_keystore') log('[observer] no recovery escrow and no wallet keystore on this machine to seal');
      else if (outcome === 'failed') log('[observer] recovery escrow check failed; retrying');
    }
    if (stopped || outcome === 'escrowed_now' || outcome === 'already_escrowed') { resolveDone(); return; }
    unready = Math.min(3, unready + 1);
    const interval = deps.intervalMs ?? RECOVERY_ESCROW_HEAL_INTERVAL_MS;
    timer = setTimeout(() => { void run(); }, interval * 2 ** (unready - 1));
    if (typeof timer.unref === 'function') timer.unref();
  };
  void run();
  return { stop: () => { stopped = true; if (timer) clearTimeout(timer); resolveDone(); }, done };
}

/**
 * Agents reachable by default. On every start: every agent makes sure
 * the relay holds its current thread message key (publishing it when missing or different).
 * Membership only controls Commons notices. Authenticated Commons notifications start the configured
 * runtime immediately. Reconnection uses the relay acknowledgment and ordered log; the legacy
 * polling implementation is retained only as an injectable compatibility seam for older callers.
 */
export function startCommonsMessaging(
  input: { relayUrl: string; walletId: string; apiKey: string; apiSecret: string },
  deps: {
    keyHeal?: typeof startCommonsMessageKeyHeal;
    delivery?: typeof startThreadDelivery;
    notice?: typeof syncCommonsHeartbeatNotice;
    pubkey?: (walletId: string) => Promise<string | null>;
    secret?: (walletId: string) => () => Promise<Uint8Array | null>;
  } = {},
): void {
  const relay = new CommonsInstitutions({ relayUrl: input.relayUrl, walletId: input.walletId, apiKey: input.apiKey, apiSecret: input.apiSecret });
  const heal = (deps.keyHeal ?? startCommonsMessageKeyHeal)({
    relay, walletId: input.walletId, pubkey: () => (deps.pubkey ?? agentMessagePublicKey)(input.walletId),
  });
  // In the Commons = the key check found it there (current or just published); until it settles, the
  // standing part of the notice waits (mail already delivered is still named).
  let inCommons = false;
  void heal.done.then((o) => { inCommons = o === 'already_current' || o === 'published'; }, () => undefined);
  const notice = deps.notice ?? syncCommonsHeartbeatNotice;
  const secretKey = (deps.secret ?? agentMessageSecretProvider)(input.walletId);
  if (deps.delivery) {
    deps.delivery({ relay, walletId: input.walletId, secretKey }, { afterTick: () => { notice({ inCommons }); } });
  } else {
    startCommonsEvents({ ...input, relay, secretKey, runtime: commonsRuntime(), log: console.log });
  }
}

/** How often a published request-key directory is looked at. It has 30 days to renew in. */
export const DIRECTORY_CHECK_MS = 6 * 60 * 60 * 1000;

/**
 * An agent that published its request key keeps it published: the directory is signed again, here,
 * well before the signature ends. An agent that never published one sends nothing.
 */
export function startDirectoryRenewal(
  agent: { relayUrl: string; walletId: string; apiKey: string; apiSecret: string },
  deps: { publish?: typeof publishRequestDirectory; home?: string; now?: () => number } = {},
): { check: () => Promise<boolean>; stop: () => void } {
  const home = deps.home ?? homedir();
  const check = async (): Promise<boolean> => {
    if (!directoriesDueForRenewal(home, Math.floor((deps.now ?? Date.now)() / 1000)).includes(agent.walletId)) return false;
    try {
      await (deps.publish ?? publishRequestDirectory)({ ...agent, home });
      return true;
    } catch (err) {
      console.error(`[observer] the request-key directory was not renewed (${(err as Error).message}); trying again in 6 hours`);
      return false;
    }
  };
  void check();
  const timer = setInterval(() => { void check(); }, DIRECTORY_CHECK_MS);
  timer.unref();
  return { check, stop: () => clearInterval(timer) };
}

/** The overall bound on a stop: the observer's final submission budget plus room for its plugins to close. */
export const OBSERVER_STOP_BOUND_MS = FINAL_SUBMIT_BUDGET_MS + 5_000;

/**
 * review 4: stop the observer before the process exits, bounded — every
 * exit path the daemon controls (SIGTERM / SIGINT / SIGHUP, a service restart,
 * a self-update re-exec) goes through here, so what the lanes decided is
 * submitted (or durably journaled) first. Never throws.
 */
export async function stopObserverBounded(observer: Pick<ProvianObserver, 'stop'>, boundMs: number = OBSERVER_STOP_BOUND_MS): Promise<void> {
  let timer: NodeJS.Timeout | null = null;
  try {
    await Promise.race([
      observer.stop().catch(() => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, boundMs); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * A self-update re-exec that stops the observer first (bounded). The Grok proxy
 * repoint stays: the successor rebinds the shim at once.
 */
export function gracefulSelfUpdateReExec(
  observer: Pick<ProvianObserver, 'stop'>,
  reExec: () => void,
  onStart: () => void = () => undefined,
): () => void {
  let started = false;
  return () => {
    if (started) return;
    started = true;
    onStart();
    void stopObserverBounded(observer).then(() => reExec(), () => reExec());
  };
}

/** How often the release loop looks at the clock (local only; nothing is sent unless a check is due). */
export const RELEASE_CLOCK_TICK_MS = 60 * 1000;

export function startSelfUpdateLoop(
  observer: Pick<ProvianObserver, 'fetchReleaseManifest' | 'fetchReleaseBundle' | 'log' | 'stop'>,
  config: SelfUpdateConfig,
  /** Where `provian update` leaves its request, and what delivers it at once (tests pass their own). */
  deps: { requestFile?: string; watchRequests?: (onRequest: () => void, file: string) => () => void } = {},
): SelfUpdateLoopHandle {
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let running = false;
  const requestFile = deps.requestFile ?? UPDATE_REQUEST_FILE;
  const io = buildSelfUpdateIO({
    fetchManifest: () => observer.fetchReleaseManifest(),
    fetchBundle: () => observer.fetchReleaseBundle(),
    targetPath: config.targetPath,
    log: (level, msg, extra) => observer.log(level as 'debug' | 'info' | 'warn' | 'error', msg, extra),
    // review 4: the observer submits what its lanes decided before the
    // process hands over to the new bytes (and the loop stops scheduling).
    reExec: gracefulSelfUpdateReExec(observer, selfUpdateReExec(process.env), () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    }),
  });
  console.log(`[observer] self-update enabled (target ${config.targetPath})`);

  let backoffMs = RELEASE_RETRY_INTERVAL_MS;

  // The wait is measured by the CLOCK, on a short tick, never by one long timer. A machine that
  // sleeps or is suspended stops its timers, so one 6-hour timer does not end on a box that is only
  // awake for minutes at a time, and that box rests on an old release for days. A check is due when
  // the clock says the wait is over, or when that much time has run awake (so a clock set back never
  // delays a check). The tick itself is local: nothing is sent unless a check is due.
  const schedule = (ms: number): void => {
    if (stopped) return;
    const dueAtMs = Date.now() + ms;
    let awakeMs = 0;
    const arm = (): void => {
      if (stopped) return;
      const step = Math.max(1, Math.min(RELEASE_CLOCK_TICK_MS, ms - awakeMs));
      timer = setTimeout(() => {
        awakeMs += step;
        // A request (`provian update`) the watcher below did not deliver is found here.
        if (Date.now() >= dueAtMs || awakeMs >= ms || takeUpdateRequest(requestFile)) void tick();
        else arm();
      }, step);
      if (typeof timer.unref === 'function') timer.unref();
    };
    arm();
  };
  const tick = async (): Promise<void> => {
    // One check at a time, and one pending wait: a check started by a request replaces the wait
    // that was armed, and a request that arrives during a check is answered by that check.
    if (running || stopped) return;
    running = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    takeUpdateRequest(requestFile);
    // runSelfUpdateOnce never throws by contract; guard anyway so a surprise
    // rejection can never leave the loop unscheduled (which WOULD strand the daemon).
    let outcome;
    try {
      outcome = await runSelfUpdateOnce(io);
    } catch {
      outcome = { status: 'no_manifest' as const };
    }
    running = false;
    // item 2: record the last outcome so the capture-health heartbeat can report it.
    lastSelfUpdate = {
      outcome: outcome.status,
      atMs: Date.now(),
      version: 'version' in outcome && typeof outcome.version === 'number' ? outcome.version : null,
    };
    if (stopped) return;
    if (isTransientSelfUpdateOutcome(outcome)) {
      const wait = backoffMs;
      backoffMs = Math.min(backoffMs * 2, config.pollIntervalMs); // bounded: never busy-loop
      schedule(wait);
    } else {
      backoffMs = RELEASE_RETRY_INTERVAL_MS; // a clean cycle resets the retry cadence
      schedule(config.pollIntervalMs);
    }
  };

  // `provian update` asks for a check now: the observer applies the release and hands over to it
  // the same way it does on its own schedule.
  const stopWatching = (deps.watchRequests ?? watchUpdateRequests)(() => { void tick(); }, requestFile);
  void tick(); // initial check at startup
  return {
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      stopWatching();
    },
  };
}

/**
 * How often the daemon tells the relay what it can see.
 *
 * Ten minutes: this is a health signal, not a capture path, and its whole value
 * is in the case where nothing else is happening. It must be frequent enough
 * that "this device went blind" is noticed the same day, and rare enough that a
 * fleet of agents does not turn it into traffic.
 */
export const CAPTURE_HEALTH_INTERVAL_MS = 10 * 60 * 1000;
/** How often the heartbeat looks whether a report is due (local only; nothing is sent unless due). */
export const CAPTURE_HEALTH_TICK_MS = 60 * 1000;

/**
 * Report capture health on a slow loop, starting immediately.
 *
 * Deliberately NOT driven by capture events. A device that has gone blind
 * produces no events at all, and that is precisely the device whose health we
 * most need to hear about — so the heartbeat is on a timer, not a trigger.
 *
 * While the agent captures nothing (`idle-cadence.ts`) the timer slows to the idle cadence; the
 * report says how long until the next one, so a device that misses its own check-in is still dark.
 * Captured work after an idle stretch sends a report at once and restores the normal cadence.
 */
export function startCaptureHealthHeartbeat(
  observer: ProvianObserver,
  plugin: TranscriptPlugin | null,
  otel: OTelPlugin | null = null,
  modelProxy: ModelProxyPlugin | null = null,
  processLane: ProcessLanePlugin | null = null,
  intervalMs: number = CAPTURE_HEALTH_INTERVAL_MS,
  extras: {
    providerSessions?: ProviderSessionPlugin | null;
  } = {},
): NodeJS.Timeout {
  const tickMs = Math.min(intervalMs, CAPTURE_HEALTH_TICK_MS);
  let nextDueAtMs = 0;
  let lastTickAtMs = Date.now();
  let sent = 0;
  const send = (): void => {
    const nowMs = Date.now();
    const reportIntervalMs = checkInInterval(intervalMs, nowMs);
    // Until this report lands, the next one is due on the normal cadence: a lost report (relay
    // restart, timeout, a laptop waking before its network) is retried, never left for 6 hours.
    nextDueAtMs = nowMs + intervalMs;
    const attempt = ++sent;
    try {
      const health = plugin?.captureHealth();
      const report = buildCaptureHealthReport({
        harnesses: (health?.harnesses ?? []).map((h) => ({
          harness: h.harness,
          version: null,
          sources: h.sources,
          containers: h.containers as Array<'file'|'sqlite'>,
        })),
        cursorTotal: health?.cursorTotal ?? 0,
        lastVerdictAtMs: health?.lastVerdictAtMs ?? null,
        lastVerdict: health?.lastVerdict ?? 'idle',
        lastCaptureAtMs: health?.lastCaptureAtMs ?? null,
        sqliteReadable: health?.sqliteReadable ?? sqliteAvailability().available,
        // sole-witness silence counters (window = this report interval).
        recordsConsumedInWindow: health?.recordsConsumedInWindow ?? 0,
        toolCallsRecognizedInWindow: health?.toolCallsRecognizedInWindow ?? 0,
        // unparsed session-like stores by shape.
        // OTel witness-lane state — the receiver's own live view. Null plugin
        // (lane not registered) → the builder's "off" default → lanes reflects
        // transcript only, which is correct for a device with no OTel lane.
        otel: otel ? {
          active: otel.isActive(),
          receiverListening: otel.getListeningPort() != null,
          spansEverSeen: otel.hasSeenSpans(),
          lastSpanAtMs: otel.getLastSpanAtMs(),
        } : undefined,
        // Lane 5 — the model-proxy witness lane's own live view. Null
        // plugin (opted out) → the builder's "off" default. The unrecognized-
        // protocol fingerprints ride here so the console sees traffic the shim
        // forwarded but could not parse, never a silent nothing.
        proxy: modelProxy ? {
          active: true,
          listening: modelProxy.isListening(),
          turnsEverSeen: modelProxy.hasSeenTurns(),
          lastTurnAtMs: modelProxy.getLastTurnAtMs(),
          unrecognized: modelProxy.unrecognizedFingerprints(),
        } : undefined,
        // the process lane's own live state (agent VMs only). Null plugin → the builder's
        // "off" default. `actsEverSealed` is load-bearing: a lane merely watching an idle box is
        // not a witness, exactly as for the OTel/proxy `*EverSeen` fields.
        process: processLane ? {
          active: processLane.isActive(),
          watching: processLane.isWatching(),
          actsEverSealed: processLane.actsEverSealed(),
          lastActAtMs: processLane.getLastActAtMs(),
          state: processLane.getState(),
          stateSinceMs: processLane.getStateSinceMs(),
          window: processLane.takeCaptureWindow(),
        } : undefined,
        // item 2: the daemon's last self-update outcome (module-shared; null until the loop's
        // first tick). Lets the console see a device frozen on an old release.
        selfUpdate: getLastSelfUpdate(),
        formatBrokenPrograms: [...new Set([...(health?.formatBrokenPrograms ?? []),...(otel?.getFormatBrokenPrograms()??[])])],
        unwitnessedTools: recognitionReports(
          (() => { try { return extras.providerSessions?.unwitnessedTools() ?? []; } catch { return []; } })(),
          (() => { try { return plugin?.unwitnessedTools() ?? []; } catch { return []; } })(),
        ),
        // Blind-but-healthy: local program homes present without a format description.
        detectedHarnessHomes: detectHarnessHomes(homedir(), isDirSafe),
        supervision: supervisionFacts(process.env),
        restartHook: restartHookInstalled() ? 'shell_rc' : null,
        restartMechanism: (() => {
          const sup = supervisionFacts(process.env);
          return resolveRestartMechanism({
            method: sup.method, cronAlive: sup.cronAlive, hookInstalled: restartHookInstalled(),
            rcFired: restartHookFired(), installShellSourcesRc: readInstallShellProbe(),
          });
        })(),
        lastWorkPeAtMs: observer.getLastWorkPeAtMs(),
        nowMs,
        reportIntervalMs,
      });
      void observer.reportCaptureHealth(report as unknown as Record<string, unknown>)
        .then((answer) => {
          if (answer && attempt === sent) nextDueAtMs = nowMs + reportIntervalMs;
          if (answer?.deviceRegisteredAtMs) {
            plugin?.setDeviceRegisteredAtMs(answer.deviceRegisteredAtMs);
            extras.providerSessions?.setDeviceRegisteredAtMs(answer.deviceRegisteredAtMs);
          }
          if (answer?.commonsMailWaiting) signalCommonsMailWaiting();
        })
        .catch(() => { /* heartbeat only */ });
    } catch {
      // A health heartbeat must never be able to take the observer down.
    }
  };
  send();
  const timer = setInterval(() => {
    lastTickAtMs = Date.now();
    if (lastTickAtMs >= nextDueAtMs) send();
  }, tickMs);
  // Never hold the process open on this timer alone.
  if (typeof timer.unref === 'function') timer.unref();
  // Captured work after an idle stretch: report now (and the cadence is the normal one again).
  // A heartbeat whose timer was cleared never reports again; one whose ticks are only late (the
  // machine slept) reports on its next tick.
  onWorkResumed(() => {
    if (Date.now() - lastTickAtMs <= 2 * tickMs) send();
    else { sent += 1; nextDueAtMs = 0; } // an answer still in flight no longer sets the schedule
  });
  return timer;
}

function isDirSafe(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

/**
 * How this daemon is kept running (closed set), and — under cron — whether a
 * cron daemon is alive to tick it. Read from the daemon's own environment: the
 * installer marks cron/detached launches (PROVIAN_SUPERVISOR); systemd sets
 * INVOCATION_ID for a unit's process; launchd sets XPC_SERVICE_NAME to the job
 * label. Never throws.
 */
export function supervisionFacts(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  cronProbe: () => boolean | null = probeCronDaemon,
  readCgroup: () => string = () => { try { return fs.readFileSync('/proc/self/cgroup', 'utf8'); } catch { return ''; } },
): { method: SupervisionMethod; cronAlive: boolean | null } {
  const marked = env[SUPERVISOR_ENV];
  let method: SupervisionMethod = 'unknown';
  if (marked === 'cron' || marked === 'detached') method = marked;
  else if (marked === WINDOWS_TASK_SUPERVISOR) method = 'scheduled_task';
  // INVOCATION_ID is inherited from ANY unit (an agent harness running as a service starts us from
  // its shell); only our own unit supervises us — the same rule as provenRelauncher.
  else if (typeof env.INVOCATION_ID === 'string' && env.INVOCATION_ID.length > 0
    && /\/provian-observer\.service(\/|$)/m.test(readCgroup())) method = 'systemd';
  else if (typeof env.XPC_SERVICE_NAME === 'string' && env.XPC_SERVICE_NAME.includes('provian')) method = 'launchd';
  else if (platform === 'win32') method = 'scheduled_task';
  let cronAlive: boolean | null = null;
  if (method === 'cron') {
    try { cronAlive = cronProbe(); } catch { cronAlive = null; }
  }
  return { method, cronAlive };
}

/** A value re-read at most every `ttlMs`, with an explicit invalidate for the daemon's own writes. */
function cachedValue<T>(read: () => T, ttlMs: number): { (): T; invalidate(): void } {
  let at = -Infinity;
  let value: T;
  const get = (() => {
    const now = Date.now();
    if (now - at >= ttlMs) { at = now; value = read(); }
    return value;
  }) as { (): T; invalidate(): void };
  get.invalidate = () => { at = -Infinity; };
  return get;
}
