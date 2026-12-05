import { describe, expect, it } from 'vitest';
import { forgeIdentityCredential } from './forgeIdentityCredential';

const TOKEN = 'ATATT3xFfGF0-abcdefghij';

describe('forgeIdentityCredential', () => {
    it('GitLab sends the token as it is and ignores the email field', () => {
        expect(forgeIdentityCredential('gitlab', '', ` ${TOKEN} `)).toEqual({ ok: true, credential: TOKEN });
        expect(forgeIdentityCredential('gitlab', 'x@y.z', TOKEN)).toEqual({ ok: true, credential: TOKEN });
    });

    it('Bitbucket joins the email and the token itself', () => {
        expect(forgeIdentityCredential('bitbucket', ' dev@example.com ', TOKEN)).toEqual({
            ok: true, credential: `dev@example.com:${TOKEN}`,
        });
    });

    it('Bitbucket accepts a token pasted with its own email prefix without doubling it', () => {
        expect(forgeIdentityCredential('bitbucket', 'dev@example.com', `dev@example.com:${TOKEN}`)).toEqual({
            ok: true, credential: `dev@example.com:${TOKEN}`,
        });
    });

    it('RED: Bitbucket refuses a missing or malformed email instead of sending a bare token', () => {
        expect(forgeIdentityCredential('bitbucket', '', TOKEN)).toEqual({ ok: false, reason: 'invalid_email' });
        expect(forgeIdentityCredential('bitbucket', 'not-an-email', TOKEN)).toEqual({ ok: false, reason: 'invalid_email' });
        expect(forgeIdentityCredential('bitbucket', 'a:b@c.d', TOKEN)).toEqual({ ok: false, reason: 'invalid_email' });
    });

    it('RED: refuses a short token, a token with spaces, and a Bitbucket token with a different email prefix', () => {
        expect(forgeIdentityCredential('gitlab', '', 'short')).toEqual({ ok: false, reason: 'invalid_token' });
        expect(forgeIdentityCredential('gitlab', '', 'has a space in it')).toEqual({ ok: false, reason: 'invalid_token' });
        expect(forgeIdentityCredential('bitbucket', 'dev@example.com', `other@example.com:${TOKEN}`)).toEqual({ ok: false, reason: 'invalid_token' });
    });
});
