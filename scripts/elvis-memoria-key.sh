#!/usr/bin/env bash
# elvis-memoria-key.sh — gera na VPS a chave SSH que só escreve no repositório privado
# do espelho (issue #115). A chave privada nunca sai da VPS nem passa pelo chat.
#
# Uso (em /opt/elvis):
#   ./scripts/elvis-memoria-key.sh gerar     cria a chave (se não existir) e mostra a pública
#   ./scripts/elvis-memoria-key.sh testar    confere se o GitHub aceita a chave
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"
ENV_FILE="$PROJECT_ROOT/.env.prod"
KEY="$(grep -E '^VAULT_MIRROR_KEY_HOST_PATH=' "$ENV_FILE" 2>/dev/null | tail -n 1 | cut -d= -f2- | sed 's/[[:space:]]*#.*$//' || true)"
KEY="${KEY:-/opt/elvis-data/elvis-memoria-key}"
KNOWN_HOSTS="$PROJECT_ROOT/infra/obsidian/github_known_hosts"

case "${1:-}" in
  gerar)
    # O Docker cria uma pasta vazia no lugar da chave se o worker subir antes dela existir.
    if [[ -d "$KEY" ]]; then rmdir "$KEY" 2>/dev/null || { echo "❌ $KEY é uma pasta com arquivos; confira antes." >&2; exit 1; }; fi
    if [[ -f "$KEY" ]]; then
      echo "A chave já existe em $KEY (não sobrescrevo)."
    else
      mkdir -p "$(dirname "$KEY")"
      ssh-keygen -t ed25519 -N "" -C "elvis-vps-espelho" -f "$KEY" >/dev/null
    fi
    chmod 600 "$KEY"
    echo "Chave pública (esta pode ser copiada):"
    echo
    cat "$KEY.pub"
    echo
    echo "👉 No GitHub, no repositório PRIVADO do espelho: Settings > Deploy keys > Add deploy key,"
    echo "   cole a linha acima, marque 'Allow write access' e salve. Depois: $0 testar"
    ;;
  testar)
    REPO="$(grep -E '^VAULT_MIRROR_REPO=' "$ENV_FILE" | tail -n 1 | cut -d= -f2- | sed 's/[[:space:]]*#.*$//' || true)"
    if [[ -z "$REPO" ]]; then echo "❌ Defina VAULT_MIRROR_REPO no .env.prod." >&2; exit 1; fi
    GIT_SSH_COMMAND="ssh -i $KEY -o IdentitiesOnly=yes -o BatchMode=yes -o UserKnownHostsFile=$KNOWN_HOSTS -o StrictHostKeyChecking=yes" \
      git ls-remote "$REPO" >/dev/null && echo "✅ O GitHub aceitou a chave para $REPO." \
      || { echo "❌ O GitHub recusou. Confira a deploy key (com escrita) e o endereço em VAULT_MIRROR_REPO." >&2; exit 1; }
    ;;
  *)
    sed -n '2,8p' "$0"
    exit 1
    ;;
esac
