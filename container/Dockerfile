# syntax=docker/dockerfile:1
#
# Dantalian audio processor image (ghcr.io/rumia-channel/dantalian-audio-processor).
#
# Compatibility preserved for .github/workflows/build.yml:
#   PROCESSOR_SOURCE=builder  (default) context=repo root: full source build
#   PROCESSOR_SOURCE=prebuilt           context=container/dist containing a
#                                         prebuilt `audio_processor` binary
#                                         (CI uploads it, then wrangler/cloudflare
#                                         containers build with image_vars).
# oci.yml builds with PROCESSOR_SOURCE=builder (context=repo root).
# The processor serves no port; it polls/calls the internal API
# (DANTALIAN_INTERNAL_API_URL, preferred) and Wasabi/S3 directly.
#
# Runtime ownership: /work is created owned by uid/gid 10001 so a fresh
# disk-backed named volume mounted there inherits the right ownership for the
# non-root image user. /tmp remains the container-ephemeral location for the
# health file; do not put the health file on the persistent workspace volume.

ARG PROCESSOR_SOURCE=builder
ARG IMAGE_VERSION=dev
ARG IMAGE_REVISION=unknown
ARG IMAGE_CREATED=unknown
ARG IMAGE_SOURCE=https://github.com/rumia-channel/dantalian

FROM rust:1.96-bookworm AS builder
WORKDIR /src
# Dependency-cache layer: see Dockerfile at the repository root.
COPY Cargo.toml Cargo.lock ./
RUN mkdir -p src/bin \
    && : > src/lib.rs \
    && echo 'fn main() {}' > src/main.rs \
    && echo 'fn main() {}' > src/bin/memory_check.rs \
    && echo 'fn main() {}' > src/bin/audio_processor.rs \
    && echo 'fn main() {}' > src/bin/dantalian_migrate.rs \
    && echo 'fn main() {}' > src/bin/preprocessor.rs \
    && cargo build --release --locked --features native --bin audio_processor
# Explicit source copy (intentionally NOT `COPY . .`): same required inputs
# as the root Dockerfile -- Cargo manifests, build.rs, about.* and
# LICENSE/NOTICE/MODULE_LICENSE_FRAUNHOFER, bibi.lock.json, scripts/bibi/,
# src/, and the full static/ tree (build.rs hashes static mtimes and reads
# static/vendor/bibi when present). Docs, tests, tools, and worker/ are
# intentionally excluded so they cannot invalidate the local-crate layer.
# Prebuilt mode is unaffected: its context is container/dist (see header)
# and this builder stage is not used in that mode.
COPY Cargo.toml Cargo.lock build.rs about.toml about.hbs LICENSE NOTICE MODULE_LICENSE_FRAUNHOFER bibi.lock.json ./
COPY src ./src/
COPY static ./static/
COPY scripts/bibi ./scripts/bibi/
# Touch real entry points so Cargo cannot mistake the cached dummy crate for
# up-to-date source when context mtimes are older than the cache layer.
RUN touch build.rs src/lib.rs src/main.rs src/bin/*.rs \
    && cargo build --release --locked --features native --bin audio_processor

FROM scratch AS prebuilt
COPY --chmod=755 audio_processor /src/target/release/audio_processor

FROM ${PROCESSOR_SOURCE} AS processor

FROM debian:bookworm-slim AS runtime
ARG IMAGE_VERSION
ARG IMAGE_REVISION
ARG IMAGE_CREATED
ARG IMAGE_SOURCE

LABEL org.opencontainers.image.title="dantalian-audio-processor" \
      org.opencontainers.image.description="Dantalian external audio processor (SQLite-queue worker)" \
      org.opencontainers.image.version="${IMAGE_VERSION}" \
      org.opencontainers.image.revision="${IMAGE_REVISION}" \
      org.opencontainers.image.created="${IMAGE_CREATED}" \
      org.opencontainers.image.source="${IMAGE_SOURCE}" \
      org.opencontainers.image.licenses="BSD-2-Clause" \
      org.opencontainers.image.vendor="Rumia-Channel"

# /work is the dedicated disk-backed temporary workspace (owned 10001, 0750).
# /tmp stays container-ephemeral for the health marker; /tmp is not a workspace.
RUN apt-get update \
    && apt-get install --no-install-recommends --yes ca-certificates libssl3 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 dantalian \
    && useradd --uid 10001 --gid dantalian --home-dir /nonexistent --shell /usr/sbin/nologin dantalian \
    && install -d -m 0750 -o dantalian -g dantalian /work \
    && install -d -m 1777 /tmp

COPY --from=processor /src/target/release/audio_processor /usr/local/bin/audio_processor

ENV DANTALIAN_PROCESSOR_TMP_DIR=/tmp \
    DANTALIAN_PROCESSOR_CONCURRENCY=1 \
    DANTALIAN_PROCESSOR_HEALTH_FILE=/tmp/dantalian-audio-processor.health

USER dantalian
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD ["/usr/local/bin/audio_processor", "--healthcheck"]

ENTRYPOINT ["/usr/local/bin/audio_processor"]
