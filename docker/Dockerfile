# Build stage
FROM node:18-alpine3.18 AS deps

WORKDIR /app

# Install dependencies needed for node-gyp
RUN apk add --no-cache libc6-compat

# Copy package files and npm config
COPY package*.json .npmrc ./
COPY prisma ./prisma/

# Install all dependencies (including dev for build)
RUN npm ci

# Builder stage
FROM node:18-alpine3.18 AS builder

WORKDIR /app

# Copy dependencies from deps stage
COPY --from=deps /app/node_modules ./node_modules
COPY . .

# Generate Prisma client
RUN npx prisma generate

# Set environment variables for build
ENV NEXT_TELEMETRY_DISABLED=1
ENV NODE_ENV=production

# Build arguments for build-time env vars (optional)
ARG DATABASE_URL=""
ARG NEXTAUTH_SECRET="build-time-secret"
ARG NEXTAUTH_URL="http://localhost:3000"

# Build the application
RUN npm run build

# ----------------------------------------------------------------------------
# Worker stage — processo BullMQ standalone (email, automation, cron).
# Parte dal builder perché tsx deve eseguire i sorgenti TypeScript e ha
# bisogno di node_modules completi + Prisma client già generato.
# NOTA: lo stage runner DEVE restare l'ultimo del file (default build target).
FROM builder AS worker

WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

# Utente non-root dedicato (stessi uid/gid dello stage runner per coerenza)
RUN addgroup --system --gid 1001 nodejs \
  && adduser --system --uid 1001 nextjs

USER nextjs

# Nessuna porta esposta: il worker consuma solo code BullMQ via Redis
CMD ["node_modules/.bin/tsx", "scripts/start-workers.ts"]

# Production stage
FROM node:18-alpine3.18 AS runner

WORKDIR /app

# Set environment
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

# Create non-root user
RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 nextjs

# Copy public folder. --chown è essenziale: senza, la cartella resta di
# proprietà di root mentre il processo gira come nextjs (USER sotto) — ogni
# upload materiali finirebbe in EACCES anche con il volume montato.
COPY --from=builder --chown=nextjs:nodejs /app/public ./public

# Garantisce che public/uploads esista con il proprietario giusto PRIMA che
# Docker ci monti sopra il volume nominato (uploads_data in docker-compose):
# un volume nominato creato per la prima volta eredita permessi/contenuto
# della directory immagine sottostante, quindi deve già essere di nextjs.
RUN mkdir -p ./public/uploads && chown -R nextjs:nodejs ./public/uploads

# Copy standalone build
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static

# Copy blog content for runtime fs reads
COPY --from=builder /app/content ./content

# Copy Prisma files for migrations (including CLI)
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder /app/node_modules/@prisma ./node_modules/@prisma
COPY --from=builder /app/node_modules/prisma ./node_modules/prisma

# Copy ops scripts (create-superadmin.mjs etc.) runnable with plain node.
# bcryptjs is needed by create-superadmin.mjs: Next bundles it into the server
# chunks, so the standalone node_modules does not include it (zero sub-deps).
COPY --from=builder /app/scripts ./scripts
COPY --from=builder /app/node_modules/bcryptjs ./node_modules/bcryptjs

# Remove unnecessary tools that could be used by attackers
# No wget, curl, or shell download tools in production
RUN apk --no-cache del wget 2>/dev/null; true

USER nextjs

EXPOSE 3000

ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

# Health check using node instead of curl (curl removed for security).
# 127.0.0.1 esplicito: "localhost" può risolvere su ::1 (IPv6) mentre Next
# ascolta solo su IPv4 -> ECONNREFUSED e container sempre "unhealthy" pur
# funzionando (osservato in produzione: 219.232 fallimenti consecutivi).
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
  CMD node -e "const http = require('http'); const req = http.get('http://127.0.0.1:3000/api/health', (res) => { process.exit(res.statusCode === 200 ? 0 : 1); }); req.on('error', () => process.exit(1)); req.setTimeout(5000, () => { req.destroy(); process.exit(1); });"

CMD ["node", "server.js"]
