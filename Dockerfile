FROM docker.io/library/node:26-slim

ENV NODE_ENV=production PORT=3000 DB_PATH=/data/thoughts.db TZ=UTC
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY auth.js db.js render.js server.js ./
COPY public ./public

RUN mkdir /data && chown node:node /data
VOLUME /data

USER node
EXPOSE 3000
CMD ["node", "server.js"]
