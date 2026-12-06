/**
 * Web only: this browser holds a vault record it cannot read (damaged, or written by another version
 * of the app). Nothing is ever written over it or erased by itself, so a wallet cannot be added here
 * until the person removes that copy. This says so and offers the removal, behind the same
 * confirmation as the lock screen's "Remove this wallet from this browser". The removal keeps the
 * owner's PEs (clearLocalWallet) and touches nothing off this browser.
 */
import React, { useState } from 'react';
import { Alert, StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { ActionTouchable } from '../../components/ScreenActions';
import { COLORS, SPACING } from '../../constants/theme';
import { clearLocalWallet } from '../../core/wallet/clearLocalWallet';
import { useWalletStore } from '../../store/walletStore';

export default function UnreadableVaultRemove({ onRemoved }: { onRemoved: () => void }): React.ReactElement {
    const { t } = useTranslation();
    const [busy, setBusy] = useState(false);
    const remove = async () => {
        setBusy(true);
        try {
            await clearLocalWallet();
            useWalletStore.getState().resetOnboarding();
            onRemoved();
        } catch (err) {
            console.error('[UnreadableVaultRemove] Remove from browser failed:', err);
            Alert.alert(t('webApp.removeWallet.failedTitle'), t('webApp.removeWallet.failedBody'));
        } finally {
            setBusy(false);
        }
    };
    const confirm = () => {
        Alert.alert(t('webApp.removeWallet.title'), t('webApp.removeWallet.body'), [
            { text: t('common.cancel'), style: 'cancel' },
            { text: t('webApp.removeWallet.confirm'), style: 'destructive', onPress: () => { void remove(); } },
        ]);
    };
    return (
        <View testID="web-vault-unreadable">
            <Text style={styles.message} accessibilityLiveRegion="polite">{t('webApp.vault.unreadable')}</Text>
            <ActionTouchable onPress={confirm} disabled={busy} accessibilityRole="button" testID="web-vault-unreadable-remove">
                <Text style={styles.link}>{t('webApp.removeWallet.link')}</Text>
            </ActionTouchable>
        </View>
    );
}

const styles = StyleSheet.create({
    message: { color: COLORS.error, fontSize: 14, lineHeight: 20, marginBottom: SPACING.m },
    link: { color: COLORS.primary, fontSize: 15, fontFamily: 'Inter_600SemiBold', textAlign: 'center', paddingVertical: SPACING.s },
});
