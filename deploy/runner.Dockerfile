# Runner image for the Kubernetes sandbox provider (deploy/helm/agent-orchestrator). Build with
# `bun scripts/build-images.ts runner`, which resolves the pins below, or from the repo root:
#   docker build -f deploy/runner.Dockerfile \
#     --build-arg OMP_URL=… --build-arg OMP_SHA256=… \
#     --build-arg KUBECTL_VERSION=v1.31.9 --build-arg KUBECTL_SHA256=… -t orch/runner .
# Laptop/host runners with the docker provider run bare (deploy/orch-runner.service), not from this image.

FROM oven/bun:1 AS deps
WORKDIR /app
COPY package.json bun.lock ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/runner/package.json packages/runner/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
RUN bun install --frozen-lockfile --production --filter @orch/runner

# Downloads stay in their own stage, so curl never reaches the final image.
FROM oven/bun:1 AS tools
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

ARG OMP_URL
ARG OMP_SHA256
RUN test -n "$OMP_URL" && test -n "$OMP_SHA256" \
 && curl -fsSL -o /usr/local/bin/omp "$OMP_URL" \
 && echo "$OMP_SHA256  /usr/local/bin/omp" | sha256sum -c - \
 && chmod 755 /usr/local/bin/omp

# kubectl ≥ 1.30: exec over WebSocket forwards stdin EOF (deploy/kubernetes.md). Arch comes from dpkg rather than
# TARGETARCH, which only BuildKit sets; KUBECTL_SHA256 must be for the same arch.
ARG KUBECTL_VERSION
ARG KUBECTL_SHA256
RUN test -n "$KUBECTL_VERSION" && test -n "$KUBECTL_SHA256" \
 && case "$(dpkg --print-architecture)" in \
      arm64) arch=arm64 ;; \
      amd64) arch=amd64 ;; \
      *) echo "unsupported architecture: $(dpkg --print-architecture)" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /usr/local/bin/kubectl "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${arch}/kubectl" \
 && echo "$KUBECTL_SHA256  /usr/local/bin/kubectl" | sha256sum -c - \
 && chmod 755 /usr/local/bin/kubectl \
 && kubectl version --client

# Pre-extract omp's natives (`--version` alone does not load them; `--help` does) outside $HOME, which is the PVC
# at runtime, and make them readable for any uid.
ENV PI_NATIVES_DIR=/opt/omp-natives
RUN mkdir -p "$PI_NATIVES_DIR" && export HOME=/tmp/omp-build \
 && omp --version && (omp acp --help >/dev/null 2>&1 || true) \
 && find "$PI_NATIVES_DIR" -name '*.node' | grep . \
 && chmod -R a+rX "$PI_NATIVES_DIR" && rm -rf /tmp/omp-build

FROM oven/bun:1
RUN apt-get update \
 && apt-get install -y --no-install-recommends git git-lfs ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=tools /usr/local/bin/omp /usr/local/bin/kubectl /usr/local/bin/
COPY --from=tools /opt/omp-natives /opt/omp-natives
WORKDIR /app
COPY --from=deps /app ./
COPY packages/protocol packages/protocol
COPY packages/runner/src packages/runner/src
# HOME lives on the data PVC (mounted at /data), so omp logins and ~/.omp/agent/{agents,skills} persist and
# sandboxes can mount them. The chart's fsGroup makes a new claim writable for this uid.
RUN mkdir -p /data && chown 1000:1000 /data
ENV NODE_ENV=production \
    PI_NATIVES_DIR=/opt/omp-natives \
    ORCH_RUNNER_CONFIG=/etc/orch/runner.json \
    HOME=/data/home
# Numeric, so `runAsNonRoot` can verify it (the `bun` user of oven/bun). The chart's podSecurity.runAsUser/runAsGroup
# defaults must match.
USER 1000:1000
ENTRYPOINT ["bun", "packages/runner/src/main.ts"]
