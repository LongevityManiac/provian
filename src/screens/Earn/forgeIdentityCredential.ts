/**
 * The credential the relay reads a forge account with. GitLab takes the personal token as it is.
 * Bitbucket reads the account with HTTP Basic auth: the person's Atlassian account email and an
 * API token, joined as `email:token`. The app asks for the two separately and joins them here, so
 * nobody has to type a colon-prefixed address in front of a pasted token.
 */
export type ForgeIdentityCredentialResult =
    | { readonly ok: true; readonly credential: string }
    | { readonly ok: false; readonly reason: 'invalid_email' | 'invalid_token' };

const TOKEN = /^[\x21-\x7e]{8,512}$/;
const EMAIL = /^[^\s:@]+@[^\s:@]+\.[^\s:@]+$/;

export function forgeIdentityCredential(
    provider: 'gitlab' | 'bitbucket',
    email: string,
    token: string,
): ForgeIdentityCredentialResult {
    const secret = token.trim();
    if (provider === 'gitlab') {
        return TOKEN.test(secret) ? { ok: true, credential: secret } : { ok: false, reason: 'invalid_token' };
    }
    const address = email.trim();
    if (!EMAIL.test(address) || address.length > 254) return { ok: false, reason: 'invalid_email' };
    // A token pasted with its own `email:` prefix is still accepted: everything after the last
    // address is the token.
    const bare = secret.startsWith(`${address}:`) ? secret.slice(address.length + 1) : secret;
    if (!TOKEN.test(bare) || bare.includes(':')) return { ok: false, reason: 'invalid_token' };
    return { ok: true, credential: `${address}:${bare}` };
}
