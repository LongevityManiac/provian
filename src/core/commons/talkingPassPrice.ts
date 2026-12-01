/**
 * talkingPassPrice — what a Post button shows as its price.
 *
 * Posting is Commons speech. A person who already holds a live seven-day pass posts at no further
 * charge; otherwise the first post opens the pass at the relay's current price (its floor policy,
 * read from `GET /v1/present/floor`). The button shows that price only when the relay answered with
 * it, and the write is refused if the price moved between the button and the charge
 * (`commons_speech_price_changed`).
 */
import { useCallback, useState } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import { getSpeechWindowStatus } from './CommonsService';
import { relaySpeechWindowPrice } from './openSpeechWindow';

export interface TalkingPassPrice {
  /** False until the first read settles: the button shows no price it has not read. */
  ready: boolean;
  /** True when a live pass already covers the post: it costs nothing more. */
  covered: boolean;
  /**
   * The PVT a post costs now, as the relay answered. Null under a live pass, and null when the relay's
   * price could not be read: the button then shows no amount, and the write sheet states it.
   */
  price: number | null;
  /** When the live pass ends (epoch ms), if the relay said. */
  coveredUntil: number | null;
}

type StatusRead = () => Promise<{ live: boolean; expires_at: number | null }>;

/** One read: a live pass → no price; otherwise the relay's current price (null when it did not answer). */
export async function readTalkingPassPrice(
  readStatus: StatusRead = getSpeechWindowStatus,
  readPrice: () => Promise<number | null> = relaySpeechWindowPrice,
  now: number = Date.now(),
): Promise<TalkingPassPrice> {
  const status = await readStatus().catch(() => null);
  const live = status?.live === true && (status.expires_at === null || status.expires_at > now);
  if (live) return { ready: true, covered: true, price: null, coveredUntil: status?.expires_at ?? null };
  return { ready: true, covered: false, price: await readPrice().catch(() => null), coveredUntil: null };
}

/** The price for a screen's Post button, read each time the screen takes focus. */
export function useTalkingPassPrice(): TalkingPassPrice & { refresh: () => Promise<void> } {
  const [state, setState] = useState<TalkingPassPrice>({ ready: false, covered: false, price: null, coveredUntil: null });
  const refresh = useCallback(async () => {
    try {
      setState(await readTalkingPassPrice());
    } catch {
      setState({ ready: true, covered: false, price: null, coveredUntil: null });
    }
  }, []);
  useFocusEffect(useCallback(() => { void refresh(); }, [refresh]));
  return { ...state, refresh };
}
