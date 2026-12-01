/**
 * talkingPassPrice — what a Post button shows as its price.
 *
 * Posting is Commons speech. A person who already holds a live seven-day pass posts at no further
 * charge; otherwise the first post opens the pass at the relay's current price (its floor policy,
 * read from `GET /v1/present/floor`). The button shows that price, and the write is refused if the
 * price moved between the button and the charge (`commons_speech_price_changed`).
 */
import { useCallback, useState } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import { getSpeechWindowStatus } from './CommonsService';
import { currentSpeechWindowPrice } from './openSpeechWindow';

export interface TalkingPassPrice {
  /** False until the first read settles: the button shows no price it has not read. */
  ready: boolean;
  /** The PVT a post costs now, or null when a live pass already covers it. */
  price: number | null;
  /** When the live pass ends (epoch ms), if the relay said. */
  coveredUntil: number | null;
}

type StatusRead = () => Promise<{ live: boolean; expires_at: number | null }>;

/** One read: a live pass → no price; otherwise the relay's current price. */
export async function readTalkingPassPrice(
  readStatus: StatusRead = getSpeechWindowStatus,
  readPrice: () => Promise<number> = currentSpeechWindowPrice,
  now: number = Date.now(),
): Promise<TalkingPassPrice> {
  const status = await readStatus().catch(() => null);
  const live = status?.live === true && (status.expires_at === null || status.expires_at > now);
  if (live) return { ready: true, price: null, coveredUntil: status?.expires_at ?? null };
  return { ready: true, price: await readPrice(), coveredUntil: null };
}

/** The price for a screen's Post button, read each time the screen takes focus. */
export function useTalkingPassPrice(): TalkingPassPrice & { refresh: () => Promise<void> } {
  const [state, setState] = useState<TalkingPassPrice>({ ready: false, price: null, coveredUntil: null });
  const refresh = useCallback(async () => {
    try {
      setState(await readTalkingPassPrice());
    } catch {
      // The price could not be read: the button stays unpriced and the write sheet shows the amount.
      setState({ ready: true, price: null, coveredUntil: null });
    }
  }, []);
  useFocusEffect(useCallback(() => { void refresh(); }, [refresh]));
  return { ...state, refresh };
}
