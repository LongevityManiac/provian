/** What a verification says, in a shape an auditor can read line by line. */
import type { AmdTrustAnchor } from './amd-roots';

/** One thing that was checked, and why it passed or failed. */
export interface HardwareCheck {
  readonly check: string;
  readonly ok: boolean;
  readonly detail: string;
}

/** One thing that was not checked, and why. Never counted as a pass. */
export interface HardwareNotChecked {
  readonly item: string;
  readonly why: string;
}

export type HardwarePartKind = 'tpm2_quote' | 'gcp_confidential_token' | 'amd_sev_snp';

/** The machine, as the signer's certificate or token names it. */
export interface HardwareMachine {
  readonly project_id?: string;
  readonly project_number?: string;
  readonly zone?: string;
  readonly instance_id?: string;
  readonly instance_name?: string;
  /** Google's own flag that this is a production machine of its cloud. */
  readonly production?: boolean;
  /** The processor's own id (SEV-SNP), hex. */
  readonly chip_id?: string;
}

export interface HardwarePcrs {
  /** Which registers were quoted, e.g. `sha256:0,1,2,3,4,5,6,7`. */
  readonly selection: string;
  /** The quoted digest over them, `<hash>:<hex>`. */
  readonly digest: string;
  /** The raw values (`{ sha256: { '0': '<hex>' } }`), only when they were given and hash to `digest`. */
  readonly values?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export interface SnpTcb {
  readonly boot_loader: number;
  readonly tee: number;
  readonly snp: number;
  readonly microcode: number;
  /** Turin and later. */
  readonly fmc?: number;
}

export interface SnpFields {
  readonly report_version: number;
  readonly product: string | null;
  /** The launch measurement: what firmware (and, if the host measured them, kernel) the machine started with. */
  readonly measurement: string;
  readonly host_data: string;
  readonly report_id: string;
  readonly guest_svn: number;
  readonly vmpl: number;
  readonly policy: {
    readonly raw: string;
    readonly debug_allowed: boolean;
    readonly migration_agent_allowed: boolean;
    readonly smt_allowed: boolean;
    readonly single_socket_only: boolean;
    readonly abi_major: number;
    readonly abi_minor: number;
  };
  readonly tcb: { readonly reported: SnpTcb; readonly current: SnpTcb; readonly committed: SnpTcb; readonly launch: SnpTcb };
}

export interface TokenFields {
  readonly issued_at_ms: number | null;
  readonly expires_at_ms: number | null;
  readonly audience: string | null;
  readonly hardware_model: string | null;
  readonly software: string | null;
  readonly software_version: string | null;
  readonly secure_boot: boolean | null;
  readonly image_digest: string | null;
}

/** One signed report, checked. What the report claims (`machine` and below) is there only when every check passed. */
export interface HardwarePartResult {
  readonly kind: HardwarePartKind;
  /** Every check below passed. */
  readonly verified: boolean;
  /** What kind of machine this report is about. */
  readonly platform: string;
  /** Whose word the report is. */
  readonly signed_by: string;
  readonly checks: readonly HardwareCheck[];
  readonly not_checked: readonly HardwareNotChecked[];
  readonly machine?: HardwareMachine;
  /** sha256 fingerprint of the root the signer's certificate reached. */
  readonly root_fingerprint?: string;
  /** sha256 over the signing key (SubjectPublicKeyInfo). */
  readonly signer_key_sha256?: string;
  readonly pcrs?: HardwarePcrs;
  readonly snp?: SnpFields;
  readonly token?: TokenFields;
}

export interface HardwareReportVerification {
  /** At least one report was present, and every check of every one passed. */
  readonly verified: boolean;
  /** `verified`, or the first thing that failed. */
  readonly reason: string;
  readonly nonce: string;
  readonly checked_at_ms: number;
  readonly parts: readonly HardwarePartResult[];
  /** What no part of this report can tell, whatever it says. */
  readonly not_checked: readonly HardwareNotChecked[];
}

/** Other roots to trust instead of the pinned ones (a private cloud, a test). */
export interface HardwareTrust {
  /** PEM roots for TPM attestation-key certificates, instead of Google's. */
  readonly tpmRoots?: readonly string[];
  /** AMD generations, instead of the three pinned ones. */
  readonly amdRoots?: readonly AmdTrustAnchor[];
}

/** Collects checks; a detail is always given, pass or fail. */
export class Checks {
  readonly list: HardwareCheck[] = [];
  add(check: string, ok: boolean, detail: string): boolean {
    this.list.push({ check, ok, detail });
    return ok;
  }
  get ok(): boolean { return this.list.length > 0 && this.list.every((c) => c.ok); }
}

/** Of every part: a genuine machine answered, and only the reader knows which one it should have been. */
export const expectedMachine = (named: string): HardwareNotChecked => ({
  item: 'expected_machine', why: `${named} not compared with the one you expect. Your nonce can be passed on to another genuine machine, so compare them yourself`,
});

/** What a report claims about its machine and its signer. */
export type PartFacts = Pick<HardwarePartResult, 'machine' | 'root_fingerprint' | 'signer_key_sha256' | 'pcrs' | 'snp' | 'token'>;

/** A part's result. A failed part claims nothing: its facts are left out, so none is taken for a checked one. */
export function partResult(about: Pick<HardwarePartResult, 'kind' | 'platform' | 'signed_by'>, checks: Checks, notChecked: readonly HardwareNotChecked[], facts: PartFacts): HardwarePartResult {
  return { ...about, ...(checks.ok ? facts : {}), verified: checks.ok, checks: checks.list, not_checked: notChecked };
}

/** Strict base64 (or base64url): null for anything `Buffer.from` would quietly cut short. */
export function strictBase64(v: unknown, maxBytes = 1 << 20): Buffer | null {
  if (typeof v !== 'string' || v.length === 0 || v.length > maxBytes * 2) return null;
  const text = v.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) return null;
  return Buffer.from(text, 'base64');
}

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
