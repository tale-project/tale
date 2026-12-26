# Dockerfile for Tale DB (ParadeDB)
# Supports AMD64 and ARM64 architectures
#
# Multi-stage build to strip ~1.18 GB of bloat from the upstream ParadeDB image:
#   Stage 1 (cleanup):  ParadeDB base + strip debug symbols, PostGIS, LLVM, Perl, Python
#   Stage 2 (runtime):  Export cleaned filesystem to eliminate Docker layer bloat
#
# Base: ParadeDB (pg_search BM25 + pgvector) on PostgreSQL 16

# Version argument - injected by CI from git tag, defaults to 'dev' for local builds
ARG VERSION=dev

# =============================================================================
# tale-init: patched dumb-init 1.2.5 at /init (MAXSIG 31 -> 64), for Incus.
# Incus runs /init as PID 1 and halts a container with SIGPWR, or SIGRTMIN+3
# when PID 1 blocks it; the runtime rewrites both to the stop signal. Docker
# never runs it: the ENTRYPOINT below is unchanged. patches/README.md says why
# and when it goes. Byte-identical in the six stack images (db, platform,
# proxy, sandbox, sandbox-egress, sandbox-llm-gateway), held by
# tools/cli/scripts/oci-image-metadata.test.ts.
# =============================================================================
FROM alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc AS tale-init
COPY patches/dumb-init/maxsig-64.patch /tmp/maxsig-64.patch
RUN set -eux; \
    apk add --no-cache gcc musl-dev patch; \
    wget -q -O /tmp/dumb-init.tar.gz https://github.com/Yelp/dumb-init/archive/refs/tags/v1.2.5.tar.gz; \
    echo '3eda470d8a4a89123f4516d26877a727c0945006c8830b7e3bad717a5f6efc4e  /tmp/dumb-init.tar.gz' | sha256sum -c -; \
    tar -C /tmp -xzf /tmp/dumb-init.tar.gz; \
    cd /tmp/dumb-init-1.2.5; \
    patch -p1 < /tmp/maxsig-64.patch; \
    grep -qx '#define MAXSIG 64' dumb-init.c; \
    gcc -std=gnu99 -static -s -Wall -Werror -O2 -o /init dumb-init.c; \
    /init --version

# =============================================================================
# Stage 1: CLEANUP — strip bloat from ParadeDB base
# =============================================================================
FROM paradedb/paradedb:0.22.6-pg16@sha256:01853b8a310fa5d283c15643aeb7b2507341b5c5884c9fbb54cb4db7c6052e6a AS cleanup

USER root

# Strip components not used by Tale:
#   - pg_search.so.dbg : 888 MB debug symbols (never needed in production)
#   - libllvm19 files  : 127 MB JIT compiler (JIT not configured)
#   - PostGIS .so/.sql :  ~5 MB spatial extension files (no spatial queries in Tale)
#   - Locales          :  31 MB (keep only en_US.UTF-8)
#   - Docs/man         :   7 MB
# IMPORTANT: Cannot apt-get purge libllvm19 — postgresql-16 depends on it.
#            Use targeted rm to delete the actual library files instead.
RUN set -eux; \
    ARCH_LIB="/usr/lib/$(dpkg --print-architecture | sed 's/amd64/x86_64-linux-gnu/;s/arm64/aarch64-linux-gnu/')"; \
    rm -f /usr/lib/postgresql/16/lib/*.dbg; \
    rm -rf "${ARCH_LIB}"/libLLVM* /usr/lib/llvm-* 2>/dev/null || true; \
    rm -f /usr/lib/postgresql/16/lib/postgis*.so \
          /usr/lib/postgresql/16/lib/address_standardizer*.so 2>/dev/null || true; \
    rm -rf /usr/share/postgresql/16/extension/postgis* \
           /usr/share/postgresql/16/extension/address* 2>/dev/null || true; \
    apt-get purge -y python3-psycopg2 2>/dev/null || true; \
    find /usr/share/locale -mindepth 1 -maxdepth 1 ! -name 'en_US' -exec rm -rf {} + 2>/dev/null || true; \
    rm -rf /usr/share/doc/* /usr/share/man/* /usr/share/info/*; \
    rm -rf /var/lib/apt/lists/* /var/cache/apt/* /tmp/* /var/tmp/*; \
    apt-get clean

# Drop privileges with util-linux's setpriv instead of the base's gosu, a Go
# binary whose latest release still embeds an outdated standard library. Like
# gosu, the replacement sets the user, its groups and HOME, then execs. A base
# whose scripts no longer hold this exact call fails the build here rather
# than at the first start. docker-entrypoint.test.ts runs this step.
RUN set -eux; \
    for script in docker-entrypoint.sh docker-ensure-initdb.sh; do \
        grep -qF 'exec gosu postgres "$BASH_SOURCE" "$@"' "/usr/local/bin/${script}"; \
        sed -i 's|exec gosu postgres |exec env HOME=/var/lib/postgresql setpriv --reuid=postgres --regid=postgres --init-groups |' "/usr/local/bin/${script}"; \
        if grep -n gosu "/usr/local/bin/${script}"; then exit 1; fi; \
    done; \
    rm /usr/local/bin/gosu; \
    test "$(setpriv --reuid=postgres --regid=postgres --init-groups id -un)" = postgres

# =============================================================================
# Stage 2: RUNTIME — fresh layer with only cleaned files
# =============================================================================
FROM scratch AS runtime
COPY --from=cleanup / /

# Create required directories
RUN mkdir -p /etc/postgresql/conf.d \
             /var/lib/postgresql/backup

# Copy initialization scripts (create databases, extensions, schema namespaces,
# grants). The knowledge-corpus tables themselves live in dbmate migrations
# (copied below) and are applied from docker-entrypoint.sh at startup — see the
# `migrations/` COPY and `apply_knowledge_migrations` in the entrypoint.
#
# Scripts live ONLY under /etc/postgresql/init-scripts/ — the entrypoint
# wrapper runs them idempotently on every container start (see
# docker-entrypoint.sh). They must NOT be placed in
# /docker-entrypoint-initdb.d/: the upstream entrypoint runs that directory
# against a temporary local-only server during initdb, while the wrapper's
# background loop probes the same socket and races in to run them too —
# producing concurrent ALTER DEFAULT PRIVILEGES that collide on
# pg_default_acl's unique key.
COPY services/db/init-scripts/ /etc/postgresql/init-scripts/

# Copy custom PostgreSQL configuration
COPY services/db/postgresql.conf /etc/postgresql/postgresql.conf

# dbmate: applies the knowledge-corpus schema migrations on startup (see
# docker-entrypoint.sh). Pinned to the v2 line — the same binary the now-removed
# rag/crawler services used to apply these same baselines.
COPY --from=ghcr.io/amacneil/dbmate:2@sha256:520c740c6e0ad73fde2cd1ea7e2b779aaf789d22aca8858f87a478e7094535fb /usr/local/bin/dbmate /usr/local/bin/dbmate

# Migration sets, grouped by container role (TALE_DB_ROLE), each schema in its
# own subdirectory so it gets a schema-scoped dbmate tracking table:
#   migrations/knowledge-db/<schema>/ → applied to `tale_knowledge` (knowledge-db)
#   migrations/db/                    → platform role; ships empty (`tale_app` is
#                                       migrated by the platform backend at boot;
#                                       its only file is a *.md, dockerignored)
# docker-entrypoint.sh applies the set matching this container's role.
COPY services/db/migrations/ /etc/postgresql/migrations/

# Preserve the upstream PostgreSQL entrypoint under a non-conflicting name
# before installing our wrapper at the same path. Without this rename, our
# wrapper's final `exec postgres-entrypoint.sh "$@"` would otherwise resolve
# back to the wrapper itself (PATH lookup hits /usr/local/bin first), producing
# an infinite fork-restart loop that never boots postgres.
RUN mv /usr/local/bin/docker-entrypoint.sh /usr/local/bin/postgres-entrypoint.sh

# Copy entrypoint script and set permissions
COPY services/db/docker-entrypoint.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/docker-entrypoint.sh \
    && chown -R postgres:postgres /etc/postgresql \
                                   /var/lib/postgresql/backup

# /init for Incus, from the tale-init stage (Docker never runs it).
COPY --from=tale-init /init /init

# Keep release metadata after filesystem changes so a VERSION-only build reuses
# the prepared database layers. ARGs must be re-declared after FROM.
ARG VERSION=dev
LABEL org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.title="tale-db" \
      org.opencontainers.image.description="Tale DB — ParadeDB (pg_search BM25 + pgvector) on PostgreSQL 16" \
      org.opencontainers.image.source="https://github.com/tale-project/tale" \
      org.opencontainers.image.url="https://tale.dev" \
      org.opencontainers.image.documentation="https://docs.tale.dev" \
      org.opencontainers.image.vendor="Tale" \
      org.opencontainers.image.licenses="MIT"
LABEL dev.tale.init="dumb-init-1.2.5+maxsig64"

# Re-declare upstream PostgreSQL environment variables (lost in FROM scratch)
ENV LANG=en_US.utf8 \
    PGDATA=/var/lib/postgresql/data \
    PG_MAJOR=16 \
    PG_VERSION_MAJOR=16 \
    PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/lib/postgresql/16/bin

# Set Tale-specific environment variables
ENV TALE_VERSION=${VERSION}
ENV DB_NAME=tale \
    DB_USER=tale
ENV DB_MAX_CONNECTIONS=100 \
    DB_SHARED_BUFFERS=256MB \
    DB_EFFECTIVE_CACHE_SIZE=1GB \
    DB_MAINTENANCE_WORK_MEM=128MB \
    DB_WORK_MEM=32MB
ENV DB_LOG_STATEMENT=none \
    DB_LOG_MIN_DURATION_STATEMENT=-1

EXPOSE 5432

# Stop with SIGINT — PostgreSQL's *fast* shutdown (disconnect every client,
# checkpoint, exit cleanly). The official postgres image and the ParadeDB base
# built on it set exactly this (`docker inspect paradedb/paradedb:0.22.6-pg16`
# → Config.StopSignal = SIGINT), but the `FROM scratch` stage above drops it
# with the rest of the image config, leaving Docker's default SIGTERM. For
# PostgreSQL SIGTERM is the *smart* shutdown, which waits for every client
# session to end: a client outside compose (a host-side `bun dev` backend, a
# psql shell) keeps its pooled sessions open, the stop never completes, and
# Docker SIGKILLs the server once the grace period runs out — turning every
# orderly stop into a crash recovery. One such kill left a never-initialised
# tail page in the knowledge corpus's BM25 index, and pg_search then PANICked
# on every write. compose.yml mirrors this as `stop_signal: SIGINT`.
STOPSIGNAL SIGINT

HEALTHCHECK --interval=10s --timeout=5s --start-period=90s --retries=10 \
    CMD pg_isready -U ${DB_USER:-tale} -d ${DB_NAME:-tale} && test -f /tmp/.db_ready || exit 1

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["postgres"]
