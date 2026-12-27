#!/usr/bin/env bash
# deploy-key.sh — configura na VPS a chave SSH do deploy automático (GitHub Actions).
#
# A chave só consegue rodar scripts/deploy-remote.sh: fica no authorized_keys do root com
# restrict,command="...". A chave privada é mostrada uma única vez, para virar o segredo
# VPS_SSH_KEY no GitHub, e depois é apagada da VPS (a VPS só precisa da pública).
#
# Rode no seu próprio terminal da VPS, não por um agente: a chave privada aparece na tela.
#
# Uso (em /opt/elvis, como root):
#   ./scripts/deploy-key.sh gerar [host]   cria a chave, instala a pública e mostra os 3 segredos
#   ./scripts/deploy-key.sh remover        tira a chave do authorized_keys (revoga o deploy automático)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REMOTE_SCRIPT="$SCRIPT_DIR/deploy-remote.sh"
COMMENT="elvis-github-deploy"
AUTH_KEYS="${AUTH_KEYS:-$HOME/.ssh/authorized_keys}"

remove_line() {
  [[ -f "$AUTH_KEYS" ]] || return 0
  local tmp
  tmp="$(mktemp "$AUTH_KEYS.XXXXXX")"
  grep -v " $COMMENT\$" "$AUTH_KEYS" > "$tmp" || true
  chmod 600 "$tmp"
  mv "$tmp" "$AUTH_KEYS"
}

case "${1:-}" in
  gerar)
    HOST="${2:-$(hostname -f)}"
    if [[ "$(id -u)" -ne 0 ]]; then
      echo "❌ Rode como root (o deploy usa o Docker e /opt/elvis)." >&2
      exit 1
    fi
    if [[ ! -x "$REMOTE_SCRIPT" ]]; then
      echo "❌ $REMOTE_SCRIPT não existe ou não é executável. Faça git pull antes." >&2
      exit 1
    fi
    ROOT_LOGIN="$(sshd -T 2>/dev/null | awk '$1 == "permitrootlogin" {print $2}' || true)"
    if [[ "$ROOT_LOGIN" == "no" ]]; then
      echo "❌ O sshd não aceita login do root (PermitRootLogin no). A chave não funcionaria." >&2
      exit 1
    fi

    WORK="$(mktemp -d)"
    trap 'shred -u "$WORK"/key 2>/dev/null || rm -f "$WORK"/key; rm -rf "$WORK"' EXIT
    ssh-keygen -q -t ed25519 -N "" -C "$COMMENT" -f "$WORK/key"

    mkdir -p "$(dirname "$AUTH_KEYS")"
    chmod 700 "$(dirname "$AUTH_KEYS")"
    touch "$AUTH_KEYS"
    cp -p "$AUTH_KEYS" "$AUTH_KEYS.bak-deploy-key"
    remove_line
    echo "restrict,command=\"$REMOTE_SCRIPT\" $(cat "$WORK/key.pub")" >> "$AUTH_KEYS"
    chmod 600 "$AUTH_KEYS"

    echo "✅ Chave instalada em $AUTH_KEYS (só roda $REMOTE_SCRIPT)."
    echo "   Cópia do arquivo anterior: $AUTH_KEYS.bak-deploy-key"
    echo
    echo "No GitHub: Settings > Environments > producao > Environment secrets > Add secret."
    echo
    echo "===== Segredo VPS_HOST ====="
    echo "$HOST"
    echo
    echo "===== Segredo VPS_KNOWN_HOSTS (todas as linhas) ====="
    for pub in /etc/ssh/ssh_host_ed25519_key.pub /etc/ssh/ssh_host_ecdsa_key.pub /etc/ssh/ssh_host_rsa_key.pub; do
      [[ -f "$pub" ]] && echo "$HOST $(cut -d' ' -f1,2 "$pub")"
    done
    echo
    echo "===== Segredo VPS_SSH_KEY (da linha BEGIN até a linha END, inclusive) ====="
    cat "$WORK/key"
    echo
    read -r -p "Depois de salvar os 3 segredos no GitHub, tecle Enter para apagar a chave privada desta VPS... " _
    echo "✅ Chave privada apagada da VPS. Teste em Actions > Deploy > Run workflow."
    ;;
  remover)
    remove_line
    echo "✅ Chave do deploy automático removida de $AUTH_KEYS."
    echo "   Apague também o segredo VPS_SSH_KEY no GitHub."
    ;;
  *)
    sed -n '2,13p' "$0"
    exit 1
    ;;
esac
