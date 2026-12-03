import { type BiometricAction } from '../security/biometricAction';
import { installLinePs, installLineSh } from './installLines';
/**
 * agentRecovery — orchestration for the phone side of non-custodial agent-key
 * recovery (the two-touch onboarding). Pure-ish glue over the crypto core
 * (agentKeyRecovery.ts) and the cloud-backed custody store (agentAnchorStore.ts),
 * kept out of the screen so the fund-safety-critical logic is unit-testable.
 *
 * Touch 1 (Invite): mintAndPersistRecoveryAnchor() mints an x25519 anchor,
 * durably stores the SECRET half in cloud-backed storage, and returns the PUBLIC
 * half to ride the one copied command.
 *
 * Touch 2 (Recover): recoverAgentKeyHex() takes the ciphertext the relay escrowed
 * plus the anchor pubkey the relay echoes back, finds the matching anchor secret
 * on this phone / in cloud backup, opens the sealed box, and returns the agent's
 * secp256k1 private key hex to be handed to a fresh install via a restore command.
 */

import * as Crypto from 'expo-crypto';
import { bytesToHex } from '@noble/hashes/utils';
import {
    generateAnchorKeyPair,
    openWithAnchor,
    fromB64u,
} from '../security/agentKeyRecovery';
import {
    persistRecoveryAnchor,
    loadRecoveryAnchorSecret,
    isRecoveryAnchorStorageAvailable,
    linkAnchorToWallet,
} from '../security/agentAnchorStore';
import { derivedAnchorSecretFor } from './humanRecoveryAnchor';

/** Structured, code-carrying error so the onboarding error mapper can humanise it. */
export class AgentRecoveryError extends Error {
    readonly code: string;
    constructor(code: string, message?: string) {
        super(message ?? code);
        this.name = 'AgentRecoveryError';
        this.code = code;
    }
}

export type MintAnchorResult =
    | { recoveryEnabled: true; recoveryAnchorPubkeyB64u: string }
    | { recoveryEnabled: false; reason: 'cloud_backup_unavailable' | 'anchor_persist_failed' };

/**
 * Touch 1. Mint the recovery anchor and durably persist the secret half.
 *
 * The returned pubkey is what the caller sends as `recovery_anchor_pubkey` in the
 * connection-token request. If durable (cloud-backed) storage is unavailable we
 * DO NOT fall back to device-only storage — recovery is reported disabled so the
 * UI can say so honestly, and the connection token is still issued without an
 * anchor (the agent connects and works; it just has no escrow yet).
 *
 * @param opts.randomBytes injectable CSPRNG (tests pass a deterministic one).
 *        In production the screen passes expo-crypto's getRandomBytes; when
 *        omitted the crypto core's @noble default (crypto.getRandomValues,
 *        polyfilled by react-native-get-random-values in App.tsx) is used.
 */
export async function mintAndPersistRecoveryAnchor(opts?: {
    randomBytes?: (n: number) => Uint8Array;
}, biometricAction?: BiometricAction): Promise<MintAnchorResult> {
    if (!isRecoveryAnchorStorageAvailable()) {
        return { recoveryEnabled: false, reason: 'cloud_backup_unavailable' };
    }
    const rng = opts?.randomBytes ?? Crypto.getRandomBytes;
    const { secretKey, publicKey } = generateAnchorKeyPair(rng);
    try {
        const { pubkeyB64u } = await persistRecoveryAnchor({ publicKey, secretKey }, biometricAction);
        return { recoveryEnabled: true, recoveryAnchorPubkeyB64u: pubkeyB64u };
    } catch {
        // persistRecoveryAnchor throws on cloud-unavailable / not-synced. Never
        // store device-only; report disabled and let the invite proceed.
        return { recoveryEnabled: false, reason: 'anchor_persist_failed' };
    }
}

/**
 * Touch 2. Recover the agent's secp256k1 private key from the escrowed ciphertext.
 *
 * @param params.sealedKeyBlobB64u        base64url ciphertext from the relay escrow.
 * @param params.recoveryAnchorPubkeyB64u anchor pubkey the relay echoes back — the
 *                                        durable join key to find the anchor secret.
 * @param params.walletId                 optional; recorded in the device-local index.
 * @returns lowercase hex of the recovered private key (no 0x prefix).
 * @throws AgentRecoveryError('anchor_secret_not_found') when this phone/account
 *         holds no matching anchor; rethrows openWithAnchor's fail-closed error
 *         (tamper / wrong key / malformed blob) unchanged for the mapper.
 */
export async function recoverAgentKeyHex(params: {
    sealedKeyBlobB64u: string;
    recoveryAnchorPubkeyB64u: string;
    walletId?: string;
}, biometricAction?: BiometricAction): Promise<string> {
    // A per-invite anchor lives in the cloud-backed store; the human's ONE recovery anchor
    // (item 11 — fleet agents and self-escrowed agents seal to it) is re-derived from the seed.
    const secret = await loadRecoveryAnchorSecret(params.recoveryAnchorPubkeyB64u, biometricAction)
        ?? await derivedAnchorSecretFor(params.recoveryAnchorPubkeyB64u, undefined, biometricAction);
    if (!secret) {
        throw new AgentRecoveryError('anchor_secret_not_found');
    }
    // openWithAnchor is fail-closed: it throws on a wrong key, a tampered blob,
    // or a malformed/too-short/unknown-version blob. We let it propagate so the
    // caller surfaces one plain sentence via mapAgentOnboardingError.
    const keyBytes = openWithAnchor(secret, fromB64u(params.sealedKeyBlobB64u));

    if (params.walletId) {
        // Best-effort: remember which wallet this anchor served (convenience only).
        await linkAnchorToWallet(params.recoveryAnchorPubkeyB64u, params.walletId).catch(() => {});
    }
    return bytesToHex(keyBytes);
}

/**
 * Build the ONE restore command the human copies to the new agent machine.
 *
 * DESIGN / CONTRACT NOTE (see the run report): a canonical
 * "restore-from-recovered-key" SDK subcommand is not yet published pre-flip, so
 * this is a clearly-labelled command SHAPE. The recovered key is fund-bearing
 * and must NEVER reach Provian's servers, so it travels ONLY inside this locally
 * pasted command and is fed over STDIN (a heredoc) rather than as an argv/env
 * value, keeping it out of shell history and the process table. Re-provision,
 * not raw-key display: the human copies a runnable command, not a naked key.
 */
export interface AgentRestoreInstructions {
    /** The command to run on a macOS / Linux agent machine (sh) — carries NO key, safe to
     *  copy and safe in the shell history. */
    command: string;
    /** The same restore for a Windows agent machine (PowerShell, install.ps1) — also keyless. */
    windowsCommand: string;
    /** The recovered key, shown SEPARATELY and masked. The operator pastes it into
     *  the command's hidden prompt; it never rides the command itself. */
    key: string;
}

export function buildAgentRestoreCommand(params: {
    walletId: string;
    recoveredKeyHex: string;
    relayUrl: string;
}): AgentRestoreInstructions {
    const relay = params.relayUrl.replace(/\/+$/, '');
    // The key is NEVER embedded in the command: a pasted heredoc is written verbatim
    // to the shell history file, and the whole command is rendered on screen and
    // copied to the clipboard. The command runs interactively and PROMPTS for the key
    // with echo off; the phone shows the key separately (masked), for the operator to
    // paste into that hidden prompt.
    //
    // The command is the website's static installer in restore mode: it pipes the
    // installer straight into sh (no file in a shared directory another local user
    // could plant first), downloads the bundle into a private directory under
    // ~/.provian, and runs it only after the release manifest's signature checks out
    // against the key written into the installer, then the bundle's length and sha256.
    // Only then does the bundle's restore-wallet ask for the recovered key.
    // Windows gets the same installer's PowerShell twin, which asks for the key at a hidden
    // prompt in the console the same way.
    const header = `# Run on the NEW agent machine. It will ask you to paste the recovery key.`;
    const env: [string, string][] = [['PROVIAN_RESTORE_WALLET_ID', params.walletId]];
    const command = [header, installLineSh(env, relay)].join('\n');
    const windowsCommand = [header, installLinePs(env, relay)].join('\n');
    return { command, windowsCommand, key: params.recoveredKeyHex.replace(/^0x/, '') };
}
