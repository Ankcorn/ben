FROM node:lts-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src/ src/
RUN npm run build

FROM node:lts-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist/ dist/
COPY prompts/ prompts/
COPY MEMORY.md ./

ENV NODE_ENV=production
VOLUME /app/workspace
EXPOSE 3000

CMD ["node", "dist/index.js"]
