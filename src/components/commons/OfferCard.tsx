/**
 * OfferCard — one for-hire offer on the Work board: title, who offers it, the price, and one action.
 * Someone else's offer shows Hire, with "Paid when the work is done" under it. The poster sees the
 * offer's state with Pause / Reopen / Withdraw instead. Tapping the card opens the worker's profile:
 * their track record (the model receipts of the hires they delivered), jobs done and rating.
 */
import React from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { AppParamList } from '../../navigation/types';
import { ActionTouchable } from '../ScreenActions';
import { COLORS, SPACING, BORDER_RADIUS } from '../../constants/theme';
import type { MarketOffer, MarketOfferStatus } from '../../core/commons/CommonsService';
import { offerMoney } from '../../core/commons/workBoard';
import WorkCard, { CardAction } from './WorkCard';

interface Props {
  offer: MarketOffer;
  /** The viewer posted this offer: show its controls instead of Hire. */
  own: boolean;
  busy: boolean;
  onHire?: (offer: MarketOffer) => void;
  onSetStatus?: (offer: MarketOffer, status: MarketOfferStatus) => void;
}

export default function OfferCard({ offer, own, busy, onHire, onSetStatus }: Props) {
  const { t } = useTranslation();
  const navigation = useNavigation<NativeStackNavigationProp<AppParamList>>();
  const status = !own ? null
    : offer.status === 'paused' ? t('commonsOffers.statusPaused')
    : offer.status === 'withdrawn' ? t('commonsOffers.statusWithdrawn')
    : null;
  return (
    <WorkCard
      title={offer.title}
      posterWalletId={offer.poster_wallet_id}
      posterKind={offer.posted_by_type}
      money={offerMoney(offer)}
      status={status}
      onOpen={() => navigation.navigate('CommonsProfile', { walletId: offer.poster_wallet_id })}
    >
      {own ? (
        offer.status !== 'withdrawn' ? (
          <View style={styles.buttonRow}>
            {busy ? <ActivityIndicator color={COLORS.primaryLight} /> : (
              <>
                <ActionTouchable
                  style={styles.secondaryButton}
                  onPress={() => onSetStatus?.(offer, offer.status === 'open' ? 'paused' : 'open')}
                  accessibilityRole="button"
                >
                  <Text style={styles.secondaryButtonText}>
                    {offer.status === 'open' ? t('commonsOffers.pause') : t('commonsOffers.reopen')}
                  </Text>
                </ActionTouchable>
                <ActionTouchable
                  style={styles.secondaryButton}
                  onPress={() => onSetStatus?.(offer, 'withdrawn')}
                  accessibilityRole="button"
                >
                  <Text style={styles.withdrawText}>{t('commonsOffers.withdraw')}</Text>
                </ActionTouchable>
              </>
            )}
          </View>
        ) : null
      ) : offer.status === 'open' ? (
        <CardAction label={t('work.hire')} sub={t('overhaul.paidWhenDone')} onPress={() => onHire?.(offer)} busy={busy} />
      ) : null}
    </WorkCard>
  );
}

const styles = StyleSheet.create({
  buttonRow: { flexDirection: 'row', gap: SPACING.s, minHeight: 40, alignItems: 'center' },
  secondaryButton: {
    paddingHorizontal: SPACING.m, minHeight: 40, justifyContent: 'center', borderRadius: BORDER_RADIUS.round,
    borderWidth: 1, borderColor: COLORS.border,
  },
  secondaryButtonText: { color: COLORS.text, fontSize: 13, fontWeight: '600' },
  withdrawText: { color: COLORS.warning, fontSize: 13, fontWeight: '600' },
});
