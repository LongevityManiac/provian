/**
 * The first screen of Provian added to the Home Screen (or the Dock) with no wallet in it.
 *
 * The added app keeps its own storage, apart from the browser's, so the wallet a person just made
 * in the browser is not here yet. The web app asks them to add Provian to the Home Screen and restore
 * once there; this screen is that step, led by the passkey the backup was saved with. Someone
 * with no wallet yet goes on to the usual setup.
 */

import React from 'react';
import { View, Text, StyleSheet, ScrollView } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { COLORS, SPACING, BORDER_RADIUS } from '../../constants/theme';
import { PrimaryAction, SecondaryAction, ActionTouchable } from '../../components/ScreenActions';
import { useWalletStore, selectLegalAcceptanceCurrent } from '../../store/walletStore';
import { restoreEntry } from '../../navigation/restoreConsent';
import { separateStorageAddedApp } from '../../platform/web/webDevice';

type Nav = { navigate: (screen: string, params?: Record<string, unknown>) => void };

const AddedAppWelcomeScreen = ({ navigation }: { navigation: Nav }) => {
    const { t } = useTranslation();
    const legalAccepted = useWalletStore(selectLegalAcceptanceCurrent);
    // A Mac has a Dock, not a Home Screen.
    const bodyKey = separateStorageAddedApp() === 'mac' ? 'webApp.addedAppWelcome.macBody' : 'webApp.addedAppWelcome.body';

    const openWithPasskey = () => {
        const entry = restoreEntry('PasskeyRestore', legalAccepted);
        navigation.navigate(entry.screen, entry.screen === 'Consent' ? entry.params : undefined);
    };

    return (
        <SafeAreaView style={styles.container}>
            <LinearGradient colors={['#0B0E14', '#0F1621', '#0B0E14']} style={StyleSheet.absoluteFill}
                start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} />
            <ScrollView contentContainerStyle={styles.content}>
                <View style={styles.iconWrap}>
                    <Ionicons name="key-outline" size={36} color={COLORS.primaryLight} />
                </View>
                <Text style={styles.title}>{t('webApp.addedAppWelcome.title')}</Text>
                <Text style={styles.body}>{t(bodyKey)}</Text>
                <View style={styles.actions}>
                    <PrimaryAction label={t('webApp.addedAppWelcome.passkey')} stockIcon="key-outline"
                        onPress={openWithPasskey} testID="added-app-passkey" />
                    <SecondaryAction label={t('webApp.addedAppWelcome.otherWays')}
                        onPress={() => navigation.navigate('RecoveryStart')} testID="added-app-other-ways" />
                </View>
                <ActionTouchable onPress={() => navigation.navigate('Onboarding')} style={styles.newLink}
                    activeOpacity={0.7} testID="added-app-new-wallet">
                    <Text style={styles.newLinkText}>{t('webApp.addedAppWelcome.newWallet')}</Text>
                </ActionTouchable>
            </ScrollView>
        </SafeAreaView>
    );
};

const styles = StyleSheet.create({
    container: { flex: 1, backgroundColor: COLORS.background },
    content: { flexGrow: 1, justifyContent: 'center', padding: SPACING.xl, maxWidth: 520, width: '100%', alignSelf: 'center' },
    iconWrap: {
        width: 72, height: 72, borderRadius: BORDER_RADIUS.round, alignSelf: 'center', alignItems: 'center',
        justifyContent: 'center', backgroundColor: 'rgba(255,255,255,0.06)', marginBottom: SPACING.l,
    },
    title: { color: COLORS.text, fontSize: 26, fontWeight: '700', textAlign: 'center', marginBottom: SPACING.m },
    body: { color: COLORS.textSecondary, fontSize: 16, lineHeight: 23, textAlign: 'center', marginBottom: SPACING.xl },
    actions: { gap: SPACING.m },
    newLink: { marginTop: SPACING.xl, alignSelf: 'center', padding: SPACING.s },
    newLinkText: { color: COLORS.textTertiary, fontSize: 15, textDecorationLine: 'underline' },
});

export default AddedAppWelcomeScreen;
