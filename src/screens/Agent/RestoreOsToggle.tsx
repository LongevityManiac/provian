/**
 * RestoreOsToggle — the macOS/Linux ↔ Windows choice above a restore command, the same choice the
 * connect screen offers for the install line. The restore and re-key screens render the command
 * for the chosen OS: `curl … | sh` everywhere but Windows, the PowerShell `irm … | iex` line there.
 */

import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { ActionTouchable } from '../../components/ScreenActions';
import { COLORS, SPACING } from '../../constants/theme';

export type RestoreOs = 'unix' | 'windows';

/** The command for the chosen OS. */
export function restoreCommandFor(os: RestoreOs, commands: { command: string; windowsCommand: string }): string {
    return os === 'windows' ? commands.windowsCommand : commands.command;
}

const RestoreOsToggle = ({ os, onChange }: { os: RestoreOs; onChange: (os: RestoreOs) => void }): React.JSX.Element => {
    const { t } = useTranslation();
    return (
        <>
            <View style={styles.osRow}>
                <ActionTouchable
                    style={[styles.osPill, os === 'unix' && styles.osPillActive]}
                    onPress={() => onChange('unix')}
                    accessibilityState={{ selected: os === 'unix' }}
                    activeOpacity={0.8}
                >
                    <Text style={[styles.osPillText, os === 'unix' && styles.osPillTextActive]}>
                        {t('connectAgent.osUnix')}
                    </Text>
                </ActionTouchable>
                <ActionTouchable
                    style={[styles.osPill, os === 'windows' && styles.osPillActive]}
                    onPress={() => onChange('windows')}
                    accessibilityState={{ selected: os === 'windows' }}
                    activeOpacity={0.8}
                >
                    <Text style={[styles.osPillText, os === 'windows' && styles.osPillTextActive]}>
                        {t('connectAgent.osWindows')}
                    </Text>
                </ActionTouchable>
            </View>
            {os === 'windows' && <Text style={styles.osHint}>{t('connectAgent.windowsHint')}</Text>}
        </>
    );
};

const styles = StyleSheet.create({
    osRow: { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.xs, marginBottom: SPACING.s },
    osPill: {
        paddingVertical: 5,
        paddingHorizontal: SPACING.m,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: 'rgba(200,205,214,0.12)',
        backgroundColor: 'rgba(0,0,0,0.25)',
    },
    osPillActive: { borderColor: COLORS.primary, backgroundColor: 'rgba(107,163,240,0.14)' },
    osPillText: { fontSize: 12, color: COLORS.textMuted, fontWeight: '600' },
    osPillTextActive: { color: COLORS.primary },
    osHint: { fontSize: 12, color: COLORS.textMuted, marginBottom: SPACING.s },
});

export default RestoreOsToggle;
