/** The records a receipt could not take, and why. */
import React from 'react';
import { Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { LeftOut } from '../../core/receipts/receiptBuild';
import { receiptStyles as styles } from './receiptStyles';

export default function LeftOutList({ items }: { items: readonly LeftOut[] }): React.ReactElement | null {
    const { t } = useTranslation();
    if (items.length === 0) return null;
    return (
        <View style={styles.card}>
            <Text style={styles.label}>{t('workReceipts.leftOutTitle')}</Text>
            {items.map((l) => <Text key={l.reason} style={styles.small}>{t(`workReceipts.leftOut.${l.reason}`, { count: l.count })}</Text>)}
        </View>
    );
}
