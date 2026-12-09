# One image for every Fineract-Mod process (operations.md "Images", ADR-011; S12).
#
#   PROCESS_TYPE=api | worker | clock | channel-api | report-worker   (default api)
#   DEPLOYMENT_PROFILE=lender | treasury | bank                       (default lender)
#
# channel-api and report-worker start only under the bank profile (src/config/profiles.ts).
# Migrations run as a pre-deploy job from the same image: node dist/platform/db/cli.js

# ---- Build ----
FROM node:24-alpine AS builder

WORKDIR /usr/src/app

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build

# ---- Production ----
FROM node:24-alpine AS runner

ENV NODE_ENV=production \
    PROCESS_TYPE=api \
    DEPLOYMENT_PROFILE=lender

WORKDIR /usr/src/app

# Production deps only
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Built output only (no source or devDependencies)
COPY --from=builder /usr/src/app/dist ./dist
# SQL migrations, run with: node dist/platform/db/cli.js (resolved relative to dist/platform/db)
COPY --from=builder /usr/src/app/db ./db

# Run as the unprivileged user the base image provides.
USER node

EXPOSE 8080 8081

# Per process type: HTTP liveness for api and channel-api, process presence for the others.
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 CMD ["node", "dist/healthcheck.js"]

CMD [ "node", "dist/main.js" ]
