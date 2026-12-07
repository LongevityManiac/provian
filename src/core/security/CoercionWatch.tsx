/**
 * The coercion detector's view of a money screen: every touch that starts anywhere inside (a field,
 * a chip, a button, the background) is recorded as an interaction, so the rapid-tapping check sees
 * the person's ordinary taps on the form and not only the final review press. Where there is no
 * motion sensor (a browser), taps are the detector's only signal. The watch only observes: the
 * capture handler returns false, so the touch goes to the control that was tapped, as before.
 */
import React from 'react';
import { View, StyleSheet } from 'react-native';
import CoercionDetector from './CoercionDetector';

/** Record one touch start; never claims the touch. */
export function recordCoercionTap(): boolean {
    CoercionDetector.recordInteraction();
    return false;
}

export default function CoercionWatch({ children }: { children: React.ReactNode }): React.JSX.Element {
    return (
        <View style={styles.fill} onStartShouldSetResponderCapture={recordCoercionTap}>
            {children}
        </View>
    );
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
