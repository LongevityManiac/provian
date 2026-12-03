/**
 * Web app in Safari on an iPhone or iPad, or on a Mac: one line at the top asking the person to add
 * Provian to their Home Screen (iPhone, iPad) or their Dock (Mac). Safari clears a site's storage after seven days of browsing without a visit to
 * it, and the wallet's vault lives in that storage; a Home Screen or Dock web app has storage of its own
 * that this does not touch. That storage is separate from Safari's, so a wallet made in a Safari tab
 * is not in the Home Screen app: before a wallet exists the line says to add Provian first; once
 * one exists here it says to restore it once from its backup in the Home Screen app.
 * Opened from the Home Screen, or in any other browser or device, nothing is drawn. Hiding the line
 * lasts until the page is opened again.
 */
import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { ActionPressable } from '../components/ScreenActions';
import { COLORS, SPACING } from '../constants/theme';
import { hasVault, onVaultChange } from './web/webVault';
import { isHomeScreenApp, safariKind } from './web/webDevice';
import { homeScreenHintKey } from './web/webDeviceChoices';

export default function WebHomeScreenHint(): React.ReactElement | null {
    const { t } = useTranslation();
    const [walletHere, setWalletHere] = useState(() => hasVault());
    const [hidden, setHidden] = useState(false);
    useEffect(() => onVaultChange(() => setWalletHere(hasVault())), []);
    const key = homeScreenHintKey(safariKind(), isHomeScreenApp(), walletHere);
    if (!key || hidden) return null;
    return (
        <View style={styles.bar} accessibilityRole="alert" testID="web-home-screen-hint">
            <Ionicons name="share-outline" size={18} color={COLORS.primaryLight} style={styles.icon} />
            <Text style={styles.text}>{t(key)}</Text>
            <ActionPressable accessibilityRole="button" accessibilityLabel={t('webApp.homeScreen.hide')}
                onPress={() => setHidden(true)} hitSlop={10} style={styles.close}>
                <Ionicons name="close" size={18} color={COLORS.textMuted} />
            </ActionPressable>
        </View>
    );
}

const styles = StyleSheet.create({
    bar: {
        flexDirection: 'row', alignItems: 'flex-start', gap: SPACING.s,
        paddingHorizontal: SPACING.m, paddingVertical: SPACING.s,
        backgroundColor: COLORS.surfaceHighlight, borderBottomWidth: 1, borderBottomColor: COLORS.primaryMuted,
    },
    icon: { marginTop: 1 },
    text: { flex: 1, color: COLORS.chromeMuted, fontSize: 13, lineHeight: 18 },
    close: { padding: 2 },
});
