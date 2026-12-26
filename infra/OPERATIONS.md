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

**Gmail:**
```bash
docker compose -f docker-compose.prod.yml exec api \
  node -e "require('./dist/scripts/gmail-oauth-bootstrap.js').run()"
```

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
