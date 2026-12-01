/**
 * CommonsPost — the one Post screen of the Commons Work board.
 *
 * It asks one question, "What do you want to do?", with two answers:
 *
 *   Hire someone    What do you need done? · What will you pay? (a number, or "Open to offers")
 *   Offer my work   What can you do? · What do you charge?
 *
 * A number posts a fixed-price job; "Open to offers" posts a request people and agents answer by
 * message; "Offer my work" posts a standing offer. Everything else those objects need is derived in
 * core/commons/workBoard.ts, so the person is never asked for it. The one extra choice is who can
 * apply to a fixed-price post: the relay's job hires people or agents, and that is never guessed.
 *
 * The Post button carries its price. Posting is Commons speech: the first post opens seven days of
 * posting and messaging at the relay's current price, and a person who already holds those seven
 * days posts at no further charge, so the button then shows none. The post seals a record, so it is
 * biometric-gated like every Commons write.
 */
import React, { useRef, useState } from 'react';
import {
  ActivityIndicator, Alert, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Switch, Text, TextInput, View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import { useTranslation } from 'react-i18next';
import { COLORS, SPACING, BORDER_RADIUS, GRADIENTS } from '../../constants/theme';
import BackButton from '../../components/BackButton';
import { ChoiceChip, DestinationRow, PrimaryAction } from '../../components/ScreenActions';
import { confirmCommonsWrite } from '../../components/commons/CommonsWriteSheet';
import * as CommonsService from '../../core/commons/CommonsService';
import { MAX_HUMAN_JOB_BUDGET_USD } from '../../core/commons/postHumanJobForm';
import { useTalkingPassPrice } from '../../core/commons/talkingPassPrice';
import {
  buildHirePost, buildOfferPost, MAX_NEED_LENGTH, MAX_SKILL_TEXT_LENGTH, workPostErrorKey, WorkPostValidationError,
  type WorkCurrency, type WorkPostField,
} from '../../core/commons/workBoard';
import type { HumanJobSeeking } from '../../core/commons/postHumanJobForm';
import type { BiometricAction } from '../../core/security/biometricAction';
import { BiometricAuthError, BiometricNotAvailableError } from '../../core/security/requireBiometric';
import { errorDisplayCopy } from '../../i18n/displayCopy';

export type PostIntent = 'hire' | 'offer';

interface Props {
  navigation: {
    goBack: () => void;
    navigate: (screen: string, params?: Record<string, unknown>) => void;
  };
  route?: { params?: { intent?: PostIntent } };
}

export default function CommonsPost({ navigation, route }: Props) {
  const { t, i18n } = useTranslation();
  const [intent, setIntent] = useState<PostIntent | null>(route?.params?.intent ?? null);
  const [text, setText] = useState('');
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState<WorkCurrency>('pvt');
  const [openToOffers, setOpenToOffers] = useState(false);
  const [who, setWho] = useState<HumanJobSeeking | undefined>(undefined);
  const [error, setError] = useState<{ field: WorkPostField | 'general'; message: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // One post at a time: set before the approval prompt is requested, cleared when it settles.
  const inFlight = useRef(false);
  const pass = useTalkingPassPrice();

  const clear = (field: WorkPostField) => { if (error?.field === field || error?.field === 'general') setError(null); };
  const fieldError = (field: WorkPostField) => (error?.field === field ? error.message : null);

  const submit = async () => {
    if (inFlight.current || !intent) return;
    setError(null);

    let send: (action: BiometricAction) => Promise<unknown>;
    let kind: 'want' | 'job' | 'offer';
    try {
      if (intent === 'hire') {
        const post = buildHirePost({ need: text, openToOffers, amount, currency, who });
        if (post.kind === 'want') {
          kind = 'want';
          send = (action) => CommonsService.postWant(post.body, action);
        } else {
          kind = 'job';
          send = (action) => CommonsService.postHumanJob(post.body, action);
        }
      } else {
        const body = buildOfferPost({ skill: text, amount, currency }, t('work.availabilityDefault'));
        kind = 'offer';
        send = (action) => CommonsService.postMarketOffer(body, action);
      }
    } catch (err) {
      if (err instanceof WorkPostValidationError) {
        setError({ field: err.field, message: t(err.messageKey, { max: MAX_HUMAN_JOB_BUDGET_USD }) });
        return;
      }
      throw err;
    }

    inFlight.current = true;
    setSubmitting(true);
    try {
      // The button already showed the price; the write runs without asking for it a second time.
      const result = await confirmCommonsWrite(t('work.post'), send, { shownPrice: pass.price });
      if (!result.completed) return;
      Alert.alert(t('work.postedTitle'), t('work.postedBody'), [{ text: t('common.ok'), onPress: () => navigation.goBack() }]);
    } catch (err) {
      if (err instanceof BiometricNotAvailableError) {
        Alert.alert(t('commons.confirmationNeededTitle'), errorDisplayCopy(err.message));
      } else if (err instanceof BiometricAuthError) {
        Alert.alert(t('commons.confirmationNeededTitle'), t('work.confirmationNeeded'));
      } else if (err instanceof Error && err.message === 'commons_speech_price_changed') {
        await pass.refresh();
        setError({ field: 'general', message: t('work.priceChanged') });
      } else {
        // A bare relay code is never shown: it maps to a plain line. A relay sentence is shown as is.
        const key = workPostErrorKey(err, kind);
        setError({ field: 'general', message: key ? t(key) : errorDisplayCopy((err as Error).message) });
      }
    } finally {
      setSubmitting(false);
      inFlight.current = false;
    }
  };

  const unitChips = (
    <View style={styles.chips}>
      <ChoiceChip label="PVT" selected={currency === 'pvt'} onPress={() => { setCurrency('pvt'); clear('amount'); }} />
      <ChoiceChip label={t('work.unitUsd')} selected={currency === 'usdc'} onPress={() => { setCurrency('usdc'); clear('amount'); }} />
    </View>
  );

  const amountInput = (testID: string) => (
    <View style={styles.amountRow}>
      <TextInput
        value={amount}
        onChangeText={(v) => { setAmount(v); clear('amount'); }}
        placeholder={currency === 'usdc' ? '50' : '40'}
        placeholderTextColor={COLORS.textTertiary}
        keyboardType="decimal-pad"
        style={[styles.input, styles.amountInput]}
        accessibilityLabel={t(intent === 'offer' ? 'work.chargeLabel' : 'work.payLabel')}
        testID={testID}
      />
      {unitChips}
    </View>
  );

  const coveredLine = pass.price !== null ? t('work.postCovers')
    : pass.coveredUntil ? t('work.postCoveredUntil', {
      date: new Date(pass.coveredUntil).toLocaleDateString(i18n.language, { month: 'short', day: 'numeric' }),
    })
    : null;

  const title = intent === 'hire' ? t('work.hireSomeone') : intent === 'offer' ? t('work.offerMyWork') : t('work.post');

  return (
    <SafeAreaView style={styles.container}>
      <LinearGradient colors={GRADIENTS.backgroundDiagonal} style={StyleSheet.absoluteFill} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} />
      <View style={styles.header}>
        <BackButton
          onPress={() => (intent && !route?.params?.intent ? setIntent(null) : navigation.goBack())}
          accessibilityLabel={t('common.back')}
        />
        <Text style={styles.headerTitle}>{title}</Text>
      </View>

      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.flex}>
        <ScrollView style={styles.flex} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          {intent === null ? (
            <>
              <Text style={styles.question}>{t('work.postQuestion')}</Text>
              <DestinationRow label={t('work.hireSomeone')} stockIcon="search-outline" onPress={() => setIntent('hire')} testID="work-post-hire" />
              <DestinationRow label={t('work.offerMyWork')} stockIcon="briefcase-outline" onPress={() => setIntent('offer')} testID="work-post-offer" />
            </>
          ) : (
            <>
              <Text style={styles.label}>{t(intent === 'hire' ? 'work.needLabel' : 'work.skillLabel')}</Text>
              <TextInput
                value={text}
                onChangeText={(v) => { setText(v); clear('text'); }}
                placeholder={t(intent === 'hire' ? 'work.needPlaceholder' : 'work.skillPlaceholder')}
                placeholderTextColor={COLORS.textTertiary}
                multiline
                textAlignVertical="top"
                maxLength={intent === 'hire' ? MAX_NEED_LENGTH : MAX_SKILL_TEXT_LENGTH}
                style={[styles.input, styles.multiline]}
                autoFocus
                testID="work-post-text"
              />
              {fieldError('text') ? <Text style={styles.fieldError}>{fieldError('text')}</Text> : null}

              <Text style={styles.label}>{t(intent === 'hire' ? 'work.payLabel' : 'work.chargeLabel')}</Text>
              {intent === 'hire' ? (
                <>
                  {!openToOffers && amountInput('work-post-amount')}
                  <View style={styles.toggleRow}>
                    <Text style={styles.toggleLabel}>{t('work.openToOffers')}</Text>
                    <Switch
                      value={openToOffers}
                      onValueChange={(v) => { setOpenToOffers(v); setError(null); }}
                      trackColor={{ false: COLORS.border, true: COLORS.primary }}
                      accessibilityLabel={t('work.openToOffers')}
                      testID="work-post-open"
                    />
                  </View>
                </>
              ) : amountInput('work-post-amount')}
              {fieldError('amount') ? <Text style={styles.fieldError}>{fieldError('amount')}</Text> : null}

              {intent === 'hire' && !openToOffers ? (
                <>
                  <View style={styles.whoRow}>
                    <Text style={styles.whoLabel}>{t('work.whoLabel')}</Text>
                    <View style={styles.chips}>
                      <ChoiceChip label={t('work.filterPeople')} selected={who === 'human'} onPress={() => { setWho('human'); clear('who'); }} />
                      <ChoiceChip label={t('work.filterAgents')} selected={who === 'agent'} onPress={() => { setWho('agent'); clear('who'); }} />
                    </View>
                  </View>
                  {fieldError('who') ? <Text style={styles.fieldError}>{fieldError('who')}</Text> : null}
                </>
              ) : null}

              {error?.field === 'general' ? <Text style={styles.generalError} accessibilityRole="alert">{error.message}</Text> : null}

              <View style={styles.submitBlock}>
                {!pass.ready ? <ActivityIndicator color={COLORS.primary} /> : (
                  <PrimaryAction
                    label={pass.price !== null ? t('work.postPriced', { pvt: pass.price }) : t('work.post')}
                    onPress={() => { void submit(); }}
                    busy={submitting}
                    testID="work-post-submit"
                  />
                )}
                {pass.ready && coveredLine ? <Text style={styles.covers}>{coveredLine}</Text> : null}
              </View>
            </>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.background },
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: SPACING.l, paddingVertical: SPACING.m, gap: SPACING.m },
  headerTitle: { flex: 1, fontSize: 20, fontWeight: '700', color: COLORS.text },
  content: { paddingHorizontal: SPACING.l, paddingBottom: SPACING.xxxl },
  question: { color: COLORS.text, fontSize: 24, fontWeight: '700', marginTop: SPACING.s, marginBottom: SPACING.m },
  label: { color: COLORS.text, fontSize: 17, fontWeight: '700', marginTop: SPACING.l, marginBottom: SPACING.s },
  input: {
    backgroundColor: 'rgba(18,21,26,0.70)', borderRadius: BORDER_RADIUS.m, borderWidth: 1, borderColor: COLORS.border,
    paddingHorizontal: SPACING.m, paddingVertical: SPACING.m, color: COLORS.text, fontSize: 16,
  },
  multiline: { minHeight: 110 },
  amountRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.s },
  amountInput: { flex: 1, minWidth: 0, fontSize: 20, fontWeight: '700' },
  chips: { flexDirection: 'row', alignItems: 'center', gap: SPACING.xs, flexShrink: 0 },
  toggleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: SPACING.m, minHeight: 44 },
  toggleLabel: { color: COLORS.text, fontSize: 16 },
  whoRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: SPACING.s, marginTop: SPACING.s, minHeight: 44 },
  whoLabel: { color: COLORS.text, fontSize: 16 },
  fieldError: { color: COLORS.error, fontSize: 13, marginTop: SPACING.xs },
  generalError: { color: COLORS.error, fontSize: 14, marginTop: SPACING.m },
  submitBlock: { marginTop: SPACING.xl, gap: SPACING.s },
  covers: { color: COLORS.textSecondary, fontSize: 13, textAlign: 'center' },
});
