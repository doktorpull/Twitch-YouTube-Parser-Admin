FROM node:22-bookworm-slim

ENV NODE_ENV=production

# Install ffmpeg and yt-dlp for Twitch VOD downloading and FTP direct streaming
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    ffmpeg \
    python3 \
    python3-pip \
  && pip3 install --break-system-packages --no-cache-dir -U yt-dlp \
  && apt-get clean \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json bun.lock* package-lock.json* ./
RUN npm install --no-audit --no-fund --legacy-peer-deps

COPY . .
RUN npm run build && npm prune --omit=dev --legacy-peer-deps

RUN mkdir -p /app/data /app/storage/videos /app/.server-secrets

EXPOSE 3000

CMD ["node", "server.ts"]
