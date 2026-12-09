import { ActionTouchable } from '../../components/ScreenActions';
import { clearHomeBalanceVerification, prepareHomeBalanceVerification } from '../../core/protocol/homeBalanceVerification';
import { isTestnet } from '../../core/shared/environment';
import { errorDisplayCopy } from '../../i18n/displayCopy';
import { withBiometricAction, assertBiometricAction, BiometricSessionRequiredError } from '../../core/security/biometricAction';
import { startUnlockWhenInFront, watchAttemptForBackground } from './lockAutoUnlock';
import React, { useEffect, useRef, useState } from 'react';
import {
    View,
    Text,
    Image,
    StyleSheet,
    ActivityIndicator,
    AppState,
    Alert,
    Platform,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import { Ionicons } from '@expo/vector-icons';
import * as Device from 'expo-device';
import { useTranslation } from 'react-i18next';
import { COLORS, SPACING, BORDER_RADIUS, GRADIENTS } from '../../constants/theme';
import { useWalletStore } from '../../store/walletStore';
import { useBiometricLabel } from '../../core/security/biometricLabel';
import { requireBiometric, BiometricNotAvailableError, BiometricAuthError, BiometricRateLimitError } from '../../core/security/requireBiometric';
import SeedManager from '../../core/wallet/SeedManager';
import WalletCreationService from '../../core/wallet/WalletCreationService';
import { onWalletUnlocked, primeMailboxKeysAtUnlock, probeRelaySessionAtLock } from '../../core/meter/phoneMeterRuntime';
import { driveBackupRewrapDue, hasCloudBackup } from '../../core/recovery/cloud/CloudBackupV2';
import { resolveBackupGate } from '../../core/recovery/cloud/backupRequirement';
import { landAfterUnlock } from '../../navigation/afterUnlock';
import { legalReviewRequired } from '../../core/legal/legalAcceptance';
import { readHumanCurrentAddresses } from '../../core/recourse/human-account';
import { clearLocalWallet } from '../../core/wallet/clearLocalWallet';
import { browserWalletPresence } from '../../platform/browserHoldsWallet';

const isSimulator = !Device.isDevice;

const WalletLockScreen = ({ navigation }: any) => {
    const { t } = useTranslation();
    const { setAuthenticated, userName } = useWalletStore();
    const bio = useBiometricLabel();
    const [isAuthenticating, setIsAuthenticating] = useState(false);
    const [error, setError] = useState<string | null>(null);
    // Track when biometric is unavailable so we can show recovery option
    const [biometricUnavailable, setBiometricUnavailable] = useState(false);
    // Re-entry guard: don't fire a second authenticate() while one is in
    // flight (double-tap Try Again, or a remount-triggered auto-trigger).
    // A ref avoids duplicate tap handling and redundant state churn, so the
    // check is synchronous and survives the render between calls.
    const authInFlight = useRef(false);
    // The automatic unlock waiting for the app to come to the front (lockAutoUnlock.ts).
    const pendingAutoUnlock = useRef<(() => void) | null>(null);
    // Web: a vault record this app cannot read. Nothing is cleared because of it; the person can
    // remove the browser's copy with the confirmed option below.
    const [vaultUnreadable, setVaultUnreadable] = useState(false);
    const cancelAutoUnlock = () => {
        pendingAutoUnlock.current?.();
        pendingAutoUnlock.current = null;
    };

    const authenticate = async () => {
        if (authInFlight.current) {
            return;
        }
        authInFlight.current = true;
        setIsAuthenticating(true);
        setError(null);
        // Whether the app left the front during this attempt: the one refusal that is not an error.
        const attempt = watchAttemptForBackground(AppState);

        try {
            const address = useWalletStore.getState().address;
            if (address && !isTestnet()) prepareHomeBalanceVerification(address);
            return await withBiometricAction(t('walletLock.biometricPrompt'), async (biometricAction) => {

                assertBiometricAction(biometricAction);
                setBiometricUnavailable(false);
                // [] Carry an installed wallet's seed over to the re-enrollment-
                // proof store right after unlock (no user step beyond the OS prompts
                // the ACLs require; the old item is removed only after the new one
                // reads back verified; failure retries next unlock). For a wallet that
                // already moved, the live seed slot is checked WITHOUT a prompt (a
                // missing item, or on Android a permanently invalidated key) and any
                // doubt is settled by a real read. If the wallet is known but its seed
                // cannot be read, open the restore flow on top of the wallet — never
                // "no wallet", never a new seed over it. (The unlock prompt itself is
                // not the seed read: the seed ACL admits the device passcode, which
                // is not allowed as an app-unlock factor.)
                const seedStorage = await SeedManager.migrateSeedStorageIfNeeded(biometricAction).catch(() => 'deferred' as const);
                const seedUnreadable = seedStorage === 'unreadable';
                // [] The persisted display address must name the wallet whose
                // seed is stored (a create/import killed after the seed committed but
                // before the screen saved the address would otherwise keep showing,
                // and receiving to, the previous wallet).
                const known = await WalletCreationService.getInstance().reconcileStoredAddresses().catch(() => null);
                if (known) {
                    const current = await readHumanCurrentAddresses(known);
                    const state = useWalletStore.getState();
                    if (state.address && state.address.toLowerCase() !== current.evm.toLowerCase()) state.setAddress(current.evm);
                    if (current.sol && state.solanaAddress && state.solanaAddress !== current.sol) state.setSolanaAddress(current.sol);
                }
                assertBiometricAction(biometricAction);
                // A restored wallet that still owes its cloud backup (the app was closed on the
                // backup screen) goes back to it before the app.
                const backupGate = seedUnreadable
                    ? 'app'
                    : await resolveBackupGate(known?.evm ?? useWalletStore.getState().address ?? null, hasCloudBackup);
                // Terms or a Privacy Policy changed since this install accepted them: review and accept first.
                const termsGate = legalReviewRequired(useWalletStore.getState()) ? 'terms' as const : 'app' as const;
                const gate = seedUnreadable ? 'restore' : backupGate === 'backup' ? 'backup' : termsGate;
                if (gate === 'app' || gate === 'terms') await primeMailboxKeysAtUnlock(biometricAction);
                assertBiometricAction(biometricAction);
                if (gate !== 'app') clearHomeBalanceVerification();
                landAfterUnlock(navigation, gate, () => setAuthenticated(true));
                // An older Google Drive backup (Android, web) is strengthened at the next unlock:
                // the prompt opens over the app, never blocks it, and asks again at every unlock
                // until done. Checked in the background so the unlock itself never waits on Drive.
                if (gate === 'app') {
                    const rewrapAddress = known?.evm ?? useWalletStore.getState().address;
                    if (rewrapAddress) {
                        void driveBackupRewrapDue(rewrapAddress)
                            .then((due) => { if (due) navigation.navigate('CloudBackupRewrap'); })
                            .catch(() => undefined);
                    }
                }
                if (gate === 'app') await onWalletUnlocked(useWalletStore.getState().address, biometricAction);

            }, undefined);
        } catch (err) {
            clearHomeBalanceVerification();
            if (err instanceof BiometricNotAvailableError) {
                // When biometric is unavailable (user removed enrollment),
                // show a clear message with a recovery option instead of a dead end.
                setBiometricUnavailable(true);
                setError(
                    errorDisplayCopy(err.isEnrolled === false
                        ? t('walletLock.errorNoBiometricEnrolled')
                        : err.message),
                );
            } else if (err instanceof BiometricRateLimitError) {
                // [Audit #24] Surface the cooldown honestly with the wait time
                // instead of a generic "Something went wrong". This path is
                // reachable after repeated genuine biometric failures (a cancel
                // no longer arms the cooldown).
                const secs = Math.ceil(err.retryAfterMs / 1000);
                setError(t('walletLock.errorTooManyAttempts', { seconds: secs }));
            } else if (err instanceof BiometricAuthError) {
                setError(t('walletLock.errorAuthFailed'));
            } else if (err instanceof BiometricSessionRequiredError && attempt.wentBackground()) {
                // Refused because the app (or the browser tab) left the front during the attempt:
                // nothing went wrong. Ask again once it is active again.
                cancelAutoUnlock();
                pendingAutoUnlock.current = startUnlockWhenInFront(AppState, () => { void authenticate(); });
            } else {
                setError(t('walletLock.errorGeneric'));
                console.error('[WalletLockScreen] Auth error:', err);
            }
        } finally {
            attempt.stop();
            setIsAuthenticating(false);
            authInFlight.current = false;
        }
    };

    // The person asked: the automatic unlock still waiting is dropped, so it never prompts again
    // after this attempt (a cancelled prompt stays cancelled until the person asks again).
    const authenticateNow = () => {
        cancelAutoUnlock();
        void authenticate();
    };

    // Web only: a browser can hold a wallet its owner can no longer open here (its passkey was
    // deleted, or it was a test wallet). This removes the browser's copy and nothing else: the
    // relay account, the cloud backups and the passkey in the person's passkey manager all stay,
    // because the passkey may be what opens a passkey backup on another device.
    const [isRemoving, setIsRemoving] = useState(false);
    const removeFromBrowser = async () => {
        setIsRemoving(true);
        try {
            cancelAutoUnlock();
            await clearLocalWallet();
            useWalletStore.getState().resetOnboarding();
            navigation.reset({ index: 0, routes: [{ name: 'Onboarding' }] });
        } catch (err) {
            console.error('[WalletLockScreen] Remove from browser failed:', err);
            setIsRemoving(false);
            Alert.alert(t('webApp.removeWallet.failedTitle'), t('webApp.removeWallet.failedBody'));
        }
    };
    const confirmRemoveFromBrowser = () => {
        Alert.alert(t('webApp.removeWallet.title'), t('webApp.removeWallet.body'), [
            { text: t('common.cancel'), style: 'cancel' },
            { text: t('webApp.removeWallet.confirm'), style: 'destructive', onPress: () => { void removeFromBrowser(); } },
        ]);
    };

    const handleSkipForTesting = () => {
        console.log('[WalletLockScreen] Skipping auth for simulator testing');
        landAfterUnlock(navigation, 'app', () => setAuthenticated(true));
    };

    // While the person looks at the lock screen, check the relay session with no approval: an
    // expired session is found before the unlock, so the unlock can renew it in its own approval.
    useEffect(() => {
        probeRelaySessionAtLock(useWalletStore.getState().address);
    }, []);

    // Web: an open tab keeps the code it loaded. At the lock screen, before anything is unlocked,
    // reload once when the server now serves a newer build, so a shipped fix reaches the person.
    useEffect(() => {
        if (Platform.OS !== 'web') return;
        void import('../../platform/web/webUpdateCheck').then(m => m.reloadIfNewerWebBuildNow()).catch(() => undefined);
    }, []);

    // Auto-trigger authentication on mount (skip on simulator)
    useEffect(() => {
        // A browser whose vault is gone has no wallet it can open (its seed is sealed under the
        // vault), however the app's saved state reads: go to the welcome screen rather than ask
        // for a passkey and PIN that can open nothing. Nothing is erased: the browser's PEs, its
        // device key and everything else stay until the person removes them with the confirmed
        // option. A vault this app cannot read is not a missing one: say so, and leave it.
        const presence = browserWalletPresence();
        if (presence === 'missing') {
            useWalletStore.getState().resetOnboarding();
            navigation.reset({ index: 0, routes: [{ name: 'Onboarding' }] });
            return;
        }
        if (presence === 'unreadable') {
            setVaultUnreadable(true);
            return;
        }
        if (isSimulator) {
            // Don't auto-trigger on simulator - let user tap skip button
            return;
        }
        // Only once the app is in front: a browser tab opened in the background would otherwise be
        // refused at once and show an error before the person has seen the page.
        pendingAutoUnlock.current = startUnlockWhenInFront(AppState, () => { void authenticate(); });
        return () => {
            pendingAutoUnlock.current?.();
            pendingAutoUnlock.current = null;
        };
    }, []);

    return (
        <SafeAreaView style={styles.container}>
            <LinearGradient
                colors={GRADIENTS.backgroundDiagonal}
                style={StyleSheet.absoluteFill}
                start={{ x: 0, y: 0 }}
                end={{ x: 1, y: 1 }}
            />

            <View style={styles.content}>
                {/* Logo */}
                <View style={styles.logoContainer}>
                    <Image
                        source={require('../../../assets/images/provian-logo.png')}
                        style={{ width: 140, height: 140 }}
                        resizeMode="contain"
                    />
                </View>

                {/* App Name */}
                <Text style={styles.appName}>PROVIAN</Text>
                <Text style={styles.subtitle}>{t('walletLock.subtitle')}</Text>

                {/* Welcome Back */}
                {userName && (
                    <Text style={styles.welcomeText}>
                        {t('walletLock.welcomeBack', { name: userName })}
                    </Text>
                )}

                {/* Spacer */}
                <View style={{ flex: 1 }} />

                {/* Lock Icon & Status */}
                <View style={styles.lockContainer}>
                    {vaultUnreadable ? (
                        <View style={styles.errorContainer}>
                            <Text style={styles.errorText}>{t('webApp.removeWallet.unreadable')}</Text>
                        </View>
                    ) : isAuthenticating ? (
                        <ActivityIndicator size="large" color={COLORS.primary} />
                    ) : (
                        <ActionTouchable
                            style={styles.unlockButton}
                            onPress={authenticateNow}
                            activeOpacity={0.7}
                        >
                            <View style={styles.faceIdIcon}>
                                <Ionicons name="finger-print" size={40} color={COLORS.primary} />
                            </View>
                            <Text style={styles.unlockText}>{t('walletLock.unlockWith', { method: bio.label })}</Text>
                        </ActionTouchable>
                    )}

                    {error && (
                        <View style={styles.errorContainer}>
                            <Text style={styles.errorText}>{errorDisplayCopy(error)}</Text>
                            <ActionTouchable
                                style={styles.tryAgainButton}
                                onPress={authenticateNow}
                            >
                                <Text style={styles.tryAgainText}>{t('walletLock.tryAgain')}</Text>
                            </ActionTouchable>
                            {/* When biometric is unavailable, offer seed phrase recovery
                                as an escape hatch instead of leaving the user locked out. */}
                            {biometricUnavailable && (
                                <ActionTouchable
                                    style={styles.recoveryButton}
                                    onPress={() => navigation.navigate('RecoveryStart')}
                                >
                                    <Text style={styles.recoveryText}>{t('walletLock.recoverWithSeed')}</Text>
                                </ActionTouchable>
                            )}
                        </View>
                    )}
                </View>

                {/* Spacer */}
                <View style={{ flex: 1 }} />

                {Platform.OS === 'web' && (
                    <ActionTouchable
                        style={styles.recoveryButton}
                        onPress={confirmRemoveFromBrowser}
                        disabled={isAuthenticating || isRemoving}
                        accessibilityRole="button"
                    >
                        <Text style={styles.recoveryText}>{t('webApp.removeWallet.link')}</Text>
                    </ActionTouchable>
                )}

                {/* Simulator bypass requires __DEV__ guard */}
                {__DEV__ && isSimulator && (
                    <ActionTouchable
                        style={styles.skipButton}
                        onPress={handleSkipForTesting}
                    >
                        <View style={styles.skipContent}>
                            <Ionicons name="bug" size={16} color={COLORS.warning} />
                            <Text style={styles.skipText}>Skip for Simulator Testing</Text>
                        </View>
                    </ActionTouchable>
                )}
            </View>
        </SafeAreaView>
    );
};

const styles = StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: COLORS.background,
    },
    content: {
        flex: 1,
        padding: SPACING.l,
        alignItems: 'center',
        justifyContent: 'center',
    },
    logoContainer: {
        marginBottom: SPACING.xl,
    },
    logoCircle: {
        width: 110,
        height: 110,
        borderRadius: 55,
        backgroundColor: 'rgba(18,21,26,0.70)',
        alignItems: 'center',
        justifyContent: 'center',
        borderWidth: 1,
        borderColor: 'rgba(200,205,214,0.08)',
        shadowColor: '#4A8EE8',
        shadowOffset: { width: 0, height: 0 },
        shadowOpacity: 0.4,
        shadowRadius: 20,
        elevation: 8,
    },
    appName: {
        fontSize: 11,
        fontWeight: '600',
        color: '#9CA3AF',
        letterSpacing: 2,
        textTransform: 'uppercase',
        marginBottom: SPACING.xs,
    },
    subtitle: {
        fontSize: 22,
        fontWeight: '700',
        color: COLORS.text,
        marginBottom: SPACING.xl,
    },
    welcomeText: {
        fontSize: 16,
        color: COLORS.chromeMuted,
        fontWeight: '500',
    },
    lockContainer: {
        alignItems: 'center',
        minHeight: 140,
        justifyContent: 'center',
    },
    unlockButton: {
        alignItems: 'center',
    },
    faceIdIcon: {
        width: 88,
        height: 88,
        borderRadius: 44,
        backgroundColor: 'rgba(18,21,26,0.70)',
        alignItems: 'center',
        justifyContent: 'center',
        marginBottom: SPACING.m,
        borderWidth: 1,
        borderColor: 'rgba(200,205,214,0.08)',
        shadowColor: '#4A8EE8',
        shadowOffset: { width: 0, height: 0 },
        shadowOpacity: 0.35,
        shadowRadius: 16,
        elevation: 6,
    },
    unlockText: {
        fontSize: 15,
        color: '#8B929E',
        fontWeight: '500',
    },
    errorContainer: {
        alignItems: 'center',
        marginTop: SPACING.l,
    },
    errorText: {
        fontSize: 14,
        color: '#F2555A',
        marginBottom: SPACING.m,
        textAlign: 'center',
    },
    tryAgainButton: {
        backgroundColor: '#4A8EE8',
        paddingHorizontal: SPACING.xl,
        paddingVertical: SPACING.m,
        borderRadius: 28,
        shadowColor: '#4A8EE8',
        shadowOffset: { width: 0, height: 0 },
        shadowOpacity: 0.35,
        shadowRadius: 12,
        elevation: 5,
    },
    tryAgainText: {
        color: COLORS.onPrimary,
        fontSize: 16,
        fontWeight: '600',
    },
    recoveryButton: {
        marginTop: SPACING.m,
        paddingVertical: SPACING.s,
    },
    recoveryText: {
        color: '#8B929E',
        fontSize: 14,
        fontWeight: '500',
        textDecorationLine: 'underline',
    },
    skipButton: {
        paddingVertical: SPACING.m,
        paddingHorizontal: SPACING.l,
        borderRadius: 28,
        borderWidth: 2,
        borderColor: COLORS.warning,
        borderStyle: 'dashed',
        backgroundColor: `${COLORS.warning}10`,
    },
    skipContent: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: SPACING.s,
    },
    skipText: {
        color: COLORS.warning,
        fontSize: 14,
        fontWeight: '600',
    },
});

export default WalletLockScreen;
