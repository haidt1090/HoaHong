FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY server.mjs catalog-excel.mjs style.css asset-lookup.js catalog-filters.js notifications.js ./
RUN install -d -o node -g node /data
USER node
EXPOSE 8000
CMD ["node", "server.mjs"]
