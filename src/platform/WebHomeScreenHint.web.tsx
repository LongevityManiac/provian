/**
 * Web app in Safari on an iPhone or iPad, or on a Mac: one line at the top asking the person to add
 * Provian to their Home Screen (iPhone, iPad) or their Dock (Mac). Safari clears a site's storage after seven days of browsing without a visit to
 * it, and the wallet's vault lives in that storage; a Home Screen or Dock web app has storage of its own
 * that this does not touch. That storage is separate from Safari's, so a wallet made in a Safari tab
 * is not in the Home Screen app: before a wallet exists the line says to add Provian first; once
 * one exists here it says to restore it once from its backup in the Home Screen app.
 * Opened from the Home Screen, or in any other browser or device, nothing is drawn. Closing the line
 * hides it for good in this browser (homeScreenHintHidden).
 *
 * A web page cannot open Add to Home Screen, so nothing here but the close control is tappable. Safari's
 * Share icon is drawn inside the sentence, right after the word Share, in the text's own colour: a
 * picture of what to look for in Safari's toolbar, never a control of its own.
 */
import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { ActionPressable } from '../components/ScreenActions';
import { COLORS, SPACING } from '../constants/theme';
import { hasVault, onVaultChange } from './web/webVault';
import { isHomeScreenApp, safariKind } from './web/webDevice';
import { homeScreenHintHidden, homeScreenHintKey, rememberHomeScreenHintHidden, splitAtShareIcon, SHARE_ICON_SLOT } from './web/webDeviceChoices';

function browserStorage(): Storage | null {
    try {
        return typeof window === 'undefined' ? null : window.localStorage;
    } catch {
        return null;
    }
}

export default function WebHomeScreenHint(): React.ReactElement | null {
    const { t } = useTranslation();
    const [walletHere, setWalletHere] = useState(() => hasVault());
    const [hidden, setHidden] = useState(() => homeScreenHintHidden(browserStorage()));
    useEffect(() => onVaultChange(() => setWalletHere(hasVault())), []);
    const key = homeScreenHintKey(safariKind(), isHomeScreenApp(), walletHere);
    if (!key || hidden) return null;
    const parts = splitAtShareIcon(t(key, { shareIcon: SHARE_ICON_SLOT }));
    return (
        <View style={styles.bar} accessibilityRole="alert" testID="web-home-screen-hint">
            <Text style={styles.text}>
                {parts.map((part, index) => (
                    <React.Fragment key={index}>
                        {index > 0 && (
                            <Ionicons name="share-outline" size={15} color={COLORS.chromeMuted} style={styles.shareIcon}
                                accessibilityRole="image" accessibilityLabel={t('webApp.homeScreen.shareIconLabel')}
                                testID="web-home-screen-share-icon" />
                        )}
                        {part}
                    </React.Fragment>
                ))}
            </Text>
            <ActionPressable accessibilityRole="button" accessibilityLabel={t('webApp.homeScreen.hide')}
                onPress={() => { rememberHomeScreenHintHidden(browserStorage()); setHidden(true); }} hitSlop={10} style={styles.close}>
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
    text: { flex: 1, color: COLORS.chromeMuted, fontSize: 13, lineHeight: 18 },
    // Inline with the words, in their colour, never a pointer: a picture, not a button.
    shareIcon: { lineHeight: 18, cursor: 'auto', userSelect: 'none' },
    close: { padding: 2 },
});
