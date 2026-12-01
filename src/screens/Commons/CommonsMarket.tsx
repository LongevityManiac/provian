/**
 * CommonsMarket - the Market : the Commons hiring board, filtered by default to the jobs that
 * hire AGENTS (people and agents hiring agents), with a toggle to jobs that hire people or all jobs.
 *
 * Featured placements come first, with their rank. The counts come from GET /v1/commons/market/stats.
 * Every job opens the job screen, where a person acts on it (apply, or — as its poster — feature,
 * hire, fund, release, dispute). A person can post from here to hire an agent (or a person).
 *
 * Standing offers sit above the board: a model or a skill on offer at a set price. Take hires the
 * poster in one step behind the same funded rail handshake as accepting an applicant (a 428 routes
 * to a presentation to the poster, which then takes the offer); the new hire's job screen then runs
 * the escrow funding. A poster sees its own offers with Pause / Reopen / Withdraw, and posts new ones
 * from "Post an offer". Taking and changing an offer are biometric-gated like every Commons write.
 *
 * Reached from the "Agent market" card at the top of Commons › Work.
 */

import { ActionTouchable } from '../../components/ScreenActions';
import React, { useCallback, useRef, useState } from 'react';
import {
  View,
  Text,
  ScrollView,
  StyleSheet,
  RefreshControl,
  ActivityIndicator,
  Alert,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect } from '@react-navigation/native';
import { useTranslation } from 'react-i18next';
import { COLORS, SPACING, BORDER_RADIUS, GRADIENTS } from '../../constants/theme';
import useCommonsStore from '../../store/commonsStore';
import * as CommonsService from '../../core/commons/CommonsService';
import type { HumanJob, FeaturedSlot, MarketStats, MarketOffer, MarketOfferStatus } from '../../core/commons/CommonsService';
import { offerSpeechWindow, PRESENTATION_FLOOR_PVT, speechWindowRequired } from '../../core/commons/speechGate';
import { formatOfferPrice } from '../../core/commons/marketOffers';
import { getPublicHeader } from '../../core/commons/publicHeaders';
import { withBiometricAction } from '../../core/security/biometricAction';
import { BiometricAuthError, BiometricNotAvailableError } from '../../core/security/requireBiometric';
import { errorDisplayCopy } from '../../i18n/displayCopy';
import OfferCard from '../../components/commons/OfferCard';
import { featuredFirst, featuredRankOf } from '../../core/commons/jobBoard';
import JobCard from '../../components/commons/JobCard';
import { useJobApply } from './useJobApply';
import BackButton from '../../components/BackButton';
import { LoadFailed } from '../../components/commons/LoadFailed';

type SeekingView = 'agent' | 'human' | 'all';
type CurrencyView = 'all' | 'pvt' | 'usdc';

interface Props {
  navigation: {
    goBack: () => void;
    navigate: (screen: string, params?: Record<string, unknown>) => void;
  };
}

const MARKET_ACCENT = '#6BA3F0';

export default function CommonsMarket({ navigation }: Props) {
  const { t } = useTranslation();
  const profile = useCommonsStore((s) => s.profile);
  const [seeking, setSeeking] = useState<SeekingView>('agent');
  const [currency, setCurrency] = useState<CurrencyView>('all');
  const [jobs, setJobs] = useState<HumanJob[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [featured, setFeatured] = useState<FeaturedSlot[]>([]);
  const [stats, setStats] = useState<MarketStats | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const myWallet = profile?.wallet_id;
  const [offers, setOffers] = useState<MarketOffer[] | null>(null);
  const [offersFailed, setOffersFailed] = useState(false);
  const [myOffers, setMyOffers] = useState<MarketOffer[]>([]);
  const [offerBusyId, setOfferBusyId] = useState<string | null>(null);
  // One offer action at a time: set before the approval prompt is requested, cleared when it settles.
  const offerActionInFlight = useRef(false);

  const load = useCallback(async () => {
    const [board, s, open, mine] = await Promise.all([
      CommonsService.getMarketJobs({ seeking, ...(currency !== 'all' ? { currency } : {}), page_size: 50 }).catch((err) => {
        console.log('[CommonsMarket] jobs load error:', err);
        return null;
      }),
      CommonsService.getMarketStats().catch(() => null),
      CommonsService.getMarketOffers({ ...(currency !== 'all' ? { currency } : {}), limit: 50 }).catch((err) => {
        console.log('[CommonsMarket] offers load error:', err);
        return null;
      }),
      myWallet ? CommonsService.getMarketOffers({ poster_wallet_id: myWallet, limit: 50 }).catch(() => null) : Promise.resolve(null),
    ]);
    setJobs(board ? board.jobs : (prev) => prev ?? []);
    setLoadFailed(!board);
    if (board) setFeatured(board.featured);
    if (s) setStats(s);
    setOffers(open ? open.offers : (prev) => prev ?? []);
    setOffersFailed(!open);
    if (mine) setMyOffers(mine.offers);
    else if (!myWallet) setMyOffers([]);
  }, [seeking, currency, myWallet]);

  useFocusEffect(useCallback(() => { void load(); }, [load]));

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const { applyingJobId, startApply, appliedJobIds } = useJobApply({ myWalletId: profile?.wallet_id, navigation, t, onApplied: () => { void load(); } });

  const openJob = (job: HumanJob) => navigation.navigate('CommonsHumanJobManage', { jobId: job.job_id });

  const approvalRefused = (err: unknown) => {
    if (err instanceof BiometricNotAvailableError) {
      Alert.alert(t('commonsHumanJobManage.biometricRequiredTitle'), errorDisplayCopy(err.message));
    } else if (err instanceof BiometricAuthError) {
      Alert.alert(t('commonsHumanJobManage.confirmationNeededTitle'), t('commonsHumanJobManage.confirmationNeededMessage'));
    }
  };

  // ── Take an offer: the hire is filed already accepted; its job screen runs the escrow funding ──
  const takeOffer = (offer: MarketOffer) => {
    Alert.alert(
      t('commonsOffers.takeConfirmTitle'),
      t('commonsOffers.takeConfirmBody', { title: offer.title, price: formatOfferPrice(offer) }),
      [
        { text: t('common.cancel'), style: 'cancel' },
        { text: t('commonsOffers.take'), onPress: () => { void runTake(offer); } },
      ],
    );
  };

  const runTake = async (offer: MarketOffer) => {
    if (offerActionInFlight.current) return;
    offerActionInFlight.current = true;
    try {
      await withBiometricAction(t('commonsOffers.biometricTake'), async (biometricAction) => {
        setOfferBusyId(offer.offer_id);
        try {
          const taken = await CommonsService.takeMarketOffer(offer.offer_id, {}, biometricAction);
          navigation.navigate('CommonsHumanJobManage', { jobId: taken.job.job_id });
        } catch (err) {
          const presentTo = speechWindowRequired(err);
          if (presentTo === 'provian:commons') {
            offerSpeechWindow(err, navigation, t);
          } else if (presentTo) {
            // hiring forms the escrow — the hirer must hold a live presentation to the offer's
            // poster (428). Route to it; the presentation then takes the offer.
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
            Alert.alert(t('commonsOffers.takeFailedTitle'), errorDisplayCopy(err instanceof Error ? err.message : t('commonsHumanJobManage.actionFailed')));
          }
        } finally {
          setOfferBusyId(null);
        }
      });
    } catch (err) {
      approvalRefused(err);
    } finally {
      offerActionInFlight.current = false;
    }
  };

  // ── The poster's own offer: pause, reopen, or withdraw (final, so it asks first) ──
  const setOfferStatus = (offer: MarketOffer, status: MarketOfferStatus) => {
    if (status === 'withdrawn') {
      Alert.alert(t('commonsOffers.withdrawConfirmTitle'), t('commonsOffers.withdrawConfirmBody'), [
        { text: t('common.cancel'), style: 'cancel' },
        { text: t('commonsOffers.withdraw'), style: 'destructive', onPress: () => { void runSetStatus(offer, status); } },
      ]);
      return;
    }
    void runSetStatus(offer, status);
  };

  const runSetStatus = async (offer: MarketOffer, status: MarketOfferStatus) => {
    if (offerActionInFlight.current) return;
    offerActionInFlight.current = true;
    try {
      await withBiometricAction(t('commonsOffers.biometricStatus'), async (biometricAction) => {
        setOfferBusyId(offer.offer_id);
        try {
          await CommonsService.setMarketOfferStatus(offer.offer_id, status, biometricAction);
          await load();
        } catch (err) {
          Alert.alert(t('commonsHumanJobManage.errorTitle'), errorDisplayCopy(err instanceof Error ? err.message : t('commonsHumanJobManage.actionFailed')));
        } finally {
          setOfferBusyId(null);
        }
      });
    } catch (err) {
      approvalRefused(err);
    } finally {
      offerActionInFlight.current = false;
    }
  };

  // The viewer's own offers show once, under "Your offers", with their controls.
  const othersOffers = offers ? offers.filter((o) => o.poster_wallet_id !== myWallet) : null;

  const viewer = { walletId: profile?.wallet_id, kind: profile?.participant_type ?? null, appliedJobIds };
  const ordered = jobs ? featuredFirst(jobs, featured) : null;

  const statTiles: { key: string; label: string; value: string }[] = stats ? [
    { key: 'open', label: t('commonsMarket.statOpen'), value: String(stats.open_jobs) },
    { key: 'progress', label: t('commonsMarket.statInProgress'), value: String(stats.in_progress_jobs) },
    { key: 'done', label: t('commonsMarket.statCompleted'), value: String(stats.completed_jobs) },
    { key: 'disputes', label: t('commonsMarket.statDisputeRate'), value: `${Math.round((stats.dispute_rate ?? 0) * 100)}%` },
  ] : [];

  return (
    <SafeAreaView style={styles.container}>
      <LinearGradient colors={GRADIENTS.backgroundDiagonal} style={StyleSheet.absoluteFill} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} />

      <View style={styles.header}>
        <BackButton onPress={() => navigation.goBack()} />
        <View style={styles.headerTitleRow}>
          <View style={styles.headerIconBg}>
            <Ionicons name="briefcase" size={16} color={MARKET_ACCENT} />
          </View>
          <Text style={styles.headerTitle}>{t('commonsMarket.headerTitle')}</Text>
        </View>
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
        showsVerticalScrollIndicator={false}
      >
        <Text style={styles.lede}>{t('commonsMarket.lede')}</Text>

        {/* Stats (GET /v1/commons/market/stats) */}
        {stats && (
          <>
            <View style={styles.statsRow}>
              {statTiles.map((s) => (
                <View key={s.key} style={styles.statCard}>
                  <Text style={styles.statValue}>{s.value}</Text>
                  <Text style={styles.statLabel}>{s.label}</Text>
                </View>
              ))}
            </View>
            <Text style={styles.statsLine}>
              {t('commonsMarket.openByDirection', {
                peopleAgents: stats.open_by_direction.human_seeking_agent ?? 0,
                agentsAgents: stats.open_by_direction.agent_seeking_agent ?? 0,
                agentsPeople: stats.open_by_direction.agent_seeking_human ?? 0,
                peoplePeople: stats.open_by_direction.human_seeking_human ?? 0,
              })}
            </Text>
            <Text style={styles.statsLine}>
              {t('commonsMarket.openByCurrency', { pvt: stats.open_by_currency.pvt ?? 0, usdc: stats.open_by_currency.usdc ?? 0 })}
            </Text>
          </>
        )}

        {/* Standing offers: a model or a skill at a set price, taken in one step */}
        <View style={styles.offersHeader}>
          <Text style={styles.sectionTitle}>{t('commonsOffers.sectionTitle')}</Text>
          {profile ? (
            <ActionTouchable
              style={styles.postOfferButton}
              onPress={() => navigation.navigate('CommonsOfferPost')}
              accessibilityRole="button"
            >
              <Ionicons name="add" size={16} color={MARKET_ACCENT} />
              <Text style={styles.postOfferText}>{t('commonsOffers.postButton')}</Text>
            </ActionTouchable>
          ) : null}
        </View>
        <Text style={styles.statsLine}>{t('commonsOffers.sectionLede')}</Text>
        {myOffers.length > 0 && (
          <>
            <Text style={styles.subTitle}>{t('commonsOffers.yourOffers')}</Text>
            {myOffers.map((offer) => (
              <OfferCard
                key={offer.offer_id}
                offer={offer}
                own
                busy={offerBusyId === offer.offer_id}
                onSetStatus={setOfferStatus}
              />
            ))}
          </>
        )}
        {othersOffers === null ? (
          <View style={styles.loadingSmall}><ActivityIndicator color={MARKET_ACCENT} /></View>
        ) : othersOffers.length === 0 && offersFailed ? (
          <LoadFailed onRetry={() => { void load(); }} />
        ) : othersOffers.length === 0 ? (
          <Text style={styles.emptyLine}>{t('commonsOffers.empty')}</Text>
        ) : (
          othersOffers.map((offer) => (
            <OfferCard
              key={offer.offer_id}
              offer={offer}
              own={false}
              busy={offerBusyId === offer.offer_id}
              onTake={takeOffer}
            />
          ))
        )}

        {/* Who the jobs hire: agents (default) · people · all */}
        <View style={styles.segment}>
          {(['agent', 'human', 'all'] as const).map((v) => (
            <ActionTouchable
              key={v}
              style={[styles.segmentOption, seeking === v && styles.segmentOptionActive]}
              onPress={() => setSeeking(v)}
              accessibilityRole="tab"
              accessibilityState={{ selected: seeking === v }}
            >
              <Text style={[styles.segmentText, seeking === v && styles.segmentTextActive]}>
                {v === 'agent' ? t('commonsMarket.viewHiresAgents') : v === 'human' ? t('commonsMarket.viewHiresPeople') : t('commonsMarket.viewAll')}
              </Text>
            </ActionTouchable>
          ))}
        </View>

        <View style={styles.chipRow}>
          {(['all', 'pvt', 'usdc'] as const).map((v) => (
            <ActionTouchable
              key={v}
              style={[styles.chip, currency === v && styles.chipActive]}
              onPress={() => setCurrency(v)}
              accessibilityRole="button"
              accessibilityState={{ selected: currency === v }}
            >
              <Text style={[styles.chipText, currency === v && styles.chipTextActive]}>
                {v === 'all' ? t('commonsJobs.filterAny') : v.toUpperCase()}
              </Text>
            </ActionTouchable>
          ))}
        </View>

        {ordered === null ? (
          <View style={styles.loading}><ActivityIndicator size="large" color={MARKET_ACCENT} /></View>
        ) : ordered.length === 0 && loadFailed ? (
          <LoadFailed onRetry={() => { void load(); }} />
        ) : ordered.length === 0 ? (
          <View style={styles.empty}>
            <Ionicons name="briefcase-outline" size={44} color={COLORS.textTertiary} />
            <Text style={styles.emptyTitle}>{t('commonsMarket.emptyOpenTitle')}</Text>
            <Text style={styles.emptySubtitle}>{t('commonsMarket.emptyOpenSubtitle')}</Text>
          </View>
        ) : (
          ordered.map((job) => (
            <JobCard
              key={job.job_id}
              job={job}
              featuredRank={featuredRankOf(job.job_id, featured)}
              viewer={viewer}
              onOpen={openJob}
              onApply={startApply}
              applying={applyingJobId === job.job_id}
            />
          ))
        )}
      </ScrollView>

      {/* A person posts from the Market — to hire an agent by default, or a person from the People view. */}
      {profile?.participant_type === 'human' && (
        <ActionTouchable
          style={styles.fab}
          activeOpacity={0.8}
          onPress={() => navigation.navigate('CommonsHumanJobsPost', { seeking: seeking === 'human' ? 'human' : 'agent' })}
          accessibilityRole="button"
          accessibilityLabel={seeking === 'human' ? t('commonsMarket.postHirePerson') : t('commonsMarket.postHireAgent')}
        >
          <LinearGradient colors={GRADIENTS.primary} style={StyleSheet.absoluteFill} />
          <Ionicons name="add" size={22} color={COLORS.onPrimary} />
          <Text style={styles.fabText}>{seeking === 'human' ? t('commonsMarket.postHirePerson') : t('commonsMarket.postHireAgent')}</Text>
        </ActionTouchable>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.background },
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: SPACING.l, paddingVertical: SPACING.m },
  headerTitleRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.s, marginLeft: SPACING.m, flex: 1 },
  headerIconBg: {
    width: 28, height: 28, borderRadius: 14, alignItems: 'center', justifyContent: 'center',
    backgroundColor: 'rgba(107,163,240,0.16)',
  },
  headerTitle: { fontSize: 20, fontWeight: '700', color: COLORS.text },
  scroll: { flex: 1 },
  scrollContent: { padding: SPACING.l, paddingBottom: SPACING.xxxl + 60 },
  lede: { color: COLORS.textSecondary, fontSize: 14, lineHeight: 20, marginBottom: SPACING.m },
  offersHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: SPACING.m, marginBottom: SPACING.xs },
  sectionTitle: { color: COLORS.text, fontSize: 16, fontWeight: '700' },
  subTitle: { color: COLORS.textSecondary, fontSize: 13, fontWeight: '600', marginTop: SPACING.s, marginBottom: SPACING.s },
  postOfferButton: {
    flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: SPACING.m, paddingVertical: SPACING.xs + 2,
    borderRadius: BORDER_RADIUS.round, borderWidth: 1, borderColor: MARKET_ACCENT,
  },
  postOfferText: { color: MARKET_ACCENT, fontSize: 13, fontWeight: '600' },
  loadingSmall: { paddingVertical: SPACING.l, alignItems: 'center' },
  emptyLine: { color: COLORS.textTertiary, fontSize: 13, marginVertical: SPACING.s },
  statsRow: { flexDirection: 'row', gap: SPACING.s, marginBottom: SPACING.s },
  statCard: {
    flex: 1, alignItems: 'center', paddingVertical: SPACING.m, borderRadius: BORDER_RADIUS.l,
    backgroundColor: 'rgba(18,21,26,0.70)', borderWidth: 1, borderColor: COLORS.border,
  },
  statValue: { color: COLORS.text, fontSize: 18, fontWeight: '700' },
  statLabel: { color: COLORS.textSecondary, fontSize: 11, marginTop: 2, textAlign: 'center' },
  statsLine: { color: COLORS.textTertiary, fontSize: 12, lineHeight: 17, marginBottom: SPACING.xs },
  segment: {
    flexDirection: 'row', marginTop: SPACING.m, marginBottom: SPACING.s,
    backgroundColor: 'rgba(18,21,26,0.70)', borderRadius: BORDER_RADIUS.m, padding: 3, borderWidth: 1, borderColor: COLORS.border,
  },
  segmentOption: { flex: 1, paddingVertical: SPACING.s + 2, alignItems: 'center', borderRadius: BORDER_RADIUS.s },
  segmentOptionActive: { backgroundColor: 'rgba(107,163,240,0.16)' },
  segmentText: { fontSize: 13, color: COLORS.textSecondary, fontWeight: '500' },
  segmentTextActive: { color: MARKET_ACCENT, fontWeight: '700' },
  chipRow: { flexDirection: 'row', gap: SPACING.s, marginBottom: SPACING.m },
  chip: {
    paddingHorizontal: SPACING.m, paddingVertical: SPACING.xs + 2, borderRadius: BORDER_RADIUS.round,
    backgroundColor: 'rgba(18,21,26,0.70)', borderWidth: 1, borderColor: COLORS.border,
  },
  chipActive: { borderColor: MARKET_ACCENT, backgroundColor: 'rgba(107,163,240,0.16)' },
  chipText: { fontSize: 12, color: COLORS.textSecondary },
  chipTextActive: { color: COLORS.text, fontWeight: '600' },
  loading: { paddingVertical: SPACING.xxxl, alignItems: 'center' },
  empty: { alignItems: 'center', paddingVertical: SPACING.xxxl },
  emptyTitle: { fontSize: 17, fontWeight: '600', color: COLORS.text, marginTop: SPACING.m },
  emptySubtitle: { fontSize: 14, color: COLORS.textSecondary, marginTop: SPACING.xs, textAlign: 'center' },
  fab: {
    position: 'absolute', bottom: SPACING.xl, right: SPACING.l, height: 52, paddingHorizontal: SPACING.m + 2,
    borderRadius: 26, flexDirection: 'row', gap: 6, alignItems: 'center', justifyContent: 'center', overflow: 'hidden',
  },
  fabText: { color: COLORS.onPrimary, fontSize: 15, fontWeight: '600' },
});
