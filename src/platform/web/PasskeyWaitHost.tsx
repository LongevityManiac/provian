/**
 * Web only: when a passkey request has waited on the browser for a while with no answer, say so and
 * offer Cancel. A browser with no way to make or use the passkey on this device (no Touch ID, Face ID
 * or Windows Hello set up, no passkey app) can wait without drawing anything; the person is never
 * left on a spinner. Cancelling rejects the request as cancelled, and the screen that asked offers
 * to try again.
 */
import React, { useEffect, useState } from 'react';
import { Modal, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { ActionTouchable } from '../../components/ScreenActions';
import { BORDER_RADIUS, COLORS, SPACING } from '../../constants/theme';
import { cancelPasskeyRequest, onPasskeyRequestChange, passkeyRequestStartedAt } from './passkey';

/** How long a request may wait with no answer before the notice shows. */
export const PASSKEY_WAIT_NOTICE_MS = 10_000;

export default function PasskeyWaitHost(): React.ReactElement | null {
    const { t } = useTranslation();
    const [startedAt, setStartedAt] = useState<number | null>(() => passkeyRequestStartedAt());
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => onPasskeyRequestChange(() => { setStartedAt(passkeyRequestStartedAt()); setNow(Date.now()); }), []);
    useEffect(() => {
        if (startedAt === null) return undefined;
        const remaining = startedAt + PASSKEY_WAIT_NOTICE_MS - Date.now();
        if (remaining <= 0) return undefined;
        const timer = setTimeout(() => setNow(Date.now()), remaining);
        return () => clearTimeout(timer);
    }, [startedAt]);
    if (startedAt === null || now - startedAt < PASSKEY_WAIT_NOTICE_MS) return null;
    return (
        <Modal visible transparent animationType="fade" onRequestClose={cancelPasskeyRequest}>
            <View style={styles.backdrop}>
                <View style={styles.card} accessibilityRole="alert" testID="passkey-wait-notice">
                    <Ionicons name="finger-print" size={32} color={COLORS.primary} style={styles.icon} />
                    <Text style={styles.title}>{t('webApp.passkeyWait.title')}</Text>
                    <Text style={styles.body}>{t('webApp.passkeyWait.body')}</Text>
                    <Text style={styles.body}>{t('webApp.passkeyWait.fix')}</Text>
                    <ActionTouchable style={styles.button} onPress={cancelPasskeyRequest} testID="passkey-wait-cancel">
                        <Text style={styles.buttonText}>{t('webApp.passkeyWait.cancel')}</Text>
                    </ActionTouchable>
                </View>
            </View>
        </Modal>
    );
}

const styles = StyleSheet.create({
    backdrop: { flex: 1, backgroundColor: 'rgba(5, 8, 14, 0.78)', alignItems: 'center', justifyContent: 'center', padding: SPACING.m },
    card: { width: '100%', maxWidth: 440, backgroundColor: COLORS.surfaceElevated, borderRadius: BORDER_RADIUS.l, padding: SPACING.l },
    icon: { alignSelf: 'center', marginBottom: SPACING.s },
    title: { color: COLORS.chrome, fontSize: 18, fontFamily: 'Inter_600SemiBold', marginBottom: SPACING.s, textAlign: 'center' },
    body: { color: COLORS.chromeMuted, fontSize: 15, lineHeight: 22, marginBottom: SPACING.m },
    button: { backgroundColor: COLORS.primary, borderRadius: BORDER_RADIUS.m, paddingVertical: SPACING.m, alignItems: 'center' },
    buttonText: { color: COLORS.onPrimary, fontSize: 16, fontFamily: 'Inter_600SemiBold' },
});
