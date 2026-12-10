FROM node:22-bookworm

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=4000

COPY package*.json ./
RUN npm ci --omit=dev && npx playwright install --with-deps chromium

COPY . .

EXPOSE 4000
CMD ["npm", "start"]
