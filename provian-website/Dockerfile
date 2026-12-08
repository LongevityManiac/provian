# syntax=docker/dockerfile:1
# Build context: the repo root (NOT provian-website/).
#   docker build -f provian-website/Dockerfile -t provian-website .
# The repo-root .dockerignore narrows the context to provian-website/ only.

FROM node:20-alpine AS builder
WORKDIR /app

COPY provian-website/package.json provian-website/package-lock.json ./
RUN npm ci

COPY provian-website/ ./
RUN npm run build

# The CSP's per-page inline-script hashes, from this exact export (nginx.conf reads the map;
# nginx-security-headers.conf builds the policy around it). Fails the build on an empty export
# or on markup no hash can allow (an inline event handler, a javascript: URL).
RUN node scripts/csp-hashes.mjs out /app/csp

# Tripwire: internal tracker content must never be compiled into a client-served
# asset. If its canary ever lands in the static export, a build pipeline is
# leaking internal content into a public bundle — fail the image build rather
# than ship it. Mirrors the CI canary guard in .github/workflows/typecheck.yml.
RUN if grep -rIl 'PROVIAN-CANARY-OI-7c19' out >/dev/null 2>&1; then \
      echo 'ERROR: OPEN_ITEMS canary found in the static export (out/) — internal tracker content leaked into a client-served asset. Aborting build.' >&2; \
      exit 1; \
    fi

FROM nginx:alpine

COPY provian-website/nginx.conf /etc/nginx/conf.d/default.conf
COPY provian-website/nginx-security-headers.conf /etc/nginx/provian/security-headers.conf
COPY --from=builder /app/csp/ /etc/nginx/csp/

COPY --from=builder /app/out/ /usr/share/nginx/html/
# Everything served is world-readable: a source file checked out under a restrictive umask
# (0600) would otherwise reach the image as-is, and nginx's worker answers 403 for it
# (the MCP Registry domain proof did, 2026-10-07). Git records only 644/755, so this
# changes nothing for a clean checkout.
RUN chmod -R a+rX /usr/share/nginx/html && nginx -t

EXPOSE 8080
