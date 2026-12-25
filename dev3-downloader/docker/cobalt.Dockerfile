# Cobalt plus the security fixes that its published image does not have yet. When a newer image
# has them, point docker-compose.yml back to it and delete this file.
FROM ghcr.io/imputnet/cobalt:11.7.1

USER root

# Cobalt bundles an FFmpeg from 2024, which is what reads files from strangers.
RUN apk upgrade --no-cache \
    && apk add --no-cache ffmpeg \
    && rm /app/node_modules/.pnpm/ffmpeg-static@*/node_modules/ffmpeg-static/ffmpeg
ENV FFMPEG_BIN=/usr/bin/ffmpeg

# Patched releases with the same API. A package that is no longer there fails the build.
RUN set -e; cd /tmp; \
    for package in body-parser@1.20.9 ip-address@10.7.8 nanoid@5.1.16 proxy-addr@2.0.8 \
                   qs@6.17.2 undici@6.29.2 zod@4.6.7; do \
        name="${package%@*}"; \
        dir="$(echo /app/node_modules/.pnpm/"$name"@*/node_modules/"$name")"; \
        test -d "$dir"; \
        tarball="$(npm pack --silent "$package")"; \
        rm -rf "$dir"; mkdir "$dir"; \
        tar -xzf "$tarball" --strip-components=1 -C "$dir"; \
        rm "$tarball"; \
    done; \
    rm -rf /root/.npm /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /opt/yarn*

USER node
