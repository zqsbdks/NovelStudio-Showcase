# Cloud Run / Antigravity Apps Showcase container for NovelStudio-Showcase
# Zero external npm dependencies; runs in isolated Cloud Showcase mode (built-in SSE demo,
# SSRF protection, and local host subprocess routes disabled).

FROM node:22-slim

ENV NODE_ENV=production \
    CLOUD_SHOWCASE=1 \
    HOST=0.0.0.0 \
    PORT=8080 \
    DATA_DIR=/tmp/novelstudio_data

WORKDIR /app

COPY app ./app

RUN chown -R node:node /app
USER node

WORKDIR /app/app
EXPOSE 8080

CMD ["node", "server.js"]
