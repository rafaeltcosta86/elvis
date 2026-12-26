FROM node:22-alpine

# git e ssh: espelho do cofre para o repositório privado do Claude Duet (issue #115)
RUN apk add --no-cache openssl git openssh-client

WORKDIR /app

COPY pnpm-lock.yaml ./
RUN npm install -g pnpm@9.0.0

COPY . .

RUN pnpm install --frozen-lockfile

RUN cd /app/apps/api && node_modules/.bin/prisma generate

RUN pnpm --filter @elvis/shared build

WORKDIR /app/apps/worker

RUN pnpm build

CMD ["pnpm", "start"]
