FROM node:26.14.0-bookworm-slim AS base
WORKDIR /app
COPY package.json package-lock.json ./

FROM base AS build
COPY .nvmrc ./
RUN test "$(node --version)" = "v$(tr -d '\r\n' < .nvmrc)" && npm ci --include=dev
COPY app/ ./app/
COPY react-router.config.js vite.config.js ./
RUN npm run build

FROM base AS runtime
ENV NODE_ENV=production
RUN npm ci --omit=dev && install -d -o node -g node /data
COPY --from=build /app/build/ ./build/
COPY app/.server/config.js ./app/.server/config.js
COPY scripts/start.js ./scripts/start.js
COPY --chmod=755 scripts/docker-entrypoint.sh /usr/local/bin/agent-chat-entrypoint
EXPOSE 4317
ENTRYPOINT ["agent-chat-entrypoint"]
CMD ["node", "scripts/start.js"]
