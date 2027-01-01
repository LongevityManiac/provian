/** A request that already has its published receipt, although its draft was deleted on this device. The person can still give it back. */
import React, { useState } from 'react';
import { Text } from 'react-native';
import { useTranslation } from 'react-i18next';
import { PrimaryAction } from '../../components/ScreenActions';
import { returnToAsker, type ReturnableReceipt } from '../../core/receipts/receiptRuntime';
import AskerCard from './AskerCard';
import { ReceiptFrame, receiptStyles as styles } from './receiptStyles';

export default function AskedAnswer({ title, app, host, receipt, unneeded = false, onBack }: {
    title: string; app: string; host: string; receipt: ReturnableReceipt; /** Another draft for this request is still here. */ unneeded?: boolean; onBack: () => void;
}): React.ReactElement {
    const { t } = useTranslation();
    const [failed, setFailed] = useState(false);
    const giveBack = async (): Promise<void> => {
        setFailed(false);
        await returnToAsker(receipt).catch(() => setFailed(true));
    };
    return (
        <ReceiptFrame title={title} onBack={onBack}>
            <AskerCard app={app} host={host} brought={false} />
            {unneeded && <Text style={styles.text}>{t('workReceipts.error.ASKED_ALREADY')}</Text>}
            <Text style={styles.text}>{t('workReceipts.request.published', { host })}</Text>
            {failed && <Text accessibilityRole="alert" style={styles.problem}>{t('common.error')}</Text>}
            <PrimaryAction label={t('workReceipts.request.return', { host })} onPress={() => void giveBack()} testID="return-to-asker" />
        </ReceiptFrame>
    );
}
