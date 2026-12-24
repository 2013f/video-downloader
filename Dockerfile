# syntax=docker/dockerfile:1
ARG NODE_IMAGE=node:22-bookworm-slim
FROM ${NODE_IMAGE}

ARG TARGETARCH
ARG YTDLP_VERSION=2026.12.12

ENV NODE_ENV=production \
    PORT=3000 \
    DOWNLOAD_DIR=/var/lib/video-downloader/tmp \
    TMPDIR=/var/lib/video-downloader/tmp \
    PYTHONUNBUFFERED=1

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl ffmpeg tini \
    && case "${TARGETARCH}" in \
         arm64) YTDLP_ASSET=yt-dlp_linux_aarch64 ;; \
         amd64) YTDLP_ASSET=yt-dlp_linux ;; \
         *) echo "Unsupported build architecture: ${TARGETARCH}" >&2; exit 1 ;; \
       esac \
    && curl --fail --location --retry 3 --silent --show-error \
       "https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}/${YTDLP_ASSET}" \
       --output "/tmp/${YTDLP_ASSET}" \
    && curl --fail --location --retry 3 --silent --show-error \
       "https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}/SHA2-256SUMS" \
       --output /tmp/yt-dlp.SHA2-256SUMS \
    && cd /tmp \
    && grep -E "  ${YTDLP_ASSET}$" yt-dlp.SHA2-256SUMS | sha256sum --check --status \
    && mv "/tmp/${YTDLP_ASSET}" /usr/local/bin/yt-dlp \
    && rm /tmp/yt-dlp.SHA2-256SUMS \
    && chmod 0755 /usr/local/bin/yt-dlp \
    && yt-dlp --version \
    && ffmpeg -version >/dev/null \
    && mkdir -p /app /var/lib/video-downloader/tmp \
    && chown -R node:node /app /var/lib/video-downloader \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --chown=node:node package.json package-lock.json ./
USER node
RUN npm ci --omit=dev --ignore-scripts
COPY --chown=node:node server.js ./server.js
COPY --chown=node:node public ./public

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "const p=process.env.PORT||3000;fetch('http://127.0.0.1:'+p+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server.js"]
