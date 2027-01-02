# Build from the repo root: docker build -f automation/bot/Dockerfile .
FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS base

FROM base AS yq
ARG TARGETARCH
# renovate: datasource=github-release-attachments depName=mikefarah/yq
ARG YQ_VERSION=v4.55.1
ARG YQ_CHECKSUMS_SHA256=22231b7aed6ba05ca18dfcf7a3cecdbbff83c81e160cebadcc3b911d85081228
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
RUN base="https://github.com/mikefarah/yq/releases/download/${YQ_VERSION}" \
  && curl -fsSL -o /usr/local/bin/yq "${base}/yq_linux_${TARGETARCH}" \
  && curl -fsSL -o /tmp/checksums "${base}/checksums" \
  && echo "${YQ_CHECKSUMS_SHA256}  /tmp/checksums" | sha256sum -c - \
  && awk -v name="yq_linux_${TARGETARCH}" '$1 == name { print $19 "  /usr/local/bin/yq" }' /tmp/checksums | sha256sum -c - \
  && chmod +x /usr/local/bin/yq

FROM yq AS shared
# renovate: datasource=git-refs depName=https://github.com/fayers-ai/.github currentValue=main
ARG SHARED_SHA=623e7de7ba71f3e1601d242a0c6f34bacd63ee77
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
RUN git init -q /shared && cd /shared \
  && git fetch -q --depth 1 https://github.com/fayers-ai/.github "${SHARED_SHA}" \
  && git checkout -q FETCH_HEAD && rm -rf .git

FROM base
ENV NODE_ENV=production PORT=3000 SHARED_ROOT=/shared
COPY --from=yq /usr/local/bin/yq /usr/local/bin/yq
COPY --from=shared /shared /shared
WORKDIR /app
COPY automation/bot/package.json automation/bot/package-lock.json automation/bot/
RUN cd automation/bot && npm ci --omit=dev --ignore-scripts
COPY .github .github
COPY automation automation
COPY templates templates
COPY .node-version .node-version
USER node
EXPOSE 3000
CMD ["node", "automation/bot/main.js"]
