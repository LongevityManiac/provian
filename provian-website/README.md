# provian.ai website

The public website at [provian.ai](https://provian.ai): a Next.js app exported as a static site (`output: 'export'` into `out/`) and served by nginx.

## Layout

- `src/app/` — pages
- `src/content/` — Markdown content (blog, legal, public pages)
- `public/` — static files, including the Library documents and `llms.txt` files
- `scripts/` — build helpers (docs sync, legal sync, unpublished-docs prune, sitemap, CSP hashes)

## Library documents

The Library pages are copies of documents kept elsewhere in the repository (the Manual, the PE specification, burn-to-present, contributing and the founding papers). Edit the source document, then refresh the copies:

```bash
cd provian-website
node scripts/sync-docs.mjs
```

## Build

Node 20.

```bash
cd provian-website
npm ci
npm run dev     # local development server
npm run build   # static export, then prune unpublished docs and write sitemap.xml
npm run lint
```

## License

Proprietary. See [LICENSE](LICENSE) and the repository root [LICENSE](../LICENSE). The source is public to read; it may not be copied, modified or distributed without written consent from Provian Technologies, LLC.
