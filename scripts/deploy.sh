#!/usr/bin/env bash
# deploy.sh — Build, migrate, and start prod services
# Usage: ./scripts/deploy.sh [--skip-build]
# Saída 3: tudo subiu, mas o smoke test reprovou alguma rota (veja as linhas FAIL).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"
COMPOSE="docker compose -f $PROJECT_ROOT/docker-compose.prod.yml --env-file $PROJECT_ROOT/.env.prod"

# Um deploy por vez, manual ou pelo GitHub Actions (scripts/deploy-remote.sh já segura a trava).
if [[ "${ELVIS_DEPLOY_LOCKED:-}" != "1" ]] && command -v flock > /dev/null; then
  exec 9>"${ELVIS_DEPLOY_LOCK:-/run/lock/elvis-deploy.lock}"
  if ! flock -n 9; then
    echo "❌ Outro deploy está rodando. Tente de novo quando ele terminar." >&2
    exit 75
  fi
fi

SKIP_BUILD=false
for arg in "$@"; do
  [[ "$arg" == "--skip-build" ]] && SKIP_BUILD=true
done

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Starting Elvis deploy"

if [[ "$SKIP_BUILD" == false ]]; then
  echo "--- Building images ---"
  $COMPOSE build --no-cache api worker baileys obsidian
fi

echo "--- Starting infrastructure ---"
$COMPOSE up -d postgres redis
echo "--- Waiting for postgres to be healthy ---"
until $COMPOSE exec -T postgres pg_isready -U "${POSTGRES_USER:-postgres}" > /dev/null 2>&1; do
  sleep 2
done

echo "--- Running database migrations ---"
$COMPOSE run --rm api sh -c "cd /app && node_modules/.bin/prisma migrate deploy"

echo "--- Starting all services ---"
$COMPOSE up -d
# O Caddyfile é montado como arquivo: o git pull troca o arquivo e o container continua vendo o antigo.
# Reiniciar o Caddy faz ele ler o Caddyfile e as páginas de infra/site atuais (segundos fora do ar).
$COMPOSE restart caddy

echo "--- Waiting for API to respond ---"
sleep 5
# A API só escuta em 127.0.0.1:3000 no VPS; o Caddy expõe publicamente apenas /health.
SMOKE_OK=true
"$SCRIPT_DIR/smoke-test.sh" "http://127.0.0.1:3000" || SMOKE_OK=false

DOMAIN="$(grep -E '^ELVIS_DOMAIN=' "$PROJECT_ROOT/.env.prod" | cut -d= -f2- | tr -d '"' | tr -d "'" || true)"
if [[ -n "$DOMAIN" ]]; then
  echo "--- Checking public HTTPS (Caddy) ---"
  if curl -fsS --max-time 15 "https://$DOMAIN/health" > /dev/null; then
    echo "PASS [public health] https://$DOMAIN/health"
  else
    echo "WARN [public health] https://$DOMAIN/health não respondeu (o certificado pode levar 1-2 min na primeira vez; confira o DNS e: docker compose -f docker-compose.prod.yml logs caddy)"
  fi
fi

if [[ "$SMOKE_OK" == false ]]; then
  echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Deploy complete, mas o smoke test reprovou (linhas FAIL acima)"
  exit 3
fi

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Deploy complete"
