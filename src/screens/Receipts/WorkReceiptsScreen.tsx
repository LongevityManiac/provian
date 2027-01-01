/** The person's work receipts: drafts kept on this device and receipts already published. */
import React, { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, Text, View } from 'react-native';
import { useFocusEffect, useNavigation, type NavigationProp } from '@react-navigation/native';
import { useTranslation } from 'react-i18next';
import { DestinationRow, PrimaryAction, SecondaryAction } from '../../components/ScreenActions';
import { COLORS } from '../../constants/theme';
import { refreshReceipt, unreadableReceipts } from '../../core/receipts/receiptRuntime';
import { receiptStore, type ReceiptSummary } from '../../core/receipts/receiptStore';
import { spanText } from '../../core/receipts/receiptWords';
import { useWalletStore } from '../../store/walletStore';
import type { AppParamList } from '../../navigation/types';
import { ReceiptFrame, receiptStyles as styles } from './receiptStyles';
import UnreadableReceipts from './UnreadableReceipts';

/** The newest receipts are checked with the relay each time the list opens. */
const REFRESHED = 10;

export default function WorkReceiptsScreen(): React.ReactElement {
    const { t } = useTranslation();
    const navigation = useNavigation<NavigationProp<AppParamList>>();
    const address = useWalletStore((s) => s.address);
    const [receipts, setReceipts] = useState<ReceiptSummary[] | null>(null);
    const [unreadable, setUnreadable] = useState<readonly string[]>([]);
    const [answers, setAnswers] = useState<Readonly<Record<string, number>>>({});
    const [failed, setFailed] = useState(false);
    const turn = useRef(0);

    const load = useCallback(async () => {
        turn.current += 1;
        const mine = turn.current;
        try {
            const [all, shut] = await Promise.all([receiptStore().list(address ?? ''), unreadableReceipts()]);
            if (mine !== turn.current) return;
            setReceipts(all);
            setUnreadable(shut);
            setFailed(false);
            const views = await Promise.all(all.filter((r) => r.published !== undefined).slice(0, REFRESHED)
                .map(async (r) => ({ id: r.receipt_id, view: await refreshReceipt(r.receipt_id, r.link_key).catch(() => null) })));
            if (mine !== turn.current) return;
            const read = new Map(views.flatMap(({ id, view }) => (view === null ? [] : [[id, view] as const])));
            setAnswers(Object.fromEntries([...read].map(([id, view]) => [id, view.answers.length])));
            setReceipts(all.map((r) => {
                const view = read.get(r.receipt_id);
                return view === undefined || r.published === undefined ? r : { ...r, published: { ...r.published, status: view.status } };
            }));
        } catch {
            if (mine === turn.current) setFailed(true);
        }
    }, [address]);
    useFocusEffect(useCallback(() => {
        void load();
        return () => { turn.current += 1; };
    }, [load]));

    const row = (r: ReceiptSummary): React.ReactElement => {
        const status = r.published === undefined ? (r.burned ? 'burned' : 'draft') : r.published.status;
        const said = answers[r.receipt_id] ?? 0;
        const detail = [t(`workReceipts.status.${status}`), spanText(r.scope.from_ms, r.scope.to_ms), ...(said > 0 ? [t('workReceipts.answerCount', { count: said })] : [])];
        return (
            <DestinationRow key={r.receipt_id} stockIcon={r.published === undefined ? 'create-outline' : 'receipt-outline'}
                label={r.names.title || r.names.project || r.names.milestone || t('workReceipts.untitled')} detail={detail.join(' · ')}
                onPress={() => navigation.navigate('WorkReceipt', { receiptId: r.receipt_id })} />
        );
    };
    const drafts = receipts?.filter((r) => r.published === undefined) ?? [];
    const published = receipts?.filter((r) => r.published !== undefined) ?? [];

    return (
        <ReceiptFrame title={t('workReceipts.title')} onBack={() => navigation.goBack()}>
            <Text style={styles.text}>{t('workReceipts.intro')}</Text>
            <PrimaryAction label={t('workReceipts.make')} stockIcon="add" onPress={() => navigation.navigate('MakeReceipt')} testID="make-receipt" />
            {failed ? (
                <View style={styles.card}>
                    <Text style={styles.problem}>{t('workReceipts.loadFailed')}</Text>
                    <SecondaryAction label={t('common.tryAgain')} onPress={() => void load()} />
                </View>
            ) : receipts === null ? <ActivityIndicator color={COLORS.primaryLight} />
                : receipts.length === 0 && unreadable.length === 0 ? <Text style={styles.small}>{t('workReceipts.empty')}</Text> : null}
            {drafts.length > 0 && <View>
                <Text accessibilityRole="header" style={styles.section}>{t('workReceipts.drafts')}</Text>
                {drafts.map(row)}
            </View>}
            {published.length > 0 && <View>
                <Text accessibilityRole="header" style={styles.section}>{t('workReceipts.published')}</Text>
                {published.map(row)}
            </View>}
            {unreadable.length > 0 && <UnreadableReceipts ids={unreadable} onRemoved={() => void load()} />}
        </ReceiptFrame>
    );
}
