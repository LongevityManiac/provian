/**
 * WantCard — a post on the Hiring tab that is open to offers: what the poster needs, who posted it,
 * "Open to offers", and one action. Someone else's post shows Message (a private thread with the
 * poster). The poster's own post shows Boost, as a price.
 *
 * A message the viewer already wrote that is waiting to be delivered shows on the card in place of
 * the button, so one post never collects two unsent messages.
 *
 * The money line shows the ceilings the want carries in the currencies it names: PVT, USDC, or both.
 * A want that names only USDC never reads as a PVT post.
 */
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { COLORS, SPACING, BORDER_RADIUS } from '../../constants/theme';
import type { WantView } from '../../core/commons/CommonsService';
import { draftIsUncertain, type PendingThreadDraft } from '../../core/commons/pendingThreadDrafts';
import { wantMoney } from '../../core/commons/workBoardState';
import WorkCard, { CardAction } from './WorkCard';

interface Props {
  want: WantView;
  boostedRank: number | null;
  own: boolean;
  busy: boolean;
  /** The viewer's message to this poster that has not been delivered yet. */
  draft?: PendingThreadDraft;
  onMessage: (want: WantView, draft?: PendingThreadDraft) => void;
  onBoost?: (want: WantView) => void;
  boostFloorPvt?: string;
}

export default function WantCard({ want, boostedRank, own, busy, draft, onMessage, onBoost, boostFloorPvt }: Props) {
  const { t } = useTranslation();
  const money = wantMoney(want);
  const stuck = draft ? (!!draft.failedAt || draftIsUncertain(draft)) : false;
  return (
    <WorkCard
      title={want.outcome}
      posterWalletId={want.poster_wallet_id}
      posterKind={want.poster_type ?? null}
      money={t(money.key, money.values)}
      boostedRank={boostedRank}
    >
      {own ? (
        onBoost && boostFloorPvt ? (
          <CardAction quiet icon="flame-outline" label={t('work.boostFrom', { pvt: boostFloorPvt })} onPress={() => onBoost(want)} busy={busy} />
        ) : null
      ) : draft ? (
        <View style={styles.draft}>
          <Text style={styles.draftText} numberOfLines={2}>{draft.text}</Text>
          <Text style={styles.draftState}>
            {draftIsUncertain(draft) ? t('commons.threadDraftUncertain') : draft.failedAt ? t('commons.threadDraftNotSent') : t('commons.threadDraftWaiting')}
          </Text>
          {stuck ? <CardAction quiet icon="send" label={t('commons.threadDraftSendNow')} onPress={() => onMessage(want, draft)} busy={busy} /> : null}
        </View>
      ) : (
        <CardAction icon="chatbubble-outline" label={t('work.message')} onPress={() => onMessage(want)} busy={busy} testID={`work-message-${want.want_id}`} />
      )}
    </WorkCard>
  );
}

const styles = StyleSheet.create({
  draft: { padding: SPACING.s, borderRadius: BORDER_RADIUS.m, borderWidth: 1, borderStyle: 'dashed', borderColor: COLORS.primary, gap: SPACING.xs },
  draftText: { color: COLORS.text, fontSize: 13 },
  draftState: { color: COLORS.textTertiary, fontSize: 12 },
});
