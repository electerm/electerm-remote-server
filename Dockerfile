ARG NODE_VERSION=22
FROM node:${NODE_VERSION}-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY server.js ip-limits.js daily.js status.js admin.js admin.html ./
COPY deploy/relay-notices.js ./deploy/
USER node
ENV BIND=0.0.0.0
EXPOSE 8787
CMD ["node", "server.js"]
