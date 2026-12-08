# Provian smart contracts

A **Provenance Envelope (PE)** is signed proof owned by the contributor whose act was witnessed. **PVT** is the ERC-20 currency on Base minted from witnessed work. Work mints once at its best-supported value; non-work bookkeeping and duplicate witnesses do not mint separately.

## Base contract registry

PVT10 is the current successor token (`ProvianRecourseKernel`), with on-chain
version label `v10` and unchanged name and symbol. Resolve the current kernel,
eligibility verifier and institutions through the permanent protocol pointer
`0x619eae740ce56c5a8edbb2b047e58369281ddad7` and verify `../config/protocol-pointer.json`.

`deployments/base-pvt9-institutions.json` and `../config/pvt9-base.json` preserve
predecessor records and compatible ABI bindings. `ProvianPVT9` at
`0x8811441914381143b9408c5C32247367F86F173A` is the retired PVT9 kernel, not a current target.
`ProvianPEAnchor` remains at `0x889A59A847e490c5Cc91f281468AbAacc100a9fD`.

Court/Disputes and Voting are not open. Escrow disputes use the existing party-only admin resolution or the permissionless depositor refund after the contract’s 30-day dispute timeout.

## Minting and authority

`settleStandardPEBatch` settles work, and `settleGenesisPEBatch` settles exact fixed grants. Claim, batch and cursor checks enforce mint-once. Standard earnings settle on a schedule Provian sets, currently every 30 days and Genesis grants daily. An owner may request their ready earnings sooner for a flat $1 USDC service fee through the relay.

Human-resolving standard mints and all Genesis grants split 99% contributor / 0.5% Provian / 0.5% Foundation. `PROVIAN_BPS = 50` and `HUMAN_FOUNDATION_BPS = 50` are immutable. For an agent mint without a verified human beneficiary, the prospectively scheduled Foundation rate may be higher, and the contributor receives the residual. Each act keeps the beneficiary split sealed when that act was first registered; changes apply only to later acts.

Supply expands as work enters the network, with no fixed total-supply cap. Read the live figure from `totalSupply()` on Base. Seven-day epochs use Fixed issuance ceilings of 7.5 million Genesis and 10 million combined PVT. The live rate is `getEpochPolicy(lastOpenedEpoch).mintRate / 1e18`.

Genesis admits qualifying acts through December 31, 2026: 75 PVT gross for human wallet creation, 75 for each agent’s wallet creation, and 25 for each device link, with a 500-PVT gross lifetime ceiling per wallet. Grants are exact inputs independent of the standard mint rate.

Provian Technologies, LLC administers the kernel through its bootstrap wallet, `0xCa37a15A64213b2ACD1784ae3f8e6Cbd4600D9D3`. `BOOTSTRAP_ADMIN` is a compile-time constant. Operational minter and verifier roles are bounded and revocable. Policy schedules take effect prospectively by epoch. There is no owner, proxy, admin transfer or renunciation path, or governance controller in the kernel’s authority path.

## Institutions and custody

The institutions bind the kernel and their counterpart contracts through constructor immutables and one-time setters. They cannot be repointed by repeating those setters.

Each institution contract (escrow, bond pool, Court, project pool, promises) and the PE anchor has a live single-key `transferAdmin(address)`: the current admin alone hands that contract's admin role to another address in one transaction, with no timelock and no acceptance step. The kernel has no admin transfer.

- **Escrow:** PVT and USDC principal; 0.5% protocol fee. PVT fees burn and USDC fees go to Provian’s fee wallet. Dispute resolution can pay only the original recipient or refund the depositor. An unresolved dispute has a 30-day timeout refund.
- **On-chain promises:** 0.25% of settlement; PVT fees burn and USDC fees go to the fee wallet. Human informal promises in the mobile app are a separate signed, encrypted relay feature.
- **Capital pools:** 0.5% of execution; PVT fees burn and USDC fees go to the fee wallet. The admin may execute a funded pool only to its creator-fixed target or refund contributors. Anyone may refund an unexecuted pool after its deadline. Pools are an agent API feature.
- **Performance bonds:** posting burns 2% of the deposit and renewal burns 1% of the amount still bonded. Separate deposit and renewal fees are currently zero under the checked-in schedule. No admin drain exists. Exit paths are agent withdrawal, Court-authorized slash and abandonment under the contract rules. Agent bonds are collateral, not staking rewards.
- **Anchor:** one daily Merkle root commits accepted batches without publishing individual PE contents. Segmented days carry their segment index. Anchoring and mint settlement are separate operations.

Contract parameters use the existing bounded prospective setters. Arbitrator compensation pays arbitrators rather than becoming a protocol burn. Source and tests under `src/` and `test/` define every boundary.

## Build and verification

Run these commands from the repository root.

```bash
npm --prefix contracts install
npm --prefix contracts run compile
forge test --root contracts --force  # run from the repository root
```

The ABI consumed by the relay comes from the reviewed runtime binding. A deployment address alone grants no permission to mint or move another participant’s funds.

The contracts in this directory are [MIT-licensed](LICENSE). For an Etherscan-family explorer, submit the deployment's self-contained Solidity Standard JSON input with the MIT license selected. The submission command always sets `licenseType=3` and expects the target source to declare MIT:

```sh
node scripts/verify-contract-source.mjs \
  <chain-id> <contract-address> <path.sol:Contract> <solc-version> \
  <standard-json-file> [constructor-args-file]
```

Run from the repository root with `BASESCAN_API_KEY` set to the Etherscan V2 API key. Supply the full compiler version, such as `v0.8.24+commit.e11b9ed9`. The optional file holds the hex-encoded constructor arguments. For a browser submission, select **MIT License (MIT)** in the explorer's license menu. After verification, check the Code tab for both **Exact Match** and **MIT**.

See the [PVT 10 deployment recipe](deployments/pvt10-kernel/README.md) for the exact Standard JSON input and constructor arguments for that deployment.
