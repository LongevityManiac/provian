/**
 * Web app on an iPhone or iPad, once the Provian iPhone app is live on the App Store: a card on
 * Home that says so and offers the move, with the App Store listing and "Add your phone" (which
 * hands the wallet to the app). It turns on by itself when Apple publishes the listing
 * (useAppStoreListing); until then, and on any other device, it draws nothing.
 */
import React from 'react';
import { Linking, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useTranslation } from 'react-i18next';
import type { AppParamList } from '../navigation/types';
import { COLORS, SPACING, BORDER_RADIUS } from '../constants/theme';
import { actionStyles, PrimaryAction, SecondaryAction } from '../components/ScreenActions';
import { useAppStoreListing } from './web/useAppStoreListing';

export default function WebAppStoreCard(): React.ReactElement | null {
    const { t } = useTranslation();
    const navigation = useNavigation<NativeStackNavigationProp<AppParamList>>();
    const listing = useAppStoreListing();
    if (!listing) return null;
    return (
        <View style={styles.card} testID="web-app-store-card">
            <View style={styles.titleRow}>
                <Ionicons name="logo-apple" size={22} color={COLORS.chrome} />
                <Text accessibilityRole="header" style={[actionStyles.sectionTitle, styles.title]}>{t('webApp.appStore.title')}</Text>
            </View>
            <Text style={actionStyles.body}>{t('webApp.appStore.body')}</Text>
            <PrimaryAction stockIcon="logo-apple-appstore" label={t('webApp.appStore.open')}
                onPress={() => { void Linking.openURL(listing); }} />
            <SecondaryAction stockIcon="phone-portrait-outline" label={t('webApp.addPhone.title')}
                onPress={() => navigation.navigate('AddYourPhone')} />
        </View>
    );
}

const styles = StyleSheet.create({
    card: {
        gap: SPACING.s, padding: SPACING.m, borderRadius: BORDER_RADIUS.xl,
        borderWidth: 1, borderColor: COLORS.primary, backgroundColor: COLORS.surface,
    },
    titleRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.s },
    title: { flex: 1 },
});
