FROM node:22-alpine AS builder

WORKDIR /app

# Upgrade Alpine base OS packages for CVE fixes and install native deps for Sharp, better-sqlite3, and ffmpeg
RUN apk upgrade --no-cache && apk add --no-cache python3 make g++ vips-dev ffmpeg

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

RUN mkdir -p /app/data

EXPOSE 3000

ENV NODE_ENV=production
ENV PORT=3000

CMD ["node", "src/server.js"]
