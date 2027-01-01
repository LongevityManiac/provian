/**
 * `@provian/agent-sdk/attest` — check a hardware report anyone's machine signed, and make one on yours.
 * docs/ATTESTATION.md says what each check proves and what it does not.
 */
export {
  verifyHardwareReport, attestationNonce, DEFAULT_ATTEST_AUDIENCE, HARDWARE_REPORT_FORMAT,
  type HardwareReport, type HardwareReportInput, type PcrValues, type VerifyHardwareReportOptions,
} from './verify';
export type {
  HardwareCheck, HardwareMachine, HardwareNotChecked, HardwarePartKind, HardwarePartResult, HardwarePcrs,
  HardwareReportVerification, HardwareTrust, SnpFields, SnpTcb, TokenFields,
} from './evidence';
export { AMD_ROOT_FINGERPRINTS, AMD_TRUST_ANCHORS, type AmdProduct, type AmdTrustAnchor } from './amd-roots';
export { GCE_EK_AK_CA_ROOT_FINGERPRINT, GCE_EK_AK_CA_ROOT_PEM } from './roots';
export { collectHardwareReport, type CollectedHardwareReport, type CollectHardwareReportOptions, type HardwareSources, type SnpAnswer } from './collect';
