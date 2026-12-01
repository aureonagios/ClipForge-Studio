# syntax=docker/dockerfile:1
#
# The ClipForge workflow engine — a Rust replacement for the n8n runtime.
# It listens on 5678 (n8n's own port) and answers the same /api/v1 contract,
# so the dashboard's n8n integration keeps working unchanged.

FROM rust:1-bookworm AS builder
WORKDIR /build
RUN apt-get update \
    && apt-get install -y --no-install-recommends pkg-config ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY apps/rust/Cargo.toml ./Cargo.toml
COPY apps/rust/src ./src
RUN cargo build --release

FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
COPY --from=builder /build/target/release/clipforge-wfapi /usr/local/bin/clipforge-wfapi
WORKDIR /app
COPY integrations/n8n/workflows /app/integrations/n8n/workflows
ENV CLIPFORGE_WF_PORT=5678 \
    CLIPFORGE_WF_DB=/data/clipforge-wf.db \
    CLIPFORGE_WF_WORKFLOWS_DIR=/app/integrations/n8n/workflows
EXPOSE 5678
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
    CMD curl -fsS http://127.0.0.1:5678/healthz || exit 1
CMD ["clipforge-wfapi"]
