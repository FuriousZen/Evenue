# syntax=docker/dockerfile:1
#
# Evenue dashboard image.
#
# NOT BUILT in the environment this file was authored in -- no Docker daemon.
# `npm run build` WAS run there and succeeds; the containerisation around it is
# reviewed and hadolint-clean but unbuilt. See README "What is and is not
# verified".
#
# The previous version of this file ran `npm run dev` -- a Vite dev server,
# with HMR, no minification and a bundler in the request path -- and shipped it
# as the production frontend. This builds real static assets and serves them
# with nginx.

# ---- build ------------------------------------------------------------------
FROM node:22-alpine AS build

WORKDIR /app

COPY package.json package-lock.json ./
# devDependencies ARE required here: vite and @vitejs/plugin-react do the build.
RUN npm ci

COPY index.html vite.config.js ./
COPY public ./public
COPY src ./src

# No VITE_API_BASE is passed. The app defaults to the same-origin `/api` path,
# which nginx proxies -- so the image is portable across environments instead
# of having one deployment's API hostname compiled into the bundle.
RUN npm run build

# ---- runtime ----------------------------------------------------------------
# nginx-unprivileged runs as uid 101 and listens on 8080 out of the box, which
# is what lets the Kubernetes securityContext set runAsNonRoot with all
# capabilities dropped.
FROM nginxinc/nginx-unprivileged:1.29-alpine AS runtime

COPY --from=build /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 8080

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD ["/bin/sh", "-c", "wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1"]

# The base image already sets a correct CMD and an unprivileged USER; keep
# them rather than restating (and risking contradicting) them.
