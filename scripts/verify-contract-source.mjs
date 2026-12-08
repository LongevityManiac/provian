import { readFileSync } from 'node:fs';

const [chainId, address, contract, compilerVersion, inputPath, argsPath] = process.argv.slice(2);
if (process.argv.length < 7 || process.argv.length > 8
    || !/^[1-9]\d*$/.test(chainId) || !/^0x[\da-f]{40}$/i.test(address)
    || !/^.+\.sol:[a-zA-Z_$][\w$]*$/.test(contract)
    || !/^v\d+\.\d+\.\d+\+commit\.[a-f\d]{8}$/.test(compilerVersion)) {
  console.error('Usage: node scripts/verify-contract-source.mjs <chain-id> <address> <path.sol:Contract> <solc-version> <standard-json-file> [constructor-args-file]');
  process.exit(1);
}

const apiKey = process.env.BASESCAN_API_KEY?.trim();
if (!apiKey) {
  console.error('Set BASESCAN_API_KEY to your Etherscan V2 API key.');
  process.exit(1);
}

try {
  const sourceCode = readFileSync(inputPath, 'utf8');
  const sourcePath = contract.slice(0, contract.lastIndexOf(':'));
  const input = JSON.parse(sourceCode);
  const target = input.sources?.[sourcePath]?.content;
  if (input.language !== 'Solidity' || typeof target !== 'string'
      || !/^\/\/ SPDX-License-Identifier: MIT\s*$/m.test(target)) {
    throw new Error('The standard JSON must contain the target Solidity source with its MIT SPDX header.');
  }

  const constructorArguments = argsPath ? readFileSync(argsPath, 'utf8').trim().replace(/^0x/i, '') : '';
  if (!/^(?:[\da-f]{2})*$/i.test(constructorArguments)) {
    throw new Error('Expected ABI-encoded constructor arguments in hex.');
  }

  const url = new URL('https://api.etherscan.io/v2/api');
  url.search = new URLSearchParams({ chainid: chainId, module: 'contract', action: 'verifysourcecode', apikey: apiKey });
  const body = new URLSearchParams({
    contractaddress: address,
    contractname: contract,
    compilerversion: compilerVersion,
    codeformat: 'solidity-standard-json-input',
    sourceCode,
    constructorArguments,
    licenseType: '3', // MIT in the Etherscan-family explorer license selector.
  });
  const response = await fetch(url, { method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Verification endpoint HTTP ${response.status}`);
  const result = await response.json();
  if (result.status !== '1') throw new Error(`Explorer declined verification: ${result.result}`);
  console.log(`Verification submitted with MIT. Request ID: ${result.result}`.replaceAll(apiKey, '[redacted]'));
} catch (error) {
  console.error(error.message.replaceAll(apiKey, '[redacted]'));
  process.exitCode = 1;
}
