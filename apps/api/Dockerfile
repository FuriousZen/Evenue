# syntax=docker/dockerfile:1
#
# Evenue API image.
#
# NOT BUILT in the environment this file was authored in -- there is no Docker
# daemon available there. It has been reviewed against the official Node and
# Docker documentation and linted with hadolint, but `docker build` has never
# been run. See README "What is and is not verified".
#
# Node 22 (not 20): the MongoDB Node driver v7 declares
# `engines.node >= 20.19.0`, and node:20-alpine has historically shipped 20.x
# releases below that floor. Pinning to 22-alpine removes the ambiguity.

# ---- deps -------------------------------------------------------------------
# A separate stage so that production node_modules are built once and copied,
# rather than leaving npm's cache and build toolchain in the final image.
FROM node:22-alpine AS deps

WORKDIR /app

# Copy only the manifests first: this layer is invalidated by a dependency
# change, not by every source edit.
COPY package.json package-lock.json ./

# `npm ci` requires the lockfile to be in sync with package.json and installs
# exactly what it pins. `--omit=dev` drops vitest/supertest/mongodb-memory-server,
# which together are far larger than the runtime dependencies.
RUN npm ci --omit=dev && npm cache clean --force

# ---- runtime ----------------------------------------------------------------
FROM node:22-alpine AS runtime

# dumb-init gives us a real PID 1 that forwards SIGTERM. Without it, `node`
# runs as PID 1 and the default signal handling means Kubernetes' SIGTERM does
# not reach the graceful-shutdown handler in server.js.
# hadolint ignore=DL3018
RUN apk add --no-cache dumb-init

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0

WORKDIR /app

COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node server.js ./
COPY --chown=node:node src ./src

# The node image ships an unprivileged `node` user at uid 1000. Written
# numerically so the value is unambiguous to any runtime that does not resolve
# names from the image's /etc/passwd -- and so it matches runAsUser in
# infra/k8s/evenue.yaml exactly. A mismatch there silently leaves the
# chowned files owned by a uid the container is not running as.
USER 1000:1000

EXPOSE 3000

# HEALTHCHECK is meaningful for docker-compose and plain `docker run`.
# Kubernetes ignores it entirely and uses the probes in the manifest instead.
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "server.js"]
