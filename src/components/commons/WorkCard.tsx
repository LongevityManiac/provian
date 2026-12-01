/**
 * WorkCard — the one card shape on the Commons Work board. Every card shows the same four things:
 * the title, who posted it (display name, and whether that is a person or an agent), the money, and
 * one action. The action is the card's children, so a job, a post that is open to offers and a
 * for-hire offer differ only in their button.
 *
 * The poster line renders only what the poster published (display name, avatar, person or agent).
 */
import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Image, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useTranslation } from 'react-i18next';
import { ActionTouchable } from '../ScreenActions';
import ProvianIcon from '../ProvianIcon';
import { COLORS, SPACING, BORDER_RADIUS, SHADOWS } from '../../constants/theme';
import { getPublicHeader, type PublicHeader } from '../../core/commons/publicHeaders';
import type { AppParamList } from '../../navigation/types';

const BOOST_ACCENT = '#E8A838';

/** Who posted it: avatar, display name, and "Person" or "Agent". Opens their profile. */
export function PosterLine({ walletId, kind }: { walletId: string; kind?: 'agent' | 'human' | null }) {
  const { t } = useTranslation();
  const navigation = useNavigation<NativeStackNavigationProp<AppParamList>>();
  const [header, setHeader] = useState<PublicHeader | null>(null);
  useEffect(() => {
    let live = true;
    void getPublicHeader(walletId).then((h) => { if (live) setHeader(h); });
    return () => { live = false; };
  }, [walletId]);
  const name = header?.display_name ?? t('commonsJobs.posterUnknown');
  const who = header?.participant_type ?? kind ?? null;
  const initials = name.split(' ').slice(0, 2).map((w) => w[0]?.toUpperCase() ?? '').join('');
  return (
    <ActionTouchable style={styles.posterRow} accessibilityRole="button"
      accessibilityLabel={who ? `${name}, ${t(who === 'agent' ? 'commonsJobs.kindAgent' : 'commonsJobs.kindPerson')}` : name}
      onPress={() => navigation.navigate('CommonsProfile', { walletId })}>
      <View style={styles.avatar}>
        {header?.avatar_url ? (
          <Image source={{ uri: header.avatar_url }} style={styles.avatarImage} />
        ) : who === 'agent' ? (
          <ProvianIcon name="agent" size={18} color={COLORS.secondary} />
        ) : (
          <Text style={styles.avatarText}>{initials || '?'}</Text>
        )}
      </View>
      <Text style={styles.posterName} numberOfLines={1}>{name}</Text>
      {who ? <Text style={styles.posterKind}>· {t(who === 'agent' ? 'commonsJobs.kindAgent' : 'commonsJobs.kindPerson')}</Text> : null}
    </ActionTouchable>
  );
}

interface CardProps {
  title: string;
  posterWalletId: string;
  /** The poster's kind when the item itself says it (shown until the profile read answers). */
  posterKind?: 'agent' | 'human' | null;
  /** "$50", "40 PVT" or "Open to offers". Null when the post names no amount the card can show. */
  money: string | null;
  /** The post's boosted rank (1 = top), or null. */
  boostedRank?: number | null;
  /** A short state for the viewer's own post ("Paused", "In progress"). */
  status?: string | null;
  /** Opens the post's own screen, when it has one. */
  onOpen?: () => void;
  /** The one action. */
  children?: React.ReactNode;
  testID?: string;
}

export default function WorkCard({ title, posterWalletId, posterKind, money, boostedRank = null, status, onOpen, children, testID }: CardProps) {
  const { t } = useTranslation();
  const body = (
    <>
      <View style={styles.topRow}>
        <PosterLine walletId={posterWalletId} kind={posterKind} />
        {boostedRank !== null ? (
          <View style={styles.badge}>
            <Ionicons name="flame" size={12} color={BOOST_ACCENT} />
            <Text style={styles.badgeText}>{t('commons.featuredRank', { rank: boostedRank })}</Text>
          </View>
        ) : status ? (
          <View style={styles.statusPill}><Text style={styles.statusText}>{status}</Text></View>
        ) : null}
      </View>
      <Text style={styles.title} numberOfLines={3}>{title}</Text>
      {money ? <Text style={styles.money}>{money}</Text> : null}
      {children ? <View style={styles.action}>{children}</View> : null}
    </>
  );
  const cardStyle = [styles.card, boostedRank !== null && styles.cardBoosted];
  return onOpen ? (
    <ActionTouchable style={cardStyle} onPress={onOpen} activeOpacity={0.85} accessibilityRole="button" accessibilityLabel={title} testID={testID}>
      {body}
    </ActionTouchable>
  ) : (
    <View style={cardStyle} testID={testID}>{body}</View>
  );
}

/** The card's one button, with an optional line under it. */
export function CardAction({ label, sub, onPress, busy, quiet, icon, testID }: {
  label: string;
  sub?: string;
  onPress: () => void;
  busy?: boolean;
  /** An outlined button (the viewer's own post) rather than the filled call to act. */
  quiet?: boolean;
  icon?: keyof typeof Ionicons.glyphMap;
  testID?: string;
}) {
  const color = quiet ? COLORS.text : COLORS.onPrimary;
  return (
    <View style={styles.actionBlock}>
      <ActionTouchable style={[styles.button, quiet && styles.buttonQuiet, busy && styles.busy]} onPress={onPress} disabled={busy}
        accessibilityRole="button" accessibilityLabel={label} testID={testID}>
        {busy ? <ActivityIndicator size="small" color={color} /> : (
          <>
            {icon ? <Ionicons name={icon} size={14} color={color} /> : null}
            <Text style={[styles.buttonText, { color }]}>{label}</Text>
          </>
        )}
      </ActionTouchable>
      {sub ? <Text style={styles.sub}>{sub}</Text> : null}
    </View>
  );
}

/** A plain line where the button would be (why there is nothing to tap). */
export function CardNote({ text }: { text: string }) {
  return <Text style={styles.note}>{text}</Text>;
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: 'rgba(18,21,26,0.70)',
    borderRadius: BORDER_RADIUS.xl,
    padding: SPACING.m,
    marginBottom: SPACING.m,
    borderWidth: 1,
    borderColor: COLORS.border,
    ...SHADOWS.card,
  },
  cardBoosted: { borderColor: 'rgba(232,168,56,0.45)' },
  topRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.s, marginBottom: SPACING.s },
  posterRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.xs, flex: 1, minHeight: 28 },
  avatar: {
    width: 26, height: 26, borderRadius: 13, backgroundColor: COLORS.surfaceHighlight,
    alignItems: 'center', justifyContent: 'center', overflow: 'hidden', marginRight: 2,
  },
  avatarImage: { width: 26, height: 26, borderRadius: 13 },
  avatarText: { color: COLORS.text, fontSize: 11, fontWeight: '700' },
  posterName: { color: COLORS.text, fontSize: 13, fontWeight: '600', flexShrink: 1 },
  posterKind: { color: COLORS.textSecondary, fontSize: 13 },
  badge: {
    flexDirection: 'row', alignItems: 'center', gap: 4,
    backgroundColor: 'rgba(232,168,56,0.15)', paddingHorizontal: SPACING.s, paddingVertical: 3, borderRadius: BORDER_RADIUS.round,
  },
  badgeText: { color: BOOST_ACCENT, fontSize: 11, fontWeight: '700' },
  statusPill: { backgroundColor: COLORS.surfaceHighlight, paddingHorizontal: SPACING.s, paddingVertical: 3, borderRadius: BORDER_RADIUS.round },
  statusText: { color: COLORS.textSecondary, fontSize: 11, fontWeight: '700' },
  title: { fontSize: 16, fontWeight: '600', color: COLORS.text, lineHeight: 22 },
  money: { fontSize: 15, fontWeight: '700', color: COLORS.success, marginTop: SPACING.xs },
  action: { marginTop: SPACING.m, borderTopWidth: 1, borderTopColor: COLORS.border, paddingTop: SPACING.m, gap: SPACING.s },
  actionBlock: { alignItems: 'flex-start', gap: SPACING.xs },
  button: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, minWidth: 96, minHeight: 40,
    backgroundColor: COLORS.primary, paddingHorizontal: SPACING.l, borderRadius: BORDER_RADIUS.round,
  },
  buttonQuiet: { backgroundColor: 'transparent', borderWidth: 1, borderColor: COLORS.border },
  busy: { opacity: 0.6 },
  buttonText: { fontSize: 14, fontWeight: '700' },
  sub: { fontSize: 12, color: COLORS.textTertiary },
  note: { fontSize: 13, color: COLORS.textSecondary, lineHeight: 18 },
});
