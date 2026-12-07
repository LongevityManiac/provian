# Provian x402 facilitator

An [x402](https://www.x402.org/) payment facilitator for USDC on Base and on Solana, deployed as its own Cloud Run service so a relay outage never stops a seller's payment from settling. It verifies and settles a buyer's signed payment for a seller, charges a published per-settlement fee, and tells the relay about each confirmed settlement. The relay re-verifies the transaction on chain itself and records the buyer's payment and the seller's receipt; a report that does not land is retried, and never blocks or undoes the settlement.

## Endpoints

| Route | Purpose |
|---|---|
| `GET /supported` | x402 standard: supported kinds, extensions and signers |
| `POST /verify` | x402 standard: verify a payment payload against its requirements |
| `POST /settle` | x402 standard: settle a verified payment on chain |
| `GET /fee-quote` | What a settlement costs now (`?network=base\|solana`) |
| `POST /sellers/register` | Register a seller identity by wallet signature |
| `GET /sellers/:chain/:address` | A seller's public profile |
| `GET /health` | Liveness |

Reading (`/supported`, `/fee-quote`, `/sellers/*`) is free and needs no credential. The `/internal/*` routes are scheduler jobs (gas refill, witness retry, one-time setup) and require the scheduler's identity token or a bearer secret.

`proof-seller/` is a minimal seller that offers one paid resource per chain and forwards buyers' payments to the facilitator. It holds no key.

## Build and test

```bash
cd provian-facilitator
npm ci
npm run build       # compile to dist/
npm test            # Vitest
npm run typecheck   # source, scripts and the proof seller
```

## License

Proprietary. See the repository root [LICENSE](../LICENSE). The source is public to read; it may not be copied, modified or distributed without written consent from Provian Technologies, LLC.
