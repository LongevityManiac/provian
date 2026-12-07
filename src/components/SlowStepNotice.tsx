/**
 * One line at the bottom of the screen while a slow step runs (core/ui/slowStep), shown after a
 * short delay so a quick step draws nothing.
 */
import React, { useEffect, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { BORDER_RADIUS, COLORS, SPACING } from '../constants/theme';
import { currentSlowStep, onSlowStepChange, slowStepNoticeHeld } from '../core/ui/slowStep';

/** How long a step runs before the notice shows. */
export const SLOW_STEP_NOTICE_MS = 2500;

export default function SlowStepNotice(): React.ReactElement | null {
    const { t } = useTranslation();
    const [step, setStep] = useState(() => currentSlowStep());
    const [held, setHeld] = useState(() => slowStepNoticeHeld());
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => onSlowStepChange(() => { setStep(currentSlowStep()); setHeld(slowStepNoticeHeld()); setNow(Date.now()); }), []);
    useEffect(() => {
        if (!step) return undefined;
        const remaining = step.startedAt + SLOW_STEP_NOTICE_MS - Date.now();
        if (remaining <= 0) return undefined;
        const timer = setTimeout(() => setNow(Date.now()), remaining);
        return () => clearTimeout(timer);
    }, [step]);
    if (!step || held || now - step.startedAt < SLOW_STEP_NOTICE_MS) return null;
    return (
        <View style={styles.wrap} pointerEvents="none" testID="slow-step-notice">
            <View style={styles.bar} accessibilityRole="alert" accessibilityLiveRegion="polite">
                <ActivityIndicator size="small" color={COLORS.primaryLight} />
                <Text style={styles.text}>{t(`slowStep.${step.kind}`)}</Text>
            </View>
        </View>
    );
}

const styles = StyleSheet.create({
    wrap: { position: 'absolute', left: 0, right: 0, bottom: SPACING.xl, alignItems: 'center', paddingHorizontal: SPACING.m },
    bar: {
        flexDirection: 'row', alignItems: 'center', gap: SPACING.s, maxWidth: 520,
        backgroundColor: COLORS.surfaceElevated, borderRadius: BORDER_RADIUS.l,
        paddingHorizontal: SPACING.m, paddingVertical: SPACING.s, borderWidth: 1, borderColor: COLORS.primaryMuted,
    },
    text: { flexShrink: 1, color: COLORS.chrome, fontSize: 14, lineHeight: 20 },
});
