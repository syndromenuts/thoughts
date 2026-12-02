FROM docker.io/library/node:26-slim

ENV NODE_ENV=production PORT=3000 DB_PATH=/data/thoughts.db TZ=UTC MODELS_PATH=/app/models
WORKDIR /app

# The transcription runtime ships binaries for every platform, plus a GPU
# library the CPU never uses. Only this platform's CPU library is kept.
COPY package.json package-lock.json ./
RUN ONNXRUNTIME_NODE_INSTALL=skip npm ci --omit=dev && npm cache clean --force \
 && ort=node_modules/onnxruntime-node/bin/napi-v6 \
 && find "$ort" -mindepth 2 -maxdepth 2 ! -path "$ort/linux/$(node -p process.arch)" -exec rm -rf {} + \
 && find "$ort" -name 'libonnxruntime_providers_*' -delete \
 && rm -rf node_modules/onnxruntime-web

# The speech model is part of the image, so the server never downloads anything.
ARG WHISPER_MODEL=onnx-community/whisper-base_timestamped
ENV WHISPER_MODEL=$WHISPER_MODEL
COPY transcribe.js ./
RUN node transcribe.js --download

COPY auth.js db.js render.js server.js ./
COPY public ./public

RUN mkdir /data && chown node:node /data
VOLUME /data

USER node
EXPOSE 3000
CMD ["node", "server.js"]
