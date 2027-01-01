FROM node:24-bookworm-slim

# The app's first-boot seed draws covers/avatars with Python PIL and
# generates demo audio/video with ffmpeg. Installs and copies are split
# into smaller layers: Cloudflare's registry kept dropping the single
# giant layer upload mid-send (Jan 1, 2027, four failed builds).
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 python3-pil \
  && rm -rf /var/lib/apt/lists/*
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg \
  && rm -rf /var/lib/apt/lists/*
RUN apt-get update \
  && apt-get install -y --no-install-recommends fonts-liberation fonts-dejavu-core \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm install --omit=dev

COPY *-data*.js cover-art-chunk-*.js ./
COPY public/audio ./public/audio
COPY public/awards ./public/awards
COPY public/icons ./public/icons
COPY public/hero.mp4 public/hero-poster.jpg public/manifest.webmanifest public/sw.js public/apple-touch-icon.png ./public/
COPY cover-art-src ./cover-art-src
COPY tools ./tools
COPY cloudflare ./cloudflare
COPY analyze.js charts.js config.js cover-art.js db.js judge.js judge2.js restore-db.js seed.js server.js sharecard.js storage.js throwback.html wrangler.production.jsonc wrangler.staging.jsonc render.yaml README.md ./

EXPOSE 8077

# Icons are drawn fresh (they are not in git) before serving. The seed
# is NOT run here: server.js restores the record book from storage
# first and only seeds when no book exists anywhere — running the seed
# in the start command rebuilt the demo catalogue on EVERY container
# start and wiped artists' profiles and songs on every deploy (owner
# report, Nov 1, 2026; root-caused the same evening).
CMD ["sh", "-c", "python3 tools/gen_icons.py && cp -f public/icons/apple-touch-icon.png public/apple-touch-icon.png; node --max-old-space-size=384 server.js"]
