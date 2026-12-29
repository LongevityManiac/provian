// Offline experiment. Node 24 runs the SDK's TypeScript directly from this checkout.
// No observer, wallet, credentials, filesystem input from the user or relay calls.
const { createHash } = require('node:crypto');
const { normalizeOutputDigests } = require('../../provian-agent-sdk/src/output-digests.ts');
const schema = require('../../provian-agent-sdk/schema/pe-schema.json');

function digest(text: string): string {
  return 'sha256:' + createHash('sha256').update(text, 'utf8').digest('hex');
}

const original = 'total=42\n';
const candidate = process.argv[2] ?? 'total=43';
const expected = digest(original);
const observed = digest(candidate + '\n');
const outputs = normalizeOutputDigests([
  { kind: 'file', hash: expected, locator: '/private/draft.txt' },
  { kind: 'file', hash: expected },
]);
if (outputs?.length !== 1 || outputs[0].hash !== expected || 'locator' in outputs[0]) {
  throw new Error('Expected one file digest with no local path.');
}
console.log('PE schema', schema.schema_version, '· simulated output_digests');
console.log(JSON.stringify(outputs, null, 2));
console.log('Candidate digest', observed);
console.log(observed === outputs[0].hash ? 'MATCH — same bytes' : 'CHANGED — different bytes');
console.log('A match checks file content. An independent witness is still needed to establish who did the work.');
