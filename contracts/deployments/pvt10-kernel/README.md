# Reproduce the PVT 10 kernel deployment

The Base deployment used Solidity `0.8.24+commit.e11b9ed9`, via IR, with the optimizer enabled for 200 runs, the Cancun EVM target and IPFS bytecode metadata. Foundry's incremental build supplied a particular batch of source files to solc. Changing that batch can change the code emitted for `type(ProvianHashAccount).runtimeCode` inside the kernel constructor.

[standard-input.json](standard-input.json) pins the 53 verification source units by name and Keccak-256, including the units that affect compilation order. Paths resolve from `contracts/`. The 25 Provian sources are in revision `7a9b3ca1522cb359e7ab51588dfd9f5246668c82`. The other 28 are from the forge-std submodule at `0844d7e1fc5e60d77b68e469bff60265f236c398` and the locked OpenZeppelin Contracts package at `5.1.0`.

## Compile and compare

Run from the repository root with the pinned solc, jq and Foundry's cast. For a historical rebuild, keep these verification files and use the `contracts/` directory from the source revision above as the compiler base.

```sh
recipe="$PWD/contracts/deployments/pvt10-kernel"
git submodule update --init contracts/lib/forge-std
npm ci --prefix contracts --ignore-scripts
cd contracts
solc --base-path . --standard-json < "$recipe/standard-input.json" > kernel-output.json
init=$(jq -er '.contracts["src/ProvianRecourseKernel.sol"].ProvianRecourseKernel.evm.bytecode.object' kernel-output.json)
tx=0x2aa1e1be9a37d78e5242c01a542f408761e30a3705f2c24e113d45aa95113af9
test "0x${init}$(cat "$recipe/constructor-args.hex")" = "$(cast tx --rpc-url https://mainnet.base.org "$tx" input)" && echo 'Deployment input matches'
```

The creation bytecode is 41,302 bytes, with Keccak-256 `0x482c2db87310a02d5a7c490d3f23093c9f1bf3031d983e810c8dfe0f00b166de`. Its last 6,302 bytes are the hash-account runtime, with Keccak-256 `0xc0e2bd9ad0d8d35730573774965e64defd603923604ff80cdceabb0226c2329b`. The [encoded constructor arguments](constructor-args.hex) add 320 bytes. [Deployment transaction](https://basescan.org/tx/0x2aa1e1be9a37d78e5242c01a542f408761e30a3705f2c24e113d45aa95113af9) · [Verified kernel source](https://basescan.org/address/0x2Af3A065dc3c0c51b054Cb8C6BAEE7Df76189e0e#code)

## Export the self-contained explorer input

Run in the same `contracts/` directory. The digest covers the source text, paths, compiler settings and JSON serialization of the submitted file.

```sh
python3 - "$recipe/standard-input.json" > kernel-standard-input.json <<'PY'
import hashlib, json, pathlib, sys

build = json.loads(pathlib.Path(sys.argv[1]).read_bytes())
for name, source in build["sources"].items():
    content = pathlib.Path(source["urls"][0]).read_bytes().decode("utf-8")
    build["sources"][name] = {"content": content}
data = json.dumps(build).encode("utf-8")
if hashlib.sha256(data).hexdigest() != "3cff9223b2beac85e99270ba289729f2c82392b251b7db3214d264c87eee14af":
    sys.exit("The compiler input differs from the verified deployment build.")
sys.stdout.buffer.write(data)
PY
```
