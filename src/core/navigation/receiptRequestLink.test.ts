import { describe, expect, it } from 'vitest';
import { deepLinkValidator, isReceiptRequestLink, isWebAppLink } from './deepLinkValidator';
import { RECEIPT_REQUEST_MAX_CHARS } from '../meter/receipt-request';
// The SDK builds the links this validator reads: one test binds both ends.
import { receiptRequestLink } from '../../../provian-agent-sdk/src/receipt-request';

const link = receiptRequestLink({ v: 1, app: 'Example', return_url: 'https://work.example.com/back', state: 's1', from_ms: 1, to_ms: 2 });
const r = link.split('#r=')[1];
const read = (url: string) => {
    const parsed = deepLinkValidator(url);
    return parsed !== null && isReceiptRequestLink(parsed) ? parsed.params.r : null;
};

describe('another app\'s receipt request', () => {
    it('opens from the SDK\'s own link and from the app\'s scheme, and keeps the request out of rawUrl', () => {
        expect(read(link)).toBe(r);
        expect(read(link.replace('receipt-request#', 'receipt-request/#'))).toBe(r);
        expect(read(`provian://receipt-request#r=${r}`)).toBe(r);
        const parsed = deepLinkValidator(link);
        expect(parsed?.rawUrl).toBe('https://app.provian.ai/receipt-request');
        expect(parsed !== null && isWebAppLink(parsed)).toBe(true); // the web app clears it from the address bar
    });

    it('RED: a broken request still opens the screen, with nothing in it, so the person is told', () => {
        const at = 'https://app.provian.ai/receipt-request';
        for (const url of [at, `${at}#`, `${at}#r=`, `${at}?r=${r}`, `${at}?x=1#r=${r}`, `${at}#r=${r}&x=1`, `${at}#r=${r}%00`, `${at}#r=${'A'.repeat(RECEIPT_REQUEST_MAX_CHARS + 1)}`, 'provian://receipt-request']) {
            expect(read(url)).toBe('');
        }
        expect(read(`${at}#r=${'A'.repeat(RECEIPT_REQUEST_MAX_CHARS)}`)).toHaveLength(RECEIPT_REQUEST_MAX_CHARS);
    });

    it('RED: the same path on another host, scheme or folder is not a request', () => {
        for (const url of [
            `https://provian.ai/receipt-request#r=${r}`, `https://app.provian.ai.evil.example/receipt-request#r=${r}`, `https://app.provian.ai@evil.example/receipt-request#r=${r}`,
            `http://app.provian.ai/receipt-request#r=${r}`, `https://app.provian.ai/x/receipt-request#r=${r}`, `https://app.provian.ai/receipt-requests#r=${r}`, `provian://app/receipt-request#r=${r}`,
        ]) expect(read(url)).toBeNull();
    });
});
