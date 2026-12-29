# Base images are pinned by digest; Dependabot's docker updater keeps them current.
# Stage 1: Build Frontend & Backend
FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS builder

WORKDIR /app
ENV npm_config_onnxruntime_node_install_cuda=skip

# Install native compilation tools for sqlite3
RUN apt-get update && \
    apt-get install -y --no-install-recommends python3 make g++ && \
    rm -rf /var/lib/apt/lists/*

# Copy package descriptors
COPY package*.json ./
COPY backend/package*.json ./backend/
COPY backend/.npmrc ./backend/.npmrc
COPY frontend/package*.json ./frontend/

# Install all dependencies and build TypeScript / Vite bundles
RUN npm run setup

# Copy source trees
COPY backend/ ./backend/
COPY frontend/ ./frontend/
COPY assets/ ./assets/

# Build production artifacts
RUN npm run build

# Prune devDependencies to keep only production packages for runtime
RUN cd backend && npm prune --omit=dev --no-audit --no-fund

# Stage 2: Minimal, Hardened Debian 13 (trixie) Slim Runtime Image (glibc for Kokoro ONNX)
FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS runner

WORKDIR /app
LABEL org.opencontainers.image.licenses="AGPL-3.0-or-later"
ENV NODE_ENV=production
ENV PORT=4000
ENV ACME_HTTP_PORT=8080
ENV DATA_DIR=/app/backend/data
ENV UPLOADS_DIR=/app/backend/uploads

# Install runtime dependencies for local offline TTS (Kokoro ONNX / eSpeak-NG), audio transcoding, TLS CAs, capability tools, and healthcheck,
# and remove bundled npm/npx CLI to minimize attack surface
RUN apt-get update && \
    apt-get upgrade -y && \
    apt-get install -y --no-install-recommends espeak-ng ca-certificates curl libcap2-bin && \
    setcap 'cap_net_bind_service=+ep' "$(readlink -f /usr/local/bin/node)" && \
    apt-get purge -y --auto-remove libcap2-bin && \
    rm -rf /var/lib/apt/lists/* && \
    rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /root/.npm /root/.node-gyp

# Copy package descriptors and static assets
COPY package*.json ./
COPY backend/package*.json ./backend/
COPY assets/ ./assets/

# Copy production node_modules from builder
COPY --from=builder /app/backend/node_modules ./backend/node_modules

# Copy compiled production dist files
COPY --from=builder /app/backend/dist ./backend/dist
COPY --from=builder /app/frontend/dist ./frontend/dist

# Create persistent storage directories and assign ownership to non-root node user
RUN mkdir -p /app/backend/data \
             /app/backend/data/firmware \
             /app/backend/data/branding \
             /app/backend/data/tls \
             /app/backend/data/tts-kokoro \
             /app/backend/uploads && \
    chown -R node:node /app/backend/data /app/backend/uploads

USER node

EXPOSE 4000 8080

HEALTHCHECK --interval=30s --timeout=5s \
  CMD sh -c 'curl -fsSk "http://127.0.0.1:${PORT:-4000}/api/health" || curl -fsSk "https://127.0.0.1:${PORT:-4000}/api/health" || exit 1'

CMD ["node", "backend/dist/server.js"]
