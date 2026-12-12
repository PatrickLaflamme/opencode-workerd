# Per-project workspace image for opencode-workerd (ProjectSandbox). The sandbox-shim tag must match @cloudflare/sandbox in package.json.
FROM docker.io/cloudflare/sandbox:1.0.3 AS shim

FROM node:24-trixie-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates fuse3 s3fs ripgrep git curl procps less file \
  && rm -rf /var/lib/apt/lists/*
COPY --from=shim /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
RUN mkdir -p /projects
WORKDIR /projects
CMD ["sleep", "infinity"]
