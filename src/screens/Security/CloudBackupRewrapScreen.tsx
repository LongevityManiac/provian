/**
 * CloudBackupRewrapScreen — strengthen an older Google Drive backup (Android app and web app).
 *
 * Opened over the app after an unlock whose wallet's Drive backup is still the older kind
 * (driveBackupRewrapDue). The person sets a new backup password under the Drive rule (at least 10
 * characters, not only digits); rewrapCloudBackup re-encrypts the seed from this device with the
 * memory-hard KDF and replaces the old backup only once the new one is saved and proven to
 * restore. "Later" closes the screen and the wallet stays usable; the next unlock asks again.
 * Never shown on iPhone: iCloud Keychain backups are left as they are.
 */
import React, { useState } from 'react';
import { View, Text, StyleSheet, TextInput, ActivityIndicator } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { ActionTouchable } from '../../components/ScreenActions';
import KeyboardSafeScrollView from '../../components/KeyboardSafeScrollView';
import { COLORS, SPACING, BORDER_RADIUS } from '../../constants/theme';
import { rewrapCloudBackup } from '../../core/recovery/cloud/CloudBackupV2';
import { signInForRecovery } from '../../core/recovery/cloud/ProvianCloudKeychainSync';
import {
    BACKUP_PASSWORD_MAX_LENGTH,
    DRIVE_BACKUP_PASSWORD_MIN_LENGTH,
    driveBackupPasswordProblem,
    driveBackupPasswordProblemKey,
} from '../../core/recovery/cloud/backupPassword';
import { errorDisplayCopy } from '../../i18n/displayCopy';

type Stage = 'enter' | 'working' | 'done';

interface RewrapNavigation {
    goBack(): void;
    canGoBack?(): boolean;
    reset(state: { index: number; routes: Array<{ name: string }> }): void;
}

const CloudBackupRewrapScreen = ({ navigation }: { navigation: RewrapNavigation }) => {
    const { t } = useTranslation();
    const [stage, setStage] = useState<Stage>('enter');
    const [password, setPassword] = useState('');
    const [confirm, setConfirm] = useState('');
    const [error, setError] = useState<string | null>(null);

    const close = () => {
        if (navigation.canGoBack?.() === false) navigation.reset({ index: 0, routes: [{ name: 'MainTabs' }] });
        else navigation.goBack();
    };

    const submit = async () => {
        if (stage !== 'enter') return;
        const problem = driveBackupPasswordProblem(password);
        if (problem) {
            setError(t(driveBackupPasswordProblemKey(problem), { min: DRIVE_BACKUP_PASSWORD_MIN_LENGTH, max: BACKUP_PASSWORD_MAX_LENGTH }));
            return;
        }
        if (confirm !== password) {
            setConfirm('');
            setError(t('cloudBackupConfirm.errorMismatch'));
            return;
        }
        setError(null);
        try {
            // Google sign-in first, inside the tap: the web app's Google window opens only from one.
            if (!(await signInForRecovery())) throw new Error('google_sign_in_required');
            setStage('working');
            await rewrapCloudBackup(password);
            setPassword('');
            setConfirm('');
            setStage('done');
            setTimeout(close, 1200);
        } catch (err) {
            setStage('enter');
            setConfirm('');
            const message = err instanceof Error ? err.message : String(err);
            setError(/sign in|sign-in|signed in|google_sign_in/i.test(message)
                ? t('driveBackup.rewrapSignIn')
                : t('driveBackup.rewrapFailed'));
        }
    };

    if (stage === 'done') {
        return (
            <SafeAreaView style={styles.container}>
                <View style={styles.centered}>
                    <View style={[styles.icon, styles.iconDone]}><Ionicons name="checkmark-circle" size={44} color={COLORS.success} /></View>
                    <Text style={styles.title} accessibilityRole="header">{t('driveBackup.rewrapDoneTitle')}</Text>
                    <Text style={styles.body}>{t('driveBackup.rewrapDoneBody')}</Text>
                </View>
            </SafeAreaView>
        );
    }

    const working = stage === 'working';
    const ready = password.length > 0 && confirm.length > 0 && !working;
    return (
        <SafeAreaView style={styles.container}>
            <KeyboardSafeScrollView contentContainerStyle={styles.content}>
                <View style={styles.icon}>
                    {working ? <ActivityIndicator color={COLORS.warning} /> : <Ionicons name="shield-half" size={40} color={COLORS.warning} />}
                </View>
                <Text style={styles.title} accessibilityRole="header">
                    {working ? t('driveBackup.rewrapWorkingTitle') : t('driveBackup.rewrapTitle')}
                </Text>
                <Text style={styles.body}>{working ? t('driveBackup.rewrapWorkingBody') : t('driveBackup.rewrapBody')}</Text>

                {!!error && (
                    <View style={styles.errorBanner} accessibilityLiveRegion="polite">
                        <Ionicons name="warning" size={16} color={COLORS.errorLight} />
                        <Text style={styles.errorText}>{errorDisplayCopy(error)}</Text>
                    </View>
                )}

                {!working && (
                    <>
                        <TextInput
                            style={styles.input}
                            value={password}
                            onChangeText={(v) => setPassword(v.slice(0, BACKUP_PASSWORD_MAX_LENGTH))}
                            placeholder={t('driveBackup.newPasswordPlaceholder')}
                            placeholderTextColor={COLORS.textMuted}
                            accessibilityLabel={t('driveBackup.newPasswordPlaceholder')}
                            secureTextEntry
                            autoCapitalize="none"
                            autoCorrect={false}
                            maxLength={BACKUP_PASSWORD_MAX_LENGTH}
                        />
                        <TextInput
                            style={styles.input}
                            value={confirm}
                            onChangeText={(v) => setConfirm(v.slice(0, BACKUP_PASSWORD_MAX_LENGTH))}
                            placeholder={t('cloudBackupConfirm.placeholderReenter')}
                            placeholderTextColor={COLORS.textMuted}
                            accessibilityLabel={t('cloudBackupConfirm.placeholderReenter')}
                            secureTextEntry
                            autoCapitalize="none"
                            autoCorrect={false}
                            maxLength={BACKUP_PASSWORD_MAX_LENGTH}
                            onSubmitEditing={() => { void submit(); }}
                        />
                        <Text style={styles.hint}>{t('driveBackup.hint', { min: DRIVE_BACKUP_PASSWORD_MIN_LENGTH })}</Text>

                        <ActionTouchable
                            style={[styles.primaryButton, !ready && styles.buttonDisabled]}
                            onPress={() => { void submit(); }}
                            disabled={!ready}
                            accessibilityRole="button"
                        >
                            <Text style={styles.primaryButtonText}>{t('driveBackup.rewrapButton')}</Text>
                        </ActionTouchable>
                        <ActionTouchable style={styles.secondaryButton} onPress={close} accessibilityRole="button">
                            <Text style={styles.secondaryButtonText}>{t('driveBackup.rewrapLater')}</Text>
                        </ActionTouchable>
                        <Text style={styles.note}>{t('driveBackup.rewrapLaterNote')}</Text>
                    </>
                )}
            </KeyboardSafeScrollView>
        </SafeAreaView>
    );
};

const styles = StyleSheet.create({
    container: { flex: 1, backgroundColor: COLORS.background },
    content: { flexGrow: 1, justifyContent: 'center', paddingHorizontal: SPACING.l, paddingVertical: SPACING.xl, maxWidth: 560, width: '100%', alignSelf: 'center' },
    centered: { flex: 1, justifyContent: 'center', alignItems: 'center', paddingHorizontal: SPACING.l },
    icon: { width: 84, height: 84, borderRadius: 42, backgroundColor: COLORS.warningMuted, alignItems: 'center', justifyContent: 'center', alignSelf: 'center', marginBottom: SPACING.l },
    iconDone: { backgroundColor: COLORS.successMuted },
    title: { color: COLORS.chrome, fontSize: 24, fontWeight: '700', textAlign: 'center', marginBottom: SPACING.s },
    body: { color: COLORS.chromeMuted, fontSize: 15, lineHeight: 22, textAlign: 'center', marginBottom: SPACING.l },
    errorBanner: { flexDirection: 'row', alignItems: 'center', backgroundColor: COLORS.errorMuted, borderRadius: BORDER_RADIUS.m, padding: SPACING.m, marginBottom: SPACING.m, gap: SPACING.s },
    errorText: { color: COLORS.errorLight, fontSize: 14, flex: 1 },
    input: { backgroundColor: COLORS.surfaceHighlight, color: COLORS.chrome, borderRadius: BORDER_RADIUS.m, borderWidth: 1, borderColor: COLORS.border, paddingHorizontal: SPACING.m, paddingVertical: SPACING.m, fontSize: 17, marginBottom: SPACING.s },
    hint: { color: COLORS.textSecondary, fontSize: 13, textAlign: 'center', marginTop: SPACING.xs, marginBottom: SPACING.l },
    primaryButton: { backgroundColor: COLORS.primary, borderRadius: BORDER_RADIUS.xl, paddingVertical: SPACING.m, alignItems: 'center' },
    primaryButtonText: { color: COLORS.onPrimary, fontSize: 16, fontWeight: '600' },
    buttonDisabled: { opacity: 0.5 },
    secondaryButton: { marginTop: SPACING.m, paddingVertical: SPACING.m, alignItems: 'center' },
    secondaryButtonText: { color: COLORS.textSecondary, fontSize: 15, fontWeight: '500' },
    note: { color: COLORS.textMuted, fontSize: 13, lineHeight: 19, textAlign: 'center', marginTop: SPACING.xs },
});

export default CloudBackupRewrapScreen;
