FROM node:22-alpine

ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    DATA_DIR=/data

WORKDIR /app

# No npm dependencies: only package.json, src and public are needed.
COPY package.json ./
COPY src ./src
COPY public ./public

# /data is the bind-mounted state directory (config.json, secrets.json, state.json).
# The built-in "node" user (uid 1000) owns it; on Docker Desktop (WSL2) bind mounts are writable by it.
RUN mkdir -p /data && chown -R node:node /data /app
USER node

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
