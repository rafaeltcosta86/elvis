#!/bin/sh
# Serviço `obsidian` (issue #115): mantém o cofre sincronizado em /vault.
#
#   run (padrão)   aplica a configuração e sincroniza em laço, gravando a hora da última
#                  sincronização bem-sucedida em $SYNC_STATE_DIR/ultima-sincronizacao.
#   qualquer outro comando roda direto (ex.: `ob login`, `ob sync-status --path /vault`).
#
# A configuração vem só do ambiente do container (nenhum segredo):
#   VAULT_EXCLUDED_FOLDERS  pastas fora da sincronização, separadas por vírgula (obrigatório)
#   OB_SYNC_MODE            bidirectional (padrão) | pull-only | mirror-remote
#   OB_SYNC_INTERVAL        segundos entre sincronizações (padrão 60)
set -eu

if [ "${1:-run}" != "run" ]; then
  exec "$@"
fi

VAULT_DIR="${VAULT_DIR:-/vault}"
SYNC_STATE_DIR="${SYNC_STATE_DIR:-/obsidian-state}"
INTERVAL="${OB_SYNC_INTERVAL:-60}"
MODE="${OB_SYNC_MODE:-bidirectional}"
mkdir -p "$SYNC_STATE_DIR"

log() { echo "[obsidian] $(date -u +%Y-%m-%dT%H:%M:%SZ) $*"; }

# Sem login ou sem `ob sync-setup`, espera em vez de reiniciar sem parar.
until ob sync-status --path "$VAULT_DIR" >/dev/null 2>&1; do
  log "cofre ainda não configurado em $VAULT_DIR. Siga infra/OPERATIONS.md, seção 'Cofre do Obsidian'. Nova checagem em 5 min."
  echo "cofre não configurado (falta ob login / ob sync-setup)" > "$SYNC_STATE_DIR/ultimo-erro"
  sleep 300
done

# Exclusão vazia limparia a lista e baixaria a Mckinsey inteira: recusa.
if [ -z "${VAULT_EXCLUDED_FOLDERS:-}" ]; then
  log "VAULT_EXCLUDED_FOLDERS vazio: recuso sincronizar sem exclusões. Defina no .env.prod."
  echo "VAULT_EXCLUDED_FOLDERS vazio no .env.prod" > "$SYNC_STATE_DIR/ultimo-erro"
  sleep 3600
  exit 1
fi

log "aplicando configuração: modo=$MODE, sem configurações do app, pastas excluídas definidas no .env.prod"
ob sync-config --path "$VAULT_DIR" \
  --mode "$MODE" \
  --configs "" \
  --excluded-folders "$VAULT_EXCLUDED_FOLDERS"

mkdir -p "$VAULT_DIR/_Elvis"

while true; do
  if timeout 900 ob sync --path "$VAULT_DIR" > "$SYNC_STATE_DIR/ultima-saida.log" 2>&1; then
    date -u +%Y-%m-%dT%H:%M:%SZ > "$SYNC_STATE_DIR/.ultima-sincronizacao.tmp"
    mv "$SYNC_STATE_DIR/.ultima-sincronizacao.tmp" "$SYNC_STATE_DIR/ultima-sincronizacao"
    rm -f "$SYNC_STATE_DIR/ultimo-erro"
  else
    log "sincronização falhou; detalhes em $SYNC_STATE_DIR/ultima-saida.log"
    tail -n 3 "$SYNC_STATE_DIR/ultima-saida.log" | tr '\n' ' ' | cut -c1-300 > "$SYNC_STATE_DIR/ultimo-erro"
  fi
  sleep "$INTERVAL"
done
