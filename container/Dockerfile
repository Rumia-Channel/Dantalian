ARG PROCESSOR_SOURCE=builder

FROM rust:1.96-bookworm AS builder

WORKDIR /src
COPY . .
RUN cargo build --release --bin audio_processor --features native,audio-codec --locked

FROM scratch AS prebuilt
COPY --chmod=755 audio_processor /src/target/release/audio_processor

FROM ${PROCESSOR_SOURCE} AS processor

FROM debian:bookworm-slim AS runtime

RUN apt-get update \
    && apt-get install --no-install-recommends --yes ca-certificates libssl3 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 dantalian \
    && useradd --uid 10001 --gid dantalian --home-dir /nonexistent --shell /usr/sbin/nologin dantalian

COPY --from=processor /src/target/release/audio_processor /usr/local/bin/audio_processor

USER dantalian
ENTRYPOINT ["/usr/local/bin/audio_processor"]
