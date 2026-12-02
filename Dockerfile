# ============================================
# STAGE 1: Build
# ============================================
FROM node:20-slim AS builder

WORKDIR /app

COPY package*.json ./
COPY tsconfig*.json ./
COPY drizzle.config.ts ./
# El postinstall instala remotion/ SOLO si el directorio existe
# (scripts/postinstall-remotion.mjs). Acá no se copia → lo saltea.
# NO usar --ignore-scripts: onnxruntime-node y sharp necesitan sus scripts.
COPY scripts/postinstall-remotion.mjs scripts/

RUN npm ci --ignore-scripts

COPY src/ src/
COPY index.html ./
COPY vite.config.ts ./
COPY postcss.config.js ./
COPY public/ public/
# Migraciones existentes: generate agrega solo el diff contra el journal,
# así la imagen conserva el set curado (incluye CREATE EXTENSION vector).
COPY drizzle/ drizzle/

# Build client + server
RUN npm run build:client && npm run build:server

# Generate drizzle migrations
RUN npx drizzle-kit generate

# ============================================
# STAGE 2: Runtime
# ============================================
FROM node:20-slim

# System deps: ffmpeg + yt-dlp (no Python/Whisper needed — using OpenAI API)
# + libs de Chrome headless para renders Remotion (kind 'motion' de
# clip_render_jobs). chrome-headless-shell (no Chromium completo) se
# descarga en el build con `remotion browser ensure`.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    curl \
    ca-certificates \
    openssl \
    libnss3 \
    libnspr4 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libxkbcommon0 \
    libxcomposite1 \
    libxdamage1 \
    libxfixes3 \
    libxrandr2 \
    libgbm1 \
    libasound2 \
    libpango-1.0-0 \
    libcairo2 \
    libx11-6 \
    libxcb1 \
    libxext6 \
    libxi6 \
    libxtst6 \
    && rm -rf /var/lib/apt/lists/*

# yt-dlp standalone binary — el asset `yt-dlp` es un zipapp que requiere
# python3 (no existe en node:slim); `yt-dlp_linux` es el binario PyInstaller.
RUN curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux \
    -o /usr/local/bin/yt-dlp && chmod a+rx /usr/local/bin/yt-dlp

WORKDIR /app

# Production deps only (postinstall no-ops: remotion/ no está en la imagen)
COPY package*.json ./
COPY scripts/postinstall-remotion.mjs scripts/
RUN npm ci --omit=dev

# Compiled output from builder
COPY --from=builder /app/dist/ dist/

# Remotion: deps + chrome-headless-shell para `npx remotion render`
# (MomentVideoV/H — videos motion-only de clip_render_jobs kind='motion').
COPY remotion/package*.json remotion/
WORKDIR /app/remotion
RUN npm ci --omit=dev
WORKDIR /app
COPY remotion/src remotion/src
COPY remotion/public remotion/public
COPY remotion/tsconfig.json remotion/
RUN cd remotion && npx remotion browser ensure

# Drizzle migrations
COPY --from=builder /app/drizzle/ drizzle/

# Static assets
COPY public/ public/
COPY fonts/ fonts/

# Fuentes TTF: clipSubtitleService las referencia vía ffmpeg `fontsdir=`
# y fontService las resuelve con <root>/fonts — REQUERIDAS en runtime.
COPY fonts/ fonts/

# NO se copia remotion/: render Remotion es opt-in local (ver nota arriba).

RUN mkdir -p output uploads data/raw

ENV NODE_ENV=production

EXPOSE 10000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD curl -f http://localhost:${PORT:-10000}/api/health || exit 1

CMD ["node", "dist/server/index.js"]
