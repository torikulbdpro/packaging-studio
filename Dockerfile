FROM node:20-alpine
WORKDIR /app
COPY package.json ./
COPY server.js auth.js store.js ./
COPY public ./public
ENV NODE_ENV=production
EXPOSE 10000
CMD ["node", "server.js"]
