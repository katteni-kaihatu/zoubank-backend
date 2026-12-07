FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npx prisma generate
RUN npm run build && npm prune --omit=dev --ignore-scripts
CMD ["npm", "run", "start:prod"]
