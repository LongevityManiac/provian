/** A published receipt: its status, the link for a client, the evidence file and the client's answers. */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Platform, Share, Text, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { useFocusEffect } from '@react-navigation/native';
import { useTranslation } from 'react-i18next';
import { PrimaryAction, SecondaryAction } from '../../components/ScreenActions';
import { COLORS } from '../../constants/theme';
import { hiddenCount, lineOf, receiptLink, type ReceiptState } from '../../core/receipts/receiptBuild';
import type { PublishedReceiptView } from '../../core/receipts/receiptPublish';
import { downloadEvidence, refreshReceipt, returnToAsker } from '../../core/receipts/receiptRuntime';
import { dayText, lineWords, spanText } from '../../core/receipts/receiptWords';
import { ReceiptFrame, receiptStyles as styles } from './receiptStyles';

const canShare = (): boolean => Platform.OS !== 'web' || (typeof navigator !== 'undefined' && typeof navigator.share === 'function');

export default function PublishedReceipt({ state, onBack, returning = false }: { state: ReceiptState; onBack: () => void; /** It was published a moment ago. */ returning?: boolean }): React.ReactElement {
    const { t } = useTranslation();
    const [view, setView] = useState<PublishedReceiptView | null | 'loading'>('loading');
    const [copied, setCopied] = useState(false);
    const [saving, setSaving] = useState(false);
    const [problem, setProblem] = useState<string | null>(null);
    const here = useRef(true);
    const link = receiptLink(state);

    const refresh = useCallback(async () => {
        setView('loading');
        const read = await refreshReceipt(state.receipt_id, state.link_key).catch(() => null);
        if (here.current) setView(read);
    }, [state.receipt_id, state.link_key]);
    useFocusEffect(useCallback(() => {
        here.current = true;
        void refresh();
        return () => { here.current = false; };
    }, [refresh]));

    const status = view !== null && view !== 'loading' ? view.status : state.published?.status ?? 'confirming';
    const goBackToAsker = useCallback(async (): Promise<void> => {
        try {
            // The status the person sees is the one the app gets.
            await returnToAsker(state.published === undefined ? state : { ...state, published: { ...state.published, status } });
        } catch {
            setProblem(t('common.error'));
        }
    }, [state, status, t]);
    useEffect(() => {
        if (returning && state.asker !== undefined) void goBackToAsker();
        // Once, right after publishing. Later the button is the only way back.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const copy = async (): Promise<void> => {
        await Clipboard.setStringAsync(link);
        setCopied(true);
        setTimeout(() => { if (here.current) setCopied(false); }, 2_500);
    };
    const download = async (): Promise<void> => {
        setSaving(true);
        setProblem(null);
        try {
            await downloadEvidence(state.receipt_id);
        } catch {
            setProblem(t('workReceipts.downloadFailed'));
        } finally {
            setSaving(false);
        }
    };

    const hidden = hiddenCount(state);
    return (
        <ReceiptFrame title={state.names.title || state.names.project || state.names.milestone || t('workReceipts.untitled')} onBack={onBack}>
            <Text style={{ color: status === 'confirmed' ? COLORS.success : COLORS.warning, fontSize: 16, fontWeight: '700' }} testID="receipt-status">
                {t(`workReceipts.status.${status}`)}
            </Text>
            {status === 'confirming' && <Text style={styles.small}>{t('workReceipts.confirmingNote')}</Text>}

            {state.asker !== undefined && <View style={styles.card}>
                <Text style={styles.text}>{t('workReceipts.request.published', { host: state.asker.host })}</Text>
                <PrimaryAction label={t('workReceipts.request.return', { host: state.asker.host })} onPress={() => void goBackToAsker()} testID="return-to-asker" />
            </View>}

            <Text accessibilityRole="header" style={styles.section}>{t('workReceipts.linkTitle')}</Text>
            <Text selectable style={[styles.input, styles.mono]} testID="receipt-link">{link}</Text>
            <Text style={styles.small}>{t('workReceipts.linkNote')}</Text>
            <PrimaryAction label={t(copied ? 'common.copied' : 'workReceipts.copyLink')} stockIcon={copied ? 'checkmark' : 'copy-outline'} onPress={() => void copy()} />
            {canShare() && <SecondaryAction label={t('workReceipts.shareLink')} stockIcon="share-outline"
                onPress={() => { void Share.share(Platform.OS === 'ios' ? { url: link } : { message: link }).catch(() => undefined); }} />}

            <Text accessibilityRole="header" style={styles.section}>{t('workReceipts.answersTitle')}</Text>
            {view === 'loading' ? <ActivityIndicator color={COLORS.primaryLight} /> : view === null ? <>
                <Text style={styles.text}>{t('workReceipts.refreshFailed')}</Text>
                <SecondaryAction label={t('common.tryAgain')} onPress={() => void refresh()} />
            </> : view.answers.length === 0 ? <Text style={styles.small}>{t('workReceipts.noAnswers')}</Text>
                : view.answers.map((a, i) => (
                    <View key={`${a.answered_at_ms}-${i}`} style={styles.card}>
                        <Text style={{ color: COLORS.text, fontSize: 16, fontWeight: '600' }}>{t(`workReceipts.answer.${a.answer}`)}</Text>
                        <Text style={styles.small}>{[a.email, dayText(a.answered_at_ms), ...(a.lines.length > 0 ? [t('workReceipts.aboutLines', { lines: a.lines.join(', ') })] : [])].filter(Boolean).join(' · ')}</Text>
                        {!a.opened ? <Text style={styles.small}>{t('workReceipts.sealedAnswer')}</Text> : a.text !== null && <Text style={styles.text}>{a.text}</Text>}
                    </View>
                ))}

            <Text accessibilityRole="header" style={styles.section}>{t('workReceipts.evidenceTitle')}</Text>
            <Text style={styles.small}>{t('workReceipts.downloadNote')}</Text>
            <SecondaryAction label={t('workReceipts.download')} stockIcon="download-outline" busy={saving} onPress={() => void download()} />
            {problem !== null && <Text accessibilityRole="alert" style={styles.problem}>{problem}</Text>}

            <Text accessibilityRole="header" style={styles.section}>{t('workReceipts.linesTitle')}</Text>
            <Text style={styles.small}>{`${spanText(state.scope.from_ms, state.scope.to_ms)} · ${hidden === 0 ? t('workReceipts.noneHidden') : t('workReceipts.hiddenCount', { count: hidden })}`}</Text>
            {state.lines.map((line, i) => {
                if (line.hidden) return null;
                const words = lineWords(lineOf(line, i + 1, state.acts), t, line.kind === 'note' ? line.text : undefined, line.asked ? state.asker?.host : undefined);
                return (
                    <View key={line.salt} style={styles.card}>
                        <Text style={{ color: COLORS.text, fontSize: 15, fontWeight: '600' }}>{`${i + 1}. ${words.title}`}</Text>
                        <Text style={styles.small}>{[words.detail, words.witness].filter(Boolean).join(' · ')}</Text>
                    </View>
                );
            })}
        </ReceiptFrame>
    );
}
