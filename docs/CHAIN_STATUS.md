# Current chain configuration

Pointer V2 at `0x73aea738b6842acd9d14fae4ccac34e7263fb34b` identifies the live PVT 11 deployment on Base. The previous pointer, `0x619eAe740CE56C5a8edbB2B047E58369281ddAD7`, retired PVT 10 (`0x2Af3A065dc3c0c51b054Cb8C6BAEE7Df76189e0e`) in the snapshot block. Clients pinned to the old pointer refuse PVT 10. Later transfers on the old token do not change PVT 11 balances. Resolve the current set against independent providers and the runtime pin in `config/protocol-pointer.json`.

**Updating an existing wallet.** A wallet that checks the old pointer before every Base transaction can also block ETH and USDC sends with `protocol_rpc_invalid`. Use a build that supports Pointer V2. Keep the wallet and its backup intact. Check for a transaction hash and confirm the recipient’s transfer history before retrying any payment.

All 13 manifest roles are fixed for this kernel. Replacing a contract that holds, moves, mints or burns PVT or enforces an issuance or binding rule requires full succession. The pointer authority may publish a new kernel immediately. The seven-day module notice is reserved for replacements outside those powers.

Only the pointer’s hash-account authority can schedule, cancel or execute an administrator rotation. The owner guard enforces seven days of public notice. Administrative writes pause during notice. On execution the kernel, eligibility verifier, Recourse Pool and custody institutions follow the new administrator, who also becomes the restoration authority. Operational signers remain separately appointed.

`contracts/deployments/base-pvt9-institutions.json` and `config/pvt9-base.json`
retain predecessor deployment and ABI records. The PVT9 kernel
`0x8811441914381143b9408c5C32247367F86F173A` is retired, not the live kernel.

PVT is minted and burned only on Base. A PE submitted from any chain mints to the one Base kernel, and Provian runs no cross-chain bridge, so there is no separate PVT on another chain. Legacy kernels and token contracts confer no mint authority. The wallet and the Commons institutions stay multi-chain: Provenance Envelopes carry a `chain_id`, and USDC moves on the chain a user chooses.

USDC escrow is available on the configured chains. Arbitrum and Optimism defaults come from `contracts/deployments/arbitrum-live.json` and `contracts/deployments/optimism-live.json`. PVT principal uses the live Base kernel. Per-chain environment overrides are resolved by `provian-backend/src/core/agent-bank/chain-registry.ts`.

A new wallet’s first record pays within the hour. Other standard earnings settle on a schedule Provian sets, currently every 30 days per payee from their last standard settlement UTC date; Genesis grants settle daily. Epoch issuance stays in Fixed mode with 7.5M Genesis and 10M combined PVT ceilings. While the protocol is operated, supply expands as work enters the network, with no fixed total-supply cap. Genesis admission is open through December 31, 2026.

The device batch anchor is on Base. Presenters carry their PEs and inclusion proofs. Runtime forbidden-address lists and the predecessor burn cutoff remain enforced; retired addresses cannot become live SDK targets. `contracts/deployments/base-retired-addresses.json` contains only the address blacklist used by that resolver.

Base transaction handling supports Denim’s faster block cadence. Wallet nonces follow canonical chain state with explicit recovery of saved transactions; server signers have one durable writer per key. Discovery uses dRPC with independent Alchemy confirmation. Recovery windows and lag measurements use block timestamps. Twelve-confirmation monetary evidence and one-block presentation-benefit acceptance retain their existing separate roles.

## PVT 11 deployment on Base

The retirement transaction in block [`71021543`](https://basescan.org/tx/0x8afc992262a6782096f2d7a5294aa09a84f442a279fa53e68b9f4d73dddf01d4) fixed the snapshot. Pointer V2 published revision 1 in block [`71181761`](https://basescan.org/tx/0x7e3ddf79e9b8aa588fad19df7dbabed2c8d0315502aa0e0a5f165acde2613c2b). The kernel lifted the issuance hold in block [`71218585`](https://basescan.org/tx/0x344110e1a5614b7e8f05a3d1dfa9740f8fedad9ba71175b45b9f44594790c7bd). The [deployment record](../contracts/deployments/base-pvt11.json) includes the block hash, creation transactions and runtime commitments. Resolve the live manifest before signing.

| Slot | Contract | Address |
|---|---|---|
| 0 · `kernel` | `ProvianRecourseKernel` | [`0xd8d7e0760c4d02540d6b5f0f05ba252349a63322`](https://basescan.org/address/0xd8d7e0760c4d02540d6b5f0f05ba252349a63322#code) |
| 1 · `eligibilityVerifier` | `ProvianRecourseEligibilityVerifier` | [`0xcd86d5ba6fec1424a8953b27304417094c18719d`](https://basescan.org/address/0xcd86d5ba6fec1424a8953b27304417094c18719d#code) |
| 2 · `beneficiaryVerifier` | Reserved | Unset |
| 3 · `escrow` | `ProvianRecourseEscrow` | [`0xfcfdb1fdc3515dadef66c233c9285d400f319c39`](https://basescan.org/address/0xfcfdb1fdc3515dadef66c233c9285d400f319c39#code) |
| 4 · `promises` | `ProvianPromiseV3` | [`0x6810af679e44bfeb935c7542fb83843ccc959850`](https://basescan.org/address/0x6810af679e44bfeb935c7542fb83843ccc959850#code) |
| 5 · `projectPool` | `ProvianRecourseProjectPool` | [`0xb4485469de1ae4195c5de402bf8b1fc5f84e5bb1`](https://basescan.org/address/0xb4485469de1ae4195c5de402bf8b1fc5f84e5bb1#code) |
| 6 · `bonds` | `ProvianRecourseBondPool` | [`0x2d317dad6526f299b3482e857c271c2ece0ffa37`](https://basescan.org/address/0x2d317dad6526f299b3482e857c271c2ece0ffa37#code) |
| 7 · `court` | `ProvianRecourseCourt` | [`0x4e2be56e058295355b7a5fdc2261c405b59279f2`](https://basescan.org/address/0x4e2be56e058295355b7a5fdc2261c405b59279f2#code) |
| 8 · `recoursePool` | `ProvianMemberRecoursePool` | [`0xb55113b3ba3c8fa2667f789edde3e39d9ceca276`](https://basescan.org/address/0xb55113b3ba3c8fa2667f789edde3e39d9ceca276#code) |
| 9 · `settlement` | `ProvianMemberSettlement` | [`0x5f4396e43b9070253daed9959059b276c6d1cd8e`](https://basescan.org/address/0x5f4396e43b9070253daed9959059b276c6d1cd8e#code) |
| 10 · `ownerAuthorization` | `ProvianRestorationAuthorization` | [`0x1be81a1bc0338c207f521db5bfaef75d21c3284d`](https://basescan.org/address/0x1be81a1bc0338c207f521db5bfaef75d21c3284d#code) |
| 11 · `ownershipRegistry` | `ProvianOwnershipRegistry` | [`0x010f422c968f8809f70852f2eebaa7d091d9387e`](https://basescan.org/address/0x010f422c968f8809f70852f2eebaa7d091d9387e#code) |
| 12 · `claimValidation` | `RecourseClaimValidation` | [`0x8dd21fc7ba9d637e92f75f697dd67e1864c00fd6`](https://basescan.org/address/0x8dd21fc7ba9d637e92f75f697dd67e1864c00fd6#code) |

| Additional contract | Address |
|---|---|
| `ProvianOwnerSnapshot` | [`0x9faca5dd463e1288e7685db86c0606f6aea34bf9`](https://basescan.org/address/0x9faca5dd463e1288e7685db86c0606f6aea34bf9#code) |
| `ProvianRecoveryHistory` | [`0x0ef0723eb36962a6478842422e54bec58f82ae5a`](https://basescan.org/address/0x0ef0723eb36962a6478842422e54bec58f82ae5a#code) |
| `ProvianOwnerProofVerifier` | [`0x8b3acc08ae7579a558d3bf35c8229b141e55317a`](https://basescan.org/address/0x8b3acc08ae7579a558d3bf35c8229b141e55317a#code) |
| `ProvianKernelOwnerGuard` | [`0xa50caeb75e32bdf5b748b3b50308b0f686d71a51`](https://basescan.org/address/0xa50caeb75e32bdf5b748b3b50308b0f686d71a51#code) |
| `ProvianSuccessionImporter` (retired after import) | [`0xb2e18bbb12883b76dbed803824d6af8b788123b2`](https://basescan.org/address/0xb2e18bbb12883b76dbed803824d6af8b788123b2#code) |
| `ProvianX402FeeSettler` | [`0xca9ea3f63d7d45eefb496d33c2a7f0c4c22acb30`](https://basescan.org/address/0xca9ea3f63d7d45eefb496d33c2a7f0c4c22acb30#code) |

The x402 fee settler checks PVT payments against the PVT 11 token. The seller must approve the new settler for the USDC fee. A prior allowance on the old settler does not apply.
