# syntax=docker/dockerfile:1
#
# Dantalian native server image (ghcr.io/rumia-channel/dantalian).
#
# Generic rootless Podman/Quadlet samples live in deploy/examples/quadlet/.
# Host-specific production infra (limits, tunnel, backup policy, etc.) belongs
# to the operator's own infrastructure repository, not this application image.
#
# Defaults are fail-closed for server use: DANTALIAN_PROFILE=server with
# BIND_ADDR=0.0.0.0 refuses to start without DANTALIAN_API_TOKEN.
# For a local all-in-one run override at least:
#   -e DANTALIAN_PROFILE=local -e DANTALIAN_STORAGE_BACKEND=local -e BIND_ADDR=127.0.0.1
# (or publish the port only on loopback and keep the token set).
#
# The build context must contain static/ (build.rs hashes static assets and
# src/main.rs embeds index.html/sw.js from it, and ServeDir serves ./static
# relative to WORKDIR). static/vendor/bibi/ is generated (gitignored): CI
# downloads the verified Bibi artifact into static/vendor/bibi before build;
# its absence does not fail COPY, but the reader would be unavailable.

ARG IMAGE_VERSION=dev
ARG IMAGE_REVISION=unknown
ARG IMAGE_CREATED=unknown
ARG IMAGE_SOURCE=https://github.com/rumia-channel/dantalian

FROM rust:1.96-bookworm AS builder
WORKDIR /src
# Dependency-cache layer: compile external crates once with placeholder local
# sources. Source-only changes then reuse this layer from BuildKit/GHA cache
# and only rebuild the dantalian crate, rather than all dependencies.
COPY Cargo.toml Cargo.lock ./
RUN mkdir -p src/bin \
    && : > src/lib.rs \
    && echo 'fn main() {}' > src/main.rs \
    && echo 'fn main() {}' > src/bin/memory_check.rs \
    && echo 'fn main() {}' > src/bin/audio_processor.rs \
    && echo 'fn main() {}' > src/bin/dantalian_migrate.rs \
    && echo 'fn main() {}' > src/bin/preprocessor.rs \
    && cargo build --release --locked --features native --bin dantalian
# Explicit source copy (intentionally NOT `COPY . .`): only inputs the
# release build actually reads, so docs/README/tests/tools/worker/node
# config changes do not invalidate this layer. Required because:
#   - Cargo.toml/Cargo.lock/build.rs: manifest, lockfile, build script;
#   - about.toml/about.hbs/LICENSE/NOTICE/MODULE_LICENSE_FRAUNHOFER:
#     build.rs rerun-if-changed inputs and license-page generation;
#   - bibi.lock.json + scripts/bibi/: Bibi pins/preset watched by build.rs;
#   - src/: crate sources (embeds static/index.html and static/sw.js);
#   - static/: full tree (build.rs hashes listed asset mtimes and reads
#     static/vendor/bibi manifests when present; that dir is optional).
COPY Cargo.toml Cargo.lock build.rs about.toml about.hbs LICENSE NOTICE MODULE_LICENSE_FRAUNHOFER bibi.lock.json ./
COPY src ./src/
COPY static ./static/
COPY scripts/bibi ./scripts/bibi/
# Docker COPY preserves source mtimes, which may be older than the cached
# dummy build; touch the real crate entry points so Cargo always rebuilds the
# local crate (dependencies stay cached).
RUN touch build.rs src/lib.rs src/main.rs src/bin/*.rs \
    && cargo build --release --locked --features native \
       --bin dantalian --bin dantalian_migrate

FROM debian:bookworm-slim AS runtime
ARG IMAGE_VERSION
ARG IMAGE_REVISION
ARG IMAGE_CREATED
ARG IMAGE_SOURCE

LABEL org.opencontainers.image.title="dantalian" \
      org.opencontainers.image.description="Dantalian native server (library / media manager)" \
      org.opencontainers.image.version="${IMAGE_VERSION}" \
      org.opencontainers.image.revision="${IMAGE_REVISION}" \
      org.opencontainers.image.created="${IMAGE_CREATED}" \
      org.opencontainers.image.source="${IMAGE_SOURCE}" \
      org.opencontainers.image.licenses="BSD-2-Clause" \
      org.opencontainers.image.vendor="Rumia-Channel"

# Runtime dirs are owned by the non-root image user (uid/gid 10001). Fresh
# named volumes at /data and /cache inherit this ownership from the image
# directory, so no world-writable mode or recursive host chown is needed. /config is
# image-owned for optional file-based configuration (Podman secrets are the
# recommended mechanism for the Quadlet sample).
RUN apt-get update \
    && apt-get install --no-install-recommends --yes ca-certificates libssl3 curl \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 dantalian \
    && useradd --uid 10001 --gid dantalian --home-dir /nonexistent --shell /usr/sbin/nologin dantalian \
    && install -d -m 0755 /app \
    && install -d -m 0750 /data /cache \
    && install -d -m 0700 /config \
    && chown dantalian:dantalian /data /cache /config

WORKDIR /app
COPY --from=builder --chown=dantalian:dantalian /src/static /app/static
COPY --from=builder /src/target/release/dantalian /usr/local/bin/dantalian
COPY --from=builder /src/target/release/dantalian_migrate /usr/local/bin/dantalian_migrate
COPY LICENSE NOTICE MODULE_LICENSE_FRAUNHOFER /app/

ENV DATA_DIR=/data \
    DANTALIAN_PROFILE=server \
    DANTALIAN_STORAGE_BACKEND=s3 \
    BIND_ADDR=0.0.0.0 \
    PORT=3000 \
    DANTALIAN_CACHE_DIR=/cache \
    DANTALIAN_ENV_FILE=/config/dantalian.env \
    RUST_LOG=dantalian=info

USER dantalian
EXPOSE 3000
STOPSIGNAL SIGTERM
# NOTE: healthcheck assumes the default PORT=3000. If PORT is overridden,
# override the healthcheck accordingly (e.g. Quadlet HealthCmd=).
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD curl -fsS http://127.0.0.1:3000/readyz || exit 1

ENTRYPOINT ["/usr/local/bin/dantalian"]
