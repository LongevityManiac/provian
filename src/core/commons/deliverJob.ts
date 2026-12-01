/**
 * Deliver a hire with its model receipt complete.
 *
 * The relay builds a delivery's model receipt from the worker's own metered PEs from acceptance to
 * delivery. The phone sends its acts in a daily batch, so the in-app chat PEs from the job window may
 * still be on the phone. Before delivering, the phone sends its pending batch now (the same send that
 * runs before a presentation or a payout). The delivery goes ahead whatever that send does: a failed
 * or slow send never blocks it, and the relay rebuilds the receipt once at the hirer's confirmation
 * for batches that land after delivery.
 */
import type { BiometricAction } from '../security/biometricAction';
import { deliverHumanJob, type HumanJob } from './CommonsService';

/** The longest the delivery waits for the phone's batch to send. */
export const DELIVERY_METER_SEND_TIMEOUT_MS = 15_000;

/** Send this phone's unsent acts now. Never throws. */
export async function sendPhoneMeterBatch(): Promise<void> {
  try {
    const { getPhoneMeter } = await import('../meter/phoneMeterRuntime');
    await getPhoneMeter().sendBeforeUse();
  } catch (err) {
    console.warn('[deliverJob] could not send the latest acts first:', err);
  }
}

/** Run `send`, waiting at most `timeoutMs`; never throws. */
async function sendBounded(send: () => Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(send).catch((err: unknown) => {
        console.warn('[deliverJob] the meter send failed; delivering anyway:', err);
      }),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function deliverJobWithLatestActs(
  jobId: string,
  deliverable: { deliverable_uri?: string; deliverable_body?: string; model_receipt_pe_ids?: string[] },
  biometricAction?: BiometricAction,
  deps: {
    sendLatestActs?: () => Promise<unknown>;
    deliver?: typeof deliverHumanJob;
    timeoutMs?: number;
  } = {},
): Promise<HumanJob> {
  await sendBounded(deps.sendLatestActs ?? sendPhoneMeterBatch, deps.timeoutMs ?? DELIVERY_METER_SEND_TIMEOUT_MS);
  return (deps.deliver ?? deliverHumanJob)(jobId, deliverable, biometricAction);
}
