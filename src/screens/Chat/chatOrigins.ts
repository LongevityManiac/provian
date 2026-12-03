/**
 * Where a Chat WebView may go, and which page may use the camera and microphone.
 *
 * - The WebView's own page (the top frame) stays on the chat provider's sites and the sign-in
 *   pages those sites send people to. Any other page opens outside the app, in the browser.
 *   Frames inside a provider page (a sign-in widget, a bot check) load as the provider page asks.
 * - Only the provider's own chat page, the one this chat opened, may ask for the camera or
 *   microphone, and on Android the person is asked first: the WebView there grants every page
 *   the camera and microphone once the app holds the permission, so the app asks for it.
 *
 * Kept pure so the rules run under test.
 */

import { matchUrlToProvider, type ProviderCatalog, type ProviderEntry } from '../../core/capture/ProviderCatalog';

/** Each provider's own sites (the domain and every subdomain). */
const PROVIDER_DOMAINS: Readonly<Record<string, readonly string[]>> = {
    claude: ['claude.ai', 'anthropic.com'],
    chatgpt: ['chatgpt.com', 'openai.com'],
    gemini: ['gemini.google.com'],
    perplexity: ['perplexity.ai'],
    grok: ['grok.com', 'x.com', 'x.ai'],
    venice: ['venice.ai'],
};

/** Sign-in and bot-check pages a provider may send someone to (exact hosts). */
const SIGN_IN_HOSTS: readonly string[] = [
    'accounts.google.com',
    'accounts.youtube.com',
    'consent.google.com',
    'appleid.apple.com',
    'idmsa.apple.com',
    'login.microsoftonline.com',
    'login.live.com',
    'account.live.com',
    'challenges.cloudflare.com',
    'www.google.com',
    'www.gstatic.com',
    'www.recaptcha.net',
    'hcaptcha.com',
    'newassets.hcaptcha.com',
];

/** The lowercased host of an https URL, or null (any other scheme, userinfo or a malformed URL). */
export function httpsHost(url: string): string | null {
    const m = /^https:\/\/([^/?#]*)/i.exec(url.trim());
    if (!m) return null;
    const authority = m[1];
    if (authority.includes('@') || authority.includes('\\')) return null;
    const host = authority.replace(/:\d+$/, '').toLowerCase();
    if (!/^[a-z0-9.-]+$/.test(host) || host.startsWith('.') || host.endsWith('.') || host.includes('..')) return null;
    return host;
}

function underDomain(host: string, domain: string): boolean {
    return host === domain || host.endsWith(`.${domain}`);
}

/** Whether the chat for `providerId` may show `url` as its own page. Unknown provider = no. */
export function chatMayNavigate(url: string, providerId: string): boolean {
    if (/^about:(blank|srcdoc)$/i.test(url.trim())) return true;
    const host = httpsHost(url);
    const domains = PROVIDER_DOMAINS[providerId];
    if (!host || !domains) return false;
    return domains.some((d) => underDomain(host, d)) || SIGN_IN_HOSTS.includes(host);
}

/** What a request for a load in the Chat WebView should do. */
export type ChatLoadDecision = 'load' | 'open_outside';

/**
 * A frame inside the page loads as the page asks (iOS says which loads are frames); the page
 * itself loads only where the chat may go, and anything else opens outside the app.
 */
export function decideChatLoad(
    request: { url: string; isTopFrame?: boolean },
    providerId: string,
): ChatLoadDecision {
    if (request.isTopFrame === false) return 'load';
    return chatMayNavigate(request.url, providerId) ? 'load' : 'open_outside';
}

/** Whether the page at `url` is this chat's own provider page: the only page that may use the camera or microphone. */
export function mediaAllowedFor(url: string | null | undefined, entry: ProviderEntry, catalog: ProviderCatalog): boolean {
    if (!url || !httpsHost(url)) return false;
    return matchUrlToProvider(url, catalog)?.provider === entry.provider;
}

/**
 * The origins Android's WebView may hand the camera or microphone to for this chat: the provider's
 * own chat hosts (with and without www), https only. The native WebView denies every other origin.
 */
export function mediaCaptureOriginsFor(entry: ProviderEntry): string[] {
    const origins = new Set<string>();
    for (const pattern of entry.surface_match.browser_url_patterns) {
        const host = pattern.host.toLowerCase().replace(/^www\./, '');
        if (!/^[a-z0-9.-]+$/.test(host)) continue;
        origins.add(`https://${host}`);
        origins.add(`https://www.${host}`);
    }
    return [...origins];
}

/** The resources the native WebView may grant, from what the person said yes to. */
export function grantedMediaResources(granted: { microphone: boolean; camera: boolean }): string[] {
    const out: string[] = [];
    if (granted.microphone) out.push('microphone');
    if (granted.camera) out.push('camera');
    return out;
}

/** A media request posted by the page's gate script. */
export interface MediaRequest {
    id: string;
    microphone: boolean;
    camera: boolean;
}

/** Parse the gate script's message, or null for anything else. */
export function parseMediaRequest(data: string): MediaRequest | null {
    if (data.length > 256) return null;
    let raw: unknown;
    try {
        raw = JSON.parse(data);
    } catch {
        return null;
    }
    if (!raw || typeof raw !== 'object') return null;
    const o = raw as Record<string, unknown>;
    if (o.t !== 'provian_media_request' || typeof o.id !== 'string' || !/^m[0-9]{1,9}$/.test(o.id)) return null;
    const microphone = o.microphone === true;
    const camera = o.camera === true;
    if (!microphone && !camera) return null;
    return { id: o.id, microphone, camera };
}

/** The script that answers a media request in the page. The id is re-checked before it is written. */
export function mediaAnswerScript(id: string, allow: boolean): string {
    if (!/^m[0-9]{1,9}$/.test(id)) return 'true;';
    return `window.__provianMediaAnswer && window.__provianMediaAnswer('${id}', ${allow ? 'true' : 'false'}); true;`;
}

/**
 * Injected at document start on Android: every camera or microphone request from the page waits
 * for the app's answer. A denied request fails as the browser's own "permission denied" does.
 */
export const MEDIA_GATE_SCRIPT = `(function () {
  if (window.__provianMediaGate) return;
  window.__provianMediaGate = true;
  var proto = window.MediaDevices && window.MediaDevices.prototype;
  if (!proto || typeof proto.getUserMedia !== 'function') return;
  var original = proto.getUserMedia;
  var pending = {};
  var seq = 0;
  window.__provianMediaAnswer = function (id, allow) {
    var p = pending[id];
    if (!p) return;
    delete pending[id];
    if (allow) p.go(); else p.stop();
  };
  proto.getUserMedia = function (constraints) {
    var self = this;
    var c = constraints || {};
    var id = 'm' + (++seq);
    return new Promise(function (resolve, reject) {
      pending[id] = {
        go: function () { original.call(self, constraints).then(resolve, reject); },
        stop: function () { reject(new DOMException('Permission denied', 'NotAllowedError')); }
      };
      try {
        window.ReactNativeWebView.postMessage(JSON.stringify({ t: 'provian_media_request', id: id, microphone: !!c.audio, camera: !!c.video }));
      } catch (e) {
        delete pending[id];
        reject(new DOMException('Permission denied', 'NotAllowedError'));
      }
    });
  };
  var legacy = function (constraints, ok, fail) {
    navigator.mediaDevices.getUserMedia(constraints).then(ok, fail);
  };
  if (navigator.getUserMedia) navigator.getUserMedia = legacy;
  if (navigator.webkitGetUserMedia) navigator.webkitGetUserMedia = legacy;
})(); true;`;
