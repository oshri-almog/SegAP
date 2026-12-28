# SegAP management server: API + built web UI in one image.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY shared/package.json shared/
COPY api/package.json api/
COPY web/package.json web/
COPY pi-web/package.json pi-web/
COPY tools/agent-sim/package.json tools/agent-sim/
RUN npm ci --no-audit --no-fund
COPY tsconfig.base.json ./
COPY shared shared
COPY api api
COPY web web
RUN npm run build -w shared && npm run build -w api && npm run build -w web
RUN npm prune --omit=dev --no-audit --no-fund

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production MGMT_WEB_DIR=/app/web/dist
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/shared/package.json shared/
COPY --from=build /app/shared/dist shared/dist
COPY --from=build /app/api/package.json api/
COPY --from=build /app/api/dist api/dist
COPY --from=build /app/api/migrations api/migrations
COPY --from=build /app/web/dist web/dist
# tshelper's socket directory: root (the helper) and the node group (the server) only
RUN install -d -o root -g node -m 0750 /run/segap-tshelper
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null || exit 1
CMD ["node", "api/dist/main.js"]
