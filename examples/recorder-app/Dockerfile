FROM node:20-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY *.mjs ./
ENV NODE_ENV=production
USER node
CMD ["node", "server.mjs"]
