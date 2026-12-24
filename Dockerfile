FROM node:22-alpine
WORKDIR /app
COPY package.json proxy.mjs ./
COPY src ./src
EXPOSE 3050
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget --spider http://127.0.0.1:3050/health || exit 1
CMD ["node", "proxy.mjs"]
