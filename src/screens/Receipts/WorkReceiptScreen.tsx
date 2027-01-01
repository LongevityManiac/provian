/** One work receipt: the draft until it is published, then its link, its file and its answers. */
import React, { useCallback, useState } from 'react';
import { ActivityIndicator, Text } from 'react-native';
import { useFocusEffect, useNavigation, useRoute, type RouteProp } from '@react-navigation/native';
import { useTranslation } from 'react-i18next';
import { SecondaryAction } from '../../components/ScreenActions';
import { COLORS } from '../../constants/theme';
import type { ReceiptState } from '../../core/receipts/receiptBuild';
import { openDraft, receiptUnreadable } from '../../core/receipts/receiptRuntime';
import type { AppParamList } from '../../navigation/types';
import PublishedReceipt from './PublishedReceipt';
import ReceiptDraft from './ReceiptDraft';
import { ReceiptFrame, receiptStyles as styles } from './receiptStyles';
import UnreadableReceipts from './UnreadableReceipts';

export default function WorkReceiptScreen(): React.ReactElement {
    const { t } = useTranslation();
    const navigation = useNavigation();
    const [returning, setReturning] = useState(false);
    const { receiptId } = useRoute<RouteProp<AppParamList, 'WorkReceipt'>>().params;
    const [state, setState] = useState<ReceiptState | 'missing' | null>(null);
    const [failed, setFailed] = useState<'again' | 'shut' | null>(null);
    const load = useCallback(async () => {
        try {
            setState(await openDraft(receiptId) ?? 'missing');
            setFailed(null);
        } catch {
            setFailed(await receiptUnreadable(receiptId).catch(() => false) ? 'shut' : 'again');
        }
    }, [receiptId]);
    // The draft is read once. Coming back from Receive finds it as it was left.
    useFocusEffect(useCallback(() => { if (state === null) void load(); }, [state, load]));

    /** Only a publish this person just watched end here takes them back to the app that asked. */
    const published = useCallback((done: ReceiptState, finished = false): void => {
        setReturning(finished && done.asker !== undefined && navigation.isFocused());
        setState(done);
    }, [navigation]);

    const back = (): void => navigation.goBack();
    if (state !== null && state !== 'missing') {
        return state.published === undefined
            ? <ReceiptDraft initial={state} onBack={back} onPublished={published} />
            : <PublishedReceipt state={state} onBack={back} returning={returning} />;
    }
    return (
        <ReceiptFrame title={t('workReceipts.title')} onBack={back}>
            {failed === 'shut' ? <UnreadableReceipts ids={[receiptId]} onRemoved={back} /> : failed === 'again' ? <>
                <Text style={styles.problem}>{t('workReceipts.loadFailed')}</Text>
                <SecondaryAction label={t('common.tryAgain')} onPress={() => void load()} />
            </> : state === 'missing' ? <Text style={styles.text}>{t('workReceipts.error.DRAFT_NOT_FOUND')}</Text>
                : <ActivityIndicator color={COLORS.primaryLight} />}
        </ReceiptFrame>
    );
}
