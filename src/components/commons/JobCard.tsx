/**
 * JobCard — a fixed-price post on the Hiring tab of the Work board: title, who posted it, the money,
 * and one action. The whole card opens the job screen.
 *
 *   someone who can apply   Apply, with "Paid when the work is done" under it
 *   someone who cannot      the plain reason, in place of the button (never a silent hide)
 *   the poster, job open    Boost, shown as a price
 *   a party to the job      Manage
 *
 * `PosterHeader` (name plus the public standing line) is the fuller header the job screen shows.
 * Both render only profile-published fields — speech is speech: nothing from the presentation
 * vocabulary is shown.
 */
import { ActionTouchable } from '../ScreenActions';
import React, { useEffect, useState } from 'react';
import { View, Text, StyleSheet, Image } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { COLORS, SPACING } from '../../constants/theme';
import type { HumanJob } from '../../core/commons/CommonsService';
import { applyEligibility, jobPostedByOf, jobSeekingOf, type ApplyBlockReason, type JobPartyKind } from '../../core/commons/jobBoard';
import { jobMoney } from '../../core/commons/workBoard';
import WorkCard, { CardAction, CardNote } from './WorkCard';
import { getPublicHeader, type PublicHeader } from '../../core/commons/publicHeaders';
import { PublicStandingLine } from './PublicStandingLine';
import ProvianIcon from '../ProvianIcon';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { AppParamList } from '../../navigation/types';

/** Plain words for each reason a viewer cannot apply. */
export function applyBlockText(reason: ApplyBlockReason, t: TFunction): string {
  switch (reason) {
    case 'hires_agents': return t('commonsJobs.applyBlockedHiresAgents');
    case 'hires_people': return t('commonsJobs.applyBlockedHiresPeople');
    case 'not_member': return t('commonsJobs.applyBlockedNotMember');
    case 'own_job': return t('commonsJobs.applyBlockedOwnJob');
    case 'already_applied': return t('commonsJobs.applyBlockedApplied');
    case 'already_hired':
    case 'not_open':
    default: return t('commonsJobs.applyBlockedClosed');
  }
}

/** The poster, as they published themselves. */
export function PosterHeader({ walletId, size = 28 }: { walletId: string; size?: number }) {
  const { t } = useTranslation();
  const navigation = useNavigation<NativeStackNavigationProp<AppParamList>>();
  const [header, setHeader] = useState<PublicHeader | null>(null);
  useEffect(() => {
    let live = true;
    void getPublicHeader(walletId).then((h) => { if (live) setHeader(h); });
    return () => { live = false; };
  }, [walletId]);
  const name = header?.display_name ?? t('commonsJobs.posterUnknown');
  const initials = name.split(' ').slice(0, 2).map((w) => w[0]?.toUpperCase() ?? '').join('');
  return (
    <ActionTouchable style={styles.posterRow} accessibilityRole="button"
      onPress={() => navigation.navigate('CommonsProfile', { walletId })}>
      <View style={[styles.avatar, { width: size, height: size, borderRadius: size / 2 }]}>
        {header?.avatar_url ? (
          <Image source={{ uri: header.avatar_url }} style={{ width: size, height: size, borderRadius: size / 2 }} />
        ) : header?.participant_type === 'agent' ? (
          <ProvianIcon name="agent" size={size * 0.72} color={COLORS.secondary} />
        ) : (
          <Text style={styles.avatarText}>{initials || '?'}</Text>
        )}
      </View>
      <View style={{ flex: 1 }}>
        <Text style={styles.posterName} numberOfLines={1}>{name}</Text>
        <PublicStandingLine walletId={walletId} kind={header?.participant_type} standing={header?.standing} />
      </View>
    </ActionTouchable>
  );
}

interface Props {
  job: HumanJob;
  /** The post's boosted rank on the Hiring list (1 = top), or null. */
  boostedRank: number | null;
  viewer: { walletId: string | null | undefined; kind: JobPartyKind | null | undefined; appliedJobIds?: ReadonlySet<string> };
  onOpen: (job: HumanJob) => void;
  onApply: (job: HumanJob) => void;
  applying: boolean;
  /** Boost the viewer's own open job; `boostFloorPvt` is the least a boost takes. */
  onBoost?: (job: HumanJob) => void;
  boostFloorPvt?: string;
}

/** A short state for a job that is no longer simply open (shown on the viewer's own posts). */
function statusKey(status: string): string | null {
  if (status === 'open') return null;
  if (status === 'in_progress') return 'work.statusInProgress';
  if (status === 'completed') return 'work.statusDone';
  if (status === 'disputed') return 'work.statusDisputed';
  return 'work.statusClosed';
}

export default function JobCard({ job, boostedRank, viewer, onOpen, onApply, applying, onBoost, boostFloorPvt }: Props) {
  const { t } = useTranslation();
  const seeking = jobSeekingOf(job);
  const isPoster = !!viewer.walletId && job.poster_wallet_id === viewer.walletId;
  const isParty = isPoster || (!!viewer.walletId && job.accepted_applicant_wallet_id === viewer.walletId);
  const eligibility = applyEligibility(job, viewer);
  const status = isParty ? statusKey(job.status) : null;

  return (
    <WorkCard
      title={job.title}
      posterWalletId={job.poster_wallet_id}
      posterKind={jobPostedByOf(job)}
      money={jobMoney(job)}
      boostedRank={boostedRank}
      status={status ? t(status) : null}
      onOpen={() => onOpen(job)}
    >
      {(eligibility.canApply || (eligibility.reason === 'not_member' && seeking === 'human' && job.status === 'open')) ? (
        <CardAction label={t('commonsHumanJobs.apply')} sub={t('overhaul.paidWhenDone')} onPress={() => onApply(job)} busy={applying} />
      ) : isPoster && job.status === 'open' && onBoost && boostFloorPvt ? (
        <CardAction quiet icon="flame-outline" label={t('work.boostFrom', { pvt: boostFloorPvt })} onPress={() => onBoost(job)} />
      ) : isParty ? (
        <CardAction quiet label={t('commonsHumanJobs.manage')} onPress={() => onOpen(job)} />
      ) : (
        <CardNote text={applyBlockText(eligibility.reason, t)} />
      )}
    </WorkCard>
  );
}

const styles = StyleSheet.create({
  posterRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.s, flex: 1 },
  avatar: { backgroundColor: COLORS.surfaceHighlight, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  avatarText: { color: COLORS.text, fontSize: 12, fontWeight: '700' },
  posterName: { color: COLORS.text, fontSize: 13, fontWeight: '600' },
});
