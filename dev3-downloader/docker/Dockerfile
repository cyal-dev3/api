FROM node:24-alpine AS base
WORKDIR /app

FROM base AS builder
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM base AS deps
COPY package*.json ./
RUN npm ci --omit=dev

# yt-dlp goes stale quickly: sites change and old versions stop working. Raise this often.
# The "default" extra brings the YouTube challenge solver, which runs on this image's Node.
FROM base AS ytdlp
ARG YTDLP_VERSION=2026.12.12
RUN apk add --no-cache python3 \
    && python3 -m venv /opt/yt-dlp \
    && /opt/yt-dlp/bin/pip install --no-cache-dir "yt-dlp[default]==${YTDLP_VERSION}" \
    && /opt/yt-dlp/bin/pip uninstall -y pip

# What changes most goes last, so a code change only rebuilds the final layer.
FROM base AS production
ENV NODE_ENV=production
# npm and SQLite are only liabilities here: nothing runs the first, and yt-dlp uses the second
# just to read the cookies of a browser. SQLite has open vulnerabilities without a fix.
RUN apk upgrade --no-cache \
    && apk add --no-cache python3 \
    && rm -rf /usr/lib/libsqlite3.so* \
        /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /opt/yarn* \
    && ln -s /opt/yt-dlp/bin/yt-dlp /usr/local/bin/yt-dlp \
    && mkdir cookies
COPY --from=ytdlp /opt/yt-dlp /opt/yt-dlp
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY --from=builder /app/dist ./dist

USER node

EXPOSE 3000

CMD ["node", "dist/app.js"]
