# ClipForge Studio — API + dashboard in one image.
# ffmpeg comes from the Debian base image; no static build is needed.
FROM node:22-bookworm-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/dashboard/package.json apps/dashboard/
COPY apps/desktop/package.json apps/desktop/
RUN npm ci --no-audit --no-fund

COPY apps/api apps/api
COPY apps/dashboard apps/dashboard
RUN npm -w @clipforge/dashboard run build

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg python3 python3-pip curl ca-certificates \
 && pip3 install --no-cache-dir --break-system-packages yt-dlp \
 && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/dashboard/package.json apps/dashboard/
COPY apps/desktop/package.json apps/desktop/
RUN npm ci --omit=dev --no-audit --no-fund --workspace @clipforge/api --include-workspace-root

COPY apps/api apps/api
COPY --from=build /app/apps/dashboard/dist apps/dashboard/dist

RUN mkdir -p /app/data
VOLUME ["/app/data"]
EXPOSE 4318

CMD ["node", "--disable-warning=ExperimentalWarning", "--experimental-strip-types", "apps/api/src/index.ts"]
