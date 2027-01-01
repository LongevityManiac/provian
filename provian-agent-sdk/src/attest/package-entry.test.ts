/** `@provian/agent-sdk/attest` is in the package, as `./observer` is, and the root exports the same functions. */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { expect, it } from 'vitest';
import * as root from '../index';
import * as attest from './index';

const ROOT = join(__dirname, '..', '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { exports: Record<string, Record<string, string>>; typesVersions: Record<string, Record<string, string[]>> };

it('points at the built entry, with its types, for both ways TypeScript resolves', () => {
  expect(pkg.exports['./attest']).toEqual({ types: './dist/attest/index.d.ts', require: './dist/attest/index.js', default: './dist/attest/index.js' });
  expect(pkg.typesVersions['*'].attest).toEqual(['dist/attest/index.d.ts']);
  expect(Object.keys(pkg.exports['./attest'])).toEqual(Object.keys(pkg.exports['./observer']));
  expect(existsSync(join(ROOT, 'src/attest/index.ts'))).toBe(true);
});

it('is the same code from the root entry', () => {
  expect(root.verifyHardwareReport).toBe(attest.verifyHardwareReport);
  expect(root.collectHardwareReport).toBe(attest.collectHardwareReport);
});
