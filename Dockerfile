ARG NODE_VERSION=22
FROM node:${NODE_VERSION}-alpine
WORKDIR /app
RUN apk add --no-cache openssl && mkdir -p state/tls && chown node:node state/tls && chmod 700 state/tls
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY server.js direct-tls.js ip-limits.js daily.js status.js admin.js admin.html ./
COPY deploy/relay-notices.js ./deploy/
USER node
ENV BIND=0.0.0.0
EXPOSE 8787
CMD ["node", "server.js"]
