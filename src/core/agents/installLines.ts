/**
 * The install lines the app shows: the website's static installer, with the code or token in the
 * environment (never the URL, never argv). The installer carries Provian's release-signing key
 * itself and runs the bundle it downloads only after the signed release manifest checks out, so a
 * relay that serves other bytes cannot change what a new install trusts.
 *
 * MIRRORS staticInstallLines in provian-backend/src/core/agent-bootstrap-script.ts (the relay's
 * own copy for the lines it hands out) — keep the shapes in step.
 */

export const INSTALL_SH_URL = 'https://provian.ai/install.sh';
export const INSTALL_PS1_URL = 'https://provian.ai/install.ps1';
/** The relay the installer talks to unless PROVIAN_RELAY_URL names another. */
export const DEFAULT_INSTALL_RELAY_URL = 'https://api.provian.ai';

type EnvPair = readonly [name: string, value: string];

/** Every value here is a token, a wallet id or an origin: none carries a quote, $, backtick or backslash. */
const INERT = /^[A-Za-z0-9 _.,()@:/-]*$/;

function withRelay(env: readonly EnvPair[], relayUrl?: string): EnvPair[] {
    const all: EnvPair[] = [...env];
    const origin = (relayUrl ?? DEFAULT_INSTALL_RELAY_URL).replace(/\/+$/, '');
    if (origin !== DEFAULT_INSTALL_RELAY_URL) all.push(['PROVIAN_RELAY_URL', origin]);
    for (const [name, value] of all) {
        if (!/^PROVIAN_[A-Z_]+$/.test(name) || !INERT.test(value)) {
            throw new Error(`install line: ${name} is not shell-inert`);
        }
    }
    return all;
}

/** macOS / Linux: `curl -fsSL https://provian.ai/install.sh | NAME=value sh`. */
export function installLineSh(env: readonly EnvPair[], relayUrl?: string): string {
    const assign = withRelay(env, relayUrl)
        .map(([n, v]) => (/^[A-Za-z0-9._:/-]+$/.test(v) ? `${n}=${v}` : `${n}='${v}'`))
        .join(' ');
    return `curl -fsSL ${INSTALL_SH_URL} | ${assign} sh`;
}

/** Windows: `$env:NAME='value'; irm https://provian.ai/install.ps1 | iex`. */
export function installLinePs(env: readonly EnvPair[], relayUrl?: string): string {
    const assign = withRelay(env, relayUrl).map(([n, v]) => `$env:${n}='${v}'`).join('; ');
    return `${assign}; irm ${INSTALL_PS1_URL} | iex`;
}
