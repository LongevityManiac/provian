import React, { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useFocusEffect } from '@react-navigation/native';
import { ActionTouchable } from './ScreenActions';
import { BORDER_RADIUS, COLORS, SPACING } from '../constants/theme';
import { subscribeAppRefresh } from '../core/refresh/refreshTriggers';
import { useEarningConnections } from '../core/earn/earningConnections';
import { formatAgentPvt, showAgentEarningsSummary, type AgentEarnings, type AgentEarningsRow } from '../core/agents/agentEarnings';
import RelayAPIService from '../services/RelayAPIService';
import { useWalletStore } from '../store/walletStore';

export function useAgentEarnings() {
    const address = useWalletStore(state => state.address);
    const connections = useEarningConnections(address ?? '');
    const [result, setResult] = useState<{ wallet: string; data?: AgentEarnings | null; failed: boolean }>();
    const generation = useRef(0);
    const refresh = useCallback(async () => {
        if (!address) return;
        const visit = ++generation.current;
        try {
            const data = await RelayAPIService.getAgentEarnings();
            if (visit === generation.current) setResult({ wallet: address, data, failed: false });
        } catch {
            if (visit === generation.current) setResult({ wallet: address, failed: true });
        }
    }, [address]);
    useFocusEffect(useCallback(() => {
        void refresh();
        const unsubscribe = subscribeAppRefresh(() => { void refresh(); });
        return () => { generation.current++; unsubscribe(); };
    }, [refresh]));
    const current = result?.wallet === address ? result : undefined;
    const known = connections.linkedAgentCount > 0 || RelayAPIService.hasKnownAgentEarnings();
    return { data: current?.data, failed: current?.failed ?? false, known, refresh };
}

export function AgentRowAmount({ row }: { row?: AgentEarningsRow }) {
    const { t, i18n } = useTranslation();
    if (!row) return null;
    return <Text style={styles.rowValue}>{row.earned
        ? t('yourAgents.earned', { amount: formatAgentPvt(row.earned.atomic, i18n.language) })
        : t('yourAgents.paid', { amount: formatAgentPvt(row.paid.atomic, i18n.language) })}</Text>;
}

export function AgentEarningsCard({ earnings, onManage, listedAgents }: {
    earnings: ReturnType<typeof useAgentEarnings>;
    onManage?: () => void;
    listedAgents?: ReadonlySet<string>;
}) {
    const { t, i18n } = useTranslation();
    const { data, failed, refresh } = earnings;
    if (data === null || (onManage && !showAgentEarningsSummary(data, failed, earnings.known))) return null;
    const remaining = onManage ? [] : data?.agents.filter(a => !a.linked || !listedAgents?.has(a.agent_id!)) ?? [];
    const content = <>
        <View style={styles.heading}>
            <Text style={styles.title}>{t('yourAgents.title')}</Text>
            {onManage && !failed && <Text style={styles.link}>{t('yourAgents.manage')}</Text>}
        </View>
        {failed ? <Text style={styles.link}>{t('yourAgents.earningsFailed')}</Text>
            : !data ? <ActivityIndicator color={COLORS.primary} />
            : <>
                <Text style={styles.amount}>{data.earned
                    ? t('yourAgents.earned', { amount: formatAgentPvt(data.earned.atomic, i18n.language) })
                    : t('yourAgents.paid', { amount: formatAgentPvt(data.paid.atomic, i18n.language) })}</Text>
                <Text style={styles.detail}>{data.pending
                    ? t('yourAgents.breakdown', { paid: formatAgentPvt(data.paid.atomic, i18n.language), pending: formatAgentPvt(data.pending.atomic, i18n.language) })
                    : t('yourAgents.noEstimate')}</Text>
                {remaining.map(row => <View key={row.agent_id ?? ''} style={styles.previous}>
                    <Text style={styles.detail}>{row.linked ? row.display_name : row.display_name
                        ? t('yourAgents.unlinked', { name: row.display_name })
                        : t('yourAgents.other')}</Text>
                    <AgentRowAmount row={row} />
                </View>)}
            </>}
    </>;
    return onManage || failed
        ? <ActionTouchable accessibilityRole="button" style={styles.card} onPress={failed ? refresh : onManage}>{content}</ActionTouchable>
        : <View style={styles.card}>{content}</View>;
}

const styles = StyleSheet.create({
    card: { backgroundColor: COLORS.surface, padding: SPACING.m, gap: SPACING.s, marginVertical: SPACING.s,
        borderWidth: 1, borderColor: COLORS.platinumMuted, borderRadius: BORDER_RADIUS.l },
    heading: { flexDirection: 'row', alignItems: 'center', gap: SPACING.s },
    title: { flex: 1, color: COLORS.text, fontSize: 16, fontWeight: '600' },
    link: { color: COLORS.primary, fontSize: 14, fontWeight: '600', flexShrink: 1 },
    amount: { color: COLORS.platinum, fontSize: 22, fontWeight: '700', fontVariant: ['tabular-nums'] },
    detail: { color: COLORS.textSecondary, fontSize: 14, lineHeight: 20 },
    previous: { borderTopWidth: StyleSheet.hairlineWidth, borderColor: COLORS.border, paddingTop: SPACING.s },
    rowValue: { color: COLORS.platinum, fontWeight: '600', fontSize: 15, marginTop: SPACING.xs, fontVariant: ['tabular-nums'] },
});
