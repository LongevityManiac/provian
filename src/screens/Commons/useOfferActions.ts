/**
 * useOfferActions — what a person does with a for-hire offer on the Work board.
 *
 * Hire: the relay files the hire already accepted and its job screen then runs the escrow funding.
 * Hiring needs an open connection with the offer's poster; without one the relay answers 428, and
 * the person is routed to open it (which then completes the hire). The poster's own offer can be
 * paused, reopened or withdrawn (final, so it asks first). Every action is biometric-gated, one at a
 * time.
 */
import { useCallback, useRef, useState } from 'react';
import { Alert } from 'react-native';
import type { TFunction } from 'i18next';
import * as CommonsService from '../../core/commons/CommonsService';
import type { MarketOffer, MarketOfferStatus } from '../../core/commons/CommonsService';
import { offerSpeechWindow, PRESENTATION_FLOOR_PVT, speechWindowRequired } from '../../core/commons/speechGate';
import { getPublicHeader } from '../../core/commons/publicHeaders';
import { offerMoney } from '../../core/commons/workBoard';
import { withBiometricAction } from '../../core/security/biometricAction';
import { BiometricAuthError, BiometricNotAvailableError } from '../../core/security/requireBiometric';
import { errorDisplayCopy } from '../../i18n/displayCopy';

type Navigator = { navigate: (screen: string, params?: Record<string, unknown>) => void };

export function useOfferActions(params: { navigation: Navigator; t: TFunction; onChanged: () => void }) {
  const { navigation, t, onChanged } = params;
  const [busyOfferId, setBusyOfferId] = useState<string | null>(null);
  // One offer action at a time: set before the approval prompt is requested, cleared when it settles.
  const inFlight = useRef(false);

  const approvalRefused = useCallback((err: unknown) => {
    if (err instanceof BiometricNotAvailableError) {
      Alert.alert(t('commonsHumanJobManage.biometricRequiredTitle'), errorDisplayCopy(err.message));
    } else if (err instanceof BiometricAuthError) {
      Alert.alert(t('commonsHumanJobManage.confirmationNeededTitle'), t('commonsHumanJobManage.confirmationNeededMessage'));
    }
  }, [t]);

  const runHire = useCallback(async (offer: MarketOffer) => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      await withBiometricAction(t('work.biometricHire'), async (biometricAction) => {
        setBusyOfferId(offer.offer_id);
        try {
          const taken = await CommonsService.takeMarketOffer(offer.offer_id, {}, biometricAction);
          navigation.navigate('CommonsHumanJobManage', { jobId: taken.job.job_id });
        } catch (err) {
          const presentTo = speechWindowRequired(err);
          if (presentTo === 'provian:commons') {
            offerSpeechWindow(err, navigation, t);
          } else if (presentTo) {
            // hiring forms the escrow — the hirer must hold an open connection with the offer's
            // poster (428). Route to it; opening it then completes the hire.
            const header = await getPublicHeader(offer.poster_wallet_id).catch(() => null);
            const name = header?.display_name ?? t('commonsJobs.posterUnknown');
            Alert.alert(
              t('commonsJobs.handshakeTitle'),
              t('commonsJobs.handshakeBody', { name, pvt: PRESENTATION_FLOOR_PVT }),
              [
                { text: t('common.cancel'), style: 'cancel' },
                {
                  text: t('commonsJobs.handshakeContinue', { pvt: PRESENTATION_FLOOR_PVT }),
                  onPress: () => navigation.navigate('HumanPresentment', {
                    audience: presentTo,
                    selfChallenge: true,
                    deliverTo: { kind: 'offer', offerId: offer.offer_id, posterWalletId: offer.poster_wallet_id, posterName: header?.display_name },
                  }),
                },
              ],
            );
          } else {
            Alert.alert(t('work.hireFailedTitle'), errorDisplayCopy(err instanceof Error ? err.message : t('commonsHumanJobManage.actionFailed')));
          }
        } finally {
          setBusyOfferId(null);
        }
      });
    } catch (err) {
      approvalRefused(err);
    } finally {
      inFlight.current = false;
    }
  }, [approvalRefused, navigation, t]);

  /** Hire the poster of an offer: confirm the price first, then file the hire. */
  const hire = useCallback((offer: MarketOffer) => {
    Alert.alert(
      t('work.hireConfirmTitle'),
      t('work.hireConfirmBody', { title: offer.title, price: offerMoney(offer) }),
      [
        { text: t('common.cancel'), style: 'cancel' },
        { text: t('work.hire'), onPress: () => { void runHire(offer); } },
      ],
    );
  }, [runHire, t]);

  const runSetStatus = useCallback(async (offer: MarketOffer, status: MarketOfferStatus) => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      await withBiometricAction(t('commonsOffers.biometricStatus'), async (biometricAction) => {
        setBusyOfferId(offer.offer_id);
        try {
          await CommonsService.setMarketOfferStatus(offer.offer_id, status, biometricAction);
          onChanged();
        } catch (err) {
          Alert.alert(t('commonsHumanJobManage.errorTitle'), errorDisplayCopy(err instanceof Error ? err.message : t('commonsHumanJobManage.actionFailed')));
        } finally {
          setBusyOfferId(null);
        }
      });
    } catch (err) {
      approvalRefused(err);
    } finally {
      inFlight.current = false;
    }
  }, [approvalRefused, onChanged, t]);

  /** The poster's own offer: pause, reopen, or withdraw (final, so it asks first). */
  const setStatus = useCallback((offer: MarketOffer, status: MarketOfferStatus) => {
    if (status === 'withdrawn') {
      Alert.alert(t('commonsOffers.withdrawConfirmTitle'), t('commonsOffers.withdrawConfirmBody'), [
        { text: t('common.cancel'), style: 'cancel' },
        { text: t('commonsOffers.withdraw'), style: 'destructive', onPress: () => { void runSetStatus(offer, status); } },
      ]);
      return;
    }
    void runSetStatus(offer, status);
  }, [runSetStatus, t]);

  return { hire, setStatus, busyOfferId };
}
