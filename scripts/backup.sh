#!/usr/bin/env bash
# backup.sh — Postgres daily backup with 7-day retention
# Usage: ./scripts/backup.sh
# Agendamento (VPS): sudo ./scripts/install-backup-cron.sh  (03:00 UTC, log em /var/log/elvis-backup.log)
#
# Não lê o .env.prod com `source`: o arquivo segue o formato dotenv do Docker
# (valores com espaço sem aspas, comentários no fim da linha), que o bash
# interpreta como comandos — era isso que quebrava o script. O usuário e o banco
# vêm do próprio container postgres (POSTGRES_USER/POSTGRES_DB), e o .env.prod
# só é passado ao `docker compose --env-file`, como no deploy.sh.

set -euo pipefail
umask 077 # o dump tem dados pessoais: só o dono do arquivo lê

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"
COMPOSE_FILE="$PROJECT_ROOT/docker-compose.prod.yml"
ENV_FILE="$PROJECT_ROOT/.env.prod"
BACKUP_DIR="${BACKUP_DIR:-$PROJECT_ROOT/backups}"
RETENTION_DAYS="${RETENTION_DAYS:-7}"
DATE="$(date -u +%Y%m%d_%H%M%S)"
BACKUP_FILE="$BACKUP_DIR/elvis_$DATE.dump"
TMP_FILE="$BACKUP_FILE.partial"

log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*"; }

compose() {
  local args=(-f "$COMPOSE_FILE")
  [[ -f "$ENV_FILE" ]] && args+=(--env-file "$ENV_FILE")
  docker compose "${args[@]}" "$@"
}

mkdir -p "$BACKUP_DIR"

# Evita dois backups ao mesmo tempo (cron + execução manual)
exec 9> "$BACKUP_DIR/.backup.lock"
if ! flock -n 9; then
  log "ERRO: outro backup já está rodando"
  exit 1
fi

trap 'rm -f "$TMP_FILE"' EXIT

log "Starting backup → $BACKUP_FILE"

# pg_dump dentro do container; as variáveis em aspas simples são expandidas lá dentro
compose exec -T postgres sh -c 'exec pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' < /dev/null > "$TMP_FILE"

# Só conta como backup se o arquivo não estiver vazio e o pg_restore conseguir lê-lo
if [[ ! -s "$TMP_FILE" ]]; then
  log "ERRO: dump vazio"
  exit 1
fi
if ! compose exec -T postgres pg_restore --list < "$TMP_FILE" > /dev/null; then
  log "ERRO: dump ilegível pelo pg_restore"
  exit 1
fi

mv "$TMP_FILE" "$BACKUP_FILE"
SIZE=$(du -sh "$BACKUP_FILE" | cut -f1)
log "Backup done: $BACKUP_FILE ($SIZE)"

# Retenção, só depois de um backup bom: apaga dumps com RETENTION_DAYS dias ou mais
# (com o padrão 7 e um dump por dia, ficam os 7 mais recentes).
find "$BACKUP_DIR" -maxdepth 1 -type f -name 'elvis_*.dump' -mtime +"$((RETENTION_DAYS - 1))" -delete
find "$BACKUP_DIR" -maxdepth 1 -type f -name 'elvis_*.dump.partial' -mmin +60 -delete
COUNT=$(find "$BACKUP_DIR" -maxdepth 1 -type f -name 'elvis_*.dump' | wc -l)
log "Old backups pruned (>= $RETENTION_DAYS days); $COUNT dump(s) kept"
