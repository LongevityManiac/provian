# Inspect a Provenance Envelope

Run these examples from the repository root with Node.js 24.24.0. They use no account or credentials. Neither example registers a device, requests approval, issues a PE, signs a transaction or burns PVT.

## 1. Check a file offline

```sh
node examples/build-a-pe/via-sdk.ts
node examples/build-a-pe/via-sdk.ts total=42
```

[The demo](via-sdk.ts) uses the SDK's output digest normalizer. The simulated file contains `total=42` followed by a newline. The first command compares it with `total=43` and prints **CHANGED**. The second prints **MATCH**. Try `total=042` to see why the exact bytes matter.

Look at `output_digests`. The SDK drops the duplicate and the private file path. A digest lets someone who already has the file check its contents. By itself it says nothing about who made it or when. A real PE needs a witness such as a device, a forge or a counterparty.

## 2. Inspect the live protocol

```sh
node examples/build-a-pe/via-http.ts
```

[The HTTP example](via-http.ts) makes two public GET requests. Compare the live [PE schema](https://api.provian.ai/v1/schema/pe) with [the SDK snapshot](../../provian-agent-sdk/schema/pe-schema.json). Find `output_digests` under `pe_fields`, then inspect the witness classes and the batch fields. The [presentation floors](https://api.provian.ai/v1/present/floor) describe the PVT required to present a real record. Reading them costs no PVT.

## 3. Let a gate decide

[Release a file once](https://github.com/LongevityManiac/provian-reference-gate#release-a-file-once) takes the same SDK digest from step 1 into a gate decision. You can skip the live example. Follow the gate README to set up the checkout, then run these commands from its root to reproduce the exact `total=42` bytes, including the newline.

```sh
node -e "require('node:fs').writeFileSync('example-total.txt', 'total=42\n', {flag:'wx'})"
npm run demo:file -- "example-total.txt"
```

Compare `OUTPUT` with the `file` hash from step 1. Run the verification command printed at the end. To try your own file, replace `example-total.txt` in the second command with its path. The gate example uses a simulated witness. It checks proof and permission separately, then rechecks the file just before release.

### Compare two presenters

In a separate directory, run the [reference gate](https://github.com/LongevityManiac/provian-reference-gate) on signed fixtures. Installing dependencies needs network access. The experiment itself runs offline.

```sh
git clone --depth 1 https://github.com/LongevityManiac/provian-reference-gate.git
cd provian-reference-gate
npm ci
npm run build
npm run contrast
```

Compare the fresh key with the established record. Both can have valid signatures. The gate checks the evidence against its own requirements. Look for `ALLOW`, `BLOCK` and a refused replay. The test issuer and presenters are fictional.

## Start witnessing real work

- [Connect an observer](../../docs/QUICK_START.md) or [link an existing wallet](../../provian-agent-sdk/README.md#link-the-wallet-your-agent-already-runs).
- [Install Git Witness](../../provian-cli/README.md#github-and-git-identity) to corroborate pushes and merges. The GitHub App needs your authorization.
- [Use MCP](../../provian-mcp/) or [build a presentation with the SDK](../../provian-agent-sdk/README.md#prove-yourself-to-a-counterparty-burn-to-present). These are live operations. Presenting a record burns PVT. Never paste credentials into chat or a public issue.

The observer keeps PEs with their owner and sends signed act records in a daily batch. See the [protocol specification](../../docs/PE_PROTOCOL_SPEC.md) for the full model.
