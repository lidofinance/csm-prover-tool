# Docker Hardened Images: a pull needs `docker login dhi.io`. Only the -dev stage has a shell.
FROM dhi.io/node:24.22.1-alpine3.24-dev@sha256:a094288ded95c0a0d223ca65faa2c37707fb345acd05646d30e00aca3329d0cb AS building

WORKDIR /app

# Dependency layer: only files that can change dependency resolution.
# Source-only changes must not invalidate `yarn install`.
COPY package.json yarn.lock .yarnrc.yml ./
RUN corepack enable
RUN yarn install --immutable

# Build layer
COPY ./tsconfig*.json ./nest-cli.json ./.swcrc ./wagmi.config.ts ./
COPY ./build-info.json ./
COPY ./src ./src
RUN yarn build

# Drop devDependencies from node_modules before it is copied to the runtime stage
RUN yarn workspaces focus --all --production

# The runtime stage cannot mkdir or chown; it copies this directory owned by the runtime user.
RUN mkdir -p /out/storage

# No shell or package manager in the runtime image, so no RUN in this stage.
FROM dhi.io/node:24.22.1-alpine3.24@sha256:d9c39840cf71f2b3f9013af7110e244abec59049a882521d53e93d4c0e813f81 AS production

WORKDIR /app
ENV NODE_ENV=production

COPY --from=building --chown=node:node /app/dist ./dist
COPY --from=building --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node ./package.json ./build-info.json ./
COPY --from=building --chown=node:node /out/storage ./storage

USER node

HEALTHCHECK --interval=60s --timeout=10s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.HTTP_PORT || 8080}/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["node", "dist/main.js"]
