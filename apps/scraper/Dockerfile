# syntax=docker/dockerfile:1
#
# Evenue scraper image (runs as a Kubernetes CronJob).
#
# NOT BUILT in the environment this file was authored in -- no Docker daemon.
# Reviewed against the official documentation and linted with hadolint only.

FROM node:22-alpine AS deps

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:22-alpine AS runtime

# hadolint ignore=DL3018
RUN apk add --no-cache dumb-init ca-certificates

ENV NODE_ENV=production

WORKDIR /app

COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node scraper.js ./
COPY --chown=node:node src ./src
COPY --chown=node:node scripts ./scripts

# Numeric so it matches runAsUser in infra/k8s/evenue.yaml unambiguously.
USER 1000:1000

# A batch job, so no EXPOSE and no HEALTHCHECK: the CronJob's exit code is the
# health signal. dumb-init still matters, so that a Job deletion or an
# activeDeadlineSeconds timeout delivers SIGTERM to the node process.
ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "scraper.js"]
