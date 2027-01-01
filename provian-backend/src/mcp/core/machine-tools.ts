/**
 * Tools whose work happens on the agent's own machine: a work receipt from its PEs, its request-key
 * directory, a signed request, and a gate answered in one step.
 *
 * This server holds no PE store. Over stdio it runs the Provian program installed beside it. Where
 * there is none, and on the hosted endpoint, it returns the exact command to run on that machine.
 */
import { formatUnits } from 'ethers';
import { challengeMinimumBurnAtomic, parseChallengeEnvelope } from './challenge';
import type { ProvianToolDef, ToolContext, ToolResult } from './types';

const PAGE = 'https://provian.ai/receipt';
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
/** An evidence file is at most this large. */
const MAX_EVIDENCE_CHARS = 24 * 1024 * 1024;

const MAY_HAVE_BURNED = 'It may have burned already. Look at your wallet\'s last transactions on Base first. If there is a burn, pass it as burn_tx and burn_amount_atomic.';

class BadArgument extends Error {}

const answer = (value: Record<string, unknown>, isError = false): ToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], ...(isError ? { isError: true } : {}),
});

/** The hosted install's provian command as this platform runs it (provian.cmd through PowerShell's call operator on Windows). */
export function hostedProvianPrefix(plat: NodeJS.Platform = process.platform): string {
  return plat === 'win32' ? '& "$HOME\\.provian\\bin\\provian.cmd"' : '"$HOME/.provian/bin/provian"';
}

/** Letters no shell gives a meaning to inside a word. */
const PLAIN = /^[A-Za-z0-9_./:=@,+-]+$/;

/**
 * The command as text to paste. A gate chooses some of these words, and no quoting reads the same in
 * sh, PowerShell and cmd: PowerShell also ends a quote at a curly one, and older versions drop
 * the double quotes inside. So when any word is not plain, all of them travel as one plain word.
 */
function commandsFor(args: readonly string[]): Record<string, string> {
  const [command, ...rest] = args;
  const sub = [command, ...(rest.every((a) => PLAIN.test(a)) ? rest : [`--args=${Buffer.from(JSON.stringify(rest)).toString('base64url')}`])].join(' ');
  return {
    npx: `npx @provian/agent-sdk@1.34.0 ${sub}`, hosted: `${hostedProvianPrefix('linux')} ${sub}`, hosted_windows: `${hostedProvianPrefix('win32')} ${sub}`,
    // The CLI's own `respond` takes the key another way.
    ...(command === 'respond' ? {} : { cli: `npx -y @provian/cli@1.24.0 ${sub.replace(/^receipt-/, 'receipt ')}` }),
  };
}

const WHERE = 'Run one of these on the machine that holds your PEs and your key: the hosted command on a curl install (hosted_windows on Windows), npx or cli on an npm install.';

/** Run it here when this machine can, and say exactly what to run when it can't. */
async function onThisMachine(ctx: ToolContext, args: readonly string[], ifNoAnswer: string, notes: Record<string, unknown> = {}): Promise<ToolResult> {
  const ran = await ctx.runProvian?.(args);
  if (ran?.status === 'answered') return answer(ran.result, ran.result.status === 'error' || typeof ran.result.error === 'string');
  if (ran?.status === 'no_answer') return answer({ status: 'error', error: `Provian on this machine stopped before it answered. ${ifNoAnswer}`, run: commandsFor(args) }, true);
  return answer({
    status: 'run_this_command', done: false, run: commandsFor(args), arguments: args.slice(1), where: WHERE,
    why: ran === undefined ? 'This hosted server cannot reach your machine, so nothing has been done yet.'
      : ran.status === 'too_old' ? 'The Provian program on this machine is too old for this command. Nothing has been done. A curl install updates itself; `provian update` does it now.'
        : 'No Provian program is installed here with a curl install, so nothing has been done yet.',
    ...notes,
  });
}

function text(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw new BadArgument(`${key} must be text`);
  return v;
}
function list(args: Record<string, unknown>, key: string): string[] {
  const v = args[key];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || !v.every((x): x is string => typeof x === 'string' && x !== '')) throw new BadArgument(`${key} must be a list of texts`);
  return v;
}
function yes(args: Record<string, unknown>, key: string): boolean {
  const v = args[key];
  if (v === undefined || v === null) return false;
  if (typeof v !== 'boolean') throw new BadArgument(`${key} must be true or false`);
  return v;
}
/** `--name=value`, so a value that starts with -- stays a value. */
const flag = (name: string, value: string | undefined): string[] => (value === undefined ? [] : [`--${name}=${value}`]);
const on = (name: string, value: boolean): string[] => (value ? [`--${name}=true`] : []);

/** The burn a person or agent already made, so nothing is burned twice. */
function burnFlags(args: Record<string, unknown>): string[] {
  const tx = text(args, 'burn_tx');
  const amount = text(args, 'burn_amount_atomic');
  if ((tx === undefined) !== (amount === undefined)) throw new BadArgument('burn_tx and burn_amount_atomic go together');
  if (tx !== undefined && !TX_HASH.test(tx)) throw new BadArgument('burn_tx must be a transaction hash');
  if (amount !== undefined && !/^[1-9][0-9]*$/.test(amount)) throw new BadArgument('burn_amount_atomic must be a positive whole number');
  return [...flag('burn-tx', tx), ...flag('burn-amount-atomic', amount)];
}
const BURN_PROPERTIES = {
  burn_tx: { type: 'string', description: 'A burn you already made for this, so nothing more is burned. Needs burn_amount_atomic.' },
  burn_amount_atomic: { type: 'string', description: 'The amount of that burn in atomic units (18 decimals).' },
};

/** Names belong to the person and their client. On the hosted endpoint they would reach Provian. */
function keepPrivate(args: Record<string, unknown>, ctx: ToolContext, keys: readonly string[]): void {
  const sent = ctx.mode === 'remote' ? keys.filter((k) => args[k] !== undefined) : [];
  if (sent.length > 0) throw new BadArgument(`Leave out ${sent.join(', ')} on this hosted server: it belongs only on your machine. Call this again without it, then add it to the command you run there`);
}

function guarded(handler: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>): ProvianToolDef['handler'] {
  return async (args, ctx) => {
    try {
      return await handler(args, ctx);
    } catch (error) {
      if (error instanceof BadArgument) return answer({ error: error.message }, true);
      throw error;
    }
  };
}

const RECEIPT_ID = /rcp_[0-9a-f]{32}(?![0-9a-f])/;
function receiptIdOf(value: string | undefined): string {
  const id = RECEIPT_ID.exec(value ?? '')?.[0];
  if (id === undefined) throw new BadArgument('that is not a receipt id (rcp_…) or a receipt link');
  return id;
}

/** The recorder's own id for a project. Its name is private. */
const PROJECT_ID = /^prj_[0-9a-f]{32}$/;
const NAMES = ['title', 'client', 'milestone', 'notes'] as const;
const SELECTS = ['from', 'to', 'project', 'pe_ids', 'figures', ...NAMES] as const;

const makeReceipt: ProvianToolDef = {
  name: 'make_receipt',
  description:
    'Make a work receipt from your own PEs: proof of the work you did, to give a client. Without publish it is a preview: every line in ' +
    'plain words, who saw it, and what is left out and why; nothing is burned or published. With publish: true it burns 5 PVT once from ' +
    'your own wallet, signs the receipt and returns the link to give the client. Preview first, then pass receipt_id with publish: true. ' +
    'If publishing fails, call it again: it continues with the same burn. Choose the work by dates, by project or by PE id. The title, client, milestone and ' +
    'notes are encrypted on your machine and only people with the whole link read them. The hosted server cannot reach your PEs: it returns ' +
    'the command to run on your machine, and must not be sent those names or a project\'s name.',
  inputSchema: {
    type: 'object',
    properties: {
      receipt_id: { type: 'string', description: 'A receipt you already previewed: to publish it, or to change what it hides.' },
      from: { type: 'string', description: 'First day or time, such as 2026-12-01 or 2026-12-01T09:00:00Z (UTC).' },
      to: { type: 'string', description: 'Last day or time. Default: now.' },
      project: { type: 'string', description: 'A project of this machine\'s recorder, by name or folder. The hosted server takes only its prj_… id, never its name.' },
      pe_ids: { type: 'array', items: { type: 'string' }, description: 'Only these PEs.' },
      figures: { type: 'boolean', description: 'Add the recorder\'s figures for these dates, such as active time and commits. A project\'s are always added.' },
      title: { type: 'string', description: 'Encrypted. Local server only.' },
      client: { type: 'string', description: 'Encrypted. Local server only.' },
      milestone: { type: 'string', description: 'Encrypted. Local server only.' },
      notes: { type: 'array', items: { type: 'string' }, description: 'Your own words, one line each. Encrypted. Local server only.' },
      hide: { type: 'array', items: { type: 'integer', minimum: 1 }, description: 'Line numbers to hide. The receipt says how many are hidden. An empty list hides none.' },
      publish: { type: 'boolean', description: 'true burns 5 PVT and publishes.' },
      address: { type: 'string', description: 'On a person\'s own computer: their Provian wallet. Their key is not kept there, so the answer says what they burn and sign themselves.' },
      signature: { type: 'string', description: 'With publish: the owner\'s signature over the text an earlier call returned.' },
      ...BURN_PROPERTIES,
    },
  },
  requiresAuth: false,
  handler: guarded(async (args, ctx) => {
    keepPrivate(args, ctx, typeof args.project === 'string' && PROJECT_ID.test(args.project) ? NAMES : [...NAMES, 'project']);
    const publish = yes(args, 'publish');
    const given = text(args, 'receipt_id');
    const id = given === undefined ? undefined : receiptIdOf(given);
    if (id !== undefined && SELECTS.some((k) => args[k] !== undefined)) throw new BadArgument('this receipt is already drafted: with receipt_id, only hide and publish apply. For other work, leave receipt_id out');
    const hide = args.hide;
    if (hide !== undefined && !(Array.isArray(hide) && hide.every((n) => Number.isSafeInteger(n) && n > 0))) throw new BadArgument('hide must be a list of line numbers');
    const burn = burnFlags(args);
    const signature = flag('signature', text(args, 'signature'));
    if ((burn.length > 0 || signature.length > 0) && !publish) throw new BadArgument('burn_tx and signature are used when publishing: add publish: true');
    return onThisMachine(ctx, [
      publish ? 'receipt-publish' : 'receipt-draft', ...(id === undefined ? [] : [id]),
      ...flag('from', text(args, 'from')), ...flag('to', text(args, 'to')), ...flag('project', text(args, 'project')),
      ...list(args, 'pe_ids').flatMap((v) => flag('pe', v)), ...on('figures', yes(args, 'figures')),
      ...flag('title', text(args, 'title')), ...flag('client', text(args, 'client')), ...flag('milestone', text(args, 'milestone')),
      ...list(args, 'notes').flatMap((v) => flag('note', v)),
      ...(Array.isArray(hide) ? flag('hide', hide.length > 0 ? hide.join(',') : 'none') : []), ...flag('address', text(args, 'address')), ...burn, ...signature, ...on('yes', publish),
    ], 'Call this again: it continues with the same receipt, and never burns a second time for it.', ctx.mode === 'remote' && id === undefined
      ? { names: 'Add --title, --client, --milestone, --note or --project to the command yourself. They are encrypted on your machine.' } : {});
  }),
};

const checkReceipt: ProvianToolDef = {
  name: 'check_receipt',
  description:
    'Check a work receipt someone gave you, by its id or link. Free, with no account. The local server downloads its evidence and checks it ' +
    'here: the owner\'s signature, Provian\'s statement, every act, the client answers, the burn and the daily anchors, read from Base through one RPC. ' +
    'verified: every check passed. confirming: nothing failed, and a day of its work is not on Base yet. failed: a check failed, so do not rely on it. The hosted server shows what the ' +
    'receipt says and how to check it yourself, because its own word would prove nothing. Send it the id, without the part of the link after #.',
  inputSchema: {
    type: 'object',
    properties: {
      receipt: { type: 'string', description: 'The receipt id (rcp_…) or a link that contains it.' },
      rpc_url: { type: 'string', description: 'Local server only: any Base mainnet RPC to read (default https://mainnet.base.org).' },
    },
    required: ['receipt'],
  },
  requiresAuth: false,
  handler: guarded(async (args, ctx) => {
    const id = receiptIdOf(text(args, 'receipt'));
    const local = ctx.mode === 'local' && ctx.checkReceipt !== undefined;
    const res = await ctx.fetchImpl(`${ctx.baseUrl}/v1/receipts/${id}${local ? '/evidence' : ''}`, { headers: { Accept: 'application/json' } });
    if (res.status === 404) return answer({ error: 'Provian has published no receipt with this id' }, true);
    if (res.status !== 200) return answer({ error: `The receipt could not be read (HTTP ${res.status}). Try again` }, true);
    const raw = await res.text();
    if (raw.length > MAX_EVIDENCE_CHARS) return answer({ error: 'The evidence is larger than any receipt can be' }, true);
    const body = JSON.parse(raw) as { receipt?: { receipt_id?: unknown; issuer?: unknown; scope?: unknown; lines?: readonly Record<string, unknown>[]; hidden?: readonly unknown[] }; status?: unknown; answers?: readonly unknown[] };
    const { receipt } = body;
    if (receipt?.receipt_id !== id) return answer({ error: 'The relay sent another receipt' }, true);
    const says = {
      receipt_id: id, issuer: receipt.issuer, scope: receipt.scope, hidden_count: receipt.hidden?.length ?? null,
      lines: (receipt.lines ?? []).map(({ salt: _salt, acts_digest: _digest, ...line }) => line), page: `${PAGE}?id=${id}`,
    };
    if (!local || ctx.checkReceipt === undefined) {
      return answer({
        status: 'not_checked', ...says, relay_status: body.status ?? null, answers_count: body.answers?.length ?? 0,
        check_it_yourself: commandsFor(['receipt-evidence', id]), or: `Open ${PAGE}?id=${id}: that page checks it in your own browser.`,
        ...(String(args.receipt).includes('#') ? { note: 'You sent the part of the link after #. It opens the names and notes. Leave it out next time.' } : {}),
      });
    }
    let report: Awaited<ReturnType<typeof ctx.checkReceipt>>;
    try {
      report = await ctx.checkReceipt(JSON.parse(raw), text(args, 'rpc_url'));
    } catch (error) {
      return answer({ status: 'unavailable', error: `The check could not be run, so there is no verdict (${(error as Error).message}). Try another rpc_url` }, true);
    }
    const { verdict, checks, answers } = report;
    return answer({ status: verdict, verified: verdict === 'verified', checks, ...says, answers }, verdict === 'failed');
  }),
};

const publishRequestDirectory: ProvianToolDef = {
  name: 'publish_request_directory',
  description:
    'Publish your request key on your own provian.ai hostname (Web Bot Auth), so any site can check that a signed request is yours. Do it ' +
    'once; signed_request names it from then on. The key is made and kept on your machine. remove: true takes it down. The hosted server returns the command to run on your machine.',
  inputSchema: {
    type: 'object',
    properties: {
      host: { type: 'string', description: 'A provian.ai name you claimed. Default: a name made from your wallet id.' },
      remove: { type: 'boolean', description: 'true takes the directory down.' },
    },
  },
  requiresAuth: false,
  handler: guarded(async (args, ctx) => onThisMachine(ctx, [
    'publish-directory', ...flag('host', text(args, 'host')), ...on('remove', yes(args, 'remove')),
  ], 'It is safe to run again.')),
};

const signedRequest: ProvianToolDef = {
  name: 'signed_request',
  description:
    'Make an HTTPS request signed with your request key, so the site can check it is yours. It sends your name as User-Agent and reads the site\'s robots.txt first. ' +
    'If a rule for your name disallows the page, nothing is sent and it says why. If a gate answers with a challenge, it stops and ' +
    'shows the challenge, and nothing is burned. With answer_gate: true it burns the PVT the gate asks for from your own wallet, presents your record and retries, all in this ' +
    'call. The hosted server returns the command to run on your machine, and must not be sent data or headers.',
  inputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'The https address.' },
      method: { type: 'string', description: 'Default GET, or POST with data.' },
      data: { type: 'string', description: 'The request body. Local server only.' },
      headers: { type: 'object', additionalProperties: { type: 'string' }, description: 'Extra headers. Local server only.' },
      answer_gate: { type: 'boolean', description: 'true burns PVT if a gate asks for a presentation.' },
      ...BURN_PROPERTIES,
    },
    required: ['url'],
  },
  requiresAuth: false,
  handler: guarded(async (args, ctx) => {
    keepPrivate(args, ctx, ['data', 'headers']);
    const url = text(args, 'url');
    if (url === undefined || !url.startsWith('https://')) throw new BadArgument('url must start with https://');
    const headers = args.headers ?? {};
    if (typeof headers !== 'object' || headers === null || Array.isArray(headers) || !Object.values(headers).every((v) => typeof v === 'string')) throw new BadArgument('headers must be an object of texts');
    return onThisMachine(ctx, [
      'signed-fetch', url, ...flag('method', text(args, 'method')), ...flag('data', text(args, 'data')),
      ...Object.entries(headers).flatMap(([k, v]) => flag('header', `${k}: ${String(v)}`)), ...on('yes', yes(args, 'answer_gate')), ...burnFlags(args),
    ], yes(args, 'answer_gate') ? MAY_HAVE_BURNED : 'Nothing was burned.');
  }),
};

const answerGate: ProvianToolDef = {
  name: 'answer_gate',
  description:
    'Answer a gate\'s challenge in one step: check who is asking, burn the PVT it asks for from your own wallet, and present your record. ' +
    'Without confirm: true it only says what it would burn. Pass the challenge exactly as you received it. To do ' +
    'the steps yourself use check_challenge, record_burn and present. The hosted server returns the command to run on your machine.',
  inputSchema: {
    type: 'object',
    properties: {
      challenge: { type: ['object', 'string'], description: 'The challenge envelope, as an object or as its JSON text.' },
      confirm: { type: 'boolean', description: 'true burns PVT and presents.' },
      tier: { type: 'string', enum: ['pe_fact', 'reputation'], description: 'Default: what the challenge asks for.' },
      pe_ids: { type: 'array', items: { type: 'string' }, description: 'pe_fact: the PEs to show.' },
      disclose: { type: 'boolean', description: 'true answers the disclosure questions the requester named from your PEs. Without it each is declined.' },
      ...BURN_PROPERTIES,
    },
    required: ['challenge'],
  },
  requiresAuth: false,
  handler: guarded(async (args, ctx) => {
    // Parsed here, so the program is always handed an envelope and never the name of a file.
    const challenge = parseChallengeEnvelope(args.challenge);
    if (challenge === null) throw new BadArgument('challenge must be the challenge envelope, exactly as you received it');
    const flags = [...flag('tier', text(args, 'tier')), ...list(args, 'pe_ids').flatMap((v) => flag('pe', v)), ...on('disclose', yes(args, 'disclose')), ...burnFlags(args)];
    if (!yes(args, 'confirm')) {
      const least = challengeMinimumBurnAtomic(challenge);
      return answer({
        status: 'confirm_needed', asked_by: challenge.audience, burns_at_least_pvt: least === null ? 'the tier floor (GET /v1/present/floor)' : formatUnits(least, 18).replace(/\.0$/, ''),
        next: 'Nothing was burned. check_challenge proves who is asking. To answer, call this again with confirm: true.',
      });
    }
    return onThisMachine(ctx, [
      'respond', `--challenge-json=${JSON.stringify(challenge)}`, ...flags, '--yes=true',
    ], MAY_HAVE_BURNED);
  }),
};

export const MACHINE_TOOLS: readonly ProvianToolDef[] = [makeReceipt, checkReceipt, publishRequestDirectory, signedRequest, answerGate];
