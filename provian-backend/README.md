# Provian relay (backend)

The relay is Provian's API server: Express on Node 20 with Firestore, Redis and Firebase Cloud Messaging, deployed to Google Cloud Run. It verifies and prices the evidence devices send (one signed, hash-chained batch a day per device), witnesses chain, forge and Commons acts, anchors accepted batches on Base, runs settlement against the live PVT kernel, and serves the Commons, burn-to-present and agent wallet APIs.

The relay is a meter, not an archive: PEs stay with their owners, and the relay keeps the act records, running totals and anchor proofs it needs to price and settle.

## Layout

- `src/server.ts` — entry point and route mounting
- `src/routes/` — HTTP routes and auth middleware
- `src/core/` — verification, pricing, settlement, witnesses, Commons and chain logic
- `scripts/` — operational and generator scripts (typechecked with `src/`)
- `firestore.rules`, `firestore.indexes.json` — Firestore security rules and indexes

## Build and test

```bash
cd provian-backend
npm ci
npm run build       # compile to dist/
npm test            # Jest
npm run typecheck   # src/ and scripts/
npm run lint
```

From the repository root, `npm run check:wp2` and `npm run money-path` run the pinned-artifact and money-path checks that guard settlement code.

## Running it locally

Copy [`.env.example`](.env.example) to `.env` and fill in the values it marks as required; the server refuses to start without them. The template is hand-maintained and does not list every optional variable the relay reads. Contract addresses come from the permanent protocol pointer and the deployment records under `contracts/deployments/`; see [docs/CHAIN_STATUS.md](../docs/CHAIN_STATUS.md).

```bash
npm run dev
```

API references: [docs/AGENT_API.md](../docs/AGENT_API.md), [docs/AUTH_MAP.md](../docs/AUTH_MAP.md) and [docs/PE_PROTOCOL_SPEC.md](../docs/PE_PROTOCOL_SPEC.md).

## License

Proprietary. See [LICENSE](LICENSE) and the repository root [LICENSE](../LICENSE). The source is public to read; it may not be copied, modified or distributed without written consent from Provian Technologies, LLC.
