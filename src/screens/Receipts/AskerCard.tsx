/** Who asks for a receipt, and what they get. The host is a fact; the app's name is only what the link says. */
import React from 'react';
import { Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { COLORS } from '../../constants/theme';
import { receiptStyles as styles } from './receiptStyles';

export default function AskerCard({ app, host, records, brought }: {
    app: string; host: string; records?: readonly string[]; /** The request came with figures or notes. */ brought: boolean;
}): React.ReactElement {
    const { t } = useTranslation();
    return (
        <View style={styles.card} testID="asker">
            <Text style={styles.label}>{t('workReceipts.request.to')}</Text>
            <Text selectable style={{ color: COLORS.text, fontSize: 20, fontWeight: '700' }} testID="asker-host">{host}</Text>
            {host.split('.').some((part) => part.startsWith('xn--')) && <Text style={{ color: COLORS.warning, fontSize: 14, lineHeight: 20 }}>{t('workReceipts.request.otherLetters')}</Text>}
            <Text style={styles.text}>{t('workReceipts.request.claim', { app })}</Text>
            <Text style={styles.text}>{t('workReceipts.request.gets', { host })}</Text>
            {records !== undefined && records.length > 0 && <Text style={styles.text}>{t('workReceipts.request.getsProjects', { names: records.join(', ') })}</Text>}
            {brought && <Text style={styles.text}>{t('workReceipts.request.broughtNote', { host })}</Text>}
        </View>
    );
}
