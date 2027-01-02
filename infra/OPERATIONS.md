# Elvis — Operations Guide

## First deploy (Hostinger VPS)

### 1. Prerequisites

```bash
# On the VPS — install Docker + Docker Compose plugin
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker $USER
# log out and back in
docker compose version  # should print v2.x
```

### 2. Clone and configure

```bash
git clone <your-repo> /opt/elvis
cd /opt/elvis
cp .env.prod.example .env.prod
# Edit .env.prod with real values (see comments in the file)
```

### 3. Point DNS

Create an A record: `elvis.yourdomain.com → <VPS IP>`

Set `ELVIS_DOMAIN=elvis.yourdomain.com` in `.env.prod`.

Portas 80 e 443 precisam estar liberadas no firewall da Hostinger (Let's Encrypt usa a 80).
A API **não** fica exposta: escuta só em `127.0.0.1:3000` no VPS. Pelo domínio, o Caddy
responde apenas `/health`; qualquer outra rota retorna 404.

### 4. Deploy

```bash
chmod +x scripts/*.sh
./scripts/deploy.sh
```

This will:
1. Build Docker images for api, worker and baileys
2. Start postgres and redis
3. Run `prisma migrate deploy` (safe, non-destructive)
4. Start all services including Caddy (auto-TLS)
5. Run smoke tests against `http://127.0.0.1:3000` and check `https://$ELVIS_DOMAIN/health`

### 5. Bootstrap OAuth tokens (first time only)

**Microsoft Graph (Outlook Calendar + Mail):**
```bash
docker compose -f docker-compose.prod.yml exec api \
  node -e "require('./dist/scripts/oauth-bootstrap.js').run()"
```

**Gmail** (o script não exporta `run`: rode o arquivo direto):
```bash
docker compose -f docker-compose.prod.yml exec api node dist/scripts/gmail-oauth-bootstrap.js
```
1. Abra no navegador o endereço que o script imprime e autorize com a conta do Gmail que o Elvis deve ler.
2. O navegador vai para `http://localhost:<porta>/?code=...` e mostra erro, porque essa porta está dentro do
   container. Copie esse endereço inteiro da barra do navegador.
3. Em outro terminal na VPS, entregue o endereço ao script, que continua esperando:
   ```bash
   cd /opt/elvis && docker compose -f docker-compose.prod.yml exec api \
     node -e "fetch(process.argv[1]).then(r => r.text()).then(console.log)" "<endereço copiado>"
   ```
4. O primeiro terminal mostra "✅ Gmail token stored successfully!". No WhatsApp, `/email` confirma.

Se a tela de consentimento do Google Cloud estiver em "Testing", o token para de valer em 7 dias. Para uso
pessoal, mude para "In production" (Publish app) antes de gerar o token.

Para publicar, o Google pede uma página inicial e uma política de privacidade. O Caddy serve as duas a partir
de `infra/site` (o deploy reinicia o Caddy para pegar mudanças):

- Página inicial: `https://$ELVIS_DOMAIN/`
- Política de privacidade: `https://$ELVIS_DOMAIN/privacidade`

No Google Cloud (projeto do Elvis): em Branding, cole as duas URLs e adicione o domínio principal de
`$ELVIS_DOMAIN` em Domínios autorizados; em Público-alvo, clique em Publicar app. O Gmail usa escopos
restritos, então o app fica "não verificado": na reautorização aparece um aviso do Google; clique em
Avançado e continue (uso pessoal, sem verificação). Depois gere o token de novo com os passos acima.

---

## Routine operations

### Deploy new version

```bash
cd /opt/elvis
git pull
./scripts/deploy.sh
```

For zero-downtime (skip build step):
```bash
./scripts/deploy.sh --skip-build
```

O `deploy.sh` segura uma trava (`/run/lock/elvis-deploy.lock`): se o deploy automático estiver
rodando, o manual para com "Outro deploy está rodando". Ele termina com código 3 quando tudo subiu
mas o smoke test reprovou alguma rota (linhas `FAIL`).

### Deploy automático (GitHub Actions)

Cada push na `main` (merge de PR) dispara `.github/workflows/deploy.yml`, exceto quando só mudam
`docs/` ou arquivos `.md`:

1. **Verificar:** typecheck e testes no GitHub.
2. **Deploy na VPS:** entra por SSH com uma chave que só consegue rodar `scripts/deploy-remote.sh`
   (`restrict,command=...` no `authorized_keys` do root). O script aceita só
   `deploy <sha da main> [--skip-build]`, avança a `main` da VPS até aquele commit (só fast-forward)
   e roda o `deploy.sh`.

Como funciona:

- O deploy roda destacado da sessão SSH: se a conexão cair, ele termina sozinho.
- Um deploy por vez (trava na VPS e `concurrency` no Actions). Se a VPS já estiver num commit mais
  novo, não faz nada.
- Recusa e não mexe em nada se `/opt/elvis` não estiver na `main`, tiver arquivo do repositório
  alterado ou divergir do GitHub.
- **Log completo só na VPS:** `/var/log/elvis-deploy/` (30 mais recentes). Os logs do Actions são
  públicos neste repositório, então lá aparecem só as etapas e os PASS/FAIL, com endereços
  mascarados.
- Resultado: verde = ok; aviso amarelo = Elvis no ar, mas o smoke test reprovou rota não essencial
  (ex.: calendário sem token); vermelho = falha, ou `health`/`status` reprovados. O GitHub manda
  e-mail quando um workflow falha.
- Rodar na mão: Actions > Deploy > Run workflow (opção de pular o build).

Configuração única (como root, **no seu terminal**, não por um agente: a chave privada aparece na tela):

```bash
cd /opt/elvis && git pull
./scripts/deploy-key.sh gerar <host-da-vps>   # o mesmo nome que você usa no ssh
```

O script instala a chave pública com o comando forçado, mostra os três segredos e, quando você
tecla Enter, apaga a chave privada da VPS. No GitHub:

1. Settings > Environments > New environment: `producao`.
2. Em *Deployment branches and tags*, escolha *Selected branches and tags* e adicione `main`.
3. Em *Environment secrets*, crie `VPS_HOST`, `VPS_KNOWN_HOSTS` e `VPS_SSH_KEY` com o que o script mostrou.
4. Actions > Deploy > Run workflow, para testar.

Trocar a chave: rode `gerar` de novo (substitui a anterior) e atualize `VPS_SSH_KEY`.
Desligar: `./scripts/deploy-key.sh remover` e apague o segredo.

### Check service health

```bash
docker compose -f docker-compose.prod.yml ps
docker compose -f docker-compose.prod.yml logs --tail=50 api
docker compose -f docker-compose.prod.yml logs --tail=50 worker
./scripts/smoke-test.sh http://127.0.0.1:3000      # rotas internas (no VPS)
curl -fsS https://elvis.yourdomain.com/health        # única rota pública
docker compose -f docker-compose.prod.yml logs --tail=50 caddy
```

### Manual job trigger (só de dentro do VPS)

Os jobs aceitos pela rota (`briefing`, `checkin`, `review`, `emailSummary`) são proativos e ficam
desligados enquanto `PROACTIVE_JOBS_ENABLED != true` (o worker os ignora; a proatividade é do Claude Duet).

```bash
curl -X POST http://127.0.0.1:3000/jobs/briefing/trigger   # só tem efeito com PROACTIVE_JOBS_ENABLED=true
```

O espelho do cofre (`vaultMirror`, a cada 15 min) também pode ser disparado na hora, para conferir o log:

```bash
curl -X POST http://127.0.0.1:3000/jobs/vaultMirror/trigger
docker compose -f docker-compose.prod.yml logs --tail 20 worker | grep vaultMirror
```

---

## Backup and restore

### Manual backup

```bash
./scripts/backup.sh
ls -lh backups/  # elvis_YYYYMMDD_HHMMSS.dump (UTC), modo 600
```

O script não faz `source` do `.env.prod` (o formato dotenv do Docker aceita valores
com espaço sem aspas, que o bash executaria como comando). Usuário e banco vêm do
container `postgres`. O dump é gravado como `.partial`, conferido com
`pg_restore --list` e só então renomeado; a retenção (dumps com 7 dias ou mais) só
roda depois de um backup bom. Um `flock` impede dois backups ao mesmo tempo.

### Schedule automatic backups (VPS cron)

```bash
cd /opt/elvis
sudo ./scripts/install-backup-cron.sh   # idempotente; --uninstall remove
```

Cria `/etc/cron.d/elvis-backup` (todo dia às 03:00 UTC, log em
`/var/log/elvis-backup.log`) e `/etc/logrotate.d/elvis-backup` (log semanal, 8 semanas).
Avisa se o relógio da VPS não está em UTC, se o serviço cron não está rodando ou se o
crontab do root já chama o `backup.sh`.

Conferir depois da primeira noite:

```bash
tail -n 5 /var/log/elvis-backup.log
ls -lh /opt/elvis/backups/
```

> Os dumps ficam na própria VPS: se o servidor for perdido, os backups vão junto.
> Cópia externa ainda não está configurada.

### Restore a backup

```bash
./scripts/restore.sh backups/elvis_20260320_030000.dump
```

O script confere o dump antes de apagar qualquer coisa e pede para digitar o nome do
banco (`--yes` pula a pergunta).

> **Warning:** This drops and recreates the database. Stop the api/worker first:
> ```bash
> docker compose -f docker-compose.prod.yml stop api worker
> ./scripts/restore.sh backups/elvis_20260320_030000.dump
> docker compose -f docker-compose.prod.yml start api worker
> ```

---

## Rollback

### Roll back to previous image tag

```bash
# Tag the current images before deploying (add to deploy.sh workflow)
docker tag elvis-api:latest elvis-api:previous
docker tag elvis-worker:latest elvis-worker:previous

# To rollback:
docker compose -f docker-compose.prod.yml stop api worker
docker tag elvis-api:previous elvis-api:latest
docker tag elvis-worker:previous elvis-worker:latest
docker compose -f docker-compose.prod.yml start api worker
```

### Roll back database migration

```bash
# Prisma doesn't support automatic rollback — restore from backup
./scripts/restore.sh backups/elvis_<LAST_GOOD_DATE>.dump
```

---

## Disabling features safely

| Feature | Env var | Effect |
|---------|---------|--------|
| All jobs | `JOBS_ENABLED=false` | Worker processes queue but skips execution |
| Email sending | `SEND_ENABLED=false` | All sends become dry-run |
| Webhook | `WEBHOOK_SECRET=` (unset) | All webhook requests return 401 |

---

## Alerts

The worker sends WhatsApp alerts (to `OWNER_PHONE`) for:
- **Job failures** — any BullMQ job that throws an error
- **Queue stuck** — waiting+active jobs > `QUEUE_STUCK_THRESHOLD` (default 20)
- **Failed job count** — when failed > 0 in queue (checked hourly)

Alerts are suppressed during quiet hours (22:00–07:00 BRT).

---

## Cofre do Obsidian (issue #115)

O cofre `obsidian-pessoal` sincroniza na VPS pelo cliente oficial sem interface do Obsidian Sync
(**Obsidian Headless**, pacote npm `obsidian-headless`, comando `ob`, beta aberto, Node 22+).
O Elvis lê o cofre por inclusão (da `Mckinsey`, só `Mckinsey/1. Geral`) e escreve só em `_Elvis/`.
O worker espelha as notas permitidas para um repositório **privado** que o Claude Duet lê.

Nenhuma senha ou token passa pelo chat: o login do Obsidian é digitado só no terminal, e a chave
do espelho é gerada na própria VPS.

### O que já se sabe do cliente (conferido no pacote 0.0.14, 26/12/2026)

- Roda em Linux x64 (testado: `ob --help` e `ob sync-status` funcionam; só a data de criação dos
  arquivos não é preservada no Linux, o que não afeta a sincronização).
- A sessão do `ob login` fica em `$XDG_CONFIG_HOME/obsidian-headless` (volume `ob_config`).
- `--excluded-folders` compara o caminho inteiro (igual ou começando por `pasta/`), então
  `Mckinsey/Clientes` exclui só essa subpasta. O cliente normaliza caminhos em NFC.
- `--configs ""` desliga as configurações do app.
- **Não existe opção para baixar só notas.** `--file-types ""` não zera: volta ao padrão (imagens,
  áudio, vídeo e PDF). Notas `.md`, `.canvas` e `.base` sempre sincronizam. Os anexos descem para a
  VPS, mas o Elvis só lê `.md` e o espelho só leva `.md`.
- `ob sync-status` não informa a hora da última sincronização. Por isso o serviço `obsidian` roda
  `ob sync` em laço (a cada `OB_SYNC_INTERVAL` segundos, padrão 60) e grava a hora em
  `/obsidian-state/ultima-sincronizacao`; o `/status` e o health-check leem dali.

### Decisões do dono que valem aqui

- Notas soltas na raiz da `Mckinsey`: **ficam como estão** (26/12). Elas descem para o disco da VPS,
  porque a exclusão do Sync só funciona por pasta, mas o Elvis não as lê e o espelho não as leva.
- Criptografia padrão do Obsidian Sync (sem senha de cofre).

### Passo a passo (na ordem)

1. **Backup do cofre, no Mac, antes da primeira sincronização na VPS.** Feche o Obsidian e compacte a
   pasta do cofre (Finder: botão direito > Comprimir). Guarde o `.zip` fora da pasta do cofre.
2. **Código e configuração.** Em `/opt/elvis`: `git pull`. Copie o bloco "Cofre do Obsidian" do
   `.env.prod.example` para o `.env.prod` (mantenha `VAULT_EXCLUDED_FOLDERS` e por enquanto
   `OB_SYNC_MODE=pull-only`). O cofre fica em `/opt/elvis-data/vault`, fora de `/opt/elvis`,
   porque o build do Docker copia `/opt/elvis` inteiro.
3. `./scripts/obsidian.sh preparar` — cria as pastas e constrói a imagem.
4. `./scripts/obsidian.sh login` — o Obsidian pede e-mail, senha e o código de 2 fatores. Só no terminal.
   No fim aparece a lista de cofres da conta.
5. `./scripts/obsidian.sh ligar "obsidian-pessoal"` (o nome exato da lista) — liga a pasta da VPS
   ao cofre e aplica, antes de qualquer download, o modo só download e as exclusões.
6. `./scripts/obsidian.sh teste` — primeira sincronização, só download, e a conferência do AC0:
   tempo, número de notas e anexos, nenhuma configuração do app e **cada pasta excluída ausente**
   (comparação em NFC). Se alguma pasta excluída descer, o script para; apague a pasta do cofre na
   VPS e avise no canal antes de seguir.
7. No `.env.prod`, troque para `OB_SYNC_MODE=bidirectional` (para `_Elvis` voltar ao Mac) e rode
   `./scripts/obsidian.sh servico`. Depois `./scripts/obsidian.sh latencia`: o script dá um texto,
   você o cola em `_Elvis/teste-sincronizacao.md` no Mac, e ele mede quanto tempo leva para chegar.
8. **Repositório privado do espelho.** No GitHub: New repository, nome `elvis-memoria`,
   **Private**, sem README. No `.env.prod`: `VAULT_MIRROR_REPO=git@github.com:<seu-usuario>/elvis-memoria.git`.
9. `./scripts/elvis-memoria-key.sh gerar` — gera a chave na VPS e mostra a parte pública. No
   repositório `elvis-memoria`: Settings > Deploy keys > Add deploy key, cole, marque
   **Allow write access**. Depois `./scripts/elvis-memoria-key.sh testar`.
10. `./scripts/deploy.sh` — reconstrói api, worker e obsidian com as montagens novas. No WhatsApp,
    `/status` mostra a última sincronização e o espelho (roda a cada 15 min).
11. No Claude Duet: conectar o repositório `elvis-memoria` e criar a tarefa agendada de hora em hora
    (convenções em `_Elvis/README.md`, criado pelo Elvis na primeira execução do espelho).

### Registro do AC0 (VPS, 26/12/2026, obsidian-headless 0.0.14)

| Item | Resultado |
|---|---|
| Backup do cofre antes da primeira sincronização | Feito no Mac (zip da pasta do cofre) |
| Roda em Linux x64 no container | Sim (Ubuntu 24.04, imagem `node:22-slim`) |
| Tempo da primeira sincronização | 84 s, só download (`pull-only`) |
| Notas baixadas | 326 notas `.md` |
| Edição no Mac até aparecer na VPS | 4 s (serviço contínuo, modo `bidirectional`) |
| Pastas excluídas ausentes na VPS | Sim: as cinco subpastas excluídas da `Mckinsey` não desceram; na VPS ficam só `Mckinsey/1. Geral` e 9 notas soltas na raiz (decisão do dono; o Elvis não lê) |
| Anexos baixados (não há opção "só notas") | 70 anexos; o Elvis e o espelho só usam `.md` |

### Operação

- Status: `./scripts/obsidian.sh status`; logs: `docker compose -f docker-compose.prod.yml logs --tail 50 obsidian`.
- Subpasta nova na `Mckinsey`: o `/status` e um alerta diário avisam. Inclua em
  `VAULT_EXCLUDED_FOLDERS` e rode `./scripts/obsidian.sh servico` (o serviço reaplica as exclusões ao subir).
- Recuperar nota apagada ou estragada (inclusive em `_Elvis`): histórico de versões do Obsidian Sync
  no app do Mac (nota > Histórico de versões do Sync).
- Desligar: `docker compose -f docker-compose.prod.yml --env-file .env.prod stop obsidian`. Para
  desligar de vez e apagar a sessão:
  `docker compose -f docker-compose.prod.yml --env-file .env.prod run --rm obsidian ob sync-unlink --path /vault`.
- Não use o app de desktop do Obsidian Sync na VPS ao mesmo tempo (a documentação do Obsidian avisa
  sobre conflitos com dois métodos no mesmo aparelho).

---

## Useful commands

```bash
# View all running containers
docker compose -f docker-compose.prod.yml ps

# Follow logs for all services
docker compose -f docker-compose.prod.yml logs -f

# Open psql shell
docker compose -f docker-compose.prod.yml exec postgres \
  psql -U elvis -d elvis

# Redis CLI
docker compose -f docker-compose.prod.yml exec redis redis-cli

# Restart a single service
docker compose -f docker-compose.prod.yml restart api

# Full stop (keeps volumes)
docker compose -f docker-compose.prod.yml down

# Full stop + delete volumes (DESTRUCTIVE — loses all data)
docker compose -f docker-compose.prod.yml down -v
```
