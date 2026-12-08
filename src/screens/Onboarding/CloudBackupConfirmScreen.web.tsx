/**
 * CloudBackupConfirmScreen, web app: back up the wallet before it is used, as on the phone.
 * Three choices, none skippable:
 *   1. Passkey backup — the seed encrypted under the passkey's secret and the PIN, stored by
 *      Provian, which can never open it. Restore on another computer with the passkey and PIN.
 *      Offered first and recommended on every Apple device, Mac, iPhone and iPad (iCloud Keychain
 *      syncs the passkey to the person's other devices). Only a synced passkey can carry it: one
 *      kept on this device alone is refused (by the relay, from the passkey's signed answer) and
 *      the screen says so, leaving the other two.
 *   2. Google Drive — the same app folder and format the Android app uses, encrypted with a backup
 *      password of its own under the Drive rule (at least 10 characters, not only digits; the same
 *      validator as the Android app), with the memory-hard KDF. When the Drive already holds
 *      another wallet's backup, this wallet's goes beside it: a backup never replaces another's.
 *   3. The recovery phrase, written down (PhraseBackupScreen).
 * Same continuation as the phone screen: back to Settings, into the app after a restore, or on to
 * Attestation during onboarding.
 */
import React, { useEffect, useState } from 'react';
import { View, Text, StyleSheet, ActivityIndicator, TextInput } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useTranslation } from 'react-i18next';
import { ActionTouchable } from '../../components/ScreenActions';
import BackButton from '../../components/BackButton';
import KeyboardSafeScrollView from '../../components/KeyboardSafeScrollView';
import { COLORS, SPACING, BORDER_RADIUS } from '../../constants/theme';
import { isBiometricActionValid, withBiometricAction } from '../../core/security/biometricAction';
import { registerWhileApproved } from '../../core/wallet/humanWalletAddressProof';
import SeedManager from '../../core/wallet/SeedManager';
import RelayAPIService from '../../services/RelayAPIService';
import { createCloudBackup, recordBackupMadeNow } from '../../core/recovery/cloud/CloudBackupV2';
import { clearBackupRequired } from '../../core/recovery/cloud/backupRequirement';
import { routeAfterRequiredBackup } from '../../navigation/afterRequiredBackup';
import { useWalletStore } from '../../store/walletStore';
import { markPasskeyBackup } from '../../core/recovery/passkeyBackupMark';
import { chooseCloudAccount, signInForRecovery } from '../../core/recovery/cloud/ProvianCloudKeychainSync';
import {
    assertForBackup,
    canMakePasskeyBackup,
    makePasskeyBackup,
    passkeyBackupRefusedAsDeviceBound,
    PasskeyNotSyncedError,
} from '../../platform/web/passkeyBackup';
import { PasskeyCancelledError } from '../../platform/web/passkey';
import { preloadGoogleIdentity } from '../../platform/web/googleDriveWeb';
import {
    BACKUP_PASSWORD_MAX_LENGTH,
    DRIVE_BACKUP_PASSWORD_MIN_LENGTH,
    driveBackupPasswordProblem,
    driveBackupPasswordProblemKey,
} from '../../core/recovery/cloud/backupPassword';
import { isAppleBrowser } from '../../platform/web/webDevice';
import { backupOrder, type BackupMethod } from '../../platform/web/webDeviceChoices';

/** A relay challenge lives five minutes; one is kept ready so the passkey sheet opens inside the click. */
const CHALLENGE_REFRESH_MS = 4 * 60 * 1000;

type Method = BackupMethod;

const CloudBackupConfirmScreen = ({ navigation, route }: { navigation: any; route?: { params?: { fromSettings?: boolean; requiredBeforeApp?: boolean } } }) => {
    const { t } = useTranslation();
    const fromSettings = route?.params?.fromSettings === true;
    const requiredBeforeApp = route?.params?.requiredBeforeApp === true;
    const [busy, setBusy] = useState<Method | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [done, setDone] = useState(false);
    const [drivePassword, setDrivePassword] = useState('');
    const [driveConfirm, setDriveConfirm] = useState('');
    const [driveOpen, setDriveOpen] = useState(false);
    const [challenge, setChallenge] = useState<string | null>(null);
    const passkeyOk = canMakePasskeyBackup();
    const passkeyDeviceBound = passkeyBackupRefusedAsDeviceBound();

    const refreshChallenge = () => {
        RelayAPIService.passkeyBackupChallenge().then(setChallenge, () => setChallenge(null));
    };

    useEffect(() => { preloadGoogleIdentity().catch(() => undefined); }, []);
    useEffect(() => {
        if (!passkeyOk) return undefined;
        refreshChallenge();
        const timer = setInterval(refreshChallenge, CHALLENGE_REFRESH_MS);
        return () => clearInterval(timer);
    }, [passkeyOk]);

    const apple = isAppleBrowser();
    const order = backupOrder(passkeyOk, apple);

    const finish = async () => {
        await AsyncStorage.setItem('@provian_backup_skipped', 'false');
        await clearBackupRequired().catch(() => undefined);
        setDone(true);
        setTimeout(() => {
            if (fromSettings) navigation.goBack();
            else if (requiredBeforeApp) navigation.reset(routeAfterRequiredBackup(useWalletStore.getState()));
            else navigation.navigate('Attestation');
        }, 800);
    };

    // The Drive backup has its own password: the vault PIN may be shorter than the Drive rule.
    const currentDrivePassword = (): string | null => {
        const problem = driveBackupPasswordProblem(drivePassword);
        if (problem) {
            setError(t(driveBackupPasswordProblemKey(problem), { min: DRIVE_BACKUP_PASSWORD_MIN_LENGTH, max: BACKUP_PASSWORD_MAX_LENGTH }));
            return null;
        }
        if (driveConfirm !== drivePassword) { setDriveConfirm(''); setError(t('cloudBackupConfirm.errorMismatch')); return null; }
        return drivePassword;
    };

    const backUpWithPasskey = async () => {
        if (busy) return;
        setBusy('passkey');
        setError(null);
        try {
            // The passkey answers a relay challenge first, inside the click (Safari shows the sheet
            // only there). Its signed answer tells the relay whether the passkey is synced.
            const current = challenge ?? await RelayAPIService.passkeyBackupChallenge();
            setChallenge(null);
            const proof = await assertForBackup(current);
            await withBiometricAction(t('webApp.backup.passkeyPrompt'), async (action) => {
                const mnemonic = await SeedManager.getMnemonic(action);
                if (!mnemonic) throw new Error('seed_unavailable');
                const address = await SeedManager.getEVMAddress(action);
                await makePasskeyBackup({ storePasskeyBackup: (body) => RelayAPIService.storePasskeyBackup(body, action) }, mnemonic, address, proof);
                await markPasskeyBackup(address);
                await recordBackupMadeNow(address);
                // The backup's sign-in may be the first that reached the relay (a failed one in
                // the wallet step leaves the wallet unregistered); register inside this approval.
                // Never fails the backup; one stored-marker read when already registered.
                await registerWhileApproved({
                    register: () => RelayAPIService.ensureHumanWalletRegistered(address, undefined, action),
                    approvalLive: () => isBiometricActionValid(action),
                    delaysMs: [],
                });
            });
            await finish();
        } catch (err) {
            setBusy(null);
            refreshChallenge();
            const message = err instanceof Error ? err.message : String(err);
            if (err instanceof PasskeyNotSyncedError || message === 'passkey_not_synced') setError(t('webApp.backup.passkeyNotSynced'));
            else if (err instanceof PasskeyCancelledError) setError(t('webApp.vault.passkeyCancelled'));
            else setError(t('webApp.backup.failed', { message }));
        }
    };

    const backUpToDrive = async () => {
        if (busy) return;
        const backupPin = currentDrivePassword();
        if (!backupPin) return;
        setBusy('drive');
        setError(null);
        try {
            // The Google popup opens only from the click, so sign in before anything else.
            if (!(await signInForRecovery())) throw new Error(t('webApp.backup.googleNotSignedIn'));
            // Beside any other wallet's backup in this Drive, never over it.
            await createCloudBackup(backupPin);
            await AsyncStorage.setItem('@provian_cloud_backup_enabled', 'true');
            await finish();
        } catch (err) {
            setBusy(null);
            setError(t('webApp.backup.failed', { message: err instanceof Error ? err.message : String(err) }));
        }
    };

    // Another Google account, or Drive access granted again: Google's chooser opens from the click.
    const chooseGoogleAccount = async () => {
        if (busy) return;
        setError(null);
        try {
            if (!(await chooseCloudAccount())) setError(t('webApp.backup.googleNotSignedIn'));
        } catch (err) {
            setError(t('webApp.backup.failed', { message: err instanceof Error ? err.message : String(err) }));
        }
    };

    const writePhrase = () => navigation.navigate('PhraseBackup', { fromSettings, requiredBeforeApp });

    const card = (method: Method, index: number) => {
        const recommended = index === 0;
        const icon = method === 'passkey' ? 'finger-print' : method === 'drive' ? 'logo-google' : 'key';
        const onPress = method === 'passkey' ? backUpWithPasskey : method === 'drive' ? () => { setError(null); setDriveOpen(true); } : writePhrase;
        return (
            <ActionTouchable key={method} style={styles.card} onPress={() => { void onPress(); }} disabled={busy !== null}>
                <View style={styles.cardRow}>
                    <View style={styles.cardIcon}><Ionicons name={icon} size={22} color={COLORS.primary} /></View>
                    <View style={styles.cardText}>
                        <Text style={styles.cardTitle}>{t(`webApp.backup.${method}Title`)}</Text>
                        <Text style={styles.cardDesc}>{t(`webApp.backup.${method}Desc`)}</Text>
                    </View>
                    {busy === method ? <ActivityIndicator color={COLORS.primary} /> : <Ionicons name="chevron-forward" size={20} color={COLORS.textMuted} />}
                </View>
                {recommended && <Text style={styles.badge}>{t(apple && method === 'passkey' ? 'webApp.backup.recommendedApple' : 'webApp.backup.recommended')}</Text>}
            </ActionTouchable>
        );
    };

    // The Drive backup's own password, shown under the Drive card once it is chosen.
    const drivePanel = (
        <View style={styles.drivePanel}>
            <Text style={styles.cardTitle}>{t('driveBackup.webPasswordTitle')}</Text>
            <Text style={styles.cardDesc}>{t('driveBackup.hint', { min: DRIVE_BACKUP_PASSWORD_MIN_LENGTH })}</Text>
            <TextInput style={styles.input} value={drivePassword} onChangeText={setDrivePassword} secureTextEntry maxLength={BACKUP_PASSWORD_MAX_LENGTH}
                placeholder={t('cloudBackupConfirm.placeholderPassword')} placeholderTextColor={COLORS.textMuted} accessibilityLabel={t('cloudBackupConfirm.placeholderPassword')} />
            <TextInput style={styles.input} value={driveConfirm} onChangeText={setDriveConfirm} secureTextEntry maxLength={BACKUP_PASSWORD_MAX_LENGTH}
                placeholder={t('cloudBackupConfirm.placeholderReenter')} placeholderTextColor={COLORS.textMuted} accessibilityLabel={t('cloudBackupConfirm.placeholderReenter')}
                onSubmitEditing={() => { void backUpToDrive(); }} />
            <ActionTouchable style={styles.driveButton} onPress={() => { void backUpToDrive(); }} disabled={busy !== null} accessibilityRole="button">
                {busy === 'drive' ? <ActivityIndicator color={COLORS.onPrimary} /> : <Text style={styles.driveButtonText}>{t('driveBackup.webBackUpButton')}</Text>}
            </ActionTouchable>
            <ActionTouchable style={styles.linkButton} onPress={() => { void chooseGoogleAccount(); }} disabled={busy !== null} accessibilityRole="button">
                <Text style={styles.linkText}>{t('cloudRecovery.useAnotherGoogleAccount')}</Text>
            </ActionTouchable>
        </View>
    );

    return (
        <SafeAreaView style={styles.container}>
            {(fromSettings) && <View style={styles.header}><BackButton onPress={() => navigation.goBack()} /></View>}
            <KeyboardSafeScrollView contentContainerStyle={styles.content}>
                <View style={styles.icon}><Ionicons name={done ? 'checkmark-circle' : 'shield-checkmark'} size={44} color={done ? COLORS.success : COLORS.primary} /></View>
                <Text style={styles.title} accessibilityRole="header">{done ? t('webApp.backup.doneTitle') : t('webApp.backup.title')}</Text>
                {!done && <Text style={styles.body}>{t('webApp.backup.body')}</Text>}
                {!done && passkeyDeviceBound && <Text style={styles.note}>{t('webApp.backup.passkeyNotSynced')}</Text>}
                {!done && order.map((method, index) => (
                    <React.Fragment key={method}>
                        {card(method, index)}
                        {method === 'drive' && driveOpen && drivePanel}
                    </React.Fragment>
                ))}
                {!!error && <Text style={styles.error} accessibilityLiveRegion="polite">{error}</Text>}
                {!done && <Text style={styles.note}>{t('webApp.backup.note')}</Text>}
            </KeyboardSafeScrollView>
        </SafeAreaView>
    );
};

const styles = StyleSheet.create({
    container: { flex: 1, backgroundColor: COLORS.background },
    header: { paddingHorizontal: SPACING.l, paddingTop: SPACING.s },
    content: { flexGrow: 1, paddingHorizontal: SPACING.l, paddingVertical: SPACING.xl, maxWidth: 560, width: '100%', alignSelf: 'center' },
    icon: { width: 84, height: 84, borderRadius: 42, backgroundColor: COLORS.primaryMuted, alignItems: 'center', justifyContent: 'center', alignSelf: 'center', marginBottom: SPACING.l },
    title: { color: COLORS.chrome, fontSize: 26, fontFamily: 'Inter_700Bold', textAlign: 'center', marginBottom: SPACING.s },
    body: { color: COLORS.chromeMuted, fontSize: 15, lineHeight: 22, textAlign: 'center', marginBottom: SPACING.l },
    input: { backgroundColor: COLORS.surfaceHighlight, color: COLORS.chrome, borderRadius: BORDER_RADIUS.m, paddingHorizontal: SPACING.m, paddingVertical: SPACING.m, fontSize: 17, marginTop: SPACING.s },
    drivePanel: { backgroundColor: COLORS.surface, borderRadius: BORDER_RADIUS.l, padding: SPACING.m, marginBottom: SPACING.m, borderWidth: 1, borderColor: COLORS.primary },
    driveButton: { backgroundColor: COLORS.primary, borderRadius: BORDER_RADIUS.xl, paddingVertical: SPACING.m, alignItems: 'center', marginTop: SPACING.m },
    driveButtonText: { color: COLORS.onPrimary, fontSize: 16, fontFamily: 'Inter_600SemiBold' },
    linkButton: { alignItems: 'center', paddingVertical: SPACING.s, marginTop: SPACING.s },
    linkText: { color: COLORS.primary, fontSize: 14, fontFamily: 'Inter_600SemiBold' },
    card: { backgroundColor: COLORS.surface, borderRadius: BORDER_RADIUS.l, padding: SPACING.m, marginBottom: SPACING.m, borderWidth: 1, borderColor: COLORS.surfaceHighlight },
    cardRow: { flexDirection: 'row', alignItems: 'center' },
    cardIcon: { width: 44, height: 44, borderRadius: 22, backgroundColor: COLORS.primaryMuted, alignItems: 'center', justifyContent: 'center', marginRight: SPACING.m },
    cardText: { flex: 1, marginRight: SPACING.s },
    cardTitle: { color: COLORS.chrome, fontSize: 16, fontFamily: 'Inter_600SemiBold', marginBottom: 4 },
    cardDesc: { color: COLORS.chromeMuted, fontSize: 13, lineHeight: 19 },
    badge: { alignSelf: 'flex-start', marginTop: SPACING.s, color: COLORS.primary, fontSize: 12, fontFamily: 'Inter_600SemiBold' },
    error: { color: COLORS.error, fontSize: 14, marginTop: SPACING.s, marginBottom: SPACING.m },
    note: { color: COLORS.textMuted, fontSize: 13, lineHeight: 19, marginTop: SPACING.s, textAlign: 'center' },
});

export default CloudBackupConfirmScreen;
