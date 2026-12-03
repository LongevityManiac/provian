import { describe, it, expect } from 'vitest';
import { runInNewContext } from 'node:vm';
import {
    MEDIA_GATE_SCRIPT,
    chatMayNavigate,
    decideChatLoad,
    httpsHost,
    mediaAllowedFor,
    mediaAnswerScript,
    parseMediaRequest,
} from './chatOrigins';
import { PROVIDER_CATALOG, ENABLED_PROVIDERS } from '../../core/capture/catalog';
import { getProvider, initialUrlFor, type ProviderEntry } from '../../core/capture/ProviderCatalog';

const entry = (id: string): ProviderEntry => {
    const e = getProvider(id, PROVIDER_CATALOG);
    if (!e) throw new Error(`no provider ${id}`);
    return e;
};

describe('Chat WebView: where the page may go', () => {
    it('every enabled provider can open its own start page and its chats', () => {
        expect(ENABLED_PROVIDERS.length).toBe(6);
        for (const id of ENABLED_PROVIDERS) {
            expect(chatMayNavigate(initialUrlFor(entry(id)), id), id).toBe(true);
        }
        expect(chatMayNavigate('https://claude.ai/chat/0f3c', 'claude')).toBe(true);
        expect(chatMayNavigate('https://chat.openai.com/c/1', 'chatgpt')).toBe(true);
        expect(chatMayNavigate('https://www.perplexity.ai/search/x', 'perplexity')).toBe(true);
        expect(chatMayNavigate('https://x.com/i/grok', 'grok')).toBe(true);
    });

    it('sign-in redirects keep working', () => {
        expect(chatMayNavigate('https://auth.openai.com/log-in', 'chatgpt')).toBe(true);
        expect(chatMayNavigate('https://accounts.google.com/o/oauth2/v2/auth?client_id=x', 'claude')).toBe(true);
        expect(chatMayNavigate('https://appleid.apple.com/auth/authorize', 'perplexity')).toBe(true);
        expect(chatMayNavigate('https://login.microsoftonline.com/common/oauth2', 'chatgpt')).toBe(true);
        expect(chatMayNavigate('https://accounts.x.ai/sign-in', 'grok')).toBe(true);
        expect(chatMayNavigate('https://challenges.cloudflare.com/cdn-cgi/challenge-platform', 'venice')).toBe(true);
    });

    it('RED: any other page opens outside the app', () => {
        for (const url of [
            'https://evil.example/cam',
            'https://claude.ai.evil.example/',
            'https://evilclaude.ai/',
            'https://claude.ai@evil.example/',
            'https://evil.example\\@claude.ai/',
            'http://claude.ai/',
            'javascript:alert(1)',
            'data:text/html,hi',
            'https://docs.google.com/document/d/1',
            'https://chatgpt.com/', // another provider's site from the Claude chat
        ]) {
            expect(decideChatLoad({ url, isTopFrame: true }, 'claude'), url).toBe('open_outside');
            expect(decideChatLoad({ url }, 'claude'), url).toBe('open_outside');
        }
    });

    it('an unknown provider may go nowhere', () => {
        expect(chatMayNavigate('https://claude.ai/', 'nope')).toBe(false);
    });

    it('a frame inside the page loads as the page asks (iOS marks frames)', () => {
        expect(decideChatLoad({ url: 'https://js.stripe.com/v3/frame', isTopFrame: false }, 'claude')).toBe('load');
        expect(decideChatLoad({ url: 'https://js.stripe.com/v3/frame', isTopFrame: true }, 'claude')).toBe('open_outside');
    });

    it('httpsHost refuses userinfo, odd hosts and other schemes', () => {
        expect(httpsHost('https://Claude.AI:443/x')).toBe('claude.ai');
        expect(httpsHost('https://a@claude.ai/')).toBeNull();
        expect(httpsHost('https://claude.ai./')).toBeNull();
        expect(httpsHost('https://claude..ai/')).toBeNull();
        expect(httpsHost('ftp://claude.ai/')).toBeNull();
    });
});

describe('Chat WebView: which page may use the camera and microphone', () => {
    it('only the chat\'s own provider page', () => {
        expect(mediaAllowedFor('https://claude.ai/chat/1', entry('claude'), PROVIDER_CATALOG)).toBe(true);
        expect(mediaAllowedFor('https://chatgpt.com/c/1', entry('chatgpt'), PROVIDER_CATALOG)).toBe(true);
    });

    it('RED: never a sign-in page, another provider, another site, or an unknown page', () => {
        const claude = entry('claude');
        for (const url of [
            'https://accounts.google.com/signin',
            'https://chatgpt.com/c/1',
            'https://evil.example/',
            'http://claude.ai/chat/1',
            'https://claude.ai.evil.example/',
            '',
            null,
            undefined,
        ]) {
            expect(mediaAllowedFor(url, claude, PROVIDER_CATALOG), String(url)).toBe(false);
        }
    });

    it('parses only the gate script\'s own message', () => {
        expect(parseMediaRequest(JSON.stringify({ t: 'provian_media_request', id: 'm1', microphone: true, camera: false })))
            .toEqual({ id: 'm1', microphone: true, camera: false });
        for (const data of [
            'nope',
            JSON.stringify({ t: 'other', id: 'm1', microphone: true }),
            JSON.stringify({ t: 'provian_media_request', id: "m1'); alert(1); ('", microphone: true }),
            JSON.stringify({ t: 'provian_media_request', id: 'm1', microphone: false, camera: false }),
            JSON.stringify({ t: 'provian_media_request', id: 'm1', microphone: 'yes' }),
            'x'.repeat(300),
        ]) {
            expect(parseMediaRequest(data), data.slice(0, 40)).toBeNull();
        }
    });

    it('the answer script never writes an unchecked id', () => {
        expect(mediaAnswerScript('m7', true)).toContain("__provianMediaAnswer('m7', true)");
        expect(mediaAnswerScript("m7'); evil(); ('", true)).toBe('true;');
    });
});

/** Run the gate script in a page stand-in whose getUserMedia always succeeds. */
function pageWithGate() {
    const posted: string[] = [];
    const calls: unknown[] = [];
    class MediaDevices {
        getUserMedia(constraints: unknown): Promise<string> {
            calls.push(constraints);
            return Promise.resolve('stream');
        }
    }
    const mediaDevices = new MediaDevices();
    const window: Record<string, unknown> = {
        MediaDevices,
        ReactNativeWebView: { postMessage: (m: string) => posted.push(m) },
    };
    const navigator = { mediaDevices };
    runInNewContext(MEDIA_GATE_SCRIPT, { window, navigator, DOMException, Promise, JSON });
    return { window, mediaDevices, posted, calls };
}

describe('Chat WebView: the Android media gate script', () => {
    it('a request waits for the app; allowed, it reaches the browser', async () => {
        const page = pageWithGate();
        const pending = page.mediaDevices.getUserMedia({ audio: true });
        expect(page.calls).toEqual([]);
        const request = parseMediaRequest(page.posted[0]);
        expect(request).toEqual({ id: 'm1', microphone: true, camera: false });
        runInNewContext(mediaAnswerScript(request!.id, true), { window: page.window });
        await expect(pending).resolves.toBe('stream');
        expect(page.calls).toEqual([{ audio: true }]);
    });

    it('RED: denied, the browser is never asked and the page gets NotAllowedError', async () => {
        const page = pageWithGate();
        const pending = page.mediaDevices.getUserMedia({ video: true });
        const request = parseMediaRequest(page.posted[0]);
        expect(request?.camera).toBe(true);
        runInNewContext(mediaAnswerScript(request!.id, false), { window: page.window });
        await expect(pending).rejects.toMatchObject({ name: 'NotAllowedError' });
        expect(page.calls).toEqual([]);
    });

    it('RED: the prototype itself is gated, so calling it directly still waits', () => {
        const page = pageWithGate();
        const proto = (page.window.MediaDevices as { prototype: { getUserMedia: (c: unknown) => Promise<unknown> } }).prototype;
        void proto.getUserMedia.call(page.mediaDevices, { audio: true });
        expect(page.calls).toEqual([]);
        expect(page.posted).toHaveLength(1);
    });
});

describe('Chat WebView: the screen uses these rules', () => {
    it('filters page loads, gates media on Android and checks the page before answering', async () => {
        const { readFileSync } = await import('node:fs');
        const { resolve } = await import('node:path');
        const src = readFileSync(resolve(__dirname, 'ChatWebViewScreen.tsx'), 'utf8');
        expect(src).toContain('onShouldStartLoadWithRequest={onShouldStartLoadWithRequest}');
        expect(src).toContain('decideChatLoad(request, entry.provider)');
        expect(src).toContain("const gateMedia = Platform.OS === 'android';");
        expect(src).toContain('injectedJavaScriptBeforeContentLoaded={gateMedia ? MEDIA_GATE_SCRIPT : undefined}');
        expect(src).toContain('mediaAllowedFor(pageUrl, entry, PROVIDER_CATALOG)');
        expect(src).toContain("originWhitelist={['https://*']}");
    });
});
