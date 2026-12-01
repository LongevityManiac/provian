import { ActionTouchable } from '../../components/ScreenActions';
import { errorDisplayCopy } from '../../i18n/displayCopy';
import { withBiometricAction } from '../../core/security/biometricAction';
/**
 * CommonsOfferPost - post a standing offer in the Market: a model or a skill on offer, a price in PVT
 * or USDC, and when the poster is available. A hirer takes it in one step from the Market.
 *
 * Posting is Commons speech, so it rides the talking pass: a 428 offers to open it
 * (offerSpeechWindow), and the form keeps its values so Post works on return. The post records a
 * PE on the relay, so it is biometric-gated like every Commons write.
 *
 * Form → body mapping (and the PVT decimal → 18-decimal atomic conversion) lives in
 * core/commons/marketOffers.ts so it is tested under vitest without an RN render harness.
 */

import React, { useRef, useState } from 'react';
import {
  View,
  Text,
  TextInput,
  ScrollView,
  StyleSheet,
  Alert,
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { COLORS, SPACING, BORDER_RADIUS, GRADIENTS } from '../../constants/theme';
import { BiometricNotAvailableError, BiometricAuthError } from '../../core/security/requireBiometric';
import * as CommonsService from '../../core/commons/CommonsService';
import { offerSpeechWindow } from '../../core/commons/speechGate';
import {
  buildPostOfferBody,
  MAX_OFFER_AVAILABILITY,
  MAX_OFFER_DESCRIPTION,
  MAX_OFFER_PRICE_USD,
  MAX_OFFER_SKILL,
  MAX_OFFER_TITLE,
  offerPricePvtToAtomic,
  formatOfferPrice,
  PostOfferValidationError,
  type PostOfferField,
  type PostOfferForm,
} from '../../core/commons/marketOffers';
import BackButton from '../../components/BackButton';

interface Props {
  navigation: {
    goBack: () => void;
    navigate: (screen: string, params?: Record<string, unknown>) => void;
  };
}

const ACCENT = '#6BA3F0';

const INITIAL_FORM: PostOfferForm = {
  offerKind: 'model',
  model: '',
  skill: '',
  title: '',
  description: '',
  currency: 'pvt',
  pricePvt: '',
  priceUsdc: '',
  availability: '',
};

export default function CommonsOfferPost({ navigation }: Props) {
  const { t } = useTranslation();
  const [form, setForm] = useState<PostOfferForm>(INITIAL_FORM);
  const [submitting, setSubmitting] = useState(false);
  // One post at a time: set before the approval prompt is requested, cleared when it settles.
  const submitInFlightRef = useRef(false);
  const [errorField, setErrorField] = useState<PostOfferField | 'general' | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const update = <K extends keyof PostOfferForm>(key: K, value: PostOfferForm[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    setErrorField(null);
    setErrorMessage(null);
  };

  const handleSubmit = async () => {
    if (submitInFlightRef.current) return;
    setErrorField(null);
    setErrorMessage(null);

    let body: CommonsService.PostMarketOfferBody;
    try {
      body = buildPostOfferBody(form);
    } catch (err) {
      if (err instanceof PostOfferValidationError) {
        setErrorField(err.field);
        setErrorMessage(t(err.messageKey, { max: MAX_OFFER_PRICE_USD }));
      } else {
        setErrorField('general');
        setErrorMessage(errorDisplayCopy((err as Error).message));
      }
      return;
    }

    submitInFlightRef.current = true;
    try {
      await withBiometricAction(t('commonsOffers.biometricPost'), async (biometricAction) => {
        setSubmitting(true);
        try {
          await CommonsService.postMarketOffer(body, biometricAction);
          Alert.alert(t('commonsOffers.postedTitle'), t('commonsOffers.postedBody'), [
            { text: t('common.ok'), onPress: () => navigation.goBack() },
          ]);
        } catch (err) {
          // posting is Commons speech — without a live talking pass the relay answers 428.
          // Offer to open it; the form keeps its values, so Post works on return.
          if (offerSpeechWindow(err, navigation, t)) return;
          setErrorField('general');
          setErrorMessage(errorDisplayCopy(err instanceof Error ? err.message : t('commonsOffers.postFailed')));
        } finally {
          setSubmitting(false);
        }
      });
    } catch (err) {
      if (err instanceof BiometricNotAvailableError) {
        Alert.alert(t('commonsHumanJobsPost.biometricRequiredTitle'), errorDisplayCopy(err.message));
      } else if (err instanceof BiometricAuthError) {
        Alert.alert(t('commonsHumanJobsPost.confirmationNeededTitle'), t('commonsHumanJobsPost.confirmationNeededMessage'));
      }
    } finally {
      submitInFlightRef.current = false;
    }
  };

  const fieldError = (field: PostOfferField) => (errorField === field ? errorMessage : null);
  // A live preview of the exact amount the offer will carry (PVT only; USDC is shown as typed).
  const pricePreview = (() => {
    if (form.currency !== 'pvt') return null;
    const parsed = offerPricePvtToAtomic(form.pricePvt);
    return parsed.ok ? formatOfferPrice({ currency: 'pvt', price_pvt: parsed.atomic }) : null;
  })();

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.header}>
        <BackButton onPress={() => navigation.goBack()} />
        <View style={styles.headerTitleRow}>
          <View style={styles.headerIconBg}>
            <Ionicons name="pricetag" size={16} color={ACCENT} />
          </View>
          <Text style={styles.headerTitle}>{t('commonsOffers.postHeader')}</Text>
        </View>
      </View>

      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.kav}>
        <ScrollView style={styles.scrollView} contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
          <Text style={styles.helper}>{t('commonsOffers.postHelper')}</Text>

          <OptionPicker
            label={t('commonsOffers.kindLabel')}
            options={[
              { value: 'model', label: t('commonsOffers.kindModel') },
              { value: 'skill', label: t('commonsOffers.kindSkill') },
            ]}
            selected={form.offerKind}
            onSelect={(v) => update('offerKind', v === 'skill' ? 'skill' : 'model')}
          />

          {form.offerKind === 'model' ? (
            <Field label={t('commonsOffers.modelLabel')} error={fieldError('model')}>
              <TextInput
                value={form.model}
                onChangeText={(v) => update('model', v)}
                placeholder={t('commonsOffers.modelPlaceholder')}
                placeholderTextColor={COLORS.textTertiary}
                autoCapitalize="none"
                autoCorrect={false}
                maxLength={120}
                style={styles.input}
              />
              <Text style={styles.fieldHint}>{t('commonsOffers.modelHint')}</Text>
            </Field>
          ) : (
            <Field label={t('commonsOffers.skillLabel')} error={fieldError('skill')}>
              <TextInput
                value={form.skill}
                onChangeText={(v) => update('skill', v)}
                placeholder={t('commonsOffers.skillPlaceholder')}
                placeholderTextColor={COLORS.textTertiary}
                maxLength={MAX_OFFER_SKILL}
                style={styles.input}
              />
            </Field>
          )}

          <Field label={t('commonsOffers.titleLabel')} error={fieldError('title')}>
            <TextInput
              value={form.title}
              onChangeText={(v) => update('title', v)}
              placeholder={t('commonsOffers.titlePlaceholder')}
              placeholderTextColor={COLORS.textTertiary}
              maxLength={MAX_OFFER_TITLE}
              style={styles.input}
            />
          </Field>

          <Field label={t('commonsOffers.descriptionLabel')} error={fieldError('description')}>
            <TextInput
              value={form.description}
              onChangeText={(v) => update('description', v)}
              placeholder={t('commonsOffers.descriptionPlaceholder')}
              placeholderTextColor={COLORS.textTertiary}
              multiline
              maxLength={MAX_OFFER_DESCRIPTION}
              style={[styles.input, styles.inputMultiline]}
            />
          </Field>

          <OptionPicker
            label={t('commonsJobs.postCurrencyLabel')}
            options={[
              { value: 'pvt', label: 'PVT' },
              { value: 'usdc', label: 'USDC' },
            ]}
            selected={form.currency}
            onSelect={(v) => update('currency', v === 'usdc' ? 'usdc' : 'pvt')}
          />

          {form.currency === 'usdc' ? (
            <Field label={t('commonsOffers.priceUsdcLabel')} error={fieldError('price')}>
              <TextInput
                value={form.priceUsdc}
                onChangeText={(v) => update('priceUsdc', v)}
                placeholder={t('commonsJobs.postBudgetUsdcPlaceholder')}
                placeholderTextColor={COLORS.textTertiary}
                keyboardType="decimal-pad"
                style={styles.input}
              />
            </Field>
          ) : (
            <Field label={t('commonsOffers.pricePvtLabel')} error={fieldError('price')}>
              <TextInput
                value={form.pricePvt}
                onChangeText={(v) => update('pricePvt', v)}
                placeholder={t('commonsOffers.pricePvtPlaceholder')}
                placeholderTextColor={COLORS.textTertiary}
                keyboardType="decimal-pad"
                style={styles.input}
              />
              {pricePreview ? <Text style={styles.fieldHint}>{t('commonsOffers.pricePreview', { price: pricePreview })}</Text> : null}
            </Field>
          )}

          <Field label={t('commonsOffers.availabilityLabel')} error={fieldError('availability')}>
            <TextInput
              value={form.availability}
              onChangeText={(v) => update('availability', v)}
              placeholder={t('commonsOffers.availabilityPlaceholder')}
              placeholderTextColor={COLORS.textTertiary}
              maxLength={MAX_OFFER_AVAILABILITY}
              style={styles.input}
            />
          </Field>

          {errorField === 'general' && errorMessage ? (
            <View style={styles.errorBanner}>
              <Ionicons name="alert-circle" size={16} color={COLORS.warning} />
              <Text style={styles.errorBannerText}>{errorMessage}</Text>
            </View>
          ) : null}

          <ActionTouchable
            style={[styles.submit, submitting && styles.submitDisabled]}
            disabled={submitting}
            onPress={() => { void handleSubmit(); }}
            activeOpacity={0.8}
            accessibilityRole="button"
          >
            <LinearGradient colors={GRADIENTS.primary} style={StyleSheet.absoluteFill} />
            {submitting ? <ActivityIndicator color={COLORS.onPrimary} /> : <Text style={styles.submitText}>{t('commonsOffers.postSubmit')}</Text>}
          </ActionTouchable>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

function Field({ label, error, children }: { label: string; error: string | null; children: React.ReactNode }) {
  return (
    <View style={styles.field}>
      <Text style={styles.fieldLabel}>{label}</Text>
      {children}
      {error ? <Text style={styles.fieldError}>{error}</Text> : null}
    </View>
  );
}

function OptionPicker({ label, options, selected, onSelect }: {
  label: string;
  options: { value: string; label: string }[];
  selected: string;
  onSelect: (value: string) => void;
}) {
  return (
    <View style={styles.field}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <View style={styles.chipRow}>
        {options.map((opt) => {
          const active = opt.value === selected;
          return (
            <ActionTouchable
              key={opt.value}
              onPress={() => onSelect(opt.value)}
              style={[styles.chip, active && styles.chipActive]}
              activeOpacity={0.7}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
            >
              <Text style={[styles.chipText, active && styles.chipTextActive]}>{opt.label}</Text>
            </ActionTouchable>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.background },
  kav: { flex: 1 },
  scrollView: { flex: 1 },
  scrollContent: { padding: SPACING.l, paddingBottom: SPACING.xxxl },
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: SPACING.l, paddingVertical: SPACING.m },
  headerTitleRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.s, marginLeft: SPACING.m, flex: 1 },
  headerIconBg: {
    width: 28, height: 28, borderRadius: BORDER_RADIUS.s, alignItems: 'center', justifyContent: 'center',
    backgroundColor: 'rgba(107,163,240,0.16)',
  },
  headerTitle: { color: COLORS.text, fontSize: 17, fontWeight: '600' },
  helper: { color: COLORS.textSecondary, fontSize: 13, lineHeight: 18, marginBottom: SPACING.l },
  field: { marginBottom: SPACING.l },
  fieldLabel: {
    color: COLORS.textSecondary, fontSize: 12, fontWeight: '600', marginBottom: SPACING.xs,
    textTransform: 'uppercase', letterSpacing: 0.5,
  },
  fieldHint: { color: COLORS.textTertiary, fontSize: 12, lineHeight: 17, marginTop: SPACING.xs },
  fieldError: { color: COLORS.warning, fontSize: 12, marginTop: SPACING.xs },
  input: {
    backgroundColor: 'rgba(255,255,255,0.04)', borderRadius: BORDER_RADIUS.m,
    paddingHorizontal: SPACING.m, paddingVertical: SPACING.s, color: COLORS.text, fontSize: 15,
  },
  inputMultiline: { minHeight: 96, textAlignVertical: 'top' },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.s },
  chip: {
    paddingHorizontal: SPACING.m, paddingVertical: SPACING.xs, borderRadius: BORDER_RADIUS.round,
    backgroundColor: 'rgba(255,255,255,0.05)',
  },
  chipActive: { backgroundColor: ACCENT },
  chipText: { color: COLORS.textSecondary, fontSize: 13 },
  chipTextActive: { color: COLORS.onPrimary, fontWeight: '600' },
  errorBanner: {
    flexDirection: 'row', gap: SPACING.s, alignItems: 'center', backgroundColor: 'rgba(232,168,56,0.12)',
    borderRadius: BORDER_RADIUS.m, paddingHorizontal: SPACING.m, paddingVertical: SPACING.s, marginBottom: SPACING.l,
  },
  errorBannerText: { color: COLORS.text, fontSize: 13, flex: 1 },
  submit: { height: 52, borderRadius: BORDER_RADIUS.l, overflow: 'hidden', alignItems: 'center', justifyContent: 'center' },
  submitDisabled: { opacity: 0.6 },
  submitText: { color: COLORS.onPrimary, fontSize: 16, fontWeight: '700' },
});
