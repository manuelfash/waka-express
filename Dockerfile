FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server.js app.js index.html styles.css runtime-config.js ./
COPY assets ./assets
COPY db ./db
COPY lib ./lib
COPY scripts ./scripts

ENV NODE_ENV=production
CMD ["sh", "-c", "npm run db:migrate && npm run db:create-admin && npm start"]
