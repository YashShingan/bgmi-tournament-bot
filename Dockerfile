FROM node:20-alpine

RUN apk add --no-cache font-dejavu

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev

COPY schema.sql ./
COPY src ./src

ENV NODE_ENV=production

CMD ["npm", "start"]
