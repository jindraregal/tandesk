# Tandesk control plane: MCP server + PWA + Docker orchestration in one Node process.
# The desktop image's build context (desktop/) ships inside, so the server can
# build it through the Docker API on first boot — no registry needed.
FROM node:24-slim
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server/src ./src
COPY ui /app/ui
COPY desktop /app/desktop
ENV NODE_ENV=production DATA_DIR=/state/data PORT=8080 NODE_NO_WARNINGS=1
EXPOSE 8080
VOLUME /state
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/main.ts"]
