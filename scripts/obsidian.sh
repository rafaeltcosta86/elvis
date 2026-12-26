#!/usr/bin/env bash
# obsidian.sh — passos do dono na VPS para o cofre do Obsidian (issue #115).
# Nenhuma senha passa por este script: o `ob login` pergunta e-mail e senha direto no terminal.
#
# Uso (em /opt/elvis):
#   ./scripts/obsidian.sh preparar                 cria as pastas e constrói a imagem
#   ./scripts/obsidian.sh login                    entra na conta do Obsidian (interativo)
#   ./scripts/obsidian.sh ligar "<nome do cofre>"  liga a pasta da VPS ao cofre, em modo só download
#   ./scripts/obsidian.sh teste                    1ª sincronização só download + conferência (AC0)
#   ./scripts/obsidian.sh servico                  sobe o serviço contínuo (modo do .env.prod)
#   ./scripts/obsidian.sh latencia                 mede quanto uma edição no Mac leva para chegar
#   ./scripts/obsidian.sh status                   configuração e última sincronização
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"
ENV_FILE="$PROJECT_ROOT/.env.prod"
COMPOSE="docker compose -f $PROJECT_ROOT/docker-compose.prod.yml --env-file $ENV_FILE"

# Lê uma chave do .env.prod sem `source` (o formato do Docker aceita espaços sem aspas).
env_value() {
  grep -E "^$1=" "$ENV_FILE" 2>/dev/null | tail -n 1 | cut -d= -f2- | sed -e 's/[[:space:]]*#.*$//' -e 's/^"//' -e 's/"$//' || true
}

VAULT_HOST_DIR="$(env_value VAULT_HOST_DIR)"
VAULT_HOST_DIR="${VAULT_HOST_DIR:-/opt/elvis-data/vault}"
EXCLUDED="$(env_value VAULT_EXCLUDED_FOLDERS)"

require_exclusions() {
  if [[ -z "$EXCLUDED" ]]; then
    echo "❌ VAULT_EXCLUDED_FOLDERS está vazio no .env.prod. Copie o bloco do .env.prod.example antes de continuar." >&2
    exit 1
  fi
}

run_ob() { $COMPOSE run --rm --no-deps obsidian "$@"; }

case "${1:-}" in
  preparar)
    require_exclusions
    case "$VAULT_HOST_DIR" in
      "$PROJECT_ROOT"|"$PROJECT_ROOT"/*)
        echo "❌ VAULT_HOST_DIR não pode ficar dentro de $PROJECT_ROOT (o build do Docker copiaria o cofre)." >&2
        exit 1 ;;
    esac
    mkdir -p "$VAULT_HOST_DIR/_Elvis"
    chmod 700 "$(dirname "$VAULT_HOST_DIR")"
    $COMPOSE build obsidian
    echo "✅ Pasta $VAULT_HOST_DIR criada e imagem do obsidian construída."
    echo "👉 Próximo passo: ./scripts/obsidian.sh login"
    ;;

  login)
    echo "O Obsidian vai pedir e-mail, senha e o código de 2 fatores (se houver). Digite só aqui no terminal."
    run_ob ob login
    echo
    echo "Cofres da sua conta:"
    run_ob ob sync-list-remote
    echo "👉 Próximo passo: ./scripts/obsidian.sh ligar \"<nome do cofre da lista acima>\""
    ;;

  ligar)
    require_exclusions
    VAULT_NAME="${2:-}"
    if [[ -z "$VAULT_NAME" ]]; then echo "Uso: $0 ligar \"<nome do cofre>\"" >&2; exit 1; fi
    # Exclusões e modo só download ANTES da primeira sincronização: nada sobe e a McKinsey excluída nunca desce.
    run_ob ob sync-setup --vault "$VAULT_NAME" --path /vault --device-name elvis-vps
    run_ob ob sync-config --path /vault --mode pull-only --configs "" --excluded-folders "$EXCLUDED"
    run_ob ob sync-config --path /vault
    echo "👉 Próximo passo: ./scripts/obsidian.sh teste"
    ;;

  teste)
    require_exclusions
    echo "--- Sincronização única, só download ---"
    START=$(date +%s)
    run_ob sh -c 'ob sync-config --path /vault --mode pull-only >/dev/null && timeout 1800 ob sync --path /vault'
    echo "Levou $(( $(date +%s) - START )) s."
    echo
    echo "--- Conferência (AC0) ---"
    echo "Notas .md baixadas: $(find "$VAULT_HOST_DIR" -type f -name '*.md' -not -path '*/.obsidian/*' | wc -l)"
    echo "Anexos baixados (não .md): $(find "$VAULT_HOST_DIR" -type f -not -name '*.md' -not -path '*/.obsidian/*' | wc -l)"
    echo "Arquivos de configuração do app (.obsidian): $(find "$VAULT_HOST_DIR/.obsidian" -type f 2>/dev/null | wc -l)"
    # Compara em NFC: o macOS grava acentos em NFD, e um nome em NFD escaparia de um teste simples.
    FAIL=0
    python3 - "$VAULT_HOST_DIR" "$EXCLUDED" <<'PY' || FAIL=1
import os, sys, unicodedata
root, excluded = sys.argv[1], sys.argv[2]
nfc = lambda s: unicodedata.normalize('NFC', s)
on_disk = set()
for dirpath, dirnames, _ in os.walk(root):
    for d in dirnames:
        on_disk.add(nfc(os.path.relpath(os.path.join(dirpath, d), root)))
bad = False
for folder in [nfc(f.strip()) for f in excluded.split(',') if f.strip()]:
    if folder in on_disk:
        print(f"❌ DESCEU (deveria estar excluída): {folder}")
        bad = True
    else:
        print(f"✅ não desceu: {folder}")
sys.exit(1 if bad else 0)
PY
    if [[ -d "$VAULT_HOST_DIR/Mckinsey" ]]; then
      echo "Subpastas da Mckinsey na VPS: $(find "$VAULT_HOST_DIR/Mckinsey" -mindepth 1 -maxdepth 1 -type d -printf '%f, ' | sed 's/, $//')"
      echo "Notas soltas na raiz da Mckinsey na VPS (decisão do dono: ficam no disco, o Elvis não lê): $(find "$VAULT_HOST_DIR/Mckinsey" -mindepth 1 -maxdepth 1 -type f | wc -l)"
    fi
    if [[ "$FAIL" == 1 ]]; then
      echo "❌ A exclusão falhou. Pare aqui: ./scripts/obsidian.sh status, apague $VAULT_HOST_DIR e avise no canal." >&2
      exit 1
    fi
    echo "👉 Próximo passo: OB_SYNC_MODE=bidirectional no .env.prod e ./scripts/obsidian.sh servico"
    ;;

  servico)
    require_exclusions
    $COMPOSE up -d obsidian
    sleep 5
    $COMPOSE logs --tail 20 obsidian
    echo "👉 Próximo passo: ./scripts/obsidian.sh latencia"
    ;;

  latencia)
    TOKEN="teste-$(date +%s)"
    FILE="$VAULT_HOST_DIR/_Elvis/teste-sincronizacao.md"
    echo "No Mac, crie ou edite a nota _Elvis/teste-sincronizacao.md com este texto:  $TOKEN"
    echo "Aperte Enter assim que salvar no Mac."
    read -r _
    START=$(date +%s)
    for _ in $(seq 1 600); do
      if grep -q "$TOKEN" "$FILE" 2>/dev/null; then
        echo "✅ Chegou à VPS em $(( $(date +%s) - START )) s. Anote este número em infra/OPERATIONS.md (AC0)."
        exit 0
      fi
      sleep 1
    done
    echo "❌ Não chegou em 10 min. Veja: $COMPOSE logs --tail 50 obsidian" >&2
    exit 1
    ;;

  status)
    run_ob ob sync-status --path /vault || true
    echo
    echo "Última sincronização registrada pelo serviço:"
    $COMPOSE exec -T obsidian sh -c 'cat /obsidian-state/ultima-sincronizacao 2>/dev/null || echo "(nenhuma)"; cat /obsidian-state/ultimo-erro 2>/dev/null || true' || echo "(serviço parado)"
    ;;

  *)
    sed -n '2,13p' "$0"
    exit 1
    ;;
esac
