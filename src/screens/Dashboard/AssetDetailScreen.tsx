import { WalletAction } from '../../components/WalletActions';
import React, { useCallback, useRef, useState } from 'react';
import { AppState, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useTranslation } from 'react-i18next';
import BackButton from '../../components/BackButton';
import { actionStyles, DestinationRow, PrimaryAction, SecondaryAction } from '../../components/ScreenActions';
import TokenIcon from '../../components/TokenIcon';
import { COLORS, SPACING } from '../../constants/theme';
import { isTestnet } from '../../core/shared/environment';
import { homeAssets, individualAssetKey } from '../../core/wallet/homeAssets';
import { cachedPvtAsset } from '../../core/wallet/pvtBalanceDisplay';
import { useRecourseSummary } from '../../core/recourse/useRecourseSummary';
import TransactionHistoryService, { type ChainType, type Transaction, type TransactionType } from '../../core/history/TransactionHistoryService';
import type { AppParamList } from '../../navigation/types';
import type { Asset } from '../../store/walletStore';
import { useWalletStore } from '../../store/walletStore';
import { getTransactionLabel } from '../../utils/actionTypeDisplay';
import { displayBalance } from '../../utils/displayBalance';
import { assetUsdValue, formatUsd, priceAgeLabel } from '../../utils/fiatDisplay';
import { timeAgo } from '../../utils/timeAgo';

const RECENT_LIMIT = 5;

const TRANSACTION_LABEL_KEYS: Partial<Record<TransactionType, string>> = {
    sent: 'dashboard.transactionSent',
    received: 'dashboard.transactionReceived',
    earned: 'dashboard.transactionEarned',
    swap: 'dashboard.transactionSwap',
    approve: 'dashboard.transactionApprove',
};

/** The holding an asset's own Send / Receive / Swap start on: the largest balance, else the first. */
function primaryHolding(holdings: readonly Asset[]): Asset | undefined {
    const amount = (asset: Asset) => Number(asset.balance.replace(/,/g, '')) || 0;
    return holdings.reduce<Asset | undefined>((best, holding) => !best || amount(holding) > amount(best) ? holding : best, undefined);
}

export default function AssetDetailScreen({ navigation, route }: NativeStackScreenProps<AppParamList, 'AssetDetail'>) {
    const { t } = useTranslation();
    const assets = useWalletStore(state => state.assets);
    const address = useWalletStore(state => state.address);
    const solanaAddress = useWalletStore(state => state.solanaAddress);
    const lastPvt = useWalletStore(state => state.lastConfirmedPvt);
    const pvtStatus = useWalletStore(state => state.pvtBalanceStatus);
    const mainnet = !isTestnet();
    const asset = homeAssets(assets, cachedPvtAsset(lastPvt, address, mainnet), mainnet)
        .find(row => row.key === route.params.assetKey);
    const holdings = asset?.holdings ?? assets.filter(holding => individualAssetKey(holding) === route.params.assetKey);
    const symbol = asset?.symbol ?? route.params.symbol;
    const name = holdings[0]?.name;
    const isPvt = mainnet && (route.params.assetKey === 'PVT' || holdings.some(holding => holding.isPVT === true));
    const primary = primaryHolding(holdings);
    const preset = { assetSymbol: symbol, assetChain: primary?.chain };
    const { summary: recourse, refresh: refreshRecourse } = useRecourseSummary(isPvt ? address : null);
    // null until the first history read for this wallet and asset answers; a failed read stays null
    // (it is not "no transactions").
    const [recent, setRecent] = useState<{ key: string; items: Transaction[] } | null>(null);
    const [now, setNow] = useState(Date.now);
    const historyRead = useRef(0);
    const recentKey = `${address}|${solanaAddress ?? ''}|${symbol}`;

    const loadRecent = useCallback(async () => {
        if (!address) return;
        const check = ++historyRead.current;
        const addresses: Record<ChainType, string> = {
            Base: address, Arbitrum: address, Optimism: address, Solana: solanaAddress || '',
        };
        try {
            const result = await TransactionHistoryService.getTransactions(addresses, { symbol, limit: RECENT_LIMIT, page: 1 });
            if (historyRead.current === check) setRecent({ key: recentKey, items: result.items.slice(0, RECENT_LIMIT) });
        } catch (error) {
            console.warn('[AssetDetail] history read failed:', error);
        } finally {
            setNow(Date.now());
        }
    }, [address, solanaAddress, symbol, recentKey]);

    useFocusEffect(useCallback(() => {
        void loadRecent();
        if (isPvt) void refreshRecourse();
        const subscription = AppState.addEventListener('change', state => {
            if (state !== 'active') return;
            void loadRecent();
            if (isPvt) void refreshRecourse();
        });
        return () => subscription.remove();
    }, [isPvt, loadRecent, refreshRecourse]));

    const shown = recent?.key === recentKey ? recent.items : null;

    return <SafeAreaView style={styles.screen}>
        <ScrollView contentContainerStyle={styles.content}>
            <View style={styles.header}>
                <BackButton onPress={() => navigation.goBack()} />
                <Text accessibilityRole="header" style={actionStyles.sectionTitle}>{symbol}</Text>
            </View>
            <View style={styles.asset}>
                <TokenIcon symbol={symbol} size={44} />
                {name && name !== symbol && <Text style={actionStyles.body}>{name}</Text>}
            </View>
            {holdings.length ? holdings.map(holding => {
                const detail = holding.isPVT
                    ? pvtStatus === 'outdated' ? t('dashboard.balanceOutdated') : undefined
                    : [formatUsd(assetUsdValue(holding)), priceAgeLabel(holding, t)].filter(Boolean).join(' · ');
                return <DestinationRow key={individualAssetKey(holding)}
                    label={holding.chain} detail={detail}
                    end={<Text style={[styles.balance, actionStyles.money]}>{displayBalance(holding.balance)} {symbol}</Text>} />;
            }) : <Text style={actionStyles.body}>{t('overhaul.assetBalanceUnavailable')}</Text>}
            <View style={styles.actions}>
                <PrimaryAction stacked icon="send" label={t('dashboard.send')}
                    onPress={() => navigation.navigate('Send', preset)} style={styles.action} />
                <SecondaryAction stacked icon="receive" label={t('dashboard.receive')}
                    onPress={() => navigation.navigate('Receive', preset)} style={styles.action} />
                <WalletAction navigation={navigation} preset={preset} style={styles.action} />
            </View>
            {isPvt && <DestinationRow stockIcon={recourse.icon} label={t(recourse.label)}
                detail={recourse.detail ? t(recourse.detail) : undefined}
                onPress={() => navigation.navigate('Recourse')} />}
            <View style={styles.section}>
                {shown && <Text accessibilityRole="header" style={actionStyles.sectionTitle}>{t('overhaul.assetRecentTransactions')}</Text>}
                {shown && (shown.length === 0
                    ? <Text style={actionStyles.body}>{t('dashboard.noTransactionsYet')}</Text>
                    : shown.map(tx => {
                        const labelKey = TRANSACTION_LABEL_KEYS[tx.type];
                        const sign = tx.type === 'sent' ? '-' : tx.type === 'received' || tx.type === 'earned' ? '+' : '';
                        return <DestinationRow key={tx.id}
                            label={labelKey ? t(labelKey) : getTransactionLabel(tx.type)}
                            detail={[tx.chain, timeAgo(tx.timestamp, t, now)].filter(Boolean).join(' · ')}
                            end={<Text style={[styles.txAmount, actionStyles.money]} numberOfLines={1}>{sign}{displayBalance(tx.amount)} {tx.symbol}</Text>}
                            onPress={() => navigation.navigate('TransactionDetail', { transaction: tx })} />;
                    }))}
                <DestinationRow label={t('overhaul.seeFullHistory')} stockIcon="time-outline"
                    onPress={() => navigation.navigate('TransactionHistory', { symbol })} />
            </View>
        </ScrollView>
    </SafeAreaView>;
}

const styles = StyleSheet.create({
    screen: { flex: 1, backgroundColor: COLORS.background },
    content: { padding: SPACING.l, gap: SPACING.m },
    header: { flexDirection: 'row', alignItems: 'center', gap: SPACING.s },
    asset: { flexDirection: 'row', alignItems: 'center', gap: SPACING.s, marginVertical: SPACING.s },
    balance: { color: COLORS.text, fontSize: 16, fontWeight: '600', maxWidth: '62%', textAlign: 'right' },
    actions: { flexDirection: 'row', gap: SPACING.xs },
    action: { flex: 1, minWidth: 0 },
    section: { gap: SPACING.xs, marginTop: SPACING.s },
    txAmount: { color: COLORS.text, fontSize: 15, fontWeight: '600', maxWidth: '48%', textAlign: 'right' },
});
