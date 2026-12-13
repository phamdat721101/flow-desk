# Live ingest daemon for Vercel (see vercel.json "daemons"). No inbound traffic; publishes to Redis.
# Provider keys arrive as runtime env vars, never as build args or files in the image.
FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
COPY src ./src
COPY config ./config
USER node
CMD ["node", "src/daemon.mjs"]
