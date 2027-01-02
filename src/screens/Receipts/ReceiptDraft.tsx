/**
 * A draft to check before it is published: every line with its witness, what is hidden, the names
 * and notes only the link opens, and the one burn. The draft is saved as it changes, so leaving to
 * add ETH, or closing the app during the burn, comes back to the same receipt and the same burn.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Text, TextInput, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { StackActions, useFocusEffect, useNavigation, type NavigationProp } from '@react-navigation/native';
import { useTranslation } from 'react-i18next';
import { ActionTouchable, PrimaryAction, SecondaryAction } from '../../components/ScreenActions';
import { COLORS } from '../../constants/theme';
import {
    actsNotAnchored, addNote, hiddenCount, lineOf, ReceiptBuildError, RECEIPT_NAME_MAX, RECEIPT_NOTE_MAX, removeNote, setHidden, setNames,
    type ReceiptAsker, type ReceiptNames, type ReceiptState,
} from '../../core/receipts/receiptBuild';
import {
    burnPlan, publishStageOf, pvtText, ReceiptPublishError, watchPublish, type BurnFunds, type PublishedReceipt, type PublishStage,
} from '../../core/receipts/receiptPublish';
import {
    buyEthOnBase, declineRequest, discardDraft, findAsked, openDraft, publishDraft, receiptFloor, receiptFunds, unreadableReceipts, type ReturnableReceipt,
} from '../../core/receipts/receiptRuntime';
import { receiptStore } from '../../core/receipts/receiptStore';
import { lineWords, spanText } from '../../core/receipts/receiptWords';
import { errorDisplayCopy } from '../../i18n/displayCopy';
import { BiometricAuthError } from '../../core/security/requireBiometric';
import type { AppParamList } from '../../navigation/types';
import AskedAnswer from './AskedAnswer';
import AskerCard from './AskerCard';
import LeftOutList from './LeftOutList';
import { ReceiptFrame, receiptStyles as styles } from './receiptStyles';

const NAMES = ['title', 'client', 'project', 'milestone'] as const;
/** The saved burn never reached Base and one is about to be made again, so the person is shown the burn once more. */
const BURN_AGAIN: readonly string[] = ['FLOOR_CHANGED', 'NEEDS_ETH', 'NOT_ENOUGH_PVT'];

export default function ReceiptDraft({ initial, onBack, onPublished }: {
    initial: ReceiptState; onBack: () => void; /** `finished`: this screen watched the publish end. */ onPublished: (state: ReceiptState, finished?: boolean) => void;
}): React.ReactElement {
    const { t } = useTranslation();
    const navigation = useNavigation<NavigationProp<AppParamList>>();
    const [state, setState] = useState(initial);
    const [names, setNamesText] = useState<ReceiptNames>(initial.names);
    const [note, setNote] = useState('');
    const [floor, setFloor] = useState<bigint | null | 'loading'>('loading');
    const [funds, setFunds] = useState<BurnFunds | null>(null);
    /** This device holds receipts it can't open, and one of them may already answer the request. */
    const [doubt, setDoubt] = useState(false);
    // A publish started before this screen was reopened still runs, and holds it.
    const [stage, setStage] = useState(() => publishStageOf(initial.receipt_id));
    const [feeFailed, setFeeFailed] = useState(false);
    const [lost, setLost] = useState(false);
    const [problem, setProblem] = useState<string | null>(null);
    const [copied, setCopied] = useState(false);
    const current = useRef(initial);
    const typed = useRef(initial.names);
    const saving = useRef<Promise<void>>(Promise.resolve());
    /** True while a publish or a deletion holds this draft, so nothing here saves it. */
    const publishing = useRef(stage !== null);
    const [deleting, setDeleting] = useState(false);
    /** The draft is deleted, and the app that asked has not been told yet. */
    const [gone, setGone] = useState(false);
    /** An earlier receipt for the same request, published after its draft was deleted. */
    const [earlier, setEarlier] = useState<ReturnableReceipt | null>(null);
    // This wallet's store: after a wipe it is closed, and nothing typed here is written back.
    const [store] = useState(receiptStore);

    /** Show the draft as it is kept now. Typed names stay unless it `changed` or can't take them any more. */
    const reload = useCallback(async (changed = false): Promise<ReceiptState | null> => {
        const kept = await openDraft(initial.receipt_id).catch(() => null);
        if (kept?.published !== undefined) onPublished(kept);
        else if (kept !== null) {
            current.current = kept;
            setState(kept);
            if (changed || kept.fixed === true) {
                typed.current = kept.names;
                setNamesText(kept.names);
            }
        }
        return kept;
    }, [initial.receipt_id, onPublished]);

    /** Show a change now and save it after the changes before it. */
    const apply = useCallback((next: ReceiptState): Promise<void> => {
        if (next === current.current) return saving.current;
        current.current = next;
        setState(next);
        saving.current = saving.current.catch(() => undefined).then(() => store.save(next));
        saving.current.catch((error: unknown) => {
            const changed = error instanceof ReceiptBuildError;
            if (changed) void reload(true);
            setProblem(t(changed ? `workReceipts.problem.${error.code}` : 'workReceipts.saveFailed'));
        });
        return saving.current;
    }, [t, store, reload]);
    const saveNames = useCallback((): Promise<void> => {
        const kept = current.current.names;
        return NAMES.every((k) => (typed.current[k] ?? '') === (kept[k] ?? '')) ? saving.current : apply(setNames(current.current, typed.current));
    }, [apply]);

    const readWallet = useCallback(async (): Promise<BurnFunds | null> => {
        // Both before the burn button is shown.
        const [amount, shut] = await Promise.all([receiptFloor().catch(() => null), initial.asker === undefined ? [] : unreadableReceipts().catch(() => [])]);
        setDoubt(shut.length > 0);
        setFloor(amount);
        const held = amount === null ? null : await receiptFunds(amount).catch(() => null);
        setFunds(held);
        return held;
    }, [initial.asker]);
    const checkAgain = (): void => {
        setProblem(null);
        void readWallet();
    };
    // Every return to this screen, from Receive or from buying ETH, looks at the wallet again.
    useFocusEffect(useCallback(() => {
        setLost(false); // the next try finds out again whether the saved burn is there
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

    /** Wait for a publish and show how it ended, whether it was started here or before this screen was reopened. */
    const follow = async (run: () => Promise<PublishedReceipt | null>): Promise<void> => {
        try {
            const done = await run();
            if (done !== null) onPublished(done.state, true);
        } catch (error) {
            // Whatever happened, the saved draft knows about the burn; show that one.
            const kept = await reload(error instanceof ReceiptBuildError && error.code === 'DRAFT_CHANGED');
            const funded = await readWallet();
            const code = error instanceof ReceiptPublishError ? error.code : null;
            if (code === 'ASKED_ALREADY' && initial.asker !== undefined) {
                const made = await findAsked(initial.asker).catch(() => null);
                if (made !== null && 'deleted' in made) setEarlier(made.deleted);
            }
            setFeeFailed(code === 'NEEDS_ETH');
            setLost(code !== null && BURN_AGAIN.includes(code));
            if (code !== null) {
                // The card for a short wallet says it, with the balance.
                const onCard = funded !== null && (code === 'NEEDS_ETH' || code === 'NOT_ENOUGH_PVT');
                // A receipt that is closed says so where the button was.
                if (!onCard && !(code === 'REFUSED' && kept?.burn_free === true)) setProblem(t(`workReceipts.error.${code}`));
            }
            else if (error instanceof ReceiptBuildError) setProblem(t(`workReceipts.problem.${error.code}`));
            else if (!(error instanceof BiometricAuthError)) setProblem(errorDisplayCopy(error instanceof Error ? error.message : t('common.error')));
        } finally {
            publishing.current = false;
            setStage(null);
        }
    };
    useEffect(() => {
        if (publishing.current) void follow(async () => await watchPublish(initial.receipt_id, setStage) ?? (await reload(), null));
        // Only a publish that was running when this screen opened: one started here is followed below.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const plan = burnPlan(state, typeof floor === 'bigint' ? floor : null, funds, lost);
    const publish = async (): Promise<void> => {
        const shown = plan.amount;
        if (publishing.current || shown === null) return;
        publishing.current = true;
        setProblem(null);
        setStage('checking');
        await follow(async () => {
            await saveNames();
            if (note.trim() !== '') {
                // Nothing is signed that the person has not seen as a line.
                await apply(addNote(current.current, note));
                setNote('');
                setProblem(t('workReceipts.noteAdded'));
                return null;
            }
            return publishDraft(state.receipt_id, shown, setStage);
        });
    };

    const { asker } = state;
    // Once its burn is made Provian may already hold the receipt, so the app is not told there is none.
    const declines = asker !== undefined && (state.fixed !== true || state.burn_free === true);
    const removeLabel = declines ? t('workReceipts.request.decline', { host: asker.host }) : t('workReceipts.deleteDraft');
    /** Tell the app there is no receipt. The screen stays until that worked, or the person leaves it. */
    const decline = async (to: ReceiptAsker): Promise<void> => {
        setDeleting(true);
        setProblem(null);
        try {
            const made = await declineRequest(to, to.host);
            if (made === null) onBack();
            else if ('deleted' in made) setEarlier(made.deleted);
            else navigation.dispatch(StackActions.replace('WorkReceipt', { receiptId: made.receiptId }));
        } catch (error) {
            setProblem(t(error instanceof ReceiptBuildError ? `workReceipts.problem.${error.code}` : 'common.error'));
        }
        setDeleting(false);
    };
    const discard = async (): Promise<void> => {
        if (publishing.current) return;
        publishing.current = true;
        setDeleting(true);
        setProblem(null);
        try {
            await saving.current.catch(() => undefined);
            const done = await discardDraft(state);
            // An earlier try, or another tab, published it. Its link is only kept here.
            if (done.kind === 'published') return onPublished(done.state);
            if (done.kind === 'changed') {
                await reload(true);
                setProblem(t('workReceipts.problem.DRAFT_CHANGED'));
            } else {
                // Typed text is not saved on the way out: that would bring the draft back.
                if (!declines) return onBack();
                setGone(true);
                return await decline(asker);
            }
        } catch (error) {
            setProblem(t(error instanceof ReceiptPublishError ? `workReceipts.error.${error.code}` : 'workReceipts.saveFailed'));
        }
        publishing.current = false;
        setDeleting(false);
    };
    const remove = (): void => {
        Alert.alert(removeLabel, t(state.burn !== undefined ? 'workReceipts.deleteBurned' : declines ? 'workReceipts.request.declineAsk' : 'workReceipts.deleteAsk'), [
            { text: t('common.cancel'), style: 'cancel' },
            { text: t(declines ? 'workReceipts.request.declineShort' : 'common.delete'), style: 'destructive', onPress: () => { void discard(); } },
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
    const locked = busy || deleting || state.fixed === true;
    const closed = state.burn_free === true;
    const hidden = hiddenCount(state);
    const waiting = actsNotAnchored(state);
    const { burned } = plan;
    const amount = plan.amount === null ? '' : pvtText(plan.amount);
    // While it publishes the burn may already be gone from the balance.
    const payer = state.burn === undefined && asker?.network_fee !== undefined ? asker.app : null;
    const short = busy || (payer !== null && !feeFailed && plan.short === 'NEEDS_ETH') ? null : plan.short;

    if (asker !== undefined && earlier !== null) {
        return <AskedAnswer title={t('workReceipts.request.title')} app={asker.app} host={asker.host} receipt={earlier} unneeded={!gone} onBack={onBack} />;
    }
    if (asker !== undefined && gone) return (
        <ReceiptFrame title={t('workReceipts.request.title')} onBack={onBack}>
            <AskerCard app={asker.app} host={asker.host} brought={false} />
            <Text style={styles.text} testID="not-told">{t('workReceipts.request.notTold', { host: asker.host })}</Text>
            {problem !== null && <Text accessibilityRole="alert" style={styles.problem}>{problem}</Text>}
            {deleting ? <ActivityIndicator color={COLORS.primaryLight} /> : <>
                <PrimaryAction label={t('common.tryAgain')} onPress={() => void decline(asker)} />
                <SecondaryAction label={t('common.close')} onPress={onBack} />
            </>}
        </ReceiptFrame>
    );
    return (
        <ReceiptFrame title={t('workReceipts.draftTitle')} onBack={onBack}>
            {asker !== undefined && <AskerCard app={asker.app} host={asker.host} records={asker.records} brought={state.lines.some((l) => l.asked)} />}
            <Text style={styles.text}>{t('workReceipts.covers', { dates: spanText(state.scope.from_ms, state.scope.to_ms) })}</Text>

            <Text accessibilityRole="header" style={styles.section}>{t('workReceipts.linesTitle')}</Text>
            <Text style={styles.text} testID="hidden-count">{hidden === 0 ? t('workReceipts.noneHidden') : t('workReceipts.hiddenCount', { count: hidden })}</Text>
            {state.lines.map((line, i) => {
                const n = i + 1;
                const words = lineWords(lineOf(line, n, state.acts), t, line.kind === 'note' ? line.text : undefined, line.asked ? asker?.host : undefined);
                return (
                    <View key={line.salt} style={[styles.card, line.hidden && { opacity: 0.55 }]} testID={`line-${n}`}>
                        <View style={styles.pair}>
                            <View style={styles.grow}>
                                <Text style={{ color: COLORS.text, fontSize: 16, fontWeight: '600' }}>{`${n}. ${words.title}`}</Text>
                                {words.detail !== '' && <Text style={styles.text}>{words.detail}</Text>}
                                {words.extra !== null && <Text style={styles.small}>{words.extra}</Text>}
                                <Text style={styles.small}>{words.witness}</Text>
                                {line.asked && line.kind === 'note' && asker !== undefined && <Text style={styles.small}>{t('workReceipts.request.brought', { host: asker.host })}</Text>}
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
            {!state.lines.some((l) => l.kind === 'work' && !l.hidden) && <Text style={styles.text} testID="nothing-proven">{t('workReceipts.nothingProven')}</Text>}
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
                    </> : <>
                        <Text style={styles.text}>{t('workReceipts.burnBody', { amount })}</Text>
                        {payer !== null && short !== 'NEEDS_ETH' && <Text style={styles.text}>{t('workReceipts.feePaidBy', { app: payer })}</Text>}
                    </>}
            {short === 'NOT_ENOUGH_PVT' && funds !== null && <View style={styles.card} testID="needs-pvt">
                <Text style={styles.text}>{t('workReceipts.notEnoughPvt', { amount, held: pvtText(funds.pvt) })}</Text>
            </View>}
            {short === 'NEEDS_ETH' && payer !== null && <>
                <Text accessibilityRole="alert" style={styles.problem}>{t('workReceipts.feeFailed', { app: payer })}</Text>
                {!deleting && <PrimaryAction label={t('common.tryAgain')} onPress={() => void publish()} testID="retry-fee" />}
            </>}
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
            {doubt && !burned && !closed && <Text accessibilityRole="alert" style={styles.problem} testID="may-be-published">{t('workReceipts.unreadable.mayBePublished')}</Text>}
            {problem !== null && <Text accessibilityRole="alert" style={styles.problem} testID="receipt-problem">{problem}</Text>}
            {deleting ? <ActivityIndicator color={COLORS.primaryLight} /> : busy ? (
                <View style={styles.busy} accessibilityLiveRegion="polite">
                    <ActivityIndicator color={COLORS.primaryLight} />
                    <Text style={[styles.text, styles.grow]}>{`${t(`workReceipts.stage.${stage}`)} ${t('workReceipts.keepOpen')}`}</Text>
                </View>
            ) : closed ? asker === undefined && <PrimaryAction label={t('workReceipts.make')} stockIcon="add" onPress={() => navigation.navigate('MakeReceipt')} testID="make-another" />
                : plan.amount !== null && short === null && (
                <PrimaryAction label={burned ? t('workReceipts.finishButton') : t('workReceipts.burnButton', { amount })} onPress={() => void publish()}
                    testID="publish-receipt" />
            )}
            {!busy && !deleting && <SecondaryAction label={removeLabel} onPress={remove} />}
        </ReceiptFrame>
    );
}
