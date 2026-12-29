import { useFocusEffect } from '@react-navigation/native';
import { useWalletStore } from '../../store/walletStore';
import { afterBatch, sourceStatus, workCount, type WorkProgress } from '../../core/earn/progress';
import React, { useCallback, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { COLORS, SPACING } from '../../constants/theme';
import RelayAPIService from '../../services/RelayAPIService';

interface Source extends WorkProgress {
    id: string;
    title: string;
    work?: number | null;
    agent: boolean;
}

const DeviceContributionsSection = ({ refresh }: { refresh: number }) => {
    const { t } = useTranslation();
    const address = useWalletStore(state => state.address);
    const [data, setData] = useState<{ wallet: typeof address; rows: Source[]; failed: boolean }>();
    useFocusEffect(useCallback(() => {
        let active = true;
        void Promise.allSettled([
            RelayAPIService.getRegisteredDevicesOrThrow(),
            RelayAPIService.getLinkedAgents({ throwOnError: true }),
        ]).then(([devices, agents]) => {
            if (!active) return;
            const rows: Source[] = [];
            if (devices.status === 'fulfilled') {
                for (const d of devices.value) if (d.status === 'active') {
                    rows.push({ ...d, id: 'device-' + d.device_id, title: d.device_name, work: d.last_work_at_ms, agent: false });
                }
            }
            if (agents.status === 'fulfilled') {
                for (const a of agents.value.linked_agents) {
                    rows.push({ ...a, id: 'agent-' + a.wallet_id, title: a.display_name || a.agent_id, work: a.last_work_at_ms, agent: true });
                }
            }
            rows.sort((a,b) => (b.work ?? 0) - (a.work ?? 0));
            setData({ wallet: address, rows, failed: devices.status === 'rejected' || agents.status === 'rejected' });
        });
        return () => { active = false; };
    }, [address, refresh]));
    if (!data || data.wallet !== address || (!data.rows.length && !data.failed)) return null;
    return (
        <View style={styles.section}>
            <Text style={styles.sectionLabel}>{t('progress.sources')}</Text>
            <Text style={styles.sectionSubtitle}>{t('progress.scope')}</Text>
            {data.failed && <Text style={styles.sectionSubtitle}>{t('overhaul.couldNotCheckConnection')}</Text>}
            {data.rows.map(row => (
                <View key={row.id} style={styles.deviceContribCard}>
                    <View style={styles.deviceContribRow}>
                        <Ionicons name={row.agent ? 'cube-outline' : 'desktop-outline'} size={18} color={COLORS.primary} />
                        <Text style={styles.deviceContribName}>{row.title}</Text>
                    </View>
                    <Text style={styles.deviceContribType}>{row.agent ? t('provenanceDashboard.categoryAgent') + ' · ' : ''}{t(sourceStatus(row))}</Text>
                    {row.meter_halted === true && (
                        <Text style={{ color: COLORS.warning }}>{t('agentHub.deliveryHalt')}</Text>
                    )}
                    <Text style={styles.deviceContribCount}>{t('progress.work')} · {workCount(row)}</Text>
                    {!!row.work && <Text style={styles.deviceContribType}>{t('overhaul.lastRecordedWork', {time: new Date(row.work).toLocaleString()})}</Text>}
                    <Text style={styles.deviceContribType}>{t('progress.batch')} · {row.last_batch_at_ms ? new Date(row.last_batch_at_ms).toLocaleString() : '—'}</Text>
                    {afterBatch(row, row.work) && <Text style={styles.deviceContribType}>{t('progress.newer')}</Text>}
                </View>
            ))}
        </View>
    );
};

const styles = StyleSheet.create({
    section: { marginTop: SPACING.xl, marginBottom: SPACING.l },
    sectionLabel: {
        fontSize: 13, fontWeight: '600', color: '#9CA3AF',
        textTransform: 'uppercase', letterSpacing: 1.5,
        marginBottom: SPACING.s,
    },
    sectionSubtitle: {
        fontSize: 13, color: '#8B929E', lineHeight: 19,
        marginBottom: SPACING.m,
    },
    deviceContribCard: {
        backgroundColor: 'rgba(18,21,26,0.70)',
        borderRadius: 14,
        padding: SPACING.m,
        marginBottom: SPACING.s,
        borderWidth: 1,
        borderColor: 'rgba(200,205,214,0.08)',
    },
    deviceContribRow: {
        flexDirection: 'row',
        alignItems: 'center',
        marginBottom: SPACING.s,
    },
    deviceContribName: { flex: 1, marginLeft: SPACING.s, fontSize: 16, fontWeight: '600', color: COLORS.text },
    deviceContribType: { marginTop: SPACING.xs, fontSize: 13, color: COLORS.textSecondary },
    deviceContribCount: { marginTop: SPACING.s, fontSize: 14, fontWeight: '600', color: COLORS.text },
});

export default DeviceContributionsSection;
