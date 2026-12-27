#!/usr/bin/env bash
# deploy-remote.sh — comando forçado da chave SSH do deploy automático (GitHub Actions).
#
# A chave do GitHub fica em /root/.ssh/authorized_keys com
#   restrict,command="/opt/elvis/scripts/deploy-remote.sh"
# então, mesmo vazada, ela só consegue rodar este script. O que o cliente pede chega em
# SSH_ORIGINAL_COMMAND e só é aceito neste formato:
#   deploy <sha de 40 caracteres da main> [--skip-build]
#
# O deploy roda destacado da sessão SSH (se a conexão cair, ele termina sozinho), com
# trava, e o log completo fica só na VPS (/var/log/elvis-deploy/). Os logs do Actions
# são públicos neste repositório, então a sessão SSH recebe só um resumo, com os
# endereços mascarados.
#
# Saída: 0 deploy ok | 10 no ar, mas o smoke test reprovou rotas não essenciais |
#        2 pedido recusado | 1 falha.
set -euo pipefail

main() {
  local script_dir project_root
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  project_root="$(dirname "$script_dir")"

  LOG_DIR="${ELVIS_DEPLOY_LOG_DIR:-/var/log/elvis-deploy}"
  LOCK_FILE="${ELVIS_DEPLOY_LOCK:-/run/lock/elvis-deploy.lock}"
  # Rotas do smoke test que, se falharem, significam Elvis fora do ar.
  ESSENTIAL_CHECKS="health status"

  if [[ "${1:-}" == "__worker" ]]; then
    shift
    worker "$project_root" "$@"
    return
  fi

  frontend "$0" "$project_root"
}

say() { echo "» $*"; }

# Mostra no Actions só as linhas de etapa e de resultado, com endereços mascarados.
# O prefixo impede que uma linha do log vire comando do Actions ("::...").
summarize() {
  grep --line-buffered -E '^(»|---|\[[0-9]{4}-|PASS|FAIL|WARN|=== )' \
    | sed -u -E 's#https?://[^/[:space:]]+#https://<host>#g; s#^#  #'
}

frontend() {
  local self="$1" project_root="$2"
  local request="${SSH_ORIGINAL_COMMAND:-}"
  local sha mode=""

  if [[ "$request" =~ ^deploy\ ([0-9a-f]{40})(\ --skip-build)?$ ]]; then
    sha="${BASH_REMATCH[1]}"
    [[ -n "${BASH_REMATCH[2]}" ]] && mode="--skip-build"
  else
    echo "❌ Pedido recusado. Esta chave só aceita: deploy <sha da main> [--skip-build]" >&2
    return 2
  fi

  mkdir -p "$LOG_DIR"
  chmod 700 "$LOG_DIR"
  # Guarda os 30 logs mais recentes.
  find "$LOG_DIR" -maxdepth 1 -name 'deploy-*.log' -printf '%T@ %p\n' 2>/dev/null \
    | sort -rn | tail -n +31 | cut -d' ' -f2- | xargs -r rm -f --
  # Status de sessões que caíram antes de ler o resultado.
  find "$LOG_DIR" -maxdepth 1 -name 'deploy-*.status' -mmin +1440 -delete 2>/dev/null || true

  local stamp log status
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  log="$LOG_DIR/deploy-$stamp-${sha:0:7}-$$.log"
  status="$log.status"
  : > "$log"
  chmod 600 "$log"

  # shellcheck disable=SC2094  # o worker só escreve no log; quem lê é o tail abaixo.
  setsid "$self" __worker "$sha" "$log" "$status" "$mode" </dev/null >>"$log" 2>&1 &
  local pid=$!

  tail -n +1 -F --pid="$pid" "$log" 2>/dev/null | summarize || true
  # Dá tempo de o worker gravar o status depois da última linha.
  for _ in 1 2 3 4 5; do [[ -s "$status" ]] && break; sleep 1; done

  local rc
  rc="$(cat "$status" 2>/dev/null || true)"
  rm -f "$status"
  [[ "$rc" =~ ^[0-9]+$ ]] || rc=1
  echo
  case "$rc" in
    0)  echo "✅ Deploy concluído (${sha:0:7}). Log na VPS: $log" ;;
    10) echo "⚠️ Elvis no ar (${sha:0:7}), mas o smoke test reprovou rotas não essenciais (FAIL acima). Log na VPS: $log" ;;
    *)  echo "❌ Deploy falhou (${sha:0:7}). Log completo na VPS: $log"
        echo "   Últimas linhas:"
        tail -n 25 "$log" | sed -E 's#https?://[^/[:space:]]+#https://<host>#g; s#^#   │ #'
        rc=1 ;;
  esac
  return "$rc"
}

worker() {
  local project_root="$1" sha="$2" log="$3" status="$4" mode="${5:-}"
  # Global (não local): o trap de saída roda depois que a função já terminou.
  rc=1
  STATUS_FILE="$status"
  # Grava o status mesmo se algo abaixo falhar no meio.
  trap 'echo "$rc" > "$STATUS_FILE"' EXIT

  say "Deploy de ${sha:0:7} pedido pelo GitHub Actions ($(date -u +%Y-%m-%dT%H:%M:%SZ))"

  exec 9>"$LOCK_FILE"
  if ! flock -w 1200 9; then
    say "Outro deploy segurou a trava por 20 minutos ($LOCK_FILE). Nada foi feito."
    return
  fi

  cd "$project_root"

  local branch
  branch="$(git rev-parse --abbrev-ref HEAD)"
  if [[ "$branch" != "main" ]]; then
    say "/opt/elvis está no branch '$branch', não na main. Nada foi feito."
    return
  fi
  if ! git diff --quiet || ! git diff --cached --quiet; then
    say "Há arquivos do repositório alterados na VPS (git status). Nada foi feito."
    git status --short --untracked-files=no | sed 's/^/» alterado: /'
    return
  fi

  if ! git fetch --quiet origin main; then
    say "git fetch da main falhou. Nada foi feito."
    return
  fi
  if ! git cat-file -e "$sha^{commit}" 2>/dev/null \
     || ! git merge-base --is-ancestor "$sha" origin/main; then
    say "O commit ${sha:0:7} não está na main do GitHub. Nada foi feito."
    return
  fi

  local before
  before="$(git rev-parse HEAD)"
  if [[ "$before" != "$sha" ]] && git merge-base --is-ancestor "$sha" "$before"; then
    say "A VPS já está numa versão mais nova (${before:0:7}). Nada a fazer."
    rc=0
    return
  fi
  if [[ "$before" != "$sha" ]] && ! git merge --ff-only --quiet "$sha"; then
    say "Não consegui avançar a main da VPS até ${sha:0:7} sem merge (histórico divergente). Nada foi feito."
    return
  fi
  say "Código: ${before:0:7} -> $(git rev-parse --short HEAD)"

  local deploy_rc=0
  ELVIS_DEPLOY_LOCKED=1 "$project_root/scripts/deploy.sh" ${mode:+"$mode"} || deploy_rc=$?

  if [[ "$deploy_rc" -eq 0 ]]; then
    rc=0
  elif [[ "$deploy_rc" -eq 3 ]]; then
    # deploy.sh termina com 3 quando tudo subiu e só o smoke test reprovou.
    local check essential_failed=false
    for check in $ESSENTIAL_CHECKS; do
      grep -q "^FAIL \[$check\]" "$log" && essential_failed=true
    done
    if [[ "$essential_failed" == true ]]; then
      say "Rota essencial reprovada no smoke test: o Elvis pode estar fora do ar."
      rc=1
    else
      rc=10
    fi
  else
    say "deploy.sh terminou com erro ($deploy_rc)."
    rc=1
  fi
}

main "$@"; exit $?
