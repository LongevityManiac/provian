/** The program installed beside the MCP server: asked what it knows first, then run without a shell. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { runInstalledProvian } from './installed-provian';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'installed-provian-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
/** A stand-in that lists `known`, logs each run, and answers with its arguments. */
function bundle(name: string, known: string, answer = "JSON.stringify({ argv: process.argv.slice(2), args: JSON.parse(require('fs').readFileSync(0, 'utf8')), secret: process.env.X })", tail = 'run with --args=- for stdin'): { file: string; runs: () => string[] } {
  const file = path.join(dir, `${name}.js`);
  const log = path.join(dir, `${name}.log`);
  fs.writeFileSync(file, `require('fs').appendFileSync(${JSON.stringify(log)}, process.argv[2] + '\\n');
if (process.argv[2] === 'help') { console.log('Commands\\n  ${known}   does it\\n${tail}'); process.exit(0); }
console.log(${answer}); process.exit(1);`);
  return { file, runs: () => fs.readFileSync(log, 'utf8').trim().split('\n') };
}

describe('runInstalledProvian', () => {
  it('passes every argument unchanged on stdin, shows only the command, and reads the answer of a failing command too', async () => {
    const b = bundle('new', 'receipt-draft');
    const args = ['receipt-draft', "--note=it's $(rm) \"x\"", '--title=--yes'];
    expect(await runInstalledProvian(args, { X: 'env' }, b.file)).toEqual({ status: 'answered', result: { argv: ['receipt-draft', '--args=-'], args: args.slice(1), secret: 'env' } });
  });

  it('RED: never starts a release with a command it does not list', async () => {
    const b = bundle('old', 'receipt-draft-legacy');
    expect(await runInstalledProvian(['receipt-draft'], {}, b.file)).toEqual({ status: 'too_old' });
    expect(b.runs()).toEqual(['help']);
    // One that lists the command and cannot read stdin would run it without its arguments.
    const deaf = bundle('deaf', 'publish-directory', undefined, '');
    expect(await runInstalledProvian(['publish-directory', '--remove=true'], {}, deaf.file)).toEqual({ status: 'too_old' });
    expect(deaf.runs()).toEqual(['help']);
  });

  it('says when nothing is installed or nothing came back', async () => {
    expect(await runInstalledProvian(['receipt-draft'], {}, path.join(dir, 'missing.js'))).toEqual({ status: 'not_installed' });
    expect(await runInstalledProvian(['receipt-draft'], {}, bundle('odd', 'receipt-draft', "'not json'").file)).toEqual({ status: 'no_answer' });
    expect(await runInstalledProvian(['receipt-draft'], {}, bundle('slow', 'receipt-draft', "'{}'); setTimeout(() => {}, 60000); process.exit = () => {}; (0").file, 1_500)).toEqual({ status: 'no_answer' });
  });
});
