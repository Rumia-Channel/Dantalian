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

ARG PROCESSOR_SOURCE=builder
ARG IMAGE_VERSION=dev
ARG IMAGE_REVISION=unknown
ARG IMAGE_CREATED=unknown
ARG IMAGE_SOURCE=https://github.com/rumia-channel/dantalian

FROM rust:1.96-bookworm AS builder

WORKDIR /src
COPY . .
RUN cargo build --release --locked --features native --bin audio_processor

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

RUN apt-get update \
    && apt-get install --no-install-recommends --yes ca-certificates libssl3 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 dantalian \
    && useradd --uid 10001 --gid dantalian --home-dir /nonexistent --shell /usr/sbin/nologin dantalian \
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
