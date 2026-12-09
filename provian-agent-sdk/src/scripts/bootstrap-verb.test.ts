/**
 * bootstrap verb selection — a verb comes from the POSITION, not any value.
 *
 * The regression this pins is concrete: the git post-commit hook invokes the
 * bundle as `node <bundle> report-pe --branch "$BRANCH" --description "$SUBJECT"`.
 * When verbs were matched with `argv.includes(<verb>)`, a branch literally named
 * `repair` (or `observe`, `backfill-transcript`) would select that verb ahead of
 * `report-pe` — and `repair` rewrites the launchd/systemd service and the global
 * git hook. From inside a commit. No PE would record and the install would be
 * silently mutated.
 */
import { describe, it, expect } from 'vitest';
import { MAINTENANCE_HELP, resolveBootstrapVerb } from './bootstrap';

const NODE = 'node';
const BUNDLE = '/Users/x/.provian/agent.js';

describe('resolveBootstrapVerb', () => {
  it('selects the verb at the argument position', () => {
    expect(resolveBootstrapVerb([NODE, BUNDLE, 'repair'])).toBe('repair');
    expect(resolveBootstrapVerb([NODE, BUNDLE, 'observe', '--foo'])).toBe('observe');
    expect(resolveBootstrapVerb([NODE, BUNDLE, 'report-pe', '--branch', 'main'])).toBe('report-pe');
    expect(resolveBootstrapVerb([NODE, BUNDLE, 'backfill-transcript', '--since', '0'])).toBe('backfill-transcript');
    expect(resolveBootstrapVerb([NODE, BUNDLE, 'restore-wallet', '--from-stdin'])).toBe('restore-wallet');
  });

  it('MONEY/INSTALL SAFETY — a verb appearing as an ARGUMENT VALUE is NOT selected', () => {
    // The exact hook shape, on a branch named `repair`. Must dispatch report-pe.
    expect(resolveBootstrapVerb([NODE, BUNDLE, 'report-pe', '--branch', 'repair'])).toBe('report-pe');
    // And on a branch named `observe`, or a one-word commit subject that is a verb.
    expect(resolveBootstrapVerb([NODE, BUNDLE, 'report-pe', '--branch', 'observe', '--description', 'repair'])).toBe('report-pe');
    expect(resolveBootstrapVerb([NODE, BUNDLE, 'report-pe', '--description', 'backfill-transcript'])).toBe('report-pe');
  });

  it('the maintenance verbs the hosted output names are dispatcher verbs (`provian doctor` is doctor, not an invite code)', () => {
    for (const v of ['doctor', 'configure', 'join-commons', 'register-git-identity', 'uninstall']) {
      expect(resolveBootstrapVerb([NODE, BUNDLE, v])).toBe(v);
    }
    // Position rule still holds for the new verbs: a hook argument VALUE never selects them.
    expect(resolveBootstrapVerb([NODE, BUNDLE, 'report-pe', '--branch', 'uninstall'])).toBe('report-pe');
    expect(resolveBootstrapVerb([NODE, BUNDLE, 'report-pe', '--description', 'doctor'])).toBe('report-pe');
  });

  it('`provian recourse …` is a dispatcher verb, named in the maintenance help, and never selected from an argument value', async () => {
    expect(resolveBootstrapVerb([NODE, BUNDLE, 'recourse', 'status'])).toBe('recourse');
    expect(resolveBootstrapVerb([NODE, BUNDLE, 'report-pe', '--description', 'recourse'])).toBe('report-pe');
    expect(MAINTENANCE_HELP.filter((m) => m.verb === 'recourse')).toHaveLength(1);
  });

  it('returns null for no verb (default onboarding) and for an unknown verb', () => {
    expect(resolveBootstrapVerb([NODE, BUNDLE])).toBeNull();
    expect(resolveBootstrapVerb([NODE, BUNDLE, 'not-a-verb'])).toBeNull();
  });
});

describe('the hosted bundle runs the full device setup itself', () => {
  // The installers run `node <bundle> register-device` only after the bundle passed the signed
  // release check, so the bundle must carry the whole setup rather than hand off to a package
  // resolved from a registry.
  const src = require('fs').readFileSync(require('path').join(__dirname, 'bootstrap.ts'), 'utf8') as string;
  const verb = src.slice(src.indexOf("if (verb === 'register-device')"), src.indexOf("if (verb === 'register-device')") + 600);

  it('register-device without --from-credentials runs the full setup from the bundle', () => {
    expect(verb).toContain("import('./register-device.js')");
    expect(verb).toContain('runRegisterDeviceCli(rest)');
    expect(verb).toContain("rest.includes('--from-credentials')");
  });

  it('RED control: the dispatch hands nothing to npx or a registry package', () => {
    expect(verb).not.toMatch(/npx|npm exec|@latest/);
    expect('npx @provian/agent-sdk@1.21.14 register-device').toMatch(/npx|npm exec|@latest/);
  });

  it('the setup is exported for the verb, not only run on import', async () => {
    const mod = await import('./register-device.js');
    expect(typeof mod.runRegisterDeviceCli).toBe('function');
  });
});
