# The self-hosted engine: the compiled engine binary with DuckDB's native binding, the built renderer it serves
# at /w/<id>/, and nothing else. Build from the repo root:
#
#   docker build -f deploy/Dockerfile -t etlo:local .
#
# The engine is compiled for the platform the build runs on (packages/engine/scripts/build.ts has no cross-compile
# flag), so an image for an x86 server built on an Apple Silicon Mac needs `--platform linux/amd64`, which runs
# the build stage under emulation.
ARG BUN_VERSION=1.4.5

# ---- build: dependencies from the lockfile, the renderer, the engine binary --------------------------------------
FROM oven/bun:${BUN_VERSION} AS build
WORKDIR /src

# The manifests alone first, so the dependency layer survives source edits. Lifecycle scripts are skipped
# because the only trusted one is Electron's, which downloads a desktop binary the image has no use for.
COPY package.json bun.lock ./
COPY patches/ patches/
COPY apps/community/package.json apps/community/
COPY apps/desktop/package.json apps/desktop/
COPY packages/connector-sdk/package.json packages/connector-sdk/
COPY packages/connectors/package.json packages/connectors/
COPY packages/engine/package.json packages/engine/
COPY packages/live-value/package.json packages/live-value/
COPY packages/theme/package.json packages/theme/
COPY packages/calendar/package.json packages/calendar/
COPY packages/charts/package.json packages/charts/
RUN bun install --frozen-lockfile --ignore-scripts

COPY . .

# Only Vite's part of the desktop `build` script: the Electron main/preload bundles are not served.
RUN cd apps/desktop && bunx vite build

# Compiles src/startup/main.ts for this platform and copies the matching @duckdb/node-bindings-linux-<arch> next to it.
RUN cd packages/engine && bun scripts/build.ts

# An encrypted warehouse needs DuckDB's httpfs extension, which DuckDB otherwise downloads at the engine's first
# start. Fetching it here keeps the first start offline-safe and out of every container's life. It lands in
# ~/.duckdb and is copied to the runtime user below.
RUN cd packages/engine && bun -e "const { DuckDBInstance } = await import('@duckdb/node-api'); const db = await DuckDBInstance.create(); const c = await db.connect(); await c.run('install httpfs'); console.log('httpfs installed')"

# ---- runtime ----------------------------------------------------------------------------------------------------
# Same Debian release as the oven/bun image, so the binary and libduckdb.so meet the glibc they were built against.
FROM debian:trixie-slim AS runtime

# ca-certificates: connector APIs and model providers are HTTPS. curl: the health check.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 1000 etlo \
 && useradd --uid 1000 --gid 1000 --create-home --shell /usr/sbin/nologin etlo \
 && mkdir -p /data /workspaces \
 && chown etlo:etlo /data /workspaces

COPY --from=build --chown=etlo:etlo /src/packages/engine/dist /app/engine
COPY --from=build --chown=etlo:etlo /src/apps/desktop/dist /app/ui
COPY --from=build --chown=etlo:etlo /root/.duckdb /home/etlo/.duckdb
COPY --chown=etlo:etlo --chmod=755 deploy/entrypoint.sh /app/entrypoint.sh

USER etlo
# The compiled binary resolves its one external, DuckDB's duckdb.node, from the working directory's node_modules
# (the desktop app spawns it with the same cwd); anywhere else it fails with "Cannot find module".
WORKDIR /app/engine

# Everything here is configuration, not a secret: the secrets key is a file the engine creates in /data (the
# engine refuses keys from argv or the environment). See deploy/entrypoint.sh for how these become flags.
ENV HOST=0.0.0.0 \
    PORT=4317 \
    DATA_DIR=/data \
    WORKSPACES=team=/workspaces/team \
    ORIGINS= \
    TRUSTED_PROXIES= \
    INSECURE_COOKIES=0 \
    UV_THREADPOOL_SIZE=16

# /data: secrets key, encrypted secrets file, auth database. /workspaces/<id>: one git repository + warehouse each.
VOLUME ["/data", "/workspaces"]
EXPOSE 4317

# /api/version answers without a credential. A workspace's first open creates its databases; the start period covers that.
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD curl -fsS -o /dev/null "http://127.0.0.1:${PORT}/api/version" || exit 1

ENTRYPOINT ["/app/entrypoint.sh"]
