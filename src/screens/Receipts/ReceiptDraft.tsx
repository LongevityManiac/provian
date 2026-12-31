/**
 * A draft to check before it is published: every line with its witness, what is hidden, the names
 * and notes only the link opens, and the one burn. The draft is saved as it changes, so leaving to
 * add ETH, or closing the app during the burn, comes back to the same receipt and the same burn.
 */
import React, { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Text, TextInput, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { useFocusEffect, useNavigation, type NavigationProp } from '@react-navigation/native';
import { useTranslation } from 'react-i18next';
import { ActionTouchable, PrimaryAction, SecondaryAction } from '../../components/ScreenActions';
import { COLORS } from '../../constants/theme';
import {
    actsNotAnchored, addNote, hiddenCount, lineOf, ReceiptBuildError, RECEIPT_NAME_MAX, RECEIPT_NOTE_MAX, removeNote, setHidden, setNames,
    type ReceiptNames, type ReceiptState,
} from '../../core/receipts/receiptBuild';
import { fundsProblem, pvtText, ReceiptPublishError, type BurnFunds, type PublishStage } from '../../core/receipts/receiptPublish';
import { buyEthOnBase, publishDraft, receiptFloor, receiptFunds } from '../../core/receipts/receiptRuntime';
import { receiptStore } from '../../core/receipts/receiptStore';
import { lineWords, spanText } from '../../core/receipts/receiptWords';
import { errorDisplayCopy } from '../../i18n/displayCopy';
import { BiometricAuthError } from '../../core/security/requireBiometric';
import type { AppParamList } from '../../navigation/types';
import LeftOutList from './LeftOutList';
import { ReceiptFrame, receiptStyles as styles } from './receiptStyles';

const NAMES = ['title', 'client', 'project', 'milestone'] as const;

export default function ReceiptDraft({ initial, onBack, onPublished }: {
    initial: ReceiptState; onBack: () => void; onPublished: (state: ReceiptState) => void;
}): React.ReactElement {
    const { t } = useTranslation();
    const navigation = useNavigation<NavigationProp<AppParamList>>();
    const [state, setState] = useState(initial);
    const [names, setNamesText] = useState<ReceiptNames>(initial.names);
    const [note, setNote] = useState('');
    const [floor, setFloor] = useState<bigint | null | 'loading'>('loading');
    const [funds, setFunds] = useState<BurnFunds | null>(null);
    const [stage, setStage] = useState<PublishStage | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const [copied, setCopied] = useState(false);
    const current = useRef(initial);
    const typed = useRef(initial.names);
    const saving = useRef<Promise<void>>(Promise.resolve());
    const publishing = useRef(false);

    /** Show a change now and save it after the changes before it. */
    const apply = useCallback((next: ReceiptState): Promise<void> => {
        if (next === current.current) return saving.current;
        current.current = next;
        setState(next);
        saving.current = saving.current.catch(() => undefined).then(() => receiptStore().save(next));
        saving.current.catch(() => setProblem(t('workReceipts.saveFailed')));
        return saving.current;
    }, [t]);
    const saveNames = useCallback((): Promise<void> => {
        const kept = current.current.names;
        return NAMES.every((k) => (typed.current[k] ?? '') === (kept[k] ?? '')) ? saving.current : apply(setNames(current.current, typed.current));
    }, [apply]);

    const readWallet = useCallback(async (): Promise<BurnFunds | null> => {
        const amount = await receiptFloor().catch(() => null);
        setFloor(amount);
        const held = amount === null ? null : await receiptFunds(amount).catch(() => null);
        setFunds(held);
        return held;
    }, []);
    const checkAgain = (): void => {
        setProblem(null);
        void readWallet();
    };
    // Every return to this screen, from Receive or from buying ETH, looks at the wallet again.
    useFocusEffect(useCallback(() => {
        void readWallet();
        return () => { if (!publishing.current) void saveNames().catch(() => undefined); };
    }, [readWallet, saveNames]));

    const change = (make: (s: ReceiptState) => ReceiptState): void => {
        setProblem(null);
        try {
            void apply(make(current.current)).catch(() => undefined);
        } catch (error) {
            if (error instanceof ReceiptBuildError) setProblem(t(`workReceipts.problem.${error.code}`));
            else throw error;
        }
    };

    const publish = async (): Promise<void> => {
        // A burn already made keeps its own amount, so finishing needs no floor.
        const shown = current.current.burn !== undefined ? BigInt(current.current.burn.amount_atomic) : floor;
        if (publishing.current || typeof shown !== 'bigint') return;
        publishing.current = true;
        setProblem(null);
        setStage('checking');
        try {
            await saveNames();
            if (note.trim() !== '') {
                // Nothing is signed that the person has not seen as a line.
                await apply(addNote(current.current, note));
                setNote('');
                setProblem(t('workReceipts.noteAdded'));
                return;
            }
            const done = await publishDraft(state.receipt_id, shown, setStage);
            onPublished(done.state);
        } catch (error) {
            // Whatever happened, the saved draft knows about the burn; show that one.
            const kept = await receiptStore().load(state.receipt_id).catch(() => null);
            if (kept !== null) {
                current.current = kept;
                setState(kept);
            }
            const funded = await readWallet();
            if (error instanceof ReceiptPublishError) {
                // The card for a short wallet says it, with the balance.
                const onCard = funded !== null && (error.code === 'NEEDS_ETH' || error.code === 'NOT_ENOUGH_PVT');
                // A receipt that is closed says so where the button was.
                if (!onCard && !(error.code === 'REFUSED' && kept?.burn_free === true)) setProblem(t(`workReceipts.error.${error.code}`));
            }
            else if (error instanceof ReceiptBuildError) setProblem(t(`workReceipts.problem.${error.code}`));
            else if (!(error instanceof BiometricAuthError)) setProblem(errorDisplayCopy(error instanceof Error ? error.message : t('common.error')));
        } finally {
            publishing.current = false;
            setStage(null);
        }
    };

    const remove = (): void => {
        Alert.alert(t('workReceipts.deleteDraft'), t(state.burn === undefined ? 'workReceipts.deleteAsk' : 'workReceipts.deleteBurned'), [
            { text: t('common.cancel'), style: 'cancel' },
            { text: t('common.delete'), style: 'destructive', onPress: () => { void receiptStore().remove(state.receipt_id).then(onBack, () => setProblem(t('workReceipts.saveFailed'))); } },
        ]);
    };
    const copyAddress = async (): Promise<void> => {
        await Clipboard.setStringAsync(state.issuer.address);
        setCopied(true);
        setTimeout(() => setCopied(false), 2_500);
    };
    const buy = async (): Promise<void> => {
        if (!(await buyEthOnBase().catch(() => false))) setProblem(t('buyCrypto.errorUnavailable'));
        else void readWallet();
    };

    const busy = stage !== null;
    // Once its burn is made the relay may already have it, so nothing on it changes.
    const locked = busy || state.fixed === true;
    const closed = state.burn_free === true;
    const hidden = hiddenCount(state);
    const waiting = actsNotAnchored(state);
    const burned = state.burn !== undefined;
    const amount = typeof floor === 'bigint' ? pvtText(floor) : '';
    const short = burned || closed || typeof floor !== 'bigint' || funds === null ? null : fundsProblem(funds, floor);

    return (
        <ReceiptFrame title={t('workReceipts.draftTitle')} onBack={onBack}>
            <Text style={styles.text}>{t('workReceipts.covers', { dates: spanText(state.scope.from_ms, state.scope.to_ms) })}</Text>

            <Text accessibilityRole="header" style={styles.section}>{t('workReceipts.linesTitle')}</Text>
            <Text style={styles.text} testID="hidden-count">{hidden === 0 ? t('workReceipts.noneHidden') : t('workReceipts.hiddenCount', { count: hidden })}</Text>
            {state.lines.map((line, i) => {
                const n = i + 1;
                const words = lineWords(lineOf(line, n, state.acts), t, line.kind === 'note' ? line.text : undefined);
                return (
                    <View key={line.salt} style={[styles.card, line.hidden && { opacity: 0.55 }]} testID={`line-${n}`}>
                        <View style={styles.pair}>
                            <View style={styles.grow}>
                                <Text style={{ color: COLORS.text, fontSize: 16, fontWeight: '600' }}>{`${n}. ${words.title}`}</Text>
                                {words.detail !== '' && <Text style={styles.text}>{words.detail}</Text>}
                                {words.extra !== null && <Text style={styles.small}>{words.extra}</Text>}
                                <Text style={styles.small}>{words.witness}</Text>
                            </View>
                            {!locked && <View>
                                <ActionTouchable accessibilityLabel={`${t(line.hidden ? 'workReceipts.show' : 'workReceipts.hide')} ${n}`}
                                    hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }} onPress={() => change((s) => setHidden(s, n, !line.hidden))}>
                                    <Text style={{ color: COLORS.primaryLight, fontSize: 14, fontWeight: '600' }}>{t(line.hidden ? 'workReceipts.show' : 'workReceipts.hide')}</Text>
                                </ActionTouchable>
                                {line.kind === 'note' && <ActionTouchable accessibilityLabel={`${t('workReceipts.removeNote')} ${n}`} style={{ marginTop: 14 }}
                                    hitSlop={{ top: 4, bottom: 10, left: 10, right: 10 }} onPress={() => change((s) => removeNote(s, n))}>
                                    <Text style={{ color: COLORS.textSecondary, fontSize: 14 }}>{t('workReceipts.removeNote')}</Text>
                                </ActionTouchable>}
                            </View>}
                        </View>
                    </View>
                );
            })}
            {waiting > 0 && <Text style={styles.small}>{t('workReceipts.notAnchored', { count: waiting })}</Text>}
            <LeftOutList items={state.left_out} />

            {!locked && <>
                <Text accessibilityRole="header" style={styles.section}>{t('workReceipts.notesTitle')}</Text>
                <Text style={styles.small}>{t('workReceipts.noteNote')}</Text>
                <TextInput style={[styles.input, styles.noteInput]} value={note} onChangeText={setNote} multiline maxLength={RECEIPT_NOTE_MAX}
                    placeholder={t('workReceipts.notePlaceholder')} placeholderTextColor={COLORS.textMuted} accessibilityLabel={t('workReceipts.notePlaceholder')} />
                <SecondaryAction label={t('workReceipts.addNote')} disabled={note.trim() === ''} onPress={() => { change((s) => addNote(s, note)); setNote(''); }} />
            </>}

            <Text accessibilityRole="header" style={styles.section}>{t('workReceipts.namesTitle')}</Text>
            <Text style={styles.small}>{t('workReceipts.namesNote')}</Text>
            {NAMES.filter((k) => k === 'title' || k === 'client' || state.scope.kind === k || state.names[k] !== undefined).map((k) => (
                <View key={k}>
                    <Text style={styles.label}>{t(`workReceipts.field.${k}`)}</Text>
                    <TextInput style={styles.input} value={names[k] ?? ''} editable={!locked} maxLength={RECEIPT_NAME_MAX} accessibilityLabel={t(`workReceipts.field.${k}`)}
                        onChangeText={(text) => { typed.current = { ...typed.current, [k]: text }; setNamesText(typed.current); }}
                        onBlur={() => { if (!publishing.current) void saveNames().catch(() => undefined); }} />
                </View>
            ))}

            <Text accessibilityRole="header" style={styles.section}>{t('workReceipts.publishTitle')}</Text>
            {closed ? <Text style={styles.text}>{t(burned ? 'workReceipts.error.REFUSED' : 'workReceipts.problem.RECEIPT_INVALID')}</Text>
                : burned ? <Text style={styles.text}>{t('workReceipts.finishBody')}</Text>
                : floor === 'loading' ? <ActivityIndicator color={COLORS.primaryLight} />
                    : floor === null ? <>
                        <Text style={styles.text}>{t('workReceipts.error.FLOOR_UNKNOWN')}</Text>
                        <SecondaryAction label={t('common.tryAgain')} onPress={() => void readWallet()} />
                    </> : <Text style={styles.text}>{t('workReceipts.burnBody', { amount })}</Text>}
            {short === 'NOT_ENOUGH_PVT' && funds !== null && <View style={styles.card} testID="needs-pvt">
                <Text style={styles.text}>{t('workReceipts.notEnoughPvt', { amount, held: pvtText(funds.pvt) })}</Text>
            </View>}
            {short === 'NEEDS_ETH' && <View style={styles.card} testID="needs-eth">
                <Text style={{ color: COLORS.text, fontSize: 16, fontWeight: '700' }}>{t('workReceipts.needEthTitle')}</Text>
                <Text style={styles.text}>{t('workReceipts.needEthBody')}</Text>
                {(['1', '2', '3', '4'] as const).map((n) => <Text key={n} style={styles.text}>{`${n}. ${t(`workReceipts.ethStep${n}`)}`}</Text>)}
                <ActionTouchable accessibilityLabel={t('workReceipts.copyAddress')} onPress={() => void copyAddress()} style={styles.input}>
                    <Text selectable style={styles.mono}>{state.issuer.address}</Text>
                    <Text style={styles.small}>{t(copied ? 'common.copied' : 'workReceipts.copyAddress')}</Text>
                </ActionTouchable>
                <SecondaryAction label={t('workReceipts.showAddress')} stockIcon="qr-code-outline" onPress={() => navigation.navigate('Receive')} />
                <SecondaryAction label={t('workReceipts.buyEth')} stockIcon="card-outline" onPress={() => void buy()} />
                <SecondaryAction label={t('workReceipts.checkAgain')} stockIcon="refresh" onPress={checkAgain} />
            </View>}
            {problem !== null && <Text accessibilityRole="alert" style={styles.problem} testID="receipt-problem">{problem}</Text>}
            {busy ? (
                <View style={styles.busy} accessibilityLiveRegion="polite">
                    <ActivityIndicator color={COLORS.primaryLight} />
                    <Text style={[styles.text, styles.grow]}>{`${t(`workReceipts.stage.${stage}`)} ${t('workReceipts.keepOpen')}`}</Text>
                </View>
            ) : closed ? <PrimaryAction label={t('workReceipts.make')} stockIcon="add" onPress={() => navigation.navigate('MakeReceipt')} testID="make-another" />
                : (burned || typeof floor === 'bigint') && short === null && (
                <PrimaryAction label={burned ? t('workReceipts.finishButton') : t('workReceipts.burnButton', { amount })} onPress={() => void publish()}
                    testID="publish-receipt" />
            )}
            {!busy && <SecondaryAction label={t('workReceipts.deleteDraft')} onPress={remove} />}
        </ReceiptFrame>
    );
}
