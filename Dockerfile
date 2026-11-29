# ---- Build ----
FROM node:24 AS build
WORKDIR /app
COPY package.json yarn.lock ./
RUN corepack enable && yarn install --frozen-lockfile --ignore-scripts
COPY . .
# Single self-contained file: the release image needs no node_modules
RUN yarn build:bundle

# ---- Release ----
# Alpine's nodejs package links system libs, much smaller than the node:24-alpine image
FROM alpine:3.24 AS release
RUN apk add --no-cache nodejs tini
WORKDIR /app
COPY --from=build /app/dist ./dist
# swagger-stats serves the /metrics dashboard from __dirname/../ux, i.e. /app/ux in the bundle
COPY --from=build /app/node_modules/swagger-stats/ux ./ux

# Default port (configurable via PORT environment variable)
EXPOSE ${PORT:-3000}

# busybox wget ships with alpine; 127.0.0.1 because localhost resolves to ::1 first
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
  CMD wget -qO /dev/null http://127.0.0.1:${PORT:-3000}/status || exit 1

# Binds 0.0.0.0: set GPS_AUTH_USERNAME/GPS_AUTH_PASSWORD (or GPS_ALLOW_UNAUTHENTICATED=true; only true/1 enable it)
ENTRYPOINT ["/sbin/tini", "--", "node", "dist/cli.js"]
