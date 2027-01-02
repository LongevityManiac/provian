/**
 * /daemon page copy, rendered by `src/app/daemon/page.tsx`. The app's Earn tab
 * links to https://provian.ai/daemon.
 *
 * Exported data and types only — no JSX, no runtime logic. Icon choices are
 * presentation, not content — they live in page.tsx, keyed by `icon` below.
 *
 * COPY RULE (CLAUDE.md Security Invariant #1 — two keys, never conflate them):
 * never describe the secp256k1 wallet key as hardware-held. It lives in the
 * Provian app, encrypted on the phone, and leaves the device only as
 * backup-password-encrypted ciphertext; only the P-256 device/PE attestation key is
 * hardware-bound, and it identifies the device, not the wallet. The custody
 * bullet below is worded accordingly — do not reintroduce a secure-hardware
 * custody claim for wallet keys.
 */

export interface DaemonSection {
  readonly eyebrow: string
  readonly heading: string
}

export const DAEMON_META = {
  title: 'Desktop App | Provian',
  description:
    'The Provian desktop app is a small background program that witnesses the work your computer already does and turns it into receipts you own. Learn what the observer can read and what a signed receipt contains.',
} as const

export const DAEMON_HERO = {
  eyebrow: 'The desktop app',
  heading: 'Your computer already does the work.',
  lede: 'The desktop app runs in the background and witnesses work on your computer. When you commit a change to a project, for example, it can record that fact without putting your code on the receipt. Each act of work earns PVT, Provian’s currency, once at the value its evidence supports.',
  aside:
    'A witness can see more than it puts on a receipt.',
} as const

export type DaemonWitnessIcon = 'GitBranch' | 'Sparkles' | 'Cpu'

export interface DaemonWitness {
  readonly icon: DaemonWitnessIcon
  readonly title: string
  readonly body: string
  readonly aside?: string
}

export const DAEMON_WITNESSES_SECTION: DaemonSection = {
  eyebrow: 'What it witnesses',
  heading: 'Four kinds of work, one witness.',
}

export const DAEMON_WITNESSES: readonly DaemonWitness[] = [
  {
    icon: 'GitBranch',
    title: 'Coding sessions',
    body: 'When you commit code, the observer records facts such as how many files changed. Connect GitHub, GitLab or Bitbucket and the code host can confirm that the commit arrived. The same commit mints once at the better-supported value.',
    aside: 'Money finally grows on worktrees.',
  },
  {
    icon: 'Sparkles',
    title: 'AI sessions',
    body: 'The receipt for a witnessed chat can show how long it lasted. Your AI provider sees the request. The conversation stays out of the receipt.',
  },
  {
    icon: 'Cpu',
    title: 'Compute sessions',
    body: 'When your computer runs a job in the background, the observer can measure the work. A session with output mints once. A session with no output keeps the record in sequence and mints nothing. Replaying it earns nothing.',
  },
  {
    icon: 'Sparkles',
    title: 'Model turns',
    body: 'Suppose Claude Code, Codex, Grok Build (formerly Cursor) or another coding tool calls three tools in one response. That is one turn and it mints once, even if a tool returns an error. A response without a tool call earns nothing here. A commit earns separately and lists the turns that led to it. The observer uses one source per program, starting with saved sessions, then a local proxy or OpenTelemetry where needed. On an agent’s own computer, if none of those sources is available, the operating system can witness individual commands. The agent earns for its own work. Changing models, providers or sign-in does not add another witness.',
  },
]

export interface DaemonStep {
  readonly n: string
  readonly title: string
  readonly body: string
  readonly guide: string | null
}

export const DAEMON_SETUP_SECTION = {
  eyebrow: 'Setup',
  heading: 'Connect your computer',
  lede: 'Start in Provian on your phone. Your computer shows a code, and you confirm it on the phone.',
} as const

export const DAEMON_STEPS: readonly DaemonStep[] = [
  {
    n: '01',
    title: 'Confirm the code on your phone',
    body: 'On your phone, open Earn and choose Your computer. Open provian.ai/pair on the computer, then scan its QR code or enter its code on the phone and confirm. If the computer has no browser, find the setup token on your phone.',
    guide: null,
  },
  {
    n: '02',
    title: 'Review the installer before you run it',
    body: 'Download the installer and read the whole file. Run that same local copy. At the hidden Setup token prompt, return to the pairing page and choose Copy setup token. Paste it at the prompt and press Enter. The short code pairs the screens. Only the setup token registers the computer. Keep it out of chat. Both screens show when the observer connects. Look for your first proof in Earn.',
    guide: 'Installer steps for macOS, Linux and Windows →',
  },
]

/** A sentence with one inline code token; each renderer wraps `code` in its own markup. */
export interface InlineCodeSentence {
  readonly before: string
  readonly code: string
  readonly after: string
}

export const DAEMON_FORGE_NOTE: InlineCodeSentence = {
  before: 'Working with GitHub, GitLab, or Bitbucket too? Run',
  code: 'connect-github',
  after: 'from the registered machine, or connect straight from the app under Earn. GitLab (cloud or self-hosted) and Bitbucket connect from the app. A code host can confirm that it received a commit. That extra evidence can raise what the commit earns.',
}

export const DAEMON_CUSTODY_SECTION: DaemonSection = {
  eyebrow: 'Custody',
  heading: 'What can the observer see?',
}

export const DAEMON_CUSTODY_POINTS: readonly string[] = [
  'To witness a tool call, the observer may read a session file. A local proxy sees the requests and replies it forwards. Your model provider receives the requests you send it.',
  'The observer can see commands as they start on an agent’s computer when it uses the operating system as a witness.',
  'The observer sends signed facts about the work, such as tool names, counts, durations and fingerprints. The receipt leaves out your prompts, code and results.',
  'The desktop app holds device credentials, never your wallet keys — those stay in the Provian app, encrypted on your phone.',
  'The observer records work. It has no authority to approve your spending. When it stops, it stops witnessing new work until it resumes.',
  'Remove the computer from the Provian app at any time. Removal is immediate and leaves its own receipt.',
]

export const DAEMON_BETA = {
  eyebrow: 'Help',
  heading: 'Need a hand?',
  body: {
    before: 'If you need help running',
    code: 'review.sh',
    after: 'or the reviewed PowerShell file, email us. Leave out the command and your private code.',
  } as InlineCodeSentence,
  mailtoHref: 'mailto:hello@provian.ai?subject=Daemon%20setup',
  mailtoLabel: 'hello@provian.ai',
} as const
