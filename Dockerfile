FROM node:20-alpine

WORKDIR /app

COPY package.json ./
RUN npm install --production

COPY server.js ./

# Feedback data volume (persists across container rebuilds)
RUN mkdir -p /app/data/feedback
VOLUME ["/app/data/feedback"]

ENV PORT=3000
ENV DATA_DIR=/app/data/feedback

EXPOSE 3000

CMD ["node", "server.js"]
