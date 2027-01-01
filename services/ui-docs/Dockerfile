# Tale UI Docs Dockerfile — Vite SPA + Bun server, mirrors services/docs.
ARG VERSION=dev

FROM oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d AS bun-bin

# ============================================================================
# Stage 1: workspace deps
# ============================================================================
FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c AS workspace-deps
COPY --from=bun-bin /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s /usr/local/bin/bun /usr/local/bin/bunx
WORKDIR /app

# Ahead of the manifests: a changed one of those, several a day, leaves it alone.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package.json bun.lock bunfig.toml ./
# The root package.json's `patchedDependencies` (patches/README.md): `bun install`
# refuses to run without the patch files, and they must reach the installed packages.
COPY patches/*.patch ./patches/
# `bun install` resolves the whole workspace, not this service alone, so every
# workspace's manifest is here. web, docs and ui-docs have exactly the same lines
# down to the install: Docker then installs once for all three
# (tools/cli/scripts/image-builds.test.ts holds them equal).
COPY packages/e2e/package.json ./packages/e2e/
COPY packages/incus/package.json ./packages/incus/
COPY packages/shared/package.json ./packages/shared/
COPY packages/ui/package.json ./packages/ui/
COPY packages/marketing-ui/package.json ./packages/marketing-ui/
COPY services/platform/package.json ./services/platform/
COPY services/db/package.json ./services/db/
COPY services/proxy/package.json ./services/proxy/
COPY services/sandbox/package.json ./services/sandbox/
COPY services/sandbox-runtime/daemon/package.json ./services/sandbox-runtime/daemon/
COPY services/web/package.json ./services/web/
COPY services/docs/package.json ./services/docs/
COPY services/ui-docs/package.json ./services/ui-docs/
COPY tools/cli/package.json ./tools/cli/
COPY tools/plop/package.json ./tools/plop/
COPY tools/opengrep/package.json ./tools/opengrep/

# Where `bun install` asks for packages. A machine that holds them serves them
# itself (scripts/build-images.sh); the lock file checks each, wherever it is from.
ARG BUN_CONFIG_REGISTRY=https://registry.npmjs.org/
RUN HUSKY=0 bun install

# ============================================================================
# Stage 2: builder
# ============================================================================
FROM workspace-deps AS builder
WORKDIR /app

COPY tsconfig.base.json ./
COPY tsconfig.dom.json ./
COPY tsconfig.vite.json ./
COPY packages/ui ./packages/ui
COPY packages/marketing-ui ./packages/marketing-ui
COPY services/ui-docs ./services/ui-docs

ARG UI_DOCS_BASE_URL=/
ARG UI_DOCS_SITE_URL=https://ui.tale.dev
ENV NODE_ENV=production \
    UI_DOCS_BASE_URL=${UI_DOCS_BASE_URL} \
    UI_DOCS_SITE_URL=${UI_DOCS_SITE_URL}
WORKDIR /app/services/ui-docs
# `tale-seo-compile` runs after `vite build` so it can walk the content tree
# (which is present in the builder stage but NOT in the runner) and emit
# the artifact set + manifest into `dist-seo/`. The runner stage copies
# `dist-seo/` and serves it via `createPrecompiledServer`, so no source
# markdown is read at request time. The final `bun build` step bundles
# server.ts (and its `@tale/ui/*` source imports) into a self-contained
# server.js — the runner stage carries no node_modules, mirroring web/docs.
RUN bun --bun scripts/build-content.ts \
    && bun --bun ../../packages/ui/bin/build-client.ts \
    && bun --bun vite build --ssr app/entry-server.tsx --outDir dist-ssr \
    && bun --bun scripts/prerender.ts \
    && bun --bun /app/packages/ui/bin/seo-compile.ts ./scripts/seo.config.ts --out dist-seo \
    && bun build server.ts --target=bun --outfile=server.js --external bun --external canvas
WORKDIR /app

# ============================================================================
# Stage 3: runtime
# ============================================================================
FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4 AS runner

ARG LOCALE_COOKIE_DOMAIN=
# Re-declare UI_DOCS_BASE_URL here so the runner stage can promote it to ENV;
# the server uses it as the public mount prefix for locale redirects.
ARG UI_DOCS_BASE_URL=/
ENV NODE_ENV=production \
    PORT=3003 \
    HOSTNAME="0.0.0.0" \
    DO_NOT_TRACK=1 \
    LOCALE_COOKIE_DOMAIN=${LOCALE_COOKIE_DOMAIN} \
    UI_DOCS_BASE_URL=${UI_DOCS_BASE_URL}

WORKDIR /app

# curl (the health check) brings in libssh2 and GnuTLS. Refuse versions older than
# their Debian 13 security fixes; raising a floor also retires the cached layer.
RUN apt-get update && apt-get install -y --no-install-recommends curl tini ca-certificates \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libssh2-1t64)" ge '1.11.1-1+deb13u1' \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libgnutls30t64)" ge '3.8.9-3+deb13u4' \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 1001 app \
    && useradd --system --uid 1001 --gid app app

COPY --from=builder --chown=app:app /app/services/ui-docs/dist ./dist
COPY --from=builder --chown=app:app /app/services/ui-docs/dist-seo ./dist-seo
COPY --from=builder --chown=app:app /app/services/ui-docs/server.js ./server.js
COPY --from=builder --chown=app:app /app/services/ui-docs/package.json ./package.json
COPY --from=builder --chown=app:app /app/services/ui-docs/docker-entrypoint.sh ./docker-entrypoint.sh
RUN chmod +x ./docker-entrypoint.sh

# Keep version metadata after filesystem work so new releases reuse its layers.
ARG VERSION=dev
LABEL org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.title="tale-ui-docs" \
      org.opencontainers.image.description="Tale design-system documentation site (ui.tale.dev)" \
      org.opencontainers.image.source="https://github.com/tale-project/tale" \
      org.opencontainers.image.url="https://tale.dev" \
      org.opencontainers.image.documentation="https://docs.tale.dev" \
      org.opencontainers.image.vendor="Tale" \
      org.opencontainers.image.licenses="MIT"
ENV TALE_VERSION=${VERSION}

USER app
EXPOSE 3003
HEALTHCHECK --interval=30s --timeout=3s CMD curl -f http://localhost:3003/api/health || exit 1

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/app/docker-entrypoint.sh"]
