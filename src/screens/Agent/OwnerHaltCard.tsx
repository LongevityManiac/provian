/**
 * OwnerHaltCard — the linked person stops their agent at every gate, or lets it back in. The agent
 * keeps recording, earning and spending either way, and the card says so before anything is signed.
 */
import { ActionTouchable } from '../../components/ScreenActions';
import React, { useState } from 'react';
import { View, Text, StyleSheet, Alert } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { COLORS, SPACING, BORDER_RADIUS } from '../../constants/theme';
import { withBiometricAction } from '../../core/security/biometricAction';
import { ownerHaltRefused, signOwnerHalt, type OwnerHaltAction } from '../../core/agents/ownerHalt';
import RelayAPIService from '../../services/RelayAPIService';

export default function OwnerHaltCard({ walletId, agentName, halted: stored, linkHost }: {
  walletId: string; agentName: string; halted: boolean; /** The hostname in the link that brought the person here. An agent's name is its own choice; this is what they asked for. */ linkHost?: string;
}) {
  const { t } = useTranslation();
  // What this screen just did wins until the next load brings the stored state.
  const [applied, setApplied] = useState<boolean | null>(null);
  const [working, setWorking] = useState(false);
  const halted = applied ?? stored;
  const action: OwnerHaltAction = halted ? 'lift' : 'halt';

  const run = async (): Promise<void> => {
    setWorking(true);
    const unchanged = (body = 'agentDetail.haltTryAgain'): void => Alert.alert(t('agentDetail.haltFailed'), t(body));
    const unknown = (): void => Alert.alert(t('agentDetail.haltUnknownTitle'), t('agentDetail.haltUnknown', { agent: agentName }));
    let sent = false;
    try {
      await withBiometricAction(t(halted ? 'agentDetail.haltLiftBiometric' : 'agentDetail.haltBiometric', { agent: agentName }), async (biometricAction) => {
        const signed = await signOwnerHalt(action, walletId, biometricAction);
        sent = true;
        const result = await RelayAPIService.sendOwnerHalt(signed);
        if (result.ok) setApplied(result.halted);
        else if (!ownerHaltRefused(result.error)) unknown();
        else unchanged(result.error === 'signature_expired' ? 'agentDetail.haltClock' : undefined);
      }, undefined);
    } catch {
      if (sent) unknown();
      else unchanged();
    } finally {
      setWorking(false);
    }
  };

  const confirm = (): void => Alert.alert(
    t(halted ? 'agentDetail.haltLiftConfirmTitle' : 'agentDetail.haltConfirmTitle', { agent: agentName }),
    [
      ...(linkHost === undefined ? [] : [t('agentDetail.haltFromLink', { host: linkHost })]),
      t(halted ? 'agentDetail.haltLiftConfirmBody' : 'agentDetail.haltConfirmBody', { agent: agentName }),
    ].join('\n\n'),
    [
      { text: t('common.cancel'), style: 'cancel' },
      { text: t(halted ? 'agentDetail.haltLiftButton' : 'agentDetail.haltButton'), style: halted ? 'default' : 'destructive', onPress: () => { void run(); } },
    ],
  );

  const tone = halted ? COLORS.primary : COLORS.error;
  return (
    <View style={[styles.card, halted && styles.cardHalted]}>
      <View style={styles.header}>
        <Ionicons name={halted ? 'hand-left' : 'hand-left-outline'} size={18} color={halted ? COLORS.error : COLORS.platinum} />
        <Text style={styles.title}>{t(halted ? 'agentDetail.haltedTitle' : 'agentDetail.haltTitle')}</Text>
      </View>
      <Text style={styles.sub}>{t(halted ? 'agentDetail.haltedHint' : 'agentDetail.haltHint', { agent: agentName })}</Text>
      <ActionTouchable
        style={[styles.button, { borderColor: tone }, working && styles.off]}
        onPress={confirm}
        disabled={working}
        accessibilityRole="button"
        accessibilityState={{ disabled: working }}
      >
        <Text style={[styles.buttonText, { color: tone }]}>
          {t(working ? 'agentDetail.haltWorking' : halted ? 'agentDetail.haltLiftButton' : 'agentDetail.haltButton')}
        </Text>
      </ActionTouchable>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: COLORS.surface, borderRadius: BORDER_RADIUS.l, padding: SPACING.m, marginBottom: SPACING.m },
  cardHalted: { borderWidth: 1, borderColor: COLORS.error },
  header: { flexDirection: 'row', alignItems: 'center', gap: SPACING.s, marginBottom: SPACING.s },
  title: { fontSize: 15, fontWeight: '600', color: COLORS.text },
  sub: { fontSize: 13, color: COLORS.textSecondary, lineHeight: 18, marginBottom: SPACING.m },
  button: { alignItems: 'center', borderWidth: 1, borderRadius: BORDER_RADIUS.m, paddingVertical: SPACING.s },
  buttonText: { fontSize: 14, fontWeight: '700' },
  off: { opacity: 0.5 },
});
