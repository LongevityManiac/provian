/** Who asks for a receipt, and what they get. The host is a fact; the app's name is only what the link says. */
import React from 'react';
import { Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { COLORS } from '../../constants/theme';
import { receiptStyles as styles } from './receiptStyles';

/** Names from a link or from records, each on a line of its own under a label. */
export function NameList({ label, names, testID }: { label: string; names: readonly string[]; testID?: string }): React.ReactElement {
    return (
        <View testID={testID}>
            <Text style={styles.text}>{label}</Text>
            {names.map((name, i) => <Text key={`${i}-${name}`} style={styles.mono}>{name}</Text>)}
        </View>
    );
}

export default function AskerCard({ app, host, records, brought }: {
    app: string; host: string; records?: readonly string[]; /** The request came with figures or notes. */ brought: boolean;
}): React.ReactElement {
    const { t } = useTranslation();
    return (
        <View style={styles.card} testID="asker">
            <Text style={styles.label}>{t('workReceipts.request.to')}</Text>
            <Text selectable style={{ color: COLORS.text, fontSize: 20, fontWeight: '700' }} testID="asker-host">{host}</Text>
            {host.split('.').some((part) => part.startsWith('xn--')) && <Text style={{ color: COLORS.warning, fontSize: 14, lineHeight: 20 }}>{t('workReceipts.request.otherLetters')}</Text>}
            {/* Text from the link stands on its own, never inside a sentence of Provian's that it could finish. */}
            <View>
                <Text style={styles.label}>{t('workReceipts.request.claimLabel')}</Text>
                <Text style={{ color: COLORS.text, fontSize: 15 }} testID="asker-app">{app}</Text>
                <Text style={styles.small}>{t('workReceipts.request.claim')}</Text>
            </View>
            <Text style={styles.text}>{t('workReceipts.request.gets', { host })}</Text>
            {records !== undefined && records.length > 0 && <NameList label={t('workReceipts.request.getsProjects')} names={records} />}
            {brought && <Text style={styles.text}>{t('workReceipts.request.broughtNote', { host })}</Text>}
        </View>
    );
}
