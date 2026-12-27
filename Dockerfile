# One image, every service as its own process (sync x N, API/gateway, AI worker).
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/sync/package.json apps/sync/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
RUN npm ci --ignore-scripts && npm rebuild esbuild
COPY . .
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8080 MIRRO_DB=/data/mirro.db
# Litestream copies the database to object storage; it needs CA certificates, which slim lacks.
COPY --from=litestream/litestream:0.5.21 /usr/local/bin/litestream /usr/local/bin/litestream
COPY --from=litestream/litestream:0.5.21 /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /app /app
VOLUME /data
EXPOSE 8080
CMD ["node", "scripts/start-cloud.js"]
