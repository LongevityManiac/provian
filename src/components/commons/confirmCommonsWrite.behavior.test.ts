/**
 * The price a person agrees to before a Commons write. A priced Post button shows the amount once;
 * the write then runs without the price sheet ONLY when the amount read at the tap is that same
 * amount. These run the real `confirmCommonsWrite` against stubbed stores and relay reads. No sheet
 * host is mounted here, so a request that needs the sheet resolves not-completed and runs nothing.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  live: false,
  /** What the relay answers the price read with at the tap; null when it cannot be read. */
  readPrice: 15 as number | null,
  profile: { display_name: 'Ada' } as { display_name: string } | null,
  alreadyJoined: false,
  opened: [] as Array<{ wallet: string; audience: string; price: number }>,
}));

vi.mock('react-native', () => ({
  ActivityIndicator: () => null, KeyboardAvoidingView: () => null, Modal: () => null, ScrollView: () => null,
  Text: () => null, TextInput: () => null, View: () => null,
  Linking: { openURL: async () => {} }, Platform: { OS: 'test' },
  StyleSheet: { create: <T>(styles: T): T => styles, hairlineWidth: 1 },
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../../constants/theme', () => ({ BORDER_RADIUS: {}, COLORS: {}, SPACING: {} }));
vi.mock('../ScreenActions', () => ({ ActionPressable: () => null, PrimaryAction: () => null, actionStyles: {} }));
vi.mock('../../i18n/displayCopy', () => ({ errorDisplayCopy: () => '' }));
vi.mock('../../store/walletStore', () => ({ useWalletStore: { getState: () => ({ address: '0xabc' }) } }));
vi.mock('../../store/commonsStore', () => ({
  default: Object.assign(() => state.profile, {
    getState: () => ({ profile: state.profile, refreshMembership: async () => {}, joinCommons: async () => {} }),
  }),
}));
vi.mock('../../core/security/biometricAction', () => ({
  withBiometricAction: async <T>(_label: string, run: (action: { nativeId: string | null }) => Promise<T>) => run({ nativeId: 'test' }),
}));
vi.mock('../../core/commons/CommonsService', () => ({
  getJoinContext: async () => ({ already_joined: state.alreadyJoined }),
  getSpeechWindowStatus: async () => ({ live: state.live }),
}));
vi.mock('../../core/commons/speechGate', () => ({
  PRESENTATION_FLOOR_PVT: 15,
  speechWindowRequired: (err: unknown) => (err instanceof Error && err.message === 'needs_pass' ? 'provian:commons' : null),
}));
vi.mock('../../core/commons/openSpeechWindow', () => ({
  relaySpeechWindowPrice: async () => state.readPrice,
  openApprovedSpeechWindow: async (wallet: string, audience: string, price: number) => { state.opened.push({ wallet, audience, price }); },
}));

import { confirmCommonsWrite, writeButtonLabel } from './CommonsWriteSheet';

/** A write the relay refuses once for want of a pass, then accepts. */
function writeNeedingPass() {
  let calls = 0;
  return vi.fn(async () => {
    calls += 1;
    if (calls === 1) throw new Error('needs_pass');
    return 'posted';
  });
}

beforeEach(() => {
  state.live = false;
  state.readPrice = 15;
  state.profile = { display_name: 'Ada' };
  state.alreadyJoined = false;
  state.opened = [];
});

describe('confirmCommonsWrite: the price a person saw is the price charged', () => {
  it('runs without the sheet when the button showed the price read at the tap, and charges that price', async () => {
    const write = writeNeedingPass();
    const result = await confirmCommonsWrite('Post', write, { shownPrice: 15 });
    expect(result).toEqual({ completed: true, value: 'posted' });
    expect(write).toHaveBeenCalledTimes(2);
    expect(state.opened).toEqual([{ wallet: '0xabc', audience: 'provian:commons', price: 15 }]);
  });

  it('RED: a price that moved since the button was drawn charges nothing without the sheet', async () => {
    state.readPrice = 20;
    const write = writeNeedingPass();
    const result = await confirmCommonsWrite('Post', write, { shownPrice: 15 });
    expect(result).toEqual({ completed: false });
    expect(write).not.toHaveBeenCalled();
    expect(state.opened).toEqual([]);
  });

  it('RED: a price the relay did not answer with at the tap never skips the sheet, even when the built-in floor equals the button', async () => {
    state.readPrice = null;
    const write = writeNeedingPass();
    expect(await confirmCommonsWrite('Post', write, { shownPrice: 15 })).toEqual({ completed: false });
    expect(write).not.toHaveBeenCalled();
    expect(state.opened).toEqual([]);
  });

  it('RED: a button that showed no price never skips the sheet for a priced write', async () => {
    for (const options of [{}, { shownPrice: null }, { shownPrice: undefined }]) {
      const write = writeNeedingPass();
      expect(await confirmCommonsWrite('Post', write, options)).toEqual({ completed: false });
      expect(write).not.toHaveBeenCalled();
    }
    expect(state.opened).toEqual([]);
  });

  it('RED: someone with no Commons profile still gets the sheet, whatever the button showed', async () => {
    state.profile = null;
    const write = writeNeedingPass();
    expect(await confirmCommonsWrite('Post', write, { shownPrice: 15 })).toEqual({ completed: false });
    expect(write).not.toHaveBeenCalled();
    expect(state.opened).toEqual([]);
  });

  it('a live pass charges nothing: the write runs once and no pass is opened', async () => {
    state.live = true;
    const write = vi.fn(async () => 'posted');
    expect(await confirmCommonsWrite('Post', write, { shownPrice: null })).toEqual({ completed: true, value: 'posted' });
    expect(write).toHaveBeenCalledTimes(1);
    expect(state.opened).toEqual([]);
  });

  it('a live pass that the relay then refuses opens nothing unpriced: the refusal reaches the caller', async () => {
    state.live = true;
    const write = writeNeedingPass();
    await expect(confirmCommonsWrite('Post', write, { shownPrice: 15 })).rejects.toThrow('needs_pass');
    expect(write).toHaveBeenCalledTimes(1);
    expect(state.opened).toEqual([]);
  });
});

describe('the sheet\'s button', () => {
  it('names the price for a write that needs it', () => {
    expect(writeButtonLabel('Post', 15, false)).toBe('Post · 15 PVT');
    expect(writeButtonLabel('Post', null, false)).toBe('Post');
  });
  it('RED: names no price for a first message, which is free inside a relationship', () => {
    expect(writeButtonLabel('Send', 15, true)).toBe('Send');
  });
});
