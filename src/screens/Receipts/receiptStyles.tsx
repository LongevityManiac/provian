/** The frame and text styles the work receipt screens share. */
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import BackButton, { BACK_BUTTON_SIZE } from '../../components/BackButton';
import KeyboardSafeScrollView from '../../components/KeyboardSafeScrollView';
import { BORDER_RADIUS, COLORS, SPACING } from '../../constants/theme';

export function ReceiptFrame({ title, onBack, children }: { title: string; onBack: () => void; children: React.ReactNode }): React.ReactElement {
    return (
        <SafeAreaView style={receiptStyles.safe} edges={['top']}>
            <View style={receiptStyles.header}>
                <BackButton onPress={onBack} />
                <Text accessibilityRole="header" style={receiptStyles.headerTitle} numberOfLines={1}>{title}</Text>
                <View style={{ width: BACK_BUTTON_SIZE }} />
            </View>
            <KeyboardSafeScrollView contentContainerStyle={receiptStyles.body}>{children}</KeyboardSafeScrollView>
        </SafeAreaView>
    );
}

export const receiptStyles = StyleSheet.create({
    safe: { flex: 1, backgroundColor: COLORS.background },
    header: {
        flexDirection: 'row', alignItems: 'center', paddingHorizontal: SPACING.l, paddingVertical: SPACING.s,
        borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: COLORS.border,
    },
    headerTitle: { flex: 1, minWidth: 0, textAlign: 'center', color: COLORS.text, fontSize: 18, fontWeight: '700', marginHorizontal: SPACING.s },
    body: { width: '100%', maxWidth: 720, alignSelf: 'center', padding: SPACING.l, paddingBottom: SPACING.xxxl, gap: SPACING.m },
    text: { color: COLORS.textSecondary, fontSize: 15, lineHeight: 22 },
    small: { color: COLORS.textMuted, fontSize: 13, lineHeight: 19 },
    problem: { color: COLORS.errorLight, fontSize: 14, lineHeight: 20 },
    section: { color: COLORS.text, fontSize: 17, fontWeight: '700', marginTop: SPACING.m },
    label: { color: COLORS.textSecondary, fontSize: 13, fontWeight: '600', marginBottom: SPACING.xs },
    input: {
        minHeight: 48, paddingHorizontal: SPACING.m, paddingVertical: SPACING.s, borderRadius: BORDER_RADIUS.m, borderWidth: 1, borderColor: COLORS.border,
        backgroundColor: COLORS.surface, color: COLORS.text, fontSize: 15,
    },
    noteInput: { minHeight: 88, textAlignVertical: 'top', paddingVertical: SPACING.m },
    chips: { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.s },
    pair: { flexDirection: 'row', gap: SPACING.m },
    grow: { flex: 1, minWidth: 0 },
    card: { backgroundColor: COLORS.surface, borderRadius: BORDER_RADIUS.l, borderWidth: 1, borderColor: COLORS.border, padding: SPACING.m, gap: SPACING.s },
    busy: { flexDirection: 'row', alignItems: 'center', gap: SPACING.s, minHeight: 48 },
    mono: { color: COLORS.text, fontSize: 13, lineHeight: 20, fontVariant: ['tabular-nums'] },
});
