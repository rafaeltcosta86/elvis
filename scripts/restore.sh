#!/usr/bin/env bash
# restore.sh — Restore a Postgres backup
# Usage: ./scripts/restore.sh backups/elvis_20260320_030000.dump [--yes]
#
# Apaga e recria o banco de produção. Pare api e worker antes (ver infra/OPERATIONS.md).
# Como o backup.sh, não faz `source` do .env.prod: usuário e banco vêm do container.

set -euo pipefail

DUMP_FILE=""
ASSUME_YES=false
for arg in "$@"; do
  case "$arg" in
    --yes) ASSUME_YES=true ;;
    *) DUMP_FILE="$arg" ;;
  esac
done

if [[ -z "$DUMP_FILE" ]]; then
  echo "Usage: $0 <dump_file> [--yes]"
  exit 1
fi

if [[ ! -f "$DUMP_FILE" ]]; then
  echo "Error: dump file not found: $DUMP_FILE"
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"
COMPOSE_FILE="$PROJECT_ROOT/docker-compose.prod.yml"
ENV_FILE="$PROJECT_ROOT/.env.prod"

log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*"; }

compose() {
  local args=(-f "$COMPOSE_FILE")
  [[ -f "$ENV_FILE" ]] && args+=(--env-file "$ENV_FILE")
  docker compose "${args[@]}" "$@"
}

POSTGRES_DB="$(compose exec -T postgres sh -c 'printf %s "$POSTGRES_DB"' < /dev/null)"

# Confere o dump ANTES de apagar qualquer coisa
if ! compose exec -T postgres pg_restore --list < "$DUMP_FILE" > /dev/null; then
  log "ERRO: $DUMP_FILE não é um dump válido; nada foi alterado"
  exit 1
fi

if [[ "$ASSUME_YES" != true ]]; then
  read -r -p "Isso APAGA o banco '$POSTGRES_DB' e restaura $DUMP_FILE. Digite o nome do banco para confirmar: " ANSWER || ANSWER=""
  if [[ "$ANSWER" != "$POSTGRES_DB" ]]; then
    echo "Cancelado."
    exit 1
  fi
fi

log "Restoring $DUMP_FILE → $POSTGRES_DB"

# Drop and recreate DB (conectado ao banco "postgres", não ao que vai ser apagado), then restore
compose exec -T postgres sh -c \
  'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres -c "DROP DATABASE IF EXISTS \"$POSTGRES_DB\";"' < /dev/null
compose exec -T postgres sh -c \
  'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres -c "CREATE DATABASE \"$POSTGRES_DB\";"' < /dev/null

compose exec -T postgres sh -c 'exec pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < "$DUMP_FILE"

log "Restore complete"
