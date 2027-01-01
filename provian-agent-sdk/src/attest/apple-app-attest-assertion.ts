/**
 * The SDK's side of `types.ts`, which is one file kept byte-identical with the relay's. The relay
 * verifies Apple's App Attest assertions from a registry of attested keys it holds; the SDK has no such
 * registry and verifies none, so here the type admits nothing.
 */
export type AppleAssertionDeps = never;
