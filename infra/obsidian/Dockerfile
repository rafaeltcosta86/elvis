# Cliente oficial do Obsidian Sync sem interface (Obsidian Headless, beta aberto) — issue #115.
# Exige Node 22+ e assinatura do Obsidian Sync. Versão fixa: o beta pode mudar de comportamento.
FROM node:22-slim

ARG OBSIDIAN_HEADLESS_VERSION=0.0.14
RUN npm install -g "obsidian-headless@${OBSIDIAN_HEADLESS_VERSION}" \
  && npm cache clean --force

# Sessão do `ob login` fica em $XDG_CONFIG_HOME/obsidian-headless (volume ob_config).
ENV XDG_CONFIG_HOME=/ob-config
ENV VAULT_DIR=/vault
ENV SYNC_STATE_DIR=/obsidian-state

COPY infra/obsidian/entrypoint.sh /usr/local/bin/obsidian-entrypoint
RUN chmod +x /usr/local/bin/obsidian-entrypoint

ENTRYPOINT ["/usr/local/bin/obsidian-entrypoint"]
CMD ["run"]
