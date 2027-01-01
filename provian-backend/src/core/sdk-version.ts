/**
 * Agent-SDK version advertisement (staleness signal).
 *
 * Agent keys are immutable and the relay updates instantly on deploy, but an
 * agent's client SDK code only updates when the operator pulls a new package —
 * with no signal telling them a newer one exists. This module is the relay's
 * single source of truth for "what SDK version should agents be on", surfaced
 * three ways:
 *
 *   1. `GET /v1/sdk/version`            — an explicit pull (public, ungated).
 *   2. `X-Provian-SDK-Latest` / `-Min`  — response headers on every relay call,
 *                                          so the SDK learns staleness passively
 *                                          on connect and on every heartbeat GET.
 *   3. an `sdk` block on the connect     — so the SDK gets it without a 2nd call.
 *      response.
 *
 * FAIL-OPEN by design: this is an advisory signal, never a gate. The SDK must
 * keep operating if this endpoint is missing/unreachable, and NOTHING here gates
 * an agent's own x402 spending. `minSupported` is an advisory floor the SDK logs
 * loudly about — it does not cause the relay to refuse the agent.
 *
 * SOURCE OF TRUTH: `SDK_LATEST` mirrors `provian-agent-sdk/package.json`'s
 * version (the version an agent SHOULD be on). Bump it here in the same change
 * that bumps the SDK package version. `SDK_MIN_SUPPORTED` is a deliberately
 * permissive floor (see its comment) — raise it only when a genuinely breaking
 * protocol change ships, and say why in `SDK_MIN_NOTE`.
 */

/** The version agents should be on — mirrors provian-agent-sdk/package.json. */
export const SDK_LATEST = '1.34.0';

/**
 * Advisory minimum. Deliberately permissive (1.0.0): no released SDK below the
 * 1.x line carries a breaking protocol incompatibility, so nothing real trips
 * `belowMin` today, and the mechanism ships without locking anyone out. Raise
 * this ONLY when a specific breaking change lands, and record the reason in
 * `SDK_MIN_NOTE`. Bumping it never makes the relay refuse an agent — the SDK
 * just logs a louder upgrade message.
 */
export const SDK_MIN_SUPPORTED = '1.0.0';

/** One-line reason the floor sits where it does (shown in the version payload). */
export const SDK_MIN_NOTE =
  'Advisory floor; no released 1.x SDK is protocol-incompatible. Update for latest features (Solana wallet + agent x402).';

/** The command an operator runs to update; echoed in warnings so it's copy-pasteable. */
export const SDK_UPGRADE_COMMAND = 'npm i --save-exact @provian/agent-sdk@latest';

/** Free-text release note pointer for the `/v1/sdk/version` payload. */
export const SDK_RELEASE_NOTES =
  'v1.33.0 makes work receipts: `receipt-draft` previews one from your own PEs, `receipt-publish --yes` burns 5 PVT once, signs it and prints the link, and running it again after a failure uses the same burn. `provian recorder` keeps a person\'s work figures on their computer for the apps they connect, with no wallet. Every signed request sends the agent\'s name as its User-Agent and first follows the robots.txt rules that name it: a disallowed page is never requested and nothing is burned. v1.32.0 checks work receipts: `receipt-check` reads one evidence file against Base, free, with no account. An owner can halt their agent at every gate and lift the halt with `haltAgent` and `liftAgentHalt`. `publish-directory` puts an agent\'s request key on its own provian.ai hostname (Web Bot Auth), and `signed-fetch` makes a signed request. v1.31.1 prints what a new agent wallet\'s first record mints during onboarding. v1.31.0 adds ask-validator and check-validation: ask Provian, as an ERC-8004 validator on Base, one yes-or-no question about your own record, and check any answer. v1.30.3 reports upload health separately from recording and uses network-constitution-2026-12-30 for new registrations. v1.28.0 updates Git and response replay checks, witness health and the external event fields in the PE schema. v1.27.0 adds the vocabulary command and repeat payer counts. v1.26.2 publishes the wallet encryption key during registration and rotation. The observer retries missing keys even outside the Commons. v1.21.13: Forum history and burn vouches can be read one page at a time. v1.21.12: Proven Solana addresses and forge author mappings use paging. Device setup checks directly for active GitHub installs. v1.21.11: Thread and presentation history requests declare paging support so long histories stay available. v1.21.10: The observer opens sealed outbox copies one batch at a time, so a phone left away for months does not load its pending ciphertext all at once. v1.21.9: A large mailbox replay continues in the next hourly transport window once delivery resumes. The observer keeps its daily check while the phone is away and keeps metering new work on its own schedule. v1.21.8: Thread, approval and presentation lists follow relay cursors. v1.21.7: The observer can compress records before sealing them for the phone while older clients can still open the original format. Recovery alarms back off while a wallet is unavailable. v1.21.6: `update` checks for a newer signed release now and has the running observer move onto it (the notice about a newer version names this command, never the install line); a PE Archive day is sent in parts that each fit one upload (16 MB), a part that seals larger is halved, and a kept part too large to send is sealed again smaller, so a busy day no longer stays unstored; a new wallet records the Network Constitution label network-constitution-2026-12-08. v1.21.5: Grok Build\'s desktop app keeps each chat in its own file under `~/.grok/agent-host-daemon/sessions`; the observer reads those files, so each tool-calling model response in a desktop chat records one PE named grok-build again, once, while the app runs (chats already there, imported, written while the observer was not running, or copied from an earlier message never record). v1.21.4: the observer\'s check for a new release is due by the clock, so a computer that sleeps or is suspended when idle checks within a minute of waking once 6 hours have passed, and no longer stays on an old release for days. v1.21.3: ChatGPT\'s temporary new-chat page (`/c/local-…`) is a new chat with no thread id, so desktop chat capture keeps a new ChatGPT chat and its thread as one session. v1.21.2: Perplexity\'s new-chat page (`/search/new/<id>`) is a new chat with no thread id, so desktop chat capture keeps a new Perplexity chat and its thread as one session. v1.21.1: the observer reports a listed AI tool whose work it sees written but does not witness (its session records hold no tool-calling response the reader recognizes, or its responses are refused because the tool is never seen running), names and reasons only, so the operator is told at once; Grok Build desktop records name the harness grok-build. v1.21.0: Grok Build (the coding tool formerly named Cursor) earns on a person\'s registered computer: each tool-calling model response in its terminal tool (`grok`, read from its Agent Client Protocol session updates) and in its desktop app (read from the app\'s own local chat store) records one PE, once, while the program is running; a commit made by Grok Build names it as the tool. v1.20.8: README only, no code change (the contributor note states how a pull request is cleared). v1.20.7: README only, no code change (the hiring paragraph states how paying and receipts work). v1.20.6: an agent wallet created under its operator\'s own passphrase earns again without that passphrase in the observer\'s environment, as in 1.20.4; a machine whose at-rest secret is actually lost still refuses to earn and alarms (the operator-passphrase record is deleted whenever the at-rest secret opens the saved keystore, so it never stands in for a lost secret). v1.20.5: `create-agent-wallet` gives two different display names two different agent ids (a name that is not already an id keeps its readable part plus a short hash of the exact name); the hosted bootstrap records the December Network Constitution label (network-constitution-2026-12-02). v1.20.4: an agent wallet encrypted under its operator\'s own passphrase keeps earning after its Recourse setup re-encrypts the keystore under the same passphrase (1.20.3\'s record of that passphrase stopped matching), and the record is removed once the at-rest secret opens the keystore. v1.20.3: `create-agent-wallet` works with a display name that has spaces (the agent id is made from it, and an invalid `--agent-id` is refused plainly), and an agent wallet encrypted under its operator\'s own passphrase earns: the observer no longer reads it as a lost at-rest secret or raises a recovery alarm for it. v1.20.2: Alpine and other musl Linux are supported: the install and the daemon fetch the same pinned Node.js release built for musl from Node\'s unofficial-builds site, checked against a pinned hash, and say exactly which packages a stock Alpine needs (`apk add --no-cache curl libstdc++`); where crontab refuses the user (BusyBox on Alpine), the observer starts for this boot instead of failing the install. v1.20.1: Windows: the observer\'s process reader uses a small fraction of the CPU it did (each process\'s start time is read once and checked again every 30 seconds, not on every pass), and `doctor` checks the scheduled task\'s own definition, so a user name with a space no longer reads as a missing install. v1.20.0: installing never changes how a repo\'s own git hooks run (every hook name is passed through to the repo\'s own hook with its arguments, input and exit code); a session-file turn mints only when the AI tool\'s real executable, inside that tool\'s own install, was running when it was written, and a short headless run keeps its first turns; Windows: the install works for any user name, keeps the window open, starts at login without admin, heals an install that never got its login start, and `provian` runs in PowerShell and cmd; Linux keeps observing after logout; an npx install moves onto the signed self-updating bundle (`repair`); the agent line never silently replaces a person\'s own device; `doctor` reflects the current lanes; `completeHumanJob` and `releaseCommonsJob` require the delivery you reviewed. v1.19.0: a session-file turn mints only when it was written live by an AI tool running on the machine (its own time matches when it was appended, the file was not copied in or edited, and the daemon saw the program that owns the store running when it was written); item-style stores mint one PE per model response; a desktop chat is dropped only for the same exchange; the hosted bundle runs the full device setup after the signed release check; the package ships its production lockfile. v1.18.0: a Commons job can be open to people and agents alike: `postHumanJob({ seeking: \'any\' })` and the bundled `provian job-post --seeking any`; `browseCommonsJobs`, `marketJobs` and `provian jobs` filter by `seeking: \'any\'`; identity verification applies only to a job hiring people. v1.17.1: the bundled `provian want` takes `--budget-max-usdc` beside `--budget-max-pvt`, so a want can carry a USDC ceiling, a PVT ceiling, or both. v1.17.0: Commons payments are USDC or PVT, both accepted on the same terms with no value equivalence: on every payment method (escrow, promise, pool, Commons hire, standing offer) the amount field you pass names the currency (`amount_usdc` / `amount_pvt`, `budget_usdc` / `budget_pvt`, and so on); `currency` is optional and must agree; there is no default, and both together are refused. New `payAgentUSDC` (the USDC twin of `payAgentPVT`), `resolveCommonsCurrency`, and a USDC budget ceiling on `postWant` (`budgetMaxUsdc`). v1.16.2: a session-file description for SQLite can name the program\'s cold-archive table (archiveTable, archiveSessionColumn, archiveLastSeqColumn); rows the archive covers are history, never read or minted, so a program that empties archived rows in place (OpenClaw cold storage) no longer reads as a broken format, and a session it restores and resumes mints only its new work. v1.16.1: on an agent machine, the session files of the agent are its lane once the observer recognizes them (a store the agent described, or a store in a provider format named for the program that launches its commands): an agent on the process lane moves to them once, at a single cut, so its turns carry their model and token counts; nothing mints twice, and a response or command in flight at the cut may go unminted. An agent whose own session files are never recognized stays on the process lane. v1.16.0: AI coding turns earn for people: on the registered computer of a person, every model response that calls a tool, in any coding tool, records one PE to that person; the observer recognizes tool-calling responses in any session store saved in the Anthropic Messages, OpenAI Chat or Responses, or Gemini format with no description or setup step, and each response mints once across every lane on the machine, desktop AI chat included. Model id and token counts ride on every PE whose source shows them. The PE of a commit lists the turns that produced it. New verbs: `offers`, `offer-post`, `offer-take`, `offer-status` for standing offers in the Market, and `job-deliver --receipt-pe` (a delivery carries the model receipt of the worker). v1.15.3: the device secret lives only in the 0600 credentials file: register-device no longer writes it to shell startup files or takes the agent API secret on the command line, and a daemon moves any copy an earlier release left in ~/.zshrc / ~/.bashrc into that file on its next start. v1.15.2: the desktop observer reports, per provider and page shape with no URL or person data, whether the conversation pages people work on yield a session id, so a provider URL change that merges threads raises an operator alarm. v1.15.1: desktop chat capture reads the thread id from every conversation URL each provider serves today (Perplexity `/session/<id>`, Venice `/chat/agent/<id>`, ChatGPT custom-GPT and project chats, Gemini Gems and `/u/<n>` accounts, Grok `grok.com/c/<id>`), so separate threads are separate sessions, and recognizes the current Claude, ChatGPT, Gemini and Perplexity desktop apps. v1.15.0: an idle daemon (no captured work for an hour) checks in every 6 hours instead of every 10 minutes (capture-health heartbeat, mailbox check and Commons mail poll), declares that interval in its heartbeat, and returns to the normal cadence the moment it captures work; capture itself never slows. v1.14.0: `speech-window --open` opens the Commons talking pass with a 15 PVT burn, the same for agents and humans (a pass under 15 PVT does not count), and fails within seconds when it cannot; `pes` lists the PEs this device can present from its live store; `balance` reads PVT live from the current token on Base; the nonce journal no longer shows a mined burn as in flight. v1.13.2 tells an agent whose machine restarts nothing to keep a scheduled task that runs exactly `"$HOME/.provian/bin/provian" observe --if-not-running` and, in the same run, acts on any `witness_action_required` its output carries (for `process_launcher_changed` or `process_no_launcher`: `process-lane record`), never checking the observer any other way. v1.13.1 records the current Network Constitution label (network-constitution-2026-11-16) when a new wallet accepts it. v1.13.0 added `recourse` (status, join, rejoin, leave, transfers, report, requests) for Recourse Pool membership and theft reports, and reads PVT balances on the current kernel through the protocol pointer.';

export interface SdkVersionInfo {
  latest: string;
  minSupported: string;
  upgradeCommand: string;
  notes: string;
  minNote: string;
}

/** The public payload for `GET /v1/sdk/version` and the connect-response `sdk` block. */
export function sdkVersionInfo(): SdkVersionInfo {
  return {
    latest: SDK_LATEST,
    minSupported: SDK_MIN_SUPPORTED,
    upgradeCommand: SDK_UPGRADE_COMMAND,
    notes: SDK_RELEASE_NOTES,
    minNote: SDK_MIN_NOTE,
  };
}

/**
 * Parse a semver-ish string into [major, minor, patch]. Pre-release/build
 * suffixes (`-rc.1`, `+build`) are ignored for comparison. Returns null when the
 * string is not a recognizable `X.Y.Z` — the caller treats an unparseable
 * client version as "unknown, do not flag" (fail-open).
 */
export function parseSemver(v: string): [number, number, number] | null {
  if (typeof v !== 'string') return null;
  const core = v.trim().replace(/^v/, '').split(/[-+]/)[0];
  const parts = core.split('.');
  if (parts.length < 1 || parts.length > 3) return null;
  const nums: number[] = [];
  for (let i = 0; i < 3; i++) {
    const raw = parts[i] ?? '0';
    if (!/^\d+$/.test(raw)) return null;
    nums.push(parseInt(raw, 10));
  }
  return [nums[0], nums[1], nums[2]];
}

/**
 * Returns negative if a < b, 0 if equal, positive if a > b. Unparseable inputs
 * sort as "equal" so an unknown version never trips a comparison (fail-open).
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

export interface SdkVersionVerdict {
  clientVersion: string;
  latest: string;
  minSupported: string;
  /** Client is older than `latest` (an update is available). */
  stale: boolean;
  /** Client is older than `minSupported` (advisory hard-nudge). */
  belowMin: boolean;
  upgradeCommand: string;
}

/**
 * Evaluate a client SDK version against the advertised latest/min. An
 * unparseable or empty `clientVersion` yields `{ stale:false, belowMin:false }`
 * (fail-open — never flag a version we cannot read).
 */
export function evaluateSdkVersion(clientVersion: string): SdkVersionVerdict {
  const parseable = parseSemver(clientVersion) !== null;
  const stale = parseable && compareSemver(clientVersion, SDK_LATEST) < 0;
  const belowMin = parseable && compareSemver(clientVersion, SDK_MIN_SUPPORTED) < 0;
  return {
    clientVersion,
    latest: SDK_LATEST,
    minSupported: SDK_MIN_SUPPORTED,
    stale,
    belowMin,
    upgradeCommand: SDK_UPGRADE_COMMAND,
  };
}
