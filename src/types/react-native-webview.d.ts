declare module 'react-native-webview' {
    import { Component } from 'react';
    import { ViewProps } from 'react-native';

    export interface WebViewNavigationState {
        url: string;
        title: string;
        loading: boolean;
        canGoBack: boolean;
        canGoForward: boolean;
    }

    export interface WebViewErrorEvent {
        nativeEvent: {
            code?: number;
            description?: string;
            domain?: string;
            url?: string;
        };
    }

    export interface WebViewHttpErrorEvent {
        nativeEvent: {
            statusCode: number;
            description?: string;
            url?: string;
        };
    }

    export interface WebViewProps extends ViewProps {
        source?: { uri: string } | { html: string };
        originWhitelist?: string[];
        javaScriptEnabled?: boolean;
        sharedCookiesEnabled?: boolean;
        thirdPartyCookiesEnabled?: boolean;
        allowsBackForwardNavigationGestures?: boolean;
        startInLoadingState?: boolean;
        keyboardDisplayRequiresUserAction?: boolean;
        /** `url` is the page's URL when it posted the message. */
        onMessage?: (event: { nativeEvent: { data: string; url?: string } }) => void;
        /** Return false to stop a load. `isTopFrame` is sent on iOS only. */
        onShouldStartLoadWithRequest?: (request: { url: string; isTopFrame?: boolean; navigationType?: string }) => boolean;
        onLoadStart?: (event: { nativeEvent: { url: string } }) => void;
        onLoadEnd?: (event: { nativeEvent: { url: string } }) => void;
        onError?: (event: WebViewErrorEvent) => void;
        onHttpError?: (event: WebViewHttpErrorEvent) => void;
        onNavigationStateChange?: (state: WebViewNavigationState) => void;
        injectedJavaScript?: string;
        /** Runs at document start, before the page's own scripts. */
        injectedJavaScriptBeforeContentLoaded?: string;
        onLoadProgress?: (event: { nativeEvent: { progress: number; url: string } }) => void;
        /** iOS 15+: how a page's camera/microphone request is answered. */
        mediaCapturePermissionGrantType?:
            | 'grantIfSameHostElsePrompt'
            | 'grantIfSameHostElseDeny'
            | 'deny'
            | 'grant'
            | 'prompt';
        /** Android (patched): origins (scheme://host[:port]) that may ever get the camera or microphone. */
        mediaCaptureAllowedOrigins?: readonly string[];
        /** Android (patched): the resources the person has said yes to ("microphone", "camera"). */
        mediaCaptureGrantedResources?: readonly string[];
        allowsInlineMediaPlayback?: boolean;
        mediaPlaybackRequiresUserAction?: boolean;
    }

    export class WebView extends Component<WebViewProps> {
        injectJavaScript(script: string): void;
        reload(): void;
        goBack(): void;
        goForward(): void;
        stopLoading(): void;
    }

    export default WebView;
}
