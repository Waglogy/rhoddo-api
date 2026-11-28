# ── Build stage ──
FROM node:20-alpine AS builder

WORKDIR /app

COPY package*.json ./
COPY prisma ./prisma/

RUN npm ci
RUN npx prisma generate

COPY tsconfig.json ./
COPY src ./src/

RUN npm run build

# ── Production stage ──
FROM node:20-alpine

WORKDIR /app

# Turns off every development shortcut (the OTP test bypass, printing codes to the log,
# local CORS addresses) and makes the API refuse to start without JWT_SECRET.
ENV NODE_ENV=production

COPY package*.json ./
COPY prisma ./prisma/

RUN npm ci --omit=dev
RUN npx prisma generate

COPY --from=builder /app/dist ./dist

# Uploads directory
RUN mkdir -p /app/uploads /app/private-uploads

EXPOSE 4001

# The deploy workflow updates the database before starting this, so a refused
# update never takes the running API down.
CMD ["node", "dist/index.js"]
