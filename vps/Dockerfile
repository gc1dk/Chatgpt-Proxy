# AI Gateway — VPS image.
# The Playwright browser version is installed from the project's own lockfile,
# so the image never mismatches the npm package.

FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    PORT=3000 \
    HOST=0.0.0.0

WORKDIR /app

# Install JS dependencies first so source edits do not invalidate this layer.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# Install Chromium plus the Linux libraries it needs. Done as root, then the
# browser directory is left world-readable for the unprivileged runtime user.
RUN npx playwright install --with-deps chromium \
    && chmod -R a+rX /ms-playwright \
    && rm -rf /var/lib/apt/lists/*

COPY . .

# Persistent state lives on the /data volume: browser profile, chats, usage.
RUN mkdir -p /data/profile && chown -R node:node /app /data

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=10s --start-period=120s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
