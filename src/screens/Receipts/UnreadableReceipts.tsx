/** Receipts on this device that can't be opened any more. The person can only remove them, and is told what that can cost. */
import React, { useState } from 'react';
import { Alert, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { SecondaryAction } from '../../components/ScreenActions';
import { removeUnreadable } from '../../core/receipts/receiptRuntime';
import { receiptStyles as styles } from './receiptStyles';

export default function UnreadableReceipts({ ids, onRemoved }: { ids: readonly string[]; onRemoved: () => void }): React.ReactElement {
    const { t } = useTranslation();
    const [failed, setFailed] = useState(false);
    const remove = async (id: string): Promise<void> => {
        setFailed(false);
        await removeUnreadable(id).then(onRemoved, () => setFailed(true));
    };
    const ask = (id: string): void => Alert.alert(t('workReceipts.unreadable.askTitle'), t('workReceipts.unreadable.ask'), [
        { text: t('common.cancel'), style: 'cancel' },
        { text: t('workReceipts.unreadable.remove'), style: 'destructive', onPress: () => { void remove(id); } },
    ]);
    return (
        <View testID="unreadable-receipts">
            <Text accessibilityRole="header" style={styles.section}>{t('workReceipts.unreadable.title')}</Text>
            <Text style={styles.small}>{t('workReceipts.unreadable.note')}</Text>
            {failed && <Text accessibilityRole="alert" style={styles.problem}>{t('workReceipts.unreadable.failed')}</Text>}
            {ids.map((id) => (
                <View key={id} style={styles.card}>
                    <Text selectable style={styles.mono}>{id}</Text>
                    <SecondaryAction label={t('workReceipts.unreadable.remove')} onPress={() => ask(id)} />
                </View>
            ))}
        </View>
    );
}
