# Machine reports

Some machines can prove what they are. A security chip, or the processor itself, signs a short report with a key that Google or AMD certified. This page says how to ask for such a report, how to check one, and what each check proves.

Checking is free. It needs no account, and no Provian server is contacted.

A report says what a machine is. **It says nothing about the work done on it.** It does not show which program ran, who used it, or that any result was right.

## The three reports

| Report | Where | Who signs |
|---|---|---|
| TPM quote (`tpm`) | A Google Compute Engine Confidential VM | A key of the machine's virtual TPM, which Google certified. This is Google's word, not the chip maker's. |
| SEV-SNP report (`snp`) | A machine with AMD SEV-SNP | The processor's own key, which AMD certified. |
| Attestation token (`token`) | Google Confidential Space | Google's attestation service, after it checked the machine's evidence. |

A plain Shielded VM has a TPM, but Google certifies no key for it. It gives no report.

## Ask and check

You want to know about a machine someone else runs.

**1. Make a nonce.** It is a random value, used once. A report that carries it was made after you chose it. It doesn't show which machine made it: whoever you ask can pass your nonce on to another genuine machine and send you that one's report.

```bash
openssl rand -hex 32
```

**2. They run this on the machine, as root:**

```bash
provian attest --nonce <your nonce> --out report.json
```

**3. You check the file they send:**

```bash
provian verify-attestation report.json --nonce <your nonce>
```

**4. Compare the machine with the one you expect.** The answer names it under `machine`: the project, zone and instance of a Google machine, or the processor's id. Nothing here knows which machine it should be, so `expected_machine` is always in `not_checked`. A report that passes proves that some genuine machine answered.

The exit code is 0 when every check passed, 1 when one did not and 2 when something in the command was wrong, such as an option it does not know, one given twice or a second file. Keep the nonce to yourself until you ask, and never take the nonce from the report.

A token lives for about an hour and a certificate has an end date. To check a file you kept, say when you received it: `--at 2026-12-31T12:00:00Z`. A token can be checked only while Google still publishes the key that signed it.

From code:

```ts
import { verifyHardwareReport } from '@provian/agent-sdk/attest';

const result = await verifyHardwareReport(report, { nonce });
if (!result.verified) throw new Error(result.reason);
```

`collectHardwareReport({ nonce })` is the other side. Both are also exported from `@provian/agent-sdk`.

## On a Google Confidential VM

Create one with SEV-SNP, which gives both the TPM quote and the processor's own report:

```bash
gcloud compute instances create my-vm \
  --machine-type=n2d-standard-2 --min-cpu-platform="AMD Milan" \
  --zone=us-central1-a --confidential-compute-type=SEV_SNP \
  --maintenance-policy=TERMINATE \
  --shielded-vtpm --shielded-integrity-monitoring \
  --image-project=ubuntu-os-cloud --image-family=ubuntu-2404-lts-amd64
```

On the machine, with Node.js 20 or newer:

```bash
sudo apt-get update && sudo apt-get install -y tpm2-tools
sudo npm install -g @provian/cli@latest
sudo env TPM2TOOLS_TCTI=device:/dev/tpmrm0 provian attest --nonce <nonce> --out report.json
```

`attest` was run on such a machine, with an AMD Milan processor. It collected both reports, and `verify-attestation` passed them.

`attest` prints which reports it collected and a note for each one it could not. With `--confidential-compute-type=SEV` there is a TPM quote and no SEV-SNP report.

The SEV-SNP report is read through the kernel (`/sys/kernel/config/tsm/report`, Linux 6.7 or newer). On an older kernel, install AMD's [`snpguest`](https://github.com/virtee/snpguest) and it is used instead.

`attest` makes up to two requests to other servers. It fetches the certificate of the key's issuer from the address in Google's certificate, over https. If it can't, a note says so and whether the report can still be checked: the checker carries the issuers Google uses now. If the host did not supply the processor's certificate, it fetches that from AMD, and the address names the processor's id and firmware versions.

If you write your own collector, these cost us time:

- The key's certificate is at NV index `0x01c10000` and its template at `0x01c10001`. Recreate the key from the template's exact bytes, then compare its public key with the certificate before you use it.
- `tpm2_createprimary -u` in tpm2-tools 5.6 reads the size before the unique value in the computer's own byte order.
- `-o /dev/stdout` fails under a piped `sudo`. Write to files.
- Fetch the issuer the certificate names. Google has more than one.

## The report

```json
{
  "format": "provian.hardware-report.v1",
  "nonce": "9f2c…",
  "collected_at_ms": 1798761600000,
  "tpm": {
    "quote": "<base64 TPMS_ATTEST>",
    "signature": "<base64 TPMT_SIGNATURE>",
    "ak_public": "<base64 TPMT_PUBLIC>",
    "ak_cert_chain": ["<PEM, the key's certificate first>"],
    "pcrs": { "sha256": { "0": "<hex>", "7": "<hex>" } }
  },
  "snp": { "report": "<base64, 1184 bytes>", "vcek": "<base64 or PEM certificate>" },
  "token": "<the signed token>"
}
```

At least one of `tpm`, `snp` and `token` is there. `nonce` and `collected_at_ms` are notes from the machine and are not checked or trusted. A report longer than 1 MB (1,048,576 characters) is refused.

The checker also takes the `hardware_witness` of a Provenance Envelope, which has a `scheme` in place of `format`. The nonce is then the one that envelope binds. It holds one report, so one that holds parts of another kind too is refused.

## The answer

```json
{
  "verified": true,
  "reason": "verified",
  "nonce": "9f2c…",
  "checked_at_ms": 1798761660000,
  "parts": [
    {
      "kind": "tpm2_quote",
      "verified": true,
      "platform": "Google Compute Engine virtual machine (vTPM)",
      "signed_by": "Google: a virtual TPM key certified by Google's EK/AK CA, not by the chip maker",
      "checks": [{ "check": "nonce", "ok": true, "detail": "the quote carries your nonce" }],
      "not_checked": [
        { "item": "expected_machine", "why": "The project and instance (machine) were not compared with the one you expect. Your nonce can be passed on to another genuine machine, so compare them yourself" },
        { "item": "certificate_revocation", "why": "Google's revocation list was not fetched" }
      ],
      "machine": { "project_id": "my-project", "zone": "us-central1-a", "instance_id": "…", "instance_name": "my-vm" },
      "pcrs": { "selection": "sha256:0,1,2,3,4,5,6,7", "digest": "sha256:…" }
    }
  ],
  "not_checked": [{ "item": "work", "why": "a report says what the machine is. It does not say what ran on it, or that any work was good" }]
}
```

`verified` is true only when every check of every part passed. One bad part fails the whole report. Anything missing or unreadable is a failure. `not_checked` is part of the answer: read it. A field this version does not know is named there too, such as `tdx` or `tpm.event_log`.

What a report claims is given only when its part passed: `machine`, `pcrs`, `snp`, `token`, `root_fingerprint` and `signer_key_sha256` are missing from a part that failed.

## What each check proves

**TPM quote**

| Check | If it passes |
|---|---|
| `certificate_chain` | The key's certificate leads to Google's EK/AK root, which is pinned by fingerprint in the package. Every certificate on the way belongs to a certificate authority, and the key may sign. |
| `key_match` | The key that signed is the key in the certificate. |
| `signature` | The quote was not changed. A SHA-1 signature is refused. |
| `nonce` | The quote was made after you chose the nonce. |
| `pcr_selection` | At least one of registers 0 to 7 is covered. Any program can reset registers 16 and 23, so they are not enough. |
| `pcr_values` | The raw register values hash to the quoted digest. Compare them with the values you expect. |
| `machine_identity` | Google's certificate names this project, zone and instance, and says that it is a production machine. Compare them with the ones you expect. |

It does not prove that memory is encrypted, or what started on the machine unless you compare the registers. Registers 0 to 7 cover the firmware and the boot settings.

**SEV-SNP report**

| Check | If it passes |
|---|---|
| `signing_key` | The processor's own key signed (VCEK), not one a cloud provider loaded (VLEK). |
| `certificate_chain` | The key's certificate leads to AMD's root for that processor: Milan, Genoa or Turin. |
| `chip_id` | The certificate is for the processor the report names. |
| `certified_firmware` | The certificate is for the firmware versions the report states. |
| `signature` | The processor signed this report. |
| `nonce` | The report was made after you chose the nonce. |
| `debug_disabled` | The machine's policy does not let the host read its memory. |

`snp.measurement` is a hash of what the machine started with, and `snp.tcb` holds the firmware versions. Neither is judged. Compare them with the values you accept.

Two more things are listed in `not_checked` for you to judge. `privilege_level` is the level (VMPL) the report was asked for at, where 0 is the most trusted. `migration_agent` is there when the policy lets another machine move this one and its keys to another host.

AMD's roots were fetched from `kdsintf.amd.com` and are pinned by fingerprint.

**Attestation token**

| Check | If it passes |
|---|---|
| `issuer`, `signature` | Google's attestation service signed it, with a key Google publishes. Keys are fetched again after an hour. If Google can't be reached, those from up to six hours ago still count. |
| `validity` | It has not run out. |
| `nonce` | It was made after you chose the nonce. |
| `audience` | It was asked for under the audience you named. The default, `provian-attest`, is shared by everyone who sets none, so it does not show that the token was made for you. For that, use an audience of your own with `--audience` on both sides. |
| `debug_disabled` | It is not a debug image, whose operator can change what runs. |
| `hardware` | Google names confidential hardware. |

`token.image_digest` says which container ran. It is not compared with anything. Neither is the machine: compare `machine.project_id` and `machine.instance_id` with the ones you expect. A token that names no machine has `machine_identity` in `not_checked`. If Google says that secure boot was off, or does not say, `secure_boot` is in `not_checked`.

## Your own roots

From code, `trust: { tpmRoots }` or `trust: { amdRoots }` replaces the pinned roots with yours. The answer then says that the signer leads to a root you named. Under your own TPM root a certificate that names no machine passes, with `machine_identity` in `not_checked`.

## What is never checked

- Whether the machine is the one you meant. Compare the project and instance, or the processor's id.
- Whether a certificate was withdrawn. The makers' revocation lists are not fetched.
- Whether the firmware is the newest.
- Whether two parts come from one machine. Each answers your nonce by itself.
- What the machine did.

## Provian's own check

The relay checks the same TPM quotes and tokens when a Provenance Envelope carries one. The code that reads certificates, signatures and tokens is the same. The relay accepts more than this checker does:

| | This checker | The relay |
|---|---|---|
| Token: audience | Must be yours | Not compared |
| Token: debug image | Refused | Accepted and recorded |
| Token: hardware | Must be confidential | Any model Google names, and recorded |
| Token: past its end | Refused | Accepted for 5 more minutes |
| Quote: signed over SHA-1 | Refused | Accepted |
| Quote: registers | At least one of 0 to 7 | Any, or none |
| Quote: raw register values | Must hash to the quoted digest | Not read |
| Quote: the machine in the certificate | Must be a production machine | Not read |

The relay does not read SEV-SNP reports.
