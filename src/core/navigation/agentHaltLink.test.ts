import { describe, expect, it } from 'vitest';
import { deepLinkValidator, isAgentHaltLink, isReceiptRequestLink, isWebAppLink } from './deepLinkValidator';
// The SDK builds the links this validator reads: one test binds both ends.
import { agentHaltLink } from '../../../provian-agent-sdk/src/agent-halt-link';

const WALLET = 'wallet_aw_6c5e74b0-5202-414a-96d6-818d0a126ac5';
const at = 'https://app.provian.ai/agent-halt';
const read = (url: string) => {
    const parsed = deepLinkValidator(url);
    return parsed !== null && isAgentHaltLink(parsed) ? parsed.params : null;
};

describe('a link to an agent\'s halt control', () => {
    it('opens from the SDK\'s own link and from the app\'s scheme, and carries the agent alone', () => {
        for (const agent of ['atlas.provian.ai', 'aw-6c5e74b0-5202-414a-96d6-818d0a126ac5.provian.ai', WALLET]) {
            expect(read(agentHaltLink(agent))).toEqual({ a: agent });
            expect(read(`provian://agent-halt#a=${agent}`)).toEqual({ a: agent });
        }
        const parsed = deepLinkValidator(agentHaltLink('atlas.provian.ai'));
        expect(parsed?.rawUrl).toBe(at);
        expect(parsed !== null && isWebAppLink(parsed)).toBe(true); // the web app clears it from the address bar
        expect(parsed !== null && isReceiptRequestLink(parsed)).toBe(false);
    });

    it('RED: anything besides one agent opens the screen with nothing in it, so the person is told', () => {
        for (const url of [
            at, `${at}#`, `${at}#a=`, `${at}#a=atlas`, `${at}#a=Atlas.provian.ai`, `${at}#a=evil.example`, `${at}#a=atlas.provian.ai.evil.example`, `${at}#a=wallet_aw_x`, `${at}#a=%61tlas.provian.ai`,
            `${at}#a=atlas.provian.ai&action=halt`, `${at}#action=halt&a=atlas.provian.ai`, `${at}#a=atlas.provian.ai&return_url=https://evil.example`, `${at}#a=atlas.provian.ai&a=${WALLET}`,
            `${at}?a=atlas.provian.ai`, `${at}?action=halt#a=atlas.provian.ai`, 'provian://agent-halt', 'provian://agent-halt?a=atlas.provian.ai', `${at}#r=atlas.provian.ai`,
        ]) expect(read(url), url).toEqual({ a: '' });
    });

    it('RED: the same path on another host, scheme or folder is not this link', () => {
        for (const url of [
            'https://provian.ai/agent-halt', 'https://app.provian.ai.evil.example/agent-halt', 'https://app.provian.ai@evil.example/agent-halt', 'http://app.provian.ai/agent-halt',
            'https://app.provian.ai/x/agent-halt', 'https://app.provian.ai/agent-halt/lift', 'https://app.provian.ai/agent-halts', 'provian://app/agent-halt', 'provian://agent-halt/lift', 'provian://agent/halt',
        ]) expect(read(`${url}#a=atlas.provian.ai`), url).toBeNull();
    });
});
