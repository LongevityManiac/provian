/**
 * useWantMessage — "Message" on a Hiring post that is open to offers.
 *
 * The first message opens a private thread with the poster, anchored to the post. It is sealed to
 * both parties' message keys (the relay keeps only its hash) and signed into the sender's record, so
 * it is biometric-gated. When the poster has not turned on messaging yet, the message is kept on the
 * phone and sent on its own once they can receive it; a kept message can also be sent by hand.
 * Without an open connection the relay answers 428. The sheet then shows the price in the board's
 * words ("Send · 15 PVT", "Covers 7 days of posting and messaging.") and the next Send opens the
 * seven days of posting and messaging and sends the message in the same approval. The price is the
 * relay's; it is read again when the person taps, and a price that moved is shown, never charged.
 *
 * Returns the open-sheet function, the kept messages by post id, and the sheet element to render.
 */
import React, { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Keyboard, KeyboardAvoidingView, Modal, Platform, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect } from '@react-navigation/native';
import type { TFunction } from 'i18next';
import { ActionPressable, ActionTouchable } from '../../components/ScreenActions';
import { COLORS, SPACING, BORDER_RADIUS } from '../../constants/theme';
import { errorDisplayCopy } from '../../i18n/displayCopy';
import { withBiometricAction } from '../../core/security/biometricAction';
import { BiometricAuthError, BiometricNotAvailableError } from '../../core/security/requireBiometric';
import * as CommonsService from '../../core/commons/CommonsService';
import type { WantView } from '../../core/commons/CommonsService';
import { PRESENTATION_FLOOR_PVT, speechWindowRequired } from '../../core/commons/speechGate';
import { currentSpeechWindowPrice, openApprovedSpeechWindow } from '../../core/commons/openSpeechWindow';
import { useWalletStore } from '../../store/walletStore';
import { getMessageKeyPair, sealThreadMessage } from '../../core/commons/threadCrypto';
import { captureShownOutput, signedThreadPlaintext } from '../../core/commons/commonsOutputSigning';
import { wantOutputText } from '../../core/meter/output-signature';
import {
  claimPendingDraft, keyMissingCopyKeys, onPendingDraftsChanged, pendingWantDrafts, releasePendingDraft, removePendingDraft,
  savePendingDraft, sendFailureOutcome, type PendingThreadDraft,
} from '../../core/commons/pendingThreadDrafts';
import RelayAPIService from '../../services/RelayAPIService';
import { shortAddress } from '../../utils/shortAddress';

type Navigator = { navigate: (screen: string, params?: Record<string, unknown>) => void };

export function useWantMessage(params: { myId: string | null; navigation: Navigator; t: TFunction }) {
  const { myId, navigation, t } = params;
  const [target, setTarget] = useState<WantView | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  // messages kept until the poster can receive them, by post id; `sending` is the kept message the
  // sheet is sending by hand ("Send now").
  const [drafts, setDrafts] = useState<Map<string, PendingThreadDraft>>(() => new Map());
  const [sending, setSending] = useState<PendingThreadDraft | null>(null);
  // The price of seven days of posting and messaging, once the relay has said this message needs
  // them; null until then. `passNote` is a line the sheet shows above the button (a moved price).
  const [passPrice, setPassPrice] = useState<number | null>(null);
  const [passNote, setPassNote] = useState<string | null>(null);
  // One approved write at a time: set before the approval prompt is requested, cleared when it settles.
  const inFlight = useRef(false);

  useFocusEffect(useCallback(() => {
    if (!myId) { setDrafts(new Map()); return undefined; }
    const reload = () => { void pendingWantDrafts(myId).then(setDrafts); };
    reload();
    return onPendingDraftsChanged(reload);
  }, [myId]));

  const open = useCallback((want: WantView, draft?: PendingThreadDraft) => {
    setSending(draft ?? null);
    setText(draft?.text ?? '');
    setPassPrice(null);
    setPassNote(null);
    setTarget(want);
  }, []);

  const close = () => {
    if (busy) return;
    setTarget(null);
    setPassPrice(null);
    setPassNote(null);
  };

  const send = async () => {
    const w = target;
    const body = text.trim();
    if (!w || !body || !myId || inFlight.current) return;
    inFlight.current = true;
    try {
      await withBiometricAction(t('commons.biometricPromptMessage'), async (biometricAction) => {
        setBusy(true);
        let claimedId: string | null = null;
        let requested = false;
        try {
          const kp = await getMessageKeyPair(t('commons.biometricPromptMessage'), biometricAction);
          const mine = await CommonsService.readMessageKey(myId, biometricAction);
          if (!mine || mine.pubkey_b64u !== kp.pubkeyB64u) await CommonsService.publishMessageKey(kp.pubkeyB64u, biometricAction);
          const theirs = await CommonsService.readMessageKey(w.poster_wallet_id, biometricAction);
          if (!theirs && sending) {
            // Still no key: the kept message keeps waiting as it was.
            setTarget(null); setText(''); setSending(null);
            Alert.alert(t('commons.threadKeyMissingTitle'), t('commons.threadDraftWaiting'));
            return;
          }
          if (!theirs) {
            // kept, and sent on its own once the poster's key appears.
            await savePendingDraft({ myId, myPubkey: kp.pubkeyB64u, counterparty: w.poster_wallet_id, threadId: null, anchor: { kind: 'want', id: w.want_id }, text: body });
            // The person answered this post now, whenever the message reaches the poster.
            captureShownOutput(w.provian_output_signature, wantOutputText(w.outcome, w.capabilities, w.preferred_chains ?? []), { authorId: w.poster_wallet_id, myId });
            const linked = await RelayAPIService.getLinkedAgents().then((r) => r.linked_agents.find((a) => a.wallet_id === w.poster_wallet_id) ?? null, () => null);
            const copy = keyMissingCopyKeys(linked !== null);
            setTarget(null); setText('');
            Alert.alert(t(copy.title), `${t(copy.body, { name: linked?.display_name || shortAddress(w.poster_wallet_id) })}\n\n${t('commons.threadDraftKept')}`);
            return;
          }
          const sealed = sealThreadMessage(await signedThreadPlaintext(body, biometricAction), { [myId]: kp.pubkeyB64u, [w.poster_wallet_id]: theirs.pubkey_b64u });
          // A kept message sent by hand is claimed first, so the automatic flush never sends it too.
          if (sending && !(await claimPendingDraft(sending.id))) { setTarget(null); setSending(null); return; }
          claimedId = sending?.id ?? null;
          // The person saw this price on the button: open the seven days at it before the message
          // goes. A price that moved since is refused there and shown, never charged.
          const wallet = useWalletStore.getState().address;
          if (passPrice !== null) {
            if (!wallet) throw new Error('wallet_changed');
            await openApprovedSpeechWindow(wallet, 'provian:commons', passPrice, biometricAction);
            setPassPrice(null);
            setPassNote(null);
          }
          requested = true;
          const r = await CommonsService.openThread({ anchor: { kind: 'want', id: w.want_id }, counterparty: w.poster_wallet_id, message: { kind: 'text', ciphertexts: sealed.ciphertexts, content_sha256: sealed.content_sha256 } }, biometricAction);
          if (claimedId) { await removePendingDraft(claimedId); claimedId = null; }
          // the person answered this post; its signed text is captured (hash-checked).
          captureShownOutput(w.provian_output_signature, wantOutputText(w.outcome, w.capabilities, w.preferred_chains ?? []), { authorId: w.poster_wallet_id, myId });
          setTarget(null); setText(''); setSending(null);
          navigation.navigate('CommonsThread', { threadId: r.thread.thread_id });
        } catch (err) {
          if (claimedId) { await releasePendingDraft(claimedId, sendFailureOutcome(err, requested)); claimedId = null; }
          const moved = err instanceof Error && err.message === 'commons_speech_price_changed';
          if (moved || (speechWindowRequired(err) && passPrice === null)) {
            // The message needs seven days of posting and messaging (or their price moved): the sheet
            // stays open with the message, the relay's price on the button, and the line that says
            // what it covers. Nothing was charged.
            const price = await currentSpeechWindowPrice().catch(() => PRESENTATION_FLOOR_PVT);
            setPassPrice(price);
            setPassNote(moved ? t('work.priceMoved', { pvt: price }) : null);
          } else if (err instanceof Error && err.message === 'commons_speech_price_unavailable') {
            // The price could not be read at the charge: nothing was burned and the message was not sent.
            Alert.alert(t('common.errorTitle'), t('overhaul.priceUnavailable'));
          } else {
            Alert.alert(t('common.errorTitle'), errorDisplayCopy(err instanceof Error ? err.message : t('commons.threadSendFailed')));
          }
        } finally {
          setBusy(false);
        }
      });
    } catch (err) {
      if (err instanceof BiometricNotAvailableError || err instanceof BiometricAuthError) {
        Alert.alert(t('commons.confirmationNeededTitle'), errorDisplayCopy(err.message));
      }
    } finally {
      inFlight.current = false;
    }
  };

  const sheet = (
    <Modal visible={target !== null} animationType="slide" transparent onRequestClose={close}>
      <KeyboardAvoidingView style={styles.overlay} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ActionPressable style={styles.backdrop} onPress={Keyboard.dismiss} accessibilityLabel={t('common.done')} />
        <ScrollView style={styles.content} contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive">
          <View style={styles.header}>
            <Text style={styles.title}>{t('commonsHome.messagePoster')}</Text>
            <ActionTouchable onPress={close} accessibilityRole="button" accessibilityLabel={t('common.cancel')}>
              <Ionicons name="close" size={24} color={COLORS.text} />
            </ActionTouchable>
          </View>
          {target ? <Text style={styles.quote} numberOfLines={3}>{target.outcome}</Text> : null}
          <Text style={styles.hint}>{t('work.messageHint')}</Text>
          <TextInput style={styles.input} placeholder={t('work.messagePlaceholder')} placeholderTextColor={COLORS.textTertiary}
            value={text} onChangeText={setText} multiline textAlignVertical="top" autoFocus testID="work-message-text" />
          {passNote ? <Text style={styles.passNote} accessibilityRole="alert">{passNote}</Text> : null}
          <ActionTouchable style={[styles.submit, (busy || !text.trim()) && styles.disabled]} onPress={() => { void send(); }}
            disabled={busy || !text.trim()} accessibilityRole="button" testID="work-message-send">
            {busy ? <ActivityIndicator color={COLORS.onPrimary} /> : (
              <Text style={styles.submitText}>{passPrice !== null ? t('work.sendPriced', { pvt: passPrice }) : t('work.send')}</Text>
            )}
          </ActionTouchable>
          {passPrice !== null ? <Text style={styles.covers}>{t('work.postCovers')} {t('pass.destroyed')}</Text> : null}
        </ScrollView>
      </KeyboardAvoidingView>
    </Modal>
  );

  return { open, drafts, busy, sheet };
}

const styles = StyleSheet.create({
  overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'flex-end' },
  backdrop: { flex: 1 },
  content: { backgroundColor: COLORS.background, borderTopLeftRadius: BORDER_RADIUS.xl, borderTopRightRadius: BORDER_RADIUS.xl, maxHeight: '85%', flexGrow: 0 },
  scroll: { padding: SPACING.l, paddingBottom: SPACING.xxl, gap: SPACING.s },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  title: { fontSize: 18, fontWeight: '700', color: COLORS.text },
  quote: { color: COLORS.text, fontSize: 14, fontStyle: 'italic', lineHeight: 20, borderLeftWidth: 2, borderLeftColor: COLORS.primary, paddingLeft: SPACING.s },
  hint: { fontSize: 13, color: COLORS.textSecondary, lineHeight: 18 },
  input: { backgroundColor: COLORS.surface, borderRadius: BORDER_RADIUS.m, padding: SPACING.m, color: COLORS.text, fontSize: 15, minHeight: 110 },
  submit: { marginTop: SPACING.s, backgroundColor: COLORS.primary, borderRadius: BORDER_RADIUS.m, padding: SPACING.m, alignItems: 'center' },
  submitText: { color: COLORS.onPrimary, fontSize: 15, fontWeight: '600' },
  disabled: { opacity: 0.5 },
  covers: { fontSize: 13, color: COLORS.textSecondary, textAlign: 'center' },
  passNote: { fontSize: 13, color: COLORS.warning, lineHeight: 18 },
});
