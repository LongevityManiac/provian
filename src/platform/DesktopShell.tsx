/**
 * The web app's frame in a wide window (desktopLayout.ts): a left sidebar with the app's
 * destinations beside one centered column the screens render in. Outside the desktop layout it
 * renders its children untouched, so phones and narrow windows keep the phone layout.
 */
import React from 'react';
import { Image, StyleSheet, Text, View, type PressableStateCallbackType, type StyleProp, type ViewStyle } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { ActionPressable } from '../components/ScreenActions';
import ProvianIcon, { type ProvianIconName } from '../components/ProvianIcon';
import { BORDER_RADIUS, COLORS, SPACING } from '../constants/theme';
import { useWalletStore } from '../store/walletStore';
import {
    APP_COLUMN_MAX_WIDTH,
    ContentWidthContext,
    PANEL_MAX_WIDTH,
    SIDEBAR_WIDTH,
    sidebarShownFor,
    useIsDesktop,
    useNavBadges,
    type DesktopTab,
} from './desktopLayout';

export type { DesktopTab };

export type DesktopPage = 'Vision' | 'BuildWithProvian' | 'Settings';

const TABS: { name: DesktopTab; label: string; icon: ProvianIconName }[] = [
    { name: 'WalletTab', label: 'overhaul.home', icon: 'home' },
    { name: 'AgentsTab', label: 'nav.earn', icon: 'earn' },
    { name: 'ChatTab', label: 'nav.chat', icon: 'chat' },
    { name: 'CommonsTab', label: 'nav.commons', icon: 'commons' },
    { name: 'PromisesTab', label: 'nav.promises', icon: 'promises' },
];

const PAGES: { name: DesktopPage; label: string; icon: keyof typeof Ionicons.glyphMap }[] = [
    { name: 'Vision', label: 'nav.vision', icon: 'compass-outline' },
    { name: 'BuildWithProvian', label: 'overhaul.buildTitle', icon: 'code-slash-outline' },
    { name: 'Settings', label: 'settings.title', icon: 'settings-outline' },
];

export interface DesktopShellProps {
    /** The root stack route showing now (MainTabs, Send, Settings, WalletLock, ...). */
    rootRoute: string | null;
    /** The tab showing when the root route is MainTabs. */
    activeTab: DesktopTab | null;
    openTab: (tab: DesktopTab) => void;
    openPage: (page: DesktopPage) => void;
    children: React.ReactNode;
}

/** react-native-web reports hover on a Pressable; the native types do not name it. */
function itemStyle(state: PressableStateCallbackType, active: boolean): StyleProp<ViewStyle> {
    const hovered = (state as PressableStateCallbackType & { hovered?: boolean }).hovered === true;
    return [styles.item, hovered && !active && styles.itemHover, active && styles.itemActive];
}

function shortAddress(address: string): string {
    return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

function Sidebar({ rootRoute, activeTab, openTab, openPage }: Omit<DesktopShellProps, 'children'>): React.ReactElement {
    const { t } = useTranslation();
    const { home, commons } = useNavBadges();
    const userName = useWalletStore((s) => s.userName);
    const address = useWalletStore((s) => s.address);
    const counts: Partial<Record<DesktopTab, number>> = { WalletTab: home, CommonsTab: commons };
    return (
        <View style={styles.sidebar} role="navigation" testID="desktop-sidebar">
            <ActionPressable style={styles.brand} onPress={() => openTab('WalletTab')} accessibilityRole="link" accessibilityLabel="Provian">
                <Image source={require('../../assets/images/provian-logo.png')} style={styles.logo} resizeMode="contain" />
                <Text style={styles.brandText}>Provian</Text>
            </ActionPressable>
            <View style={styles.group}>
                {TABS.map((tab) => {
                    const active = rootRoute === 'MainTabs' && activeTab === tab.name;
                    const count = counts[tab.name] ?? 0;
                    return (
                        <ActionPressable key={tab.name} style={(state) => itemStyle(state, active)}
                            onPress={() => openTab(tab.name)} accessibilityRole="link" accessibilityState={{ selected: active }}
                            accessibilityLabel={t(tab.label)} testID={`desktop-nav-${tab.name}`}>
                            <ProvianIcon name={tab.icon} size={22} selected={active} />
                            <Text style={[styles.itemText, active && styles.itemTextActive]} numberOfLines={1}>{t(tab.label)}</Text>
                            {count > 0 && <View style={styles.badge}><Text style={styles.badgeText}>{count > 99 ? '99+' : count}</Text></View>}
                        </ActionPressable>
                    );
                })}
            </View>
            <View style={styles.divider} />
            <View style={styles.group}>
                {PAGES.map((page) => {
                    const active = rootRoute === page.name;
                    return (
                        <ActionPressable key={page.name} style={(state) => itemStyle(state, active)}
                            onPress={() => openPage(page.name)} accessibilityRole="link" accessibilityState={{ selected: active }}
                            accessibilityLabel={t(page.label)} testID={`desktop-nav-${page.name}`}>
                            <Ionicons name={page.icon} size={20} color={active ? COLORS.primary : COLORS.textTertiary} style={styles.pageIcon} />
                            <Text style={[styles.itemText, active && styles.itemTextActive]} numberOfLines={1}>{t(page.label)}</Text>
                        </ActionPressable>
                    );
                })}
            </View>
            <View style={styles.spacer} />
            {!!address && (
                <View style={styles.account}>
                    <View style={styles.avatar}><Text style={styles.avatarText}>{(userName || 'P').slice(0, 1).toUpperCase()}</Text></View>
                    <View style={styles.accountText}>
                        {!!userName && <Text style={styles.accountName} numberOfLines={1}>{userName}</Text>}
                        <Text style={styles.accountAddress} numberOfLines={1}>{shortAddress(address)}</Text>
                    </View>
                </View>
            )}
        </View>
    );
}

export default function DesktopShell(props: DesktopShellProps): React.ReactElement {
    const desktop = useIsDesktop();
    const onboardingComplete = useWalletStore((s) => s.onboardingComplete);
    const [columnWidth, setColumnWidth] = React.useState<number | null>(null);
    if (!desktop) return <>{props.children}</>;
    const withSidebar = sidebarShownFor(props.rootRoute, onboardingComplete);
    return (
        <View style={styles.frame}>
            {withSidebar && <Sidebar rootRoute={props.rootRoute} activeTab={props.activeTab} openTab={props.openTab} openPage={props.openPage} />}
            <View style={styles.stage}>
                <View style={[styles.column, { maxWidth: withSidebar ? APP_COLUMN_MAX_WIDTH : PANEL_MAX_WIDTH }]}
                    onLayout={(e) => setColumnWidth(Math.round(e.nativeEvent.layout.width))} testID="desktop-column">
                    <ContentWidthContext.Provider value={columnWidth}>{props.children}</ContentWidthContext.Provider>
                </View>
            </View>
        </View>
    );
}

const styles = StyleSheet.create({
    frame: { flex: 1, flexDirection: 'row', backgroundColor: COLORS.background },
    sidebar: {
        width: SIDEBAR_WIDTH, paddingHorizontal: SPACING.m, paddingTop: SPACING.l, paddingBottom: SPACING.m,
        borderRightWidth: 1, borderRightColor: COLORS.border, backgroundColor: COLORS.background,
    },
    brand: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: SPACING.s, marginBottom: SPACING.xl },
    logo: { width: 34, height: 34, marginRight: SPACING.s },
    brandText: { color: COLORS.chrome, fontSize: 20, fontFamily: 'Inter_700Bold', letterSpacing: -0.3 },
    group: { gap: 2 },
    item: {
        flexDirection: 'row', alignItems: 'center', minHeight: 44, paddingHorizontal: SPACING.s,
        borderRadius: BORDER_RADIUS.m,
    },
    itemHover: { backgroundColor: COLORS.surfaceHighlight },
    itemActive: { backgroundColor: COLORS.primaryMuted },
    itemText: { flex: 1, marginLeft: SPACING.m, color: COLORS.chromeMuted, fontSize: 15, fontFamily: 'Inter_500Medium' },
    itemTextActive: { color: COLORS.chrome, fontFamily: 'Inter_600SemiBold' },
    pageIcon: { width: 22, textAlign: 'center' },
    badge: { minWidth: 20, height: 20, borderRadius: 10, paddingHorizontal: 6, backgroundColor: COLORS.warning, alignItems: 'center', justifyContent: 'center' },
    badgeText: { color: COLORS.background, fontSize: 11, fontWeight: '700' },
    divider: { height: 1, backgroundColor: COLORS.border, marginVertical: SPACING.m, marginHorizontal: SPACING.s },
    spacer: { flex: 1 },
    account: { flexDirection: 'row', alignItems: 'center', padding: SPACING.s, borderRadius: BORDER_RADIUS.m, borderWidth: 1, borderColor: COLORS.border },
    avatar: { width: 32, height: 32, borderRadius: 16, backgroundColor: COLORS.primaryMuted, alignItems: 'center', justifyContent: 'center' },
    avatarText: { color: COLORS.primary, fontSize: 14, fontFamily: 'Inter_700Bold' },
    accountText: { flex: 1, marginLeft: SPACING.s },
    accountName: { color: COLORS.chrome, fontSize: 14, fontFamily: 'Inter_600SemiBold' },
    accountAddress: { color: COLORS.textTertiary, fontSize: 12, fontFamily: 'Inter_400Regular' },
    stage: { flex: 1, alignItems: 'center' },
    column: { flex: 1, width: '100%', paddingTop: SPACING.l, overflow: 'hidden' },
});
