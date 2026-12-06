/**
 * Web only: a screen that will create or restore a wallet first makes this browser's vault — the
 * person chooses a PIN and creates a passkey (Touch ID / Face ID / Windows Hello). Then the
 * wrapped screen runs exactly as on the phone, with the passkey prompt where the phone shows
 * Face ID. A browser that already has a vault goes straight to the screen.
 *
 * A browser that says it cannot give a passkey its PRF secret is told so before any passkey is
 * made, so no one creates a passkey that cannot protect a wallet. When an earlier attempt left a
 * passkey that never gave its secret, the next attempt asks that passkey again instead of making
 * another (webVault).
 *
 * Someone who already has a Provian passkey (made on another computer, synced from their phone or
 * a password app) can use it here instead of making another: any Provian passkey on this site may
 * answer, as long as it gives its PRF secret. When that passkey backs up a wallet, that wallet is the
 * one this browser opens (it is restored, never replaced by a new one); only a passkey that backs up
 * no wallet lets the screen go on as it would with a new passkey.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { View, Text, TextInput, StyleSheet, ActivityIndicator } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { ActionTouchable } from '../components/ScreenActions';
import BackButton from '../components/BackButton';
import KeyboardSafeScrollView from '../components/KeyboardSafeScrollView';
import { COLORS, SPACING, BORDER_RADIUS } from '../constants/theme';
import { createVault, hasUnfinishedPasskey, hasVault, PasskeyNoPrfError, vaultPresence, VaultUnreadableError } from './web/webVault';
import UnreadableVaultRemove from './web/UnreadableVaultRemove';
import {
    PasskeyAttemptAbandonedError,
    PasskeyBackupOfflineError,
    PasskeyBackupWrongPinError,
    vaultFromExistingPasskey,
    type ExistingPasskeyResult,
    type PasskeyRestoreRelay,
} from './web/passkeyBackup';
import { PasskeyCancelledError, PasskeyUnavailableError, platformAuthenticatorAvailable, prfSupport, webAuthnAvailable } from './web/passkey';
import { MAX_PIN_LENGTH, MIN_PIN_LENGTH, pinIsAcceptable } from './web/keyDerivation';

/** A relay challenge lives five minutes; one is kept ready so the passkey sheet opens inside the click. */
const CHALLENGE_REFRESH_MS = 4 * 60 * 1000;

type ScreenProps = {
    navigation: { goBack(): void; canGoBack(): boolean; navigate(name: string): void; replace(name: string, params?: Record<string, unknown>): void };
    route?: { params?: { restoredMnemonic?: string } };
} & Record<string, unknown>;

export function WebVaultSetup({ onDone, onBack }: { onDone: (result: ExistingPasskeyResult) => void; onBack?: () => void }): React.ReactElement {
    const { t } = useTranslation();
    const [pin, setPin] = useState('');
    const [confirm, setConfirm] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    // 'no' only when the browser itself says it has no PRF: then no passkey is offered at all.
    const [prf, setPrf] = useState<'yes' | 'no' | 'unknown'>('unknown');
    const [resume, setResume] = useState(hasUnfinishedPasskey());
    // false when the browser says this device has no Touch ID, Face ID or Windows Hello ready: the
    // person is told how to set one up before pressing the button (a passkey app may still answer).
    const [platformReady, setPlatformReady] = useState(true);
    useEffect(() => {
        let live = true;
        prfSupport().then(answer => { if (live) setPrf(answer); }, () => undefined);
        platformAuthenticatorAvailable().then(ready => { if (live) setPlatformReady(ready); }, () => undefined);
        return () => { live = false; };
    }, []);
    const supported = webAuthnAvailable() && prf !== 'no';
    // A vault record this browser cannot read is never written over: it must be removed first.
    const [unreadable, setUnreadable] = useState(() => vaultPresence() === 'unreadable');
    // Each attempt's answer is used only while the screen is still here and no newer attempt began.
    const live = useRef(true);
    const attempt = useRef(0);
    useEffect(() => () => { live.current = false; }, []);
    const challenge = useRef<string | null>(null);
    const refreshChallenge = useCallback(async () => {
        try {
            const relay = (await import('../services/RelayAPIService')).default;
            challenge.current = await relay.passkeyBackupChallenge();
        } catch {
            challenge.current = null;
        }
    }, []);
    useEffect(() => {
        void refreshChallenge();
        const timer = setInterval(() => { void refreshChallenge(); }, CHALLENGE_REFRESH_MS);
        return () => clearInterval(timer);
    }, [refreshChallenge]);

    const failed = (err: unknown) => {
        if (!live.current) return;
        setBusy(false);
        setResume(hasUnfinishedPasskey());
        if (err instanceof PasskeyAttemptAbandonedError) return;
        if (err instanceof VaultUnreadableError) { setUnreadable(true); return; }
        if (err instanceof PasskeyCancelledError) setError(t('webApp.vault.passkeyCancelled'));
        else if (err instanceof PasskeyBackupOfflineError) setError(t('webApp.restore.offline'));
        else if (err instanceof PasskeyBackupWrongPinError) setError(t('webApp.restore.wrongPin'));
        else if (err instanceof PasskeyUnavailableError) setError(t('webApp.vault.noPasskeys'));
        else if (err instanceof PasskeyNoPrfError) setError(t('webApp.vault.noPrf'));
        else setError(t('webApp.vault.failed', { message: err instanceof Error ? err.message : String(err) }));
    };

    const useExisting = async () => {
        if (busy) return;
        if (!pinIsAcceptable(pin)) { setError(t('webApp.vault.pinRule', { min: MIN_PIN_LENGTH, max: MAX_PIN_LENGTH })); return; }
        if (pin !== confirm) { setError(t('webApp.vault.pinMismatch')); return; }
        setBusy(true);
        setError(null);
        const current = challenge.current;
        challenge.current = null;
        const mine = ++attempt.current;
        const isCurrent = () => live.current && attempt.current === mine;
        try {
            const relay: Pick<PasskeyRestoreRelay, 'fetchPasskeyBackup'> = {
                fetchPasskeyBackup: async (assertion) => (await import('../services/RelayAPIService')).default.fetchPasskeyBackup(assertion),
            };
            const result = await vaultFromExistingPasskey(pin, current, relay, isCurrent);
            if (!isCurrent()) return;
            setPin('');
            setConfirm('');
            onDone(result);
        } catch (err) {
            void refreshChallenge();
            failed(err);
        }
    };

    const create = async () => {
        if (busy) return;
        if (!pinIsAcceptable(pin)) { setError(t('webApp.vault.pinRule', { min: MIN_PIN_LENGTH, max: MAX_PIN_LENGTH })); return; }
        if (pin !== confirm) { setError(t('webApp.vault.pinMismatch')); return; }
        setBusy(true);
        setError(null);
        ++attempt.current;
        try {
            await createVault(pin, t('webApp.vault.passkeyName'));
            setPin('');
            setConfirm('');
            onDone({ kind: 'vault' });
        } catch (err) {
            failed(err);
        }
    };

    return (
        <SafeAreaView style={styles.container}>
            {onBack && <View style={styles.header}><BackButton onPress={onBack} /></View>}
            <KeyboardSafeScrollView contentContainerStyle={styles.content}>
                <View style={styles.icon}><Ionicons name="finger-print" size={44} color={COLORS.primary} /></View>
                <Text style={styles.title} accessibilityRole="header">{t('webApp.vault.title')}</Text>
                <Text style={styles.body}>{t('webApp.vault.body')}</Text>
                {unreadable ? (
                    <UnreadableVaultRemove onRemoved={() => { setUnreadable(false); setError(null); setResume(hasUnfinishedPasskey()); }} />
                ) : !supported ? (
                    <Text style={styles.error}>{t(webAuthnAvailable() ? 'webApp.vault.prfUnsupported' : 'webApp.vault.noPasskeys')}</Text>
                ) : (
                    <>
                        {!platformReady && <Text style={styles.warning} testID="web-vault-no-platform">{t('webApp.vault.noPlatform')}</Text>}
                        <Text style={styles.label}>{t('webApp.vault.pinLabel')}</Text>
                        <TextInput style={styles.input} value={pin} onChangeText={setPin} secureTextEntry maxLength={MAX_PIN_LENGTH}
                            placeholder={t('webApp.vault.pinPlaceholder', { min: MIN_PIN_LENGTH })} placeholderTextColor={COLORS.textMuted}
                            autoComplete="new-password" accessibilityLabel={t('webApp.vault.pinLabel')} />
                        <TextInput style={styles.input} value={confirm} onChangeText={setConfirm} secureTextEntry maxLength={MAX_PIN_LENGTH}
                            placeholder={t('webApp.vault.confirmPlaceholder')} placeholderTextColor={COLORS.textMuted}
                            autoComplete="new-password" accessibilityLabel={t('webApp.vault.confirmPlaceholder')}
                            onSubmitEditing={() => { void create(); }} />
                        <Text style={styles.note}>{t('webApp.vault.pinNote')}</Text>
                        {!!error && <Text style={styles.error} accessibilityLiveRegion="polite">{error}</Text>}
                        <ActionTouchable style={[styles.primary, busy && styles.disabled]} disabled={busy} onPress={() => { void create(); }}>
                            {busy ? <ActivityIndicator color={COLORS.onPrimary} /> : <Text style={styles.primaryText}>{t(resume ? 'webApp.vault.useCreatedPasskey' : 'webApp.vault.create')}</Text>}
                        </ActionTouchable>
                        {!resume && (
                            <ActionTouchable style={[styles.secondary, busy && styles.disabled]} disabled={busy} onPress={() => { void useExisting(); }} testID="web-vault-use-existing">
                                <Text style={styles.secondaryText}>{t('webApp.vault.useExisting')}</Text>
                                <Text style={styles.secondaryNote}>{t('webApp.vault.useExistingNote')}</Text>
                            </ActionTouchable>
                        )}
                    </>
                )}
            </KeyboardSafeScrollView>
        </SafeAreaView>
    );
}

export default function withWebVault<C>(Screen: C): C {
    const Inner = Screen as unknown as React.ComponentType<ScreenProps>;
    function WebVaultGate(props: ScreenProps): React.ReactElement {
        const [ready, setReady] = useState(hasVault());
        if (ready) return <Inner {...props} />;
        const back = () => (props.navigation.canGoBack() ? props.navigation.goBack() : props.navigation.navigate('Onboarding'));
        const done = (result: ExistingPasskeyResult) => {
            // The passkey backs up a wallet: open that wallet (restored, as the passkey restore does),
            // never a new one beside it. A screen already restoring a phrase it was handed keeps it.
            const handedIn = typeof props.route?.params?.restoredMnemonic === 'string';
            if (result.kind === 'wallet' && !handedIn) {
                props.navigation.replace('ImportRecoveryPhrase', { restoredMnemonic: result.mnemonic, restoredFrom: 'passkey' });
                return;
            }
            setReady(true);
        };
        return <WebVaultSetup onDone={done} onBack={back} />;
    }
    WebVaultGate.displayName = `withWebVault(${Inner.displayName ?? Inner.name ?? 'Screen'})`;
    return WebVaultGate as unknown as C;
}

const styles = StyleSheet.create({
    container: { flex: 1, backgroundColor: COLORS.background },
    header: { paddingHorizontal: SPACING.l, paddingTop: SPACING.s },
    content: { flexGrow: 1, paddingHorizontal: SPACING.l, paddingVertical: SPACING.xl, maxWidth: 520, width: '100%', alignSelf: 'center' },
    icon: { width: 84, height: 84, borderRadius: 42, backgroundColor: COLORS.primaryMuted, alignItems: 'center', justifyContent: 'center', alignSelf: 'center', marginBottom: SPACING.l },
    title: { color: COLORS.chrome, fontSize: 26, fontFamily: 'Inter_700Bold', textAlign: 'center', marginBottom: SPACING.s },
    body: { color: COLORS.chromeMuted, fontSize: 15, lineHeight: 22, textAlign: 'center', marginBottom: SPACING.l },
    label: { color: COLORS.chromeMuted, fontSize: 13, marginBottom: SPACING.xs },
    input: { backgroundColor: COLORS.surfaceHighlight, color: COLORS.chrome, borderRadius: BORDER_RADIUS.m, paddingHorizontal: SPACING.m, paddingVertical: SPACING.m, fontSize: 17, marginBottom: SPACING.s },
    note: { color: COLORS.textMuted, fontSize: 13, lineHeight: 19, marginBottom: SPACING.m },
    error: { color: COLORS.error, fontSize: 14, marginBottom: SPACING.m },
    warning: { color: COLORS.warning, fontSize: 14, lineHeight: 20, marginBottom: SPACING.m },
    primary: { backgroundColor: COLORS.primary, borderRadius: BORDER_RADIUS.m, paddingVertical: SPACING.m, alignItems: 'center' },
    disabled: { opacity: 0.6 },
    primaryText: { color: COLORS.onPrimary, fontSize: 16, fontFamily: 'Inter_600SemiBold' },
    secondary: { marginTop: SPACING.m, borderRadius: BORDER_RADIUS.m, borderWidth: 1, borderColor: COLORS.border, paddingVertical: SPACING.m, paddingHorizontal: SPACING.m, alignItems: 'center' },
    secondaryText: { color: COLORS.chrome, fontSize: 15, fontFamily: 'Inter_600SemiBold' },
    secondaryNote: { color: COLORS.textMuted, fontSize: 13, lineHeight: 18, marginTop: SPACING.xs, textAlign: 'center' },
});
