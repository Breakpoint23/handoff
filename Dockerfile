FROM node:22-alpine

LABEL org.opencontainers.image.title="Handoff v2" \
      org.opencontainers.image.description="PostgreSQL-backed AI agent workbench, issue tracker, and live streaming chat hub" \
      org.opencontainers.image.source="https://github.com/Breakpoint23/handoff"

WORKDIR /app

# Install production dependencies first for better layer caching
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy application source
COPY src ./src
COPY public ./public
COPY bin ./bin

ENV NODE_ENV=production
ENV HANDOFF_HOST=0.0.0.0
ENV HANDOFF_PORT=3456

EXPOSE 3456

USER node

HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=5 \
  CMD wget -qO- http://127.0.0.1:3456/api/health || exit 1

CMD ["node", "src/server.js"]
