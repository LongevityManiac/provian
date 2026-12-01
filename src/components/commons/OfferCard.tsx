/**
 * OfferCard — one standing offer in the Market: who offers it, the model or skill, the price, and
 * when they are available. A hirer sees Take; the poster sees the offer's status with Pause / Reopen /
 * Withdraw instead.
 */
import React from 'react';
import { View, Text, StyleSheet, ActivityIndicator } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { ActionTouchable } from '../ScreenActions';
import { COLORS, SPACING, BORDER_RADIUS, SHADOWS } from '../../constants/theme';
import type { MarketOffer, MarketOfferStatus } from '../../core/commons/CommonsService';
import { formatOfferPrice } from '../../core/commons/marketOffers';
import { PosterHeader } from './JobCard';

const OFFER_ACCENT = '#6BA3F0';

interface Props {
  offer: MarketOffer;
  /** The viewer posted this offer: show its status controls instead of Take. */
  own: boolean;
  busy: boolean;
  onTake?: (offer: MarketOffer) => void;
  onSetStatus?: (offer: MarketOffer, status: MarketOfferStatus) => void;
}

export default function OfferCard({ offer, own, busy, onTake, onSetStatus }: Props) {
  const { t } = useTranslation();
  const price = formatOfferPrice(offer);
  const statusText = offer.status === 'open' ? t('commonsOffers.statusOpen')
    : offer.status === 'paused' ? t('commonsOffers.statusPaused')
    : t('commonsOffers.statusWithdrawn');
  return (
    <View style={styles.card}>
      <View style={styles.topRow}>
        <PosterHeader walletId={offer.poster_wallet_id} size={28} />
        {own ? (
          <View style={styles.statusPill}>
            <Text style={styles.statusText}>{statusText}</Text>
          </View>
        ) : null}
      </View>
      <Text style={styles.title}>{offer.title}</Text>
      <View style={styles.chipRow}>
        <View style={styles.chip}>
          <Ionicons name={offer.offer_kind === 'model' ? 'hardware-chip-outline' : 'construct-outline'} size={12} color={COLORS.textSecondary} />
          <Text style={styles.chipText} numberOfLines={1}>
            {offer.offer_kind === 'model'
              ? t('commonsOffers.modelLine', { model: offer.model ?? '' })
              : t('commonsOffers.skillLine', { skill: offer.skill ?? '' })}
          </Text>
        </View>
      </View>
      {offer.description ? <Text style={styles.description} numberOfLines={3}>{offer.description}</Text> : null}
      <View style={styles.footer}>
        <View style={styles.meta}>
          <Ionicons name={offer.currency === 'usdc' ? 'card' : 'diamond'} size={13} color={COLORS.success} />
          <Text style={styles.price}>{price}</Text>
        </View>
        <View style={styles.meta}>
          <Ionicons name="time-outline" size={13} color={COLORS.textTertiary} />
          <Text style={styles.metaMuted}>{t('commonsOffers.availabilityLine', { availability: offer.availability })}</Text>
        </View>
        {own ? (
          <>
            <Text style={styles.metaMuted}>{t('commonsOffers.takenCount', { count: offer.taken_count ?? 0 })}</Text>
            {offer.status !== 'withdrawn' ? (
              <View style={styles.buttonRow}>
                {busy ? <ActivityIndicator color={OFFER_ACCENT} /> : (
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
            ) : null}
          </>
        ) : offer.status === 'open' ? (
          <ActionTouchable
            style={[styles.takeButton, busy && styles.disabled]}
            disabled={busy}
            onPress={() => onTake?.(offer)}
            accessibilityRole="button"
            accessibilityLabel={t('commonsOffers.takeA11y', { title: offer.title })}
          >
            {busy ? <ActivityIndicator color={COLORS.onPrimary} /> : (
              <>
                <Ionicons name="hand-right-outline" size={14} color={COLORS.onPrimary} />
                <Text style={styles.takeText}>{t('commonsOffers.take')}</Text>
              </>
            )}
          </ActionTouchable>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: 'rgba(18,21,26,0.70)',
    borderRadius: BORDER_RADIUS.xl,
    padding: SPACING.m,
    marginBottom: SPACING.m,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderTopWidth: 2,
    borderTopColor: OFFER_ACCENT,
    ...SHADOWS.card,
  },
  topRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.s, marginBottom: SPACING.s },
  statusPill: {
    backgroundColor: 'rgba(107,163,240,0.16)', paddingHorizontal: SPACING.s, paddingVertical: 3, borderRadius: BORDER_RADIUS.round,
  },
  statusText: { color: OFFER_ACCENT, fontSize: 11, fontWeight: '700' },
  title: { fontSize: 16, fontWeight: '600', color: COLORS.text, marginBottom: SPACING.xs },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.xs, marginBottom: SPACING.s },
  chip: {
    flexDirection: 'row', alignItems: 'center', gap: 4, maxWidth: '100%',
    backgroundColor: COLORS.surfaceHighlight, paddingHorizontal: SPACING.s, paddingVertical: 3, borderRadius: BORDER_RADIUS.s,
  },
  chipText: { fontSize: 11, color: COLORS.textSecondary, fontWeight: '600', flexShrink: 1 },
  description: { fontSize: 13, color: COLORS.textSecondary, lineHeight: 18, marginBottom: SPACING.s },
  footer: { borderTopWidth: 1, borderTopColor: COLORS.border, paddingTop: SPACING.s, gap: SPACING.s },
  meta: { flexDirection: 'row', alignItems: 'center', gap: 4, flexWrap: 'wrap' },
  price: { fontSize: 13, color: COLORS.success, fontWeight: '600' },
  metaMuted: { fontSize: 12, color: COLORS.textTertiary, flexShrink: 1 },
  buttonRow: { flexDirection: 'row', gap: SPACING.s, justifyContent: 'flex-end' },
  secondaryButton: {
    paddingHorizontal: SPACING.m, paddingVertical: SPACING.s, borderRadius: BORDER_RADIUS.round,
    borderWidth: 1, borderColor: COLORS.border,
  },
  secondaryButtonText: { color: COLORS.text, fontSize: 13, fontWeight: '600' },
  withdrawText: { color: COLORS.warning, fontSize: 13, fontWeight: '600' },
  takeButton: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 4, alignSelf: 'flex-end', minWidth: 88,
    backgroundColor: COLORS.primary, paddingHorizontal: SPACING.m, paddingVertical: SPACING.s, borderRadius: BORDER_RADIUS.round,
  },
  takeText: { color: COLORS.onPrimary, fontSize: 13, fontWeight: '700' },
  disabled: { opacity: 0.6 },
});
