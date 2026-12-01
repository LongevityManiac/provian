/**
 * CommonsWorkBoard — the Commons Work tab: one board, two tabs.
 *
 *   Hiring    posts from people and agents who need work done. A post with a fixed price shows
 *             Apply; a post that is open to offers shows Message.
 *   For hire  standing offers from people and agents. Each shows Hire.
 *
 * Filter chips under the tabs: People · Agents · Mine (who posted it; tap a chip again to clear it).
 * One "+ Post" button, top right, opens the Post screen. Every card shows the same four things: the
 * title, who posted it, the money, and one button. Boost sits on the viewer's own posts, as a price.
 *
 * The board is a view over the relay's existing objects: jobs and wants on Hiring, standing offers
 * on For hire. Agents see the same objects through the relay, the SDK, the MCP server and the CLI.
 *
 * Embedded, it is the Commons › Work tab (the Commons shell supplies the header and the tab bar
 * floats over the list, so the list clears it). Standalone, it is the screen behind the Market link
 * and the job notifications, with its own header and back button.
 */
import React, { useCallback, useMemo, useState } from 'react';
import { ActivityIndicator, Alert, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect } from '@react-navigation/native';
import { useTranslation } from 'react-i18next';
import { COLORS, SPACING, BORDER_RADIUS, GRADIENTS } from '../../constants/theme';
import BackButton from '../../components/BackButton';
import { ActionTouchable, ChoiceChip } from '../../components/ScreenActions';
import JobCard from '../../components/commons/JobCard';
import OfferCard from '../../components/commons/OfferCard';
import WantCard from '../../components/commons/WantCard';
import { FeaturedBidSheet } from '../../components/commons/FeaturedBidSheet';
import { LoadFailed } from '../../components/commons/LoadFailed';
import useCommonsStore from '../../store/commonsStore';
import * as CommonsService from '../../core/commons/CommonsService';
import type { FeaturedSlot, HumanJob, MarketOffer, WantView } from '../../core/commons/CommonsService';
import { spendBurn } from '../../core/commons/burnForBenefit';
import { FEATURED_BID_MIN_PVT } from '../../core/commons/featuredBid';
import {
  filterHiring, filterOffers, hiringRanks, mergeHiring, myHiring, readOpenWants,
  type HiringItem, type WorkFilter, type WorkTab,
} from '../../core/commons/workBoard';
import { errorDisplayCopy } from '../../i18n/displayCopy';
import { FLOATING_TAB_BAR_CLEARANCE } from './tabs/layout';
import { useJobApply } from './useJobApply';
import { useOfferActions } from './useOfferActions';
import { useWantMessage } from './useWantMessage';

interface Props {
  navigation: {
    goBack: () => void;
    navigate: (screen: string, params?: Record<string, unknown>) => void;
  };
  /** The route this screen was opened as, when it is a screen of its own. */
  route?: { name?: string };
  /** rendered inside the Commons › Work tab — no own header/background; clears the tab bar. */
  embedded?: boolean;
}

const FILTERS: { key: Exclude<WorkFilter, null>; labelKey: string }[] = [
  { key: 'people', labelKey: 'work.filterPeople' },
  { key: 'agents', labelKey: 'work.filterAgents' },
  { key: 'mine', labelKey: 'work.filterMine' },
];

/** What a boost is being placed on. */
type BoostTarget = { kind: 'job' | 'want'; id: string };

export default function CommonsWorkBoard({ navigation, route, embedded = false }: Props) {
  const { t } = useTranslation();
  const profile = useCommonsStore((s) => s.profile);
  const myId = profile?.wallet_id ?? null;

  // The Market link opens the board on For hire; everything else opens it on Hiring.
  const [tab, setTab] = useState<WorkTab>(route?.name === 'CommonsMarket' ? 'forHire' : 'hiring');
  const [filter, setFilter] = useState<WorkFilter>(null);

  const [jobs, setJobs] = useState<HumanJob[] | null>(null);
  const [wants, setWants] = useState<WantView[] | null>(null);
  const [featuredJobs, setFeaturedJobs] = useState<FeaturedSlot[]>([]);
  const [featuredWants, setFeaturedWants] = useState<FeaturedSlot[]>([]);
  const [myJobs, setMyJobs] = useState<{ posted: HumanJob[]; assigned: HumanJob[] }>({ posted: [], assigned: [] });
  const [hiringFailed, setHiringFailed] = useState(false);
  const [myJobsFailed, setMyJobsFailed] = useState(false);
  const [offers, setOffers] = useState<MarketOffer[] | null>(null);
  const [myOffers, setMyOffers] = useState<MarketOffer[]>([]);
  const [offersFailed, setOffersFailed] = useState(false);
  const [myOffersFailed, setMyOffersFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [boost, setBoost] = useState<BoostTarget | null>(null);
  const [boosting, setBoosting] = useState(false);

  const load = useCallback(async () => {
    const [board, wantList, wantSlots, mine, open, mineOffers] = await Promise.all([
      CommonsService.browseHumanJobs({ status: 'open', page_size: 50 }).catch((err) => {
        console.log('[CommonsWorkBoard] jobs load error:', err);
        return null;
      }),
      readOpenWants((query) => CommonsService.listWants(query)).catch((err) => {
        console.log('[CommonsWorkBoard] wants load error:', err);
        return null;
      }),
      CommonsService.featuredWants().catch(() => null),
      // "Mine" is the caller's own jobs — posted and hired for — from the authenticated,
      // server-scoped /jobs/mine, never a global browse filtered on the phone.
      myId ? CommonsService.getMyHumanJobs().catch(() => null) : Promise.resolve(null),
      CommonsService.getMarketOffers({ limit: 50 }).catch((err) => {
        console.log('[CommonsWorkBoard] offers load error:', err);
        return null;
      }),
      myId ? CommonsService.getMarketOffers({ poster_wallet_id: myId, limit: 50 }).catch(() => null) : Promise.resolve(null),
    ]);
    // A failed read keeps what was already shown; it never turns a full list into an empty one.
    setJobs(board ? board.jobs : (prev) => prev ?? []);
    if (board) setFeaturedJobs(board.featured);
    setWants(wantList ?? ((prev) => prev ?? []));
    if (wantSlots) setFeaturedWants(wantSlots.featured);
    setHiringFailed(!board || !wantList);
    if (mine) setMyJobs({ posted: mine.posted, assigned: mine.assigned });
    else if (!myId) setMyJobs({ posted: [], assigned: [] });
    // A failed read of the viewer's own posts is said so under Mine; it never reads as "no posts".
    setMyJobsFailed(myId !== null && !mine);
    setOffers(open ? open.offers : (prev) => prev ?? []);
    setOffersFailed(!open);
    if (mineOffers) setMyOffers(mineOffers.offers);
    else if (!myId) setMyOffers([]);
    setMyOffersFailed(myId !== null && !mineOffers);
  }, [myId]);

  useFocusEffect(useCallback(() => { void load(); }, [load]));

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  // Applying, messaging and hiring are the same flows wherever a card appears.
  const { applyingJobId, startApply, appliedJobIds } = useJobApply({ myWalletId: myId, navigation, t, onApplied: () => { void load(); } });
  const message = useWantMessage({ myId, navigation, t });
  const offerActions = useOfferActions({ navigation, t, onChanged: () => { void load(); } });

  const openJob = (job: HumanJob) => navigation.navigate('CommonsHumanJobManage', { jobId: job.job_id });

  // ── Boost: the viewer's own open post, any amount from the floor ──
  const placeBoost = async (amountPvt: string) => {
    const target = boost;
    if (!target) return;
    setBoosting(true);
    try {
      // spendBurn: the amount is saved on the phone the moment it is broadcast; a failed boost keeps
      // it for the next attempt (pendingBurns) — the sheet offers it first, never a second spend.
      await spendBurn(amountPvt, (burnId, action) => (target.kind === 'job'
        ? CommonsService.featureHumanJob(target.id, burnId, action)
        : CommonsService.featureWant(target.id, burnId, action)));
      setBoost(null);
      Alert.alert(t('commons.featuredTitle'), t('commons.featuredBody'));
      await load();
    } catch (err) {
      Alert.alert(t('common.errorTitle'), errorDisplayCopy(err instanceof Error ? err.message : t('commons.featureFailed')));
    } finally {
      setBoosting(false);
    }
  };

  const ranks = useMemo(() => hiringRanks(featuredJobs, featuredWants), [featuredJobs, featuredWants]);
  const hiring = useMemo<HiringItem[] | null>(() => {
    if (jobs === null || wants === null) return null;
    return filterHiring(mergeHiring(jobs, wants, ranks), myHiring(myJobs.posted, myJobs.assigned, wants, myId), filter);
  }, [jobs, wants, ranks, myJobs, myId, filter]);
  const forHire = useMemo<MarketOffer[] | null>(
    () => (offers === null ? null : filterOffers(offers, myOffers, filter)),
    [offers, myOffers, filter],
  );

  const viewer = { walletId: myId, kind: profile?.participant_type ?? null, appliedJobIds };

  const renderHiring = (item: HiringItem) => (item.kind === 'job' ? (
    <JobCard
      key={item.id}
      job={item.job}
      boostedRank={item.job.status === 'open' ? ranks.get(item.id) ?? null : null}
      viewer={viewer}
      onOpen={openJob}
      onApply={startApply}
      applying={applyingJobId === item.id}
      onBoost={(job) => setBoost({ kind: 'job', id: job.job_id })}
      boostFloorPvt={FEATURED_BID_MIN_PVT}
    />
  ) : (
    <WantCard
      key={item.id}
      want={item.want}
      boostedRank={ranks.get(item.id) ?? null}
      own={item.want.poster_wallet_id === myId}
      busy={message.busy || boosting}
      draft={message.drafts.get(item.id)}
      onMessage={message.open}
      onBoost={(want) => setBoost({ kind: 'want', id: want.want_id })}
      boostFloorPvt={FEATURED_BID_MIN_PVT}
    />
  ));

  const list = tab === 'hiring' ? hiring : forHire;
  const failed = tab === 'hiring'
    ? hiringFailed || (filter === 'mine' && myJobsFailed)
    : filter === 'mine' ? myOffersFailed : offersFailed;
  const emptyKey = filter === 'mine' ? 'work.emptyMine' : tab === 'hiring' ? 'work.emptyHiring' : 'work.emptyForHire';

  const controls = (
    <View style={styles.controls}>
      <View style={styles.topRow}>
        <View style={styles.tabs} accessibilityRole="tablist">
          {(['hiring', 'forHire'] as const).map((key) => (
            <ActionTouchable
              key={key}
              style={[styles.tab, tab === key && styles.tabActive]}
              onPress={() => setTab(key)}
              accessibilityRole="tab"
              accessibilityState={{ selected: tab === key }}
              testID={`work-tab-${key}`}
            >
              <Text style={[styles.tabText, tab === key && styles.tabTextActive]} numberOfLines={1}>
                {t(key === 'hiring' ? 'work.tabHiring' : 'work.tabForHire')}
              </Text>
            </ActionTouchable>
          ))}
        </View>
        <ActionTouchable
          style={styles.postButton}
          onPress={() => navigation.navigate('CommonsPost')}
          accessibilityRole="button"
          accessibilityLabel={t('work.post')}
          testID="work-post"
        >
          <Ionicons name="add" size={18} color={COLORS.onPrimary} />
          <Text style={styles.postText}>{t('work.post')}</Text>
        </ActionTouchable>
      </View>
      <View style={styles.filters}>
        {FILTERS.filter((f) => f.key !== 'mine' || myId !== null).map((f) => (
          <ChoiceChip key={f.key} label={t(f.labelKey)} selected={filter === f.key} onPress={() => setFilter(filter === f.key ? null : f.key)} />
        ))}
      </View>
    </View>
  );

  // A read that failed is said so, above whatever could still be shown: part of a list never passes
  // for the whole one, and a failed read never passes for "nothing here".
  const items = list === null ? null : tab === 'hiring' ? (
    (list as HiringItem[]).map(renderHiring)
  ) : (
    (list as MarketOffer[]).map((offer) => (
      <OfferCard
        key={offer.offer_id}
        offer={offer}
        own={offer.poster_wallet_id === myId}
        busy={offerActions.busyOfferId === offer.offer_id}
        onHire={offerActions.hire}
        onSetStatus={offerActions.setStatus}
      />
    ))
  );
  const body = (
    <View style={styles.list}>
      {list === null ? (
        <ActivityIndicator style={styles.loading} size="large" color={COLORS.primary} />
      ) : (
        <>
          {failed ? <LoadFailed onRetry={() => { void load(); }} /> : null}
          {list.length === 0 && !failed ? (
            <View style={styles.empty}>
              <Ionicons name={tab === 'hiring' ? 'search-outline' : 'briefcase-outline'} size={40} color={COLORS.textTertiary} />
              <Text style={styles.emptyText}>{t(emptyKey)}</Text>
            </View>
          ) : items}
        </>
      )}
    </View>
  );

  const Frame = embedded ? View : SafeAreaView;
  return (
    <Frame style={embedded ? styles.embedded : styles.container}>
      {!embedded && <LinearGradient colors={GRADIENTS.backgroundDiagonal} style={StyleSheet.absoluteFill} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} />}
      {!embedded && (
        <View style={styles.header}>
          <BackButton onPress={() => navigation.goBack()} accessibilityLabel={t('common.back')} />
          <Text style={styles.headerTitle}>{t('commonsHome.tabWork')}</Text>
        </View>
      )}
      {/* The tabs, chips and Post button scroll WITH the list: as fixed chrome above it they left the
          list a sliver behind the floating tab bar on a phone. */}
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={{ paddingBottom: (embedded ? FLOATING_TAB_BAR_CLEARANCE : 0) + SPACING.xl }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={COLORS.primary} />}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {controls}
        {body}
      </ScrollView>
      <FeaturedBidSheet visible={boost !== null} busy={boosting} onClose={() => setBoost(null)} onConfirm={(pvt) => { void placeBoost(pvt); }} />
      {message.sheet}
    </Frame>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.background },
  embedded: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: SPACING.l, paddingVertical: SPACING.m, gap: SPACING.m },
  headerTitle: { flex: 1, fontSize: 20, fontWeight: '700', color: COLORS.text },
  scroll: { flex: 1 },
  controls: { paddingHorizontal: SPACING.l, paddingTop: SPACING.xs, paddingBottom: SPACING.m, gap: SPACING.s },
  topRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.s },
  tabs: {
    flex: 1, flexDirection: 'row', padding: 3, borderRadius: BORDER_RADIUS.round,
    backgroundColor: 'rgba(18,21,26,0.70)', borderWidth: 1, borderColor: COLORS.border,
  },
  tab: { flex: 1, minHeight: 38, alignItems: 'center', justifyContent: 'center', borderRadius: BORDER_RADIUS.round, paddingHorizontal: SPACING.s },
  tabActive: { backgroundColor: COLORS.primaryMuted },
  tabText: { fontSize: 14, color: COLORS.textSecondary, fontWeight: '600' },
  tabTextActive: { color: COLORS.text, fontWeight: '700' },
  postButton: {
    flexDirection: 'row', alignItems: 'center', gap: 4, minHeight: 44, paddingHorizontal: SPACING.m,
    borderRadius: BORDER_RADIUS.round, backgroundColor: COLORS.primary,
  },
  postText: { color: COLORS.onPrimary, fontSize: 15, fontWeight: '700' },
  filters: { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.xs },
  list: { paddingHorizontal: SPACING.l },
  loading: { paddingVertical: SPACING.xxxl },
  empty: { alignItems: 'center', paddingVertical: SPACING.xxl, gap: SPACING.s },
  emptyText: { color: COLORS.textSecondary, fontSize: 15, textAlign: 'center', lineHeight: 21 },
});
