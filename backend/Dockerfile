FROM node:22-slim

WORKDIR /app

# Tạo sẵn thư mục uploads & backup tạm thuộc quyền user non-root `node`
RUN mkdir -p /app/uploads /tmp/mychat-backups && chown -R node:node /app /tmp/mychat-backups

COPY --chown=node:node package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --chown=node:node src ./src
COPY --chown=node:node scripts ./scripts

ENV NODE_ENV=production
ENV PORT=3000

USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["npm", "start"]
