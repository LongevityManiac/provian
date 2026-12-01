/** The Post button's price: none under a live pass, the relay's price otherwise. */
import { describe, it, expect, vi } from 'vitest';

vi.mock('@react-navigation/native', () => ({ useFocusEffect: () => undefined }));
vi.mock('./CommonsService', () => ({ getSpeechWindowStatus: vi.fn() }));
vi.mock('./openSpeechWindow', () => ({ relaySpeechWindowPrice: vi.fn() }));

import { readTalkingPassPrice } from './talkingPassPrice';

const NOW = 1_800_000_000_000;

describe('readTalkingPassPrice', () => {
  it('shows the relay price when no pass is live', async () => {
    const price = vi.fn(async () => 15);
    expect(await readTalkingPassPrice(async () => ({ live: false, expires_at: null }), price, NOW))
      .toEqual({ ready: true, covered: false, price: 15, coveredUntil: null });
    expect(price).toHaveBeenCalledTimes(1);
  });

  it('follows the relay when its price moves (never a fixed amount)', async () => {
    expect((await readTalkingPassPrice(async () => ({ live: false, expires_at: null }), async () => 22, NOW)).price).toBe(22);
  });

  it('shows no price under a live pass, and never reads one', async () => {
    const price = vi.fn(async () => 15);
    expect(await readTalkingPassPrice(async () => ({ live: true, expires_at: NOW + 1000 }), price, NOW))
      .toEqual({ ready: true, covered: true, price: null, coveredUntil: NOW + 1000 });
    expect(price).not.toHaveBeenCalled();
  });

  it('RED: a pass whose end has passed is not live, so the price shows', async () => {
    expect((await readTalkingPassPrice(async () => ({ live: true, expires_at: NOW - 1 }), async () => 15, NOW)).price).toBe(15);
  });

  it('RED: a price the relay did not answer with is never shown, and is not a covered post', async () => {
    const unread = await readTalkingPassPrice(async () => ({ live: false, expires_at: null }), async () => null, NOW);
    expect(unread).toEqual({ ready: true, covered: false, price: null, coveredUntil: null });
    const failed = await readTalkingPassPrice(async () => ({ live: false, expires_at: null }), async () => { throw new Error('offline'); }, NOW);
    expect(failed).toEqual({ ready: true, covered: false, price: null, coveredUntil: null });
  });

  it('RED: a failed status read is not a free post, so the price shows', async () => {
    expect((await readTalkingPassPrice(async () => { throw new Error('offline'); }, async () => 15, NOW)).price).toBe(15);
  });
});
