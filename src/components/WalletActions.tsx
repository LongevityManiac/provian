import React from 'react';
import type { StyleProp, ViewStyle } from 'react-native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useTranslation } from 'react-i18next';
import type { AppParamList } from '../navigation/types';
import { DestinationRow, SecondaryAction } from './ScreenActions';

type Navigation = Pick<NativeStackNavigationProp<AppParamList>, 'navigate'>;

export function WalletAction({ navigation, preset, style }: {
    navigation: Navigation;
    preset?: AppParamList['Swap'];
    style?: StyleProp<ViewStyle>;
}) {
    const { t } = useTranslation();
    return <SecondaryAction stacked stockIcon="swap-horizontal-outline" label={t('dashboard.swap')}
        onPress={() => navigation.navigate('Swap', preset)} style={style} />;
}

export function WalletDestination({ navigation }: { navigation: Navigation }) {
    const { t } = useTranslation();
    return <DestinationRow label={t('dashboard.swap')} stockIcon="swap-horizontal-outline"
        onPress={() => navigation.navigate('Swap')} />;
}

export function archiveFunding(navigation: Navigation) {
    return { label: 'peArchive.swapForUsdc', open: () => navigation.navigate('Swap') };
}

export const historyFilters = ['Swap'] as const;
// Keep the existing Android and web wording.
export const recipientLabel = 'swap.to';
