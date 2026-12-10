# Multi-stage standalone meta-game-framework container (~512 MB host friendly)
FROM node:22-slim AS builder

WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY server ./server
COPY client ./client
COPY standalone ./standalone
RUN npm run build

FROM node:22-slim AS runtime

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8000
ENV DATA_DIR=/data

COPY package.json package-lock.json ./
# Skip lifecycle scripts (`prepare`) in the runtime stage; `dist/` is copied from builder.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force && mkdir -p /data
COPY --from=builder /app/dist ./dist

VOLUME ["/data"]
EXPOSE 8000

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/standalone/server.js"]
