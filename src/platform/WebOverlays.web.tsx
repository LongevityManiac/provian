/** The web app's root overlays: the passkey + PIN prompt every seed access goes through, the notice for a passkey request the browser never answers, and alerts. */
import React from 'react';
import WebUnlockHost from './web/WebUnlockHost';
import WebAlertHost from './web/WebAlertHost';
import PasskeyWaitHost from './web/PasskeyWaitHost';

export default function WebOverlays(): React.ReactElement {
    return (
        <>
            <WebAlertHost />
            <WebUnlockHost />
            <PasskeyWaitHost />
        </>
    );
}
