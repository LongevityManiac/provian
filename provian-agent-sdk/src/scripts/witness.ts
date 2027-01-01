import { readLauncherRecord, processLauncherPath } from '../observer/plugins/process-lane/launcher';
import { directWitnessReady } from '../observer/program-witness';
import { TurnLedger } from '../observer/turn-ledger';
import { createInterface } from 'readline';
import { bindEntry, measureEntry, storeIdentity } from '../observer/entry-continuity';
import fs from 'fs';
import { discoverCandidates, inspectPid, liveProcess, witnessHealth } from './witness-health';
import { FsPeStore } from '../meter/pe-store';
import { DELIVERY_HALT_ADVICE, DELIVERY_UNKNOWN } from '../meter/status';
import { loadCredentials } from './credentials';
import { configureProgram, readPrograms, parseProgramDescription, hash, canonicalRecord } from '../observer/program-witness';
import { witnessSetupLines } from '../witness-setup';
import { isDirectCliEntry } from './cli-entry';
// Approval comes from the operator reviewing the local installation, never
// from a JSON field, a prompt in a session record, or a guessed program name.
async function reviewBinding(value: string, raw: unknown) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw Error('Review the program interactively in a local terminal');
  const proposed = parseProgramDescription(raw);
  if (!proposed.session || proposed.lane !== 'transcript') throw Error('Only session witnesses use this binding');
  const first = await liveProcess(value);
  const current = measureEntry(first);
  const store = storeIdentity(proposed.session.root);
  const review = JSON.stringify({ program: proposed.program, store: proposed.session.root, image: first.realExe,
    entry: current.resolved, measurement: current.measurement, description_sha256: hash(canonicalRecord(raw)) });
  const ui = createInterface({ input: process.stdin, output: process.stderr });
  let approvals: string[];
  let pin: {product:string; key:string}|undefined;
  try {
    process.stderr.write(review + '\nVerify the publisher, program, session store and description independently. Only enroll self-contained entries. A measurement does not cover imported code. Never approve a generic interpreter.\n');
    const answer = await new Promise<string>((resolve,reject) => {
      ui.once('close', () => reject(Error('Review cancelled')));
      ui.question('Enter the verified measurement. For signed upgrades append the independently verified product ID and Ed25519 SPKI public key (hex), separated by spaces. Blank cancels: ',resolve);
    });
    const fields = answer.trim().split(/\s+/);
    if (fields.length !== 1 && fields.length !== 3) throw Error('Expected one measurement and optionally a product ID and public key');
    approvals = [fields[0]];
    if (fields.length === 3) pin = {product:fields[1],key:fields[2]};
  } finally { ui.close(); }
  // Outlive the shared one-second snapshot before verifying the PID again.
  await new Promise(resolve=>setTimeout(resolve,1100));
  const actual = await liveProcess(value);
  if (actual.startMs !== first.startMs || storeIdentity(proposed.session.root) !== store ||
      measureEntry(actual).measurement !== current.measurement) throw Error('Program or store changed during review');
  return bindEntry(actual,proposed.session.root,approvals,Date.now(),pin);
}

export async function runWitnessCli(args = process.argv.slice(2)): Promise<void> {
  if (args[0] === 'discover') { console.log(JSON.stringify(await discoverCandidates(),null,2)); return; }
  if (args[0] === 'health') {
    // Keep stdout compatible with consumers of the program list.
    let halted: boolean | undefined;
    try {
      const device = loadCredentials()?.deviceId;
      if (device) halted = new FsPeStore(device).persistedMeterHalt();
    } catch { /* Unavailable registration leaves delivery unknown. */ }
    if (halted !== false) console.error(halted ? DELIVERY_HALT_ADVICE : DELIVERY_UNKNOWN);
    const conflicts = new TurnLedger().lateConflicts();
    if (conflicts) console.error(`Overlapping response records requiring review: ${conflicts}. Preserve the original local records. Never replay or resubmit them.`);
    console.log(JSON.stringify(witnessHealth(), null, 2));
    return;
  }
  if (args[0] === 'inspect' && args.length === 3 && args[1] === '--pid') {
    console.log(JSON.stringify(await inspectPid(args[2]), null, 2)); return;
  }
  if (args[0] === 'schema') {
    console.log(JSON.stringify({ program: 'your-program', processNames: ['your-executable'], scriptPaths: ['/absolute/script-or-package'], lane: 'transcript', session: {
      root: '/absolute/session-store', maxDepth: 5, suffix: '.jsonl', timestamp: 'timestamp', responseId:'response_id', atomicResponses:true, responseParts:'content.*',
      rules: [ { kind: 'model_response', where: [{path:'kind',equals:'assistant_response'}] },
        { kind: 'tool_call', at: 'content.*', where:[{path:'type',equals:'tool_call'}], name: 'name', id: 'id', input: 'arguments' },
        { kind: 'tool_result', where: [{path:'kind',equals:'result'}], id: 'call_id', text:'text' },
        { kind: 'ignore', at:'content.*', where:[{path:'type',equals:'text'}], text:'text' } ]
    } }, null, 2)); return;
  }
  if (args[0] === 'instructions' || args[0] === undefined) { console.log(witnessSetupLines().join('\n')); return; }
  if (args[0] === 'status') {
    const health = witnessHealth().filter(row => row.reader === 'registered');
    const programs = readPrograms();
    const launcher = readLauncherRecord(processLauncherPath());
    const fresh = (p: typeof programs[number]) => launcher?.mode !== 'direct' || directWitnessReady([p], launcher.recorded_at_ms);
    console.log(JSON.stringify(programs.map(p => ({program:p.program,lane:p.lane,setupAtMs:p.setupAtMs,setup_complete:fresh(p) && !!p.readyAtMs && !health.find(row=>row.program===p.program)?.reason,first_tool_response_at_ms:p.readyAtMs??null, recognition:health.find(row => row.program === p.program)})), null, 2)); return; }
  if (args[0] !== 'configure') throw new Error('Use witness configure --description <local-json-file>, instructions, schema, status, health, discover or inspect --pid <PID>');
  if (!loadCredentials()) throw new Error('Register this computer first: tool-call witnesses run on a registered device');
  const pos = args.indexOf('--description'); if (pos < 0 || !args[pos+1]) throw new Error('A local description JSON file is required');
  const raw: unknown = JSON.parse(fs.readFileSync(args[pos+1], 'utf8'));
  const pid = args.indexOf('--pid');
  const proposal = parseProgramDescription(raw);
  const prior = readPrograms().find(p => p.program === proposal.program);
  if (pid < 0 && proposal.lane === 'transcript' && (!prior || prior.binding ||
      canonicalRecord([proposal.processNames,proposal.scriptPaths ?? [],proposal.session?.root]) !==
      canonicalRecord([prior.processNames,prior.scriptPaths ?? [],prior.session?.root]))) {
    throw Error('Inspect the live entry first, then review the description with --pid <PID> in a local terminal');
  }
  const approved = pid < 0 ? undefined : await reviewBinding(args[pid+1] ?? '',raw);
  const result = configureProgram(raw,undefined,Date.now(),approved);
  console.log(JSON.stringify({program:result.program.program,lane:result.program.lane,validated_records:result.records,validated_tool_calls:result.calls,validated_turns:result.turns,stored:'machine-only',setup_complete:!!result.program.readyAtMs,next:result.program.readyAtMs?'Keep the observer running':'Perform a real tool turn, then check witness status' }));
}
if (isDirectCliEntry(module)) void runWitnessCli().catch(e => { console.error(e.message); process.exitCode=1; });
