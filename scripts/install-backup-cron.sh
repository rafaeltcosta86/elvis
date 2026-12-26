#!/usr/bin/env bash
# install-backup-cron.sh — Agenda o backup diário do Postgres na VPS (idempotente)
# Usage: sudo ./scripts/install-backup-cron.sh [--uninstall]
#
# Cria /etc/cron.d/elvis-backup (todo dia às 03:00 UTC, log em /var/log/elvis-backup.log)
# e /etc/logrotate.d/elvis-backup (log semanal, 8 semanas). Rodar de novo só reescreve
# os mesmos arquivos. A retenção de 7 dias dos dumps fica no próprio backup.sh.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"
CRON_FILE=/etc/cron.d/elvis-backup
LOGROTATE_FILE=/etc/logrotate.d/elvis-backup
LOG_FILE=/var/log/elvis-backup.log

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "Rode como root: sudo $0 $*"
  exit 1
fi

if [[ "${1:-}" == "--uninstall" ]]; then
  rm -f "$CRON_FILE" "$LOGROTATE_FILE"
  echo "Agendamento removido ($CRON_FILE, $LOGROTATE_FILE). Os dumps em $PROJECT_ROOT/backups ficaram."
  exit 0
fi

if [[ ! -f "$PROJECT_ROOT/docker-compose.prod.yml" ]]; then
  echo "ERRO: $PROJECT_ROOT/docker-compose.prod.yml não encontrado"
  exit 1
fi

chmod +x "$SCRIPT_DIR/backup.sh"

# Arquivos em /etc/cron.d com nome sem ponto, dono root e modo 644 (exigências do cron)
TMP="$(mktemp)"
cat > "$TMP" <<EOF
# Instalado por $PROJECT_ROOT/scripts/install-backup-cron.sh — não editar à mão.
# Backup diário do Postgres do Elvis às 03:00 UTC (retenção de 7 dias no backup.sh).
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
0 3 * * * root $PROJECT_ROOT/scripts/backup.sh >> $LOG_FILE 2>&1
EOF
install -m 644 -o root -g root "$TMP" "$CRON_FILE"
rm -f "$TMP"

touch "$LOG_FILE"
chmod 640 "$LOG_FILE"

if [[ -d /etc/logrotate.d ]]; then
  cat > "$LOGROTATE_FILE" <<EOF
$LOG_FILE {
  weekly
  rotate 8
  compress
  missingok
  notifempty
}
EOF
  chmod 644 "$LOGROTATE_FILE"
fi

echo "OK: $CRON_FILE"
grep -v "^#" "$CRON_FILE"

# Avisos (não impedem a instalação)
if [[ "$(date +%z)" != "+0000" ]]; then
  echo "AVISO: o relógio da VPS não está em UTC ($(date +%Z)); o backup roda às 03:00 nesse fuso."
fi
if ! pgrep -x cron > /dev/null && ! pgrep -x crond > /dev/null; then
  echo "AVISO: o serviço cron não parece estar rodando. Ubuntu/Debian: apt install cron && systemctl enable --now cron"
fi
if grep -q 'scripts/backup.sh' <<< "$(crontab -l 2> /dev/null || true)"; then
  echo "AVISO: o crontab do root também chama backup.sh; remova essa linha (crontab -e) para não rodar duas vezes."
fi
if ! command -v flock > /dev/null; then
  echo "AVISO: 'flock' não encontrado (pacote util-linux); o backup.sh precisa dele."
fi

echo "Teste agora com: $PROJECT_ROOT/scripts/backup.sh && ls -lh $PROJECT_ROOT/backups"
