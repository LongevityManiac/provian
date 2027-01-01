import { afterEach, expect, it, vi } from 'vitest';
import { CommonsInstitutions } from '@provian/agent-sdk';
import { run } from './commands';

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it('reads all vocabulary facts through the authenticated SDK without dropping zeros or windows', async () => {
  vi.stubEnv('PROVIAN_API_KEY', 'pvn_live_test');
  vi.stubEnv('PROVIAN_API_SECRET', 'pvns_' + 'x'.repeat(64));
  vi.stubEnv('PROVIAN_AGENT_WALLET_ID', 'wallet_aw_test');
  const result = { standing_prefix: 'standing.', facts: {
    'money.independent_payers': 4, 'money.repeat_payers': 2, 'money.repeat_payers_30d': 0,
    'money.repeat_payers_90d': 1, 'money.repeat_payers_365d': 2,
  } };
  vi.spyOn(CommonsInstitutions.prototype, 'readVocabulary').mockResolvedValue(result);
  expect(await run(['node', 'provian', 'vocabulary'])).toEqual(result);
});

it('explains both UTC days in vocabulary help only', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await run(['node', 'provian', 'vocabulary', '--help']);
  expect(log).toHaveBeenCalledWith(expect.stringContaining('paid on at least two different days (UTC). Both days must fall within the selected period'));
  log.mockClear();
  await run(['node', 'provian', 'balance', '--help']);
  expect(log).not.toHaveBeenCalledWith(expect.stringContaining('money.repeat_payers'));
});
