# -------- STAGE 1: build --------
FROM node:20-slim AS build

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src

# Compila TypeScript -> dist/
RUN npm run build


# -------- STAGE 2: runtime --------
FROM node:20-slim

WORKDIR /app

# Buenas prácticas
ENV NODE_ENV=production
# Región por defecto (puedes cambiarla en docker run con -e AWS_REGION=...)
ENV AWS_REGION=eu-central-1
# Puerto del servicio (puedes override con -e PORT=...)
ENV PORT=8080

# Copia solo prod deps
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev

# Copia el build ya compilado
COPY --from=build /app/dist ./dist

# Seguridad básica: corre como 'node'
USER node

EXPOSE 8080

# Healthcheck simple
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT||8080) + '/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/server.js"]
