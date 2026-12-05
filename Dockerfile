FROM node:26-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb AS builder

WORKDIR /app

# better-sqlite3 v13 dropped prebuild-install, so node-gyp always builds it
# from source and needs a toolchain. Confined to this stage; see prune below.
# hadolint ignore=DL3018
RUN apk add --no-cache python3 make g++

COPY package.json package-lock.json* ./
RUN npm ci

COPY tsconfig.json ./
COPY src/ ./src/
# Prune drops devDependencies but keeps the already-compiled native modules,
# so the runtime stage never needs a build toolchain.
RUN npm run build && npm prune --omit=dev


FROM node:26-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb AS runtime

WORKDIR /app

RUN addgroup -S narratio && adduser -S narratio -G narratio

COPY package.json package-lock.json* ./
COPY --from=builder /app/node_modules ./node_modules

COPY --from=builder /app/dist ./dist
COPY public/ ./public/
COPY docker-entrypoint.sh ./docker-entrypoint.sh

RUN mkdir -p /app/data/audio && chown -R narratio:narratio /app/data \
    && chmod +x docker-entrypoint.sh

USER narratio

EXPOSE 3000

# Built into the image so it also applies outside this repo's compose.yaml.
# wget is busybox's, already in the alpine base. Exec form (hadolint DL3025)
# with an explicit sh -c so ${PORT} is still expanded at check time.
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["sh", "-c", "wget -qO /dev/null \"http://127.0.0.1:${PORT:-3000}/\" || exit 1"]

CMD ["./docker-entrypoint.sh"]
