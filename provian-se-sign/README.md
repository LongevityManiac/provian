# provian-se-sign

A small macOS command-line helper that creates a P-256 key in the Mac's Secure Enclave and signs with it. The Provian SDK and observer use it on a person's Mac to sign device requests with a hardware-bound key. The private key is non-exportable and never leaves the Secure Enclave.

This key identifies the **device** in the PE chain. It is not a wallet key: the Secure Enclave holds only P-256 keys and cannot hold the secp256k1 wallet key.

The relay records signatures from this helper at the `hardware_partial` tier until macOS platform attestation is verifiable. Agent-owned devices stay at the `software` tier whatever key they sign with.

## Usage

```bash
# Generate a key (prints {"publicKeyX": "<hex>", "publicKeyY": "<hex>"})
provian-se-sign --generate --key-alias <alias>

# Same, without a Touch ID / password prompt on each signature (background signing)
provian-se-sign --generate --key-alias <alias> --no-user-presence

# Sign a 32-byte hash (prints {"r": "<hex>", "s": "<hex>"})
provian-se-sign --sign --hash <hex> --key-alias <alias>
```

The SDK looks for the binary on `PATH`, then at `~/.provian/bin/provian-se-sign`; a client can also name it with the `seSignBinary` option.

## Build

Requires macOS 13 or later and Swift 5.9 or later.

```bash
cd provian-se-sign
swift build -c release
# binary: .build/release/provian-se-sign
```

## License

MIT. See [LICENSE](LICENSE).
