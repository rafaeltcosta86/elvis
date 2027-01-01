# Elvis Assistant — Decisões de Arquitetura e Toolchain

> Atualizar sempre que uma decisão for revisada. Incluir data e justificativa.

---

## Stack principal

| Decisão | Escolha | Justificativa |
|---------|---------|---------------|
| Framework HTTP | **Express** | Familiar, ecossistema amplo, suficiente para o MVP |
| Runtime | **Node 22 LTS** | Versão LTS atual com melhor performance e suporte a ES2024 |
| Linguagem | **TypeScript** | Tipagem + suporte a monorepo com pnpm |
| ORM | **Prisma** | Migrations versionadas, type-safe, bom DX |
| Fila / Scheduler | **BullMQ + Redis** | Confiável para jobs recorrentes e lembretes |
| DB | **Postgres 16** | Relacional, suporta Json columns, confiável |

---

## Estrutura de repositório

```
apps/api/          ← Express API
apps/worker/       ← BullMQ worker
packages/shared/   ← tipos, schemas, utils compartilhados
infra/             ← Caddy, scripts de operação
prisma/            ← schema.prisma + migrations
```

> `apps/admin` (Next.js): **adiado para M9+**. Não incluir no scaffold inicial.

---

## Docker Compose — portas

| Serviço  | Porta host | Porta container |
|----------|-----------|-----------------|
| API      | 3000      | 3000            |
| Postgres | 5433      | 5432            |
| Redis    | 6380      | 6379            |

---

## Tooling

| Decisão | Escolha | Justificativa |
|---------|---------|---------------|
| Package manager | **pnpm workspaces** | |
| Linter | **ESLint flat config** (`eslint.config.mjs`) — ESLint 9+ | |
| Formatter | **Prettier** | |
| Docker base image | `node:22-alpine` | |
| Test framework | **Vitest 2.x** | Jest requer mais config TS; Vitest é nativo ESM/TS, mais rápido, API compatível com Jest |

---

## NLU — cérebro com Claude (M14, issue #114, [TRAD] 2026-12-26)

Substitui o desenho do M5 (regex + Groq com uma intenção por mensagem).

- **Comandos fixos continuam determinísticos e sem modelo:** `parseCommand` (regex), confirmação
  `1`/`2`/`/confirmar`/`/cancelar`, snooze `1`/`2`/`3`, `/atalho <msg>` com atalho cadastrado e `/custo`.
- **Texto livre** (`UNKNOWN` ou `/atalho` desconhecido) com `ELVIS_BRAIN=agent` vai para
  `lib/agentBrain.ts`: laço próprio sobre a Messages API (`@anthropic-ai/sdk`), modelo
  `claude-sonnet-5-6`, até 6 idas ao modelo por mensagem. Com `ELVIS_BRAIN=legacy` (padrão) segue o
  fluxo do Groq (`classifyIntent`).
- **Por que laço próprio:** a aprovação humana e o audit log ficam no nosso código; nenhuma ferramenta de
  terminal, arquivo ou web entra no processo (Agent SDK e Managed Agents descartados, ver issue #114).
- **Ferramentas (`lib/agentTools.ts`)** só embrulham funções que já existiam: leitura (tarefas, resumo do
  dia, agenda Outlook via `lib/calendarService.ts`, Gmail, contatos), escrita interna (tarefas, contatos;
  executam direto e gravam `audit_log` com `actor: 'elvis-agent'`) e **proposta** (`propor_mensagem_whatsapp`,
  `propor_evento_agenda`, `propor_apagar_contato`). Proposta só cria `Communication` `AWAITING_APPROVAL` +
  `pending:<dono>` (`lib/approvalGate.ts`); o envio continua exclusivo do `CONFIRM`. Não existe ferramenta que
  confirme, cancele, envie ou apague. Uma proposta por mensagem. A prévia `1️⃣ Confirmar | 2️⃣ Cancelar` é montada
  pelo código a partir do registro salvo e anexada ao fim da resposta.
- **Chamada:** `client.beta.messages.create` com `betas: ['server-side-fallback-2026-07-01']` e
  `fallbacks: 'default'` (recusa da checagem de segurança tenta de novo no Sonnet 5.5/5). Pensamento sempre
  ligado no Sonnet 5.6 (nada de `thinking`, `temperature` ou `tool_choice` forçado); esforço por
  `output_config.effort` (`LLM_EFFORT`, padrão `low`). Ferramentas `strict: true` e argumentos validados de
  novo com zod. Ferramentas só rodam com `stop_reason === 'tool_use'`; `refusal`, `max_tokens` e
  `schema_enforcement_failed` descartam a resposta e avisam o dono.
- **Cache de prompt:** system prompt e lista de ferramentas fixos (sem data, hora ou ids), com
  `cache_control`; a data e a hora vão no começo da mensagem do dono.
- **Contexto:** histórico em `llm:conv:<dono>` no Redis, expira após 30 min sem mensagem. Só acrescenta
  (`response.content` inteiro, sem edição); para encurtar, abre conversa nova.
- **Custo:** cada resposta grava uma linha em `LlmUsage` com tokens e `cost_usd` (preços em
  `lib/llmPricing.ts`). `/custo` mostra hoje, mês, conversas e % do teto (`LLM_MONTHLY_BUDGET_USD`, padrão 50);
  um aviso por mês no WhatsApp ao passar de 80%, fora do horário de silêncio. O teto real é o limite de gasto
  do workspace no Console da Anthropic.
- **Monitor de preços** (`lib/priceMonitor.ts`, decisão do dono em 30/12/2026): itens em `PriceWatchItem`,
  criados pelo cérebro com `vigiar_produto` só a partir da mensagem do dono (`comesFromOwner`). Uma checagem por
  dia (`PRICE_MONITOR_CRON`, padrão 08:42), numa fila BullMQ própria (`price-monitor`) consumida pela api, e
  `/monitor agora`. Cada item é uma chamada à Messages API com `web_search_20260318` e `web_fetch_20260318`
  (3 usos cada, sem ferramentas do Elvis); preço só conta se a URL da oferta foi aberta com `web_fetch` na mesma
  checagem. Aviso no WhatsApp só ao dono e só com novidade (até 10% acima do alvo, disponível, mais barato que o
  último aviso). Custo em `LlmUsage` com `conversation_id` `monitor:<execução>` e buscas a US$ 0,01; tetos
  `PRICE_MONITOR_MAX_RUN_USD` (0,50) e `PRICE_MONITOR_MONTHLY_BUDGET_USD` (10), e parada se o total do mês
  passar de 90% de `LLM_MONTHLY_BUDGET_USD`. `/custo` e `/monitor` mostram o gasto.
- **Vigia de e-mail** (`lib/emailWatch.ts`, pedido do dono em 01/01/2027): vigias em `EmailWatch` (remetente +
  até 5 palavras), criados com `vigiar_emails` só a partir da mensagem do dono. De hora em hora, das 7h às 22h
  (`EMAIL_WATCH_CRON`, na fila `price-monitor`), busca no Gmail (`gmail.readonly`, só cabeçalhos e trecho) por
  `from:(remetente) ("palavra" OR ...) newer_than:3d`, confere o remetente de novo e avisa o dono uma vez por e-mail
  (Redis, 30 dias), com o assunto sem links. Sem custo de API da Anthropic. Sem acesso ao Gmail, avisa uma vez por
  dia com o passo para renovar o token. `/monitor` mostra os vigias e o último estado do Gmail.
- **Modo simples:** sem `ANTHROPIC_API_KEY`, ou com erro da API antes de qualquer ação, o Groq responde e a
  mensagem ganha "⚠️ Cérebro novo indisponível agora; usei o modo simples.". O código do Groq fica até o
  cérebro novo estabilizar (remoção em issue própria).
- **Áudio do dono** com `ELVIS_BRAIN=agent` vai transcrito direto, sem `normalizeAudioCommand`; áudio
  encaminhado continua em `suggestAction`.

---

## Segurança

- Tokens OAuth: AES-GCM com master key via env (`OAUTH_ENC_KEY`)
- Secrets: somente via variáveis de ambiente, nunca commitar
- Approval gates obrigatórios: enviar e-mail, criar/alterar evento, msg para terceiros
- Envio honesto (dez/2026): `send` devolve `SendResult` e nunca lança. O `CONFIRM` trava a proposta com
  `updateMany` `AWAITING_APPROVAL → SENT` (só um "1" executa, inclusive depois de restart) e só responde
  "Enviado" com `ok`. Falha certa (allowlist, limite, Baileys recusou) devolve a proposta para
  `AWAITING_APPROVAL` e oferece o 1 de novo; resultado incerto (timeout) fica `SENT`, avisa o dono e não reenvia.
- Limite de envios (`WHATSAPP_RATE_LIMIT_HOUR/DAY`) vale só para terceiros: respostas ao dono (número,
  `@lid`, `COMMAND_GROUP_JID`) não contam nem são bloqueadas.

---

## Schema Prisma — decisões (Bloco 3)

| Campo | Decisão | Justificativa |
|-------|---------|---------------|
| `tasks.category` | `String` + validação Zod no app | Flexível para adicionar categorias sem migration |
| `tasks.priority` | Enum `LOW\|MEDIUM\|HIGH\|URGENT` | Tipagem segura, ordenável |
| `tasks.tags` | `Json` (array de strings) | Simples, sem join, suficiente para MVP |
| `oauth_tokens.encrypted_token_blob` | `String` (base64 AES-GCM) | Mais fácil de inspecionar/debugar |
| `audit_log` imutabilidade | Trigger Postgres via migration SQL custom | Garantia no banco, não depende de disciplina do app |
| `DailyPlan.date` | `String` (`"YYYY-MM-DD"`) | Evita ambiguidade de timezone |
| `UserProfile` | Single-row, criado on-demand na 1ª requisição | Sem seed necessário |

---

## M4 — Scheduler/worker (Bloco 8)

| Decisão | Escolha |
|---------|---------|
| Envio de mensagens nos jobs (pré-M5) | Mock/log — job monta mensagem e loga `[MOCK] enviaria: ...` |
| Briefing | 07:30 |
| Check-in | 13:30 |
| Review | 20:00 |
| Resumo e-mails | 18:00 |
| Quiet hours | 22:00–07:00 |

---

## M6 — Outlook Calendar (Bloco 12 [TRAD], 2026-03-16)

| Decisão | Escolha | Justificativa |
|---------|---------|---------------|
| OAuth flow Microsoft Graph | **Device Code Flow** | App pessoal single-tenant; sem UI; token inicial raro; zero infra de redirect |
| Biblioteca Graph API | **axios direto** (já no projeto) | Escopo pequeno (eventos do dia/semana); não vale overhead do SDK oficial |
| OAUTH_ENC_KEY formato | **32 bytes hex** (64 chars) | `openssl rand -hex 32`; fácil de inspecionar, AES-GCM 256-bit |
| Mock strategy em testes | **`vi.mock`** (Vitest nativo) | Unit tests puros; zero deps extras; suficiente para oauthService e rotas de calendário |

**Crypto:** AES-GCM, chave 32 bytes hex, IV aleatório por criptografia, armazenar como `iv:ciphertext` (ambos hex) na coluna `encrypted_token_blob`.

**Bootstrap OAuth (1ª vez):**
1. Rodar `pnpm --filter api ts-node src/scripts/oauth-bootstrap.ts`
2. Script imprime URL + device code no terminal
3. Usuário autoriza no browser
4. Script persiste token no banco criptografado

### POST /calendar/events (Bloco 15 [TRAD], 2026-03-16)

| Decisão | Escolha | Justificativa |
|---------|---------|---------------|
| Approval gate | `dry_run: false` no body | Simplicidade; gate de negócio fica no WhatsApp bot (preview → confirma → reenvia com `dry_run:false`) |
| Conflict detection | Query `GET /me/calendarView` com janela proposta; `value.length > 0` = conflito | Sem heurísticas de deslocamento por ora; conflito informativo (não bloqueia criação) |
| Reminders | Campo `reminders: number[]` no body (minutos antes), default `[1440, 120]` | Graph API aceita apenas 1 reminder por evento; usar `Math.min(...reminders)` para `reminderMinutesBeforeStart` |
| Endpoint Graph | `POST /me/events` | Standard Graph Calendar API |

**Request:** `{ title, start (ISO), duration_min, dry_run? (default true), location?, reminders? }`

**Response dry_run true:** `{ preview: { title, start, end, location }, action: "dry_run", conflicts: [] }`

**Response dry_run false:** `{ event: { id, title, start, end }, action: "created", conflicts: [] }`

---

## M7 — E-mail Outlook + Gmail (Bloco 17 [TRAD], 2026-03-19)

| Decisão | Escolha | Justificativa |
|---------|---------|---------------|
| Gmail OAuth flow | **Localhost loopback redirect** (`redirect_uri=http://localhost:<PORT>`) | Google deprecated OOB flow em 2022; loopback é o padrão para apps Desktop single-user |
| Tipo de app Google Cloud | **Desktop app** | Sem UI web; permite loopback redirect; escopos `gmail.readonly` + `gmail.send` |
| Biblioteca Gmail | **`googleapis` npm** | Cliente oficial Google; gerencia refresh de token via `OAuth2Client`; mesma lib para outros Google APIs no futuro |
| Token Google — formato no blob | **JSON** `{access_token, refresh_token, expiry_date}` criptografado como blob AES-256-GCM | Google exige refresh_token persistido para renovar o access_token; Microsoft só precisa do access_token |
| oauthService — extensão | Adicionar `storeTokenForProvider(provider, blob)` + `getTokenForProvider(provider)` **sem quebrar** `storeToken`/`getToken` existentes | Backward compat com M6; 9 testes existentes continuam verdes |
| Classificação de importância | **3 sinais determinísticos**: domínio em `KNOWN_CONTACT_DOMAINS` (env), keyword em `IMPORTANT_KEYWORDS` (env), `isReply=true` | Zero ML no MVP; configurável por env; totalmente unit-testável como função pura |
| Erros no summary | **502 se qualquer provedor falhar** (sem resultados parciais) | Evita confusão com resumos incompletos; revisitar em M8 |
| SEND_ENABLED flag | `process.env.SEND_ENABLED !== 'true'` (default = bloqueado) | Safe by default: env ausente ou mal digitada bloqueia envios reais |
| Shared service | `lib/emailService.ts` exporta `getEmailSummary()` usada por route e webhook | Sem HTTP self-call; reutilização direta via import |

**Bootstrap Gmail (1ª vez):**
1. Criar credencial "Desktop app" no Google Cloud Console com escopos `gmail.readonly` + `gmail.send`
2. Definir `GOOGLE_CLIENT_ID` e `GOOGLE_CLIENT_SECRET` no `.env`
3. Rodar `pnpm --filter api ts-node src/scripts/gmail-oauth-bootstrap.ts`
4. Script inicia servidor HTTP local, imprime URL de autorização
5. Usuário autoriza no browser → script troca code por tokens → persiste blob JSON criptografado para `provider=GOOGLE`

---

## M8 — User Model / "Wow factor" (Bloco 24 [TRAD], 2026-03-19)

| Decisão | Escolha | Justificativa |
|---------|---------|---------------|
| Sinais capturados | `task.done` + `task.postponed` (já no AuditLog); `task.created` para relatório semanal | Sinais de alta qualidade já persistidos; sem custo extra |
| Inferência de horário preferido | Hora do dia (0–23) dos eventos `task.done` nos últimos 30 dias; bucket por período | Simples, determinístico, testável como função pura |
| Inferência de categoria top | Contagem de `task.done` por `category` via join com Task por `entity_id` → top-3 | Aproveita dado já existente sem nova coluna |
| Confidence score | `{ data_points: N, last_updated: ISO, sufficient: boolean }` — threshold mínimo 5 eventos | Evita recomendações prematuras; usuário vê progresso |
| Quando rodar inferência | On-demand em `GET /user/profile` + ao fim de cada `weeklyReportJob` | Sem custo adicional de job assíncrono no MVP |
| Proactivity level | Escala 1–5 (default 3); `/mais-proativo` += 1, `/menos-proativo` -= 1, clamped 1–5 | Controle granular; suficiente para MVP |
| Email signal | `[-]` adiado para M9+ — requer read-receipt integration (Graph/Gmail) | Alta complexidade, sinal fraco no MVP |
| Relatório semanal | Domingo 20:00 BRT; formato WhatsApp amigável; mock/log se NanoClaw não configurado | Consistente com outros jobs do scheduler |

**Períodos do dia:**
- Manhã: 6–11h
- Tarde: 12–17h
- Noite: 18–22h
- Desconhecido: fora ou dados insuficientes

---

## M9 — Deploy Hostinger (Bloco 30 [TRAD], 2026-03-20)

### docker-compose.prod.yml

| Decisão | Escolha | Justificativa |
|---------|---------|---------------|
| Bind mounts de código | **Nenhum** — imagens pré-compiladas pelo Dockerfile | Produção nunca expõe código-fonte no filesystem do host |
| Restart policy | `unless-stopped` para todos os serviços | Auto-recovery em falhas; para manualmente com `docker compose stop` |
| Env vars | `env_file: .env.prod` no topo do compose | Secrets em arquivo separado, nunca commitar; `.env.prod.example` documenta as chaves |
| Network mode | Bridge network interna `elvis_prod` | API e worker falam com postgres/redis pelo nome do serviço |
| Caddy | Serviço extra no compose, mapeando 80 e 443 pro host | Gerencia TLS Let's Encrypt automaticamente; forward port 80/443 → api:3000 |
| Volumes | `postgres_data_prod` + `redis_data_prod` para persistência | Separados dos volumes de dev |
| Migrations em prod | `prisma migrate deploy` como entrypoint condicional na imagem da API | `migrate deploy` aplica migrations pendentes sem reset; seguro para CI/CD |
| Health checks | Reaproveitados do compose dev (postgres e redis) | Evita api/worker subir antes do banco estar pronto |

### Caddy (reverse proxy + TLS)

| Decisão | Escolha | Justificativa |
|---------|---------|---------------|
| Config | `infra/Caddyfile` — `<DOMAIN> { reverse_proxy api:3000 }` | Mínimo para TLS automático + proxy |
| TLS | Let's Encrypt automático via ACME (padrão Caddy) | Zero config manual; renovação automática |
| Volume | `caddy_data` e `caddy_config` para persistir certificados entre restarts | Evita rate-limit do Let's Encrypt |

### Alertas

| Decisão | Escolha | Justificativa |
|---------|---------|---------------|
| Job failure | BullMQ `queue.on('failed')` global no worker → `nanoclawClient.sendMessage()` | Reutiliza canal existente; alerta chega no WhatsApp do usuário |
| OAuth refresh failure | `oauthService.getToken/getTokenForProvider` lança erro → worker catches + envia alerta | Ponto de falha crítico para calendário e e-mail |
| Fila travada | Job `queueHealthCheck` a cada 1h: conta `waiting+active > QUEUE_STUCK_THRESHOLD` (default 20) → alerta | Threshold configurável via env |
| Silenciamento | Alerts respeitam quiet hours (22:00–07:00) do nanoclawClient | Consistente com resto do sistema |

### Backup

| Decisão | Escolha | Justificativa |
|---------|---------|---------------|
| Ferramenta | `pg_dump` via `docker exec` do container postgres | Sem dependências extras; dump custom format (-Fc) comprime melhor |
| Retenção | 7 dias — `find backups/ -mtime +6 -delete`, só depois de um dump válido | Balance entre segurança e espaço em disco; um backup que falha não apaga os bons |
| Destino | `$PROJECT_ROOT/backups/` no host | Simples; usuário responsável por replicar para S3/Dropbox se necessário |
| Agendamento | `/etc/cron.d/elvis-backup` instalado por `scripts/install-backup-cron.sh` (03:00 UTC, log em `/var/log/elvis-backup.log` com logrotate) | Às 03:00 UTC, baixo tráfego; instalação idempotente em um comando (2026-12-26) |
| Restauração | `scripts/restore.sh <dump>`: confere o dump, pede confirmação, recria o banco | Documentado no guia de operação |
| Leitura do `.env.prod` | Nunca `source`: usuário/banco vêm do container `postgres`; o arquivo só vai para `docker compose --env-file` | O formato dotenv do Docker aceita valores com espaço sem aspas (ex.: `IMPORTANT_KEYWORDS`), que o bash executa como comando — quebrava o backup (2026-12-26) |

### Scripts de operação

| Script | Função |
|--------|--------|
| `scripts/backup.sh` | Dump Postgres + retenção 7 dias |
| `scripts/install-backup-cron.sh` | Agenda o backup diário na VPS (idempotente, `--uninstall`) |
| `scripts/restore.sh` | Restaura dump específico |
| `scripts/smoke-test.sh` | Valida /health, /status, /today após deploy |
| `scripts/deploy.sh` | Pull imagens → migrate deploy → docker compose up -d |
| `scripts/deploy-remote.sh` | Comando forçado da chave do deploy automático: aceita só `deploy <sha> [--skip-build]` |
| `scripts/deploy-key.sh` | Gera e instala na VPS a chave restrita do deploy automático |

---

## M16 — Deploy automático a cada merge ([TRAD], 2026-12-27)

Pedido do dono: o ok do merge vira o ok do deploy, sem depender do computador dele.

| Decisão | Escolha | Justificativa |
|---------|---------|---------------|
| Gatilho | `.github/workflows/deploy.yml` em push na `main` (fora `docs/` e `.md`) e `workflow_dispatch`; nunca em `pull_request` | Código de PR não chega aos segredos de produção |
| Portão | Job `verificar` (typecheck + testes) antes do job `deploy` | Não depende de o Sentinel rodar no push (ele filtra caminhos) |
| Segredos | Ambiente `producao` liberado só para a `main`: `VPS_HOST`, `VPS_SSH_KEY`, `VPS_KNOWN_HOSTS` | Um branch qualquer não lê a chave; host conferido (`StrictHostKeyChecking=yes`) |
| Acesso à VPS | Chave ed25519 no `authorized_keys` do root com `restrict,command="scripts/deploy-remote.sh"` | Mesmo vazada, só roda o deploy; sem shell, túnel ou pty |
| O que roda | `deploy-remote.sh` aceita só `deploy <sha de 40 caracteres> [--skip-build]`, avança a `main` por fast-forward até o sha (só se o sha estiver na `main` do GitHub) e chama o `deploy.sh` | Deploy do commit exato que passou na verificação; nunca merge ou reset na VPS |
| Robustez | Worker destacado (`setsid`) com trava `flock` compartilhada com o `deploy.sh` manual; `concurrency` no Actions | Queda do SSH não interrompe um deploy no meio; nunca dois deploys juntos |
| Logs | Completo em `/var/log/elvis-deploy/` na VPS; no Actions só etapas e PASS/FAIL com endereços mascarados | Logs do Actions são públicos neste repositório |
| Smoke test | `deploy.sh` sai com 3 quando só o smoke reprovou; reprovação em `health`/`status` = falha, nas demais = aviso | Integração sem token (ex.: calendário) não deixa todo deploy vermelho |
| Aviso de falha | Job vermelho + e-mail do GitHub | Sem depender do Elvis estar de pé para avisar que ele caiu |

---

## M13 — Segurança e escopo ([TRAD], 2026-12-26)

Decisões do dono no canal do Claude Duet, após auditoria antes de religar o chip.

| Decisão | Escolha | Justificativa |
|---------|---------|---------------|
| Quem comanda o Elvis | **Só o dono**: self-chat, grupo de comandos (autor = dono) ou DM cujo remetente resolve para `OWNER_PHONE` | A ponte tratava todo DM como comando e reescrevia o remetente para `OWNER_PHONE`: um estranho podia pedir envios e confirmar com "1" (inclusive pendências do dono) |
| Identificar o dono em DM `@lid` | `remoteJid` de telefone → `remoteJidAlt`/`participantAlt` → mapa LID→PN do Baileys 7 → `OWNER_LID` (env, opcional) | Seguro por padrão: sem prova de que é o dono, não é comando. `OWNER_LID` é a saída acionável se o PN não resolver |
| Defesa em profundidade | `ownerGuard.isOwnerSender` nos webhooks de texto e áudio | A API não confia cegamente no gateway |
| Resposta de contato (#106) | Opção B: detectar pelo remetente. Contato cadastrado → aviso ao dono (`/webhook/baileys-contact`), nunca comando. Desconhecido → ignorado | Avisar desconhecidos gastaria o rate limit global do WhatsApp e abriria spam |
| Exposição HTTP | Caddy no compose (80/443); `api` só em `127.0.0.1:3000`; Caddyfile expõe **apenas `/health`** | As rotas da API não têm autenticação própria (tarefas, e-mail, calendário, jobs) e estavam abertas na porta 3000 |
| Outlook Mail (conta corporativa) | Desligado por padrão: `OUTLOOK_MAIL_ENABLED=true` religa | Dono não quer o e-mail corporativo lido num servidor pessoal |
| Outlook Calendar | **Mantido** como está (decisão do dono, 2026-12-26) | Só a leitura de e-mail sai; agenda continua útil para eventos com aprovação |
| Proatividade | Exclusiva do **Claude Duet**. `briefing`, `checkin`, `review`, `emailSummary`, `weeklyReport` desligados (`PROACTIVE_JOBS_ENABLED=true` religa); `reminder` e `queueHealthCheck` mantidos | Evita mensagens em dobro. Worker remove os agendamentos antigos do Redis ao subir |

> Substitui a linha "Caddy" do M9: o Caddy agora está de fato no compose, mas **não** faz proxy de tudo.

---

## M15 — Cofre do Obsidian como memória (issue #115, [TRAD] 2026-12-26)

Desenho A escolhido pelo dono: o cofre `obsidian-pessoal` sincroniza na VPS pelo Obsidian Headless e o
worker espelha o que pode ser lido para um repositório privado que o Claude Duet lê.

| Decisão | Escolha | Justificativa |
|---------|---------|---------------|
| Sincronização | Serviço `obsidian` (`infra/obsidian`, `node:22-slim` + `obsidian-headless` 0.0.14 fixo), `ob sync` em laço a cada 60 s, modo `bidirectional` | `ob sync-status` não dá a hora da última sincronização; o laço grava `/obsidian-state/ultima-sincronizacao` para o `/status` e o alerta de 6 h |
| Onde fica o cofre | `/opt/elvis-data/vault`, **fora** de `/opt/elvis` | O build do Docker copia `/opt/elvis` inteiro (`COPY . .`); `vault/` também está no `.dockerignore` e no `.gitignore` |
| Exclusões do Sync | `VAULT_EXCLUDED_FOLDERS` no `.env.prod`, reaplicado pelo serviço a cada subida; lista vazia impede a sincronização | Uma lista vazia limparia a exclusão e baixaria a Mckinsey inteira |
| Notas soltas da raiz da `Mckinsey` | Ficam no disco da VPS (decisão do dono, 26/12) | A exclusão do Sync é só por pasta; o código não lê nem espelha |
| Regra de leitura | **Inclusão** em `packages/shared/src/vault/policy.ts`: fora de `Mckinsey/` tudo `.md`; dentro, só `Mckinsey/1. Geral/**`; caixa diferente, nota solta e subpasta nova ficam de fora; caminhos em NFC; recusa `..`, absolutos, ocultos e links simbólicos | Defesa em profundidade além da exclusão do Sync |
| Único ponto de disco | `packages/shared/src/vault/fsVault.ts` (api e worker usam o mesmo código) | A issue pedia `apps/api/src/lib/vault.ts`; o espelho roda no worker, que é outro pacote, então a regra foi para o `shared` e a api ficou com busca, leitura, anotação e delegação (`lib/vault.ts`) |
| Escrita | Montagem do cofre somente leitura em api e worker, com `_Elvis` por cima com escrita; no código, só `.md` em `_Elvis/` | O sistema de arquivos recusa escrita fora de `_Elvis` mesmo com bug |
| Ferramentas do cérebro | `buscar_no_cofre` (até ~8 mil caracteres), `ler_nota` (até 20 mil), `anotar_no_cofre`, `delegar_ao_duet` | Leitura grava `vault.search` / `vault.read` no `audit_log` sem conteúdo |
| Origem do texto gravado | `anotar_no_cofre` e o pedido de `delegar_ao_duet` só aceitam texto cujas palavras (comparadas pelo começo, sem acento) estão em 60%+ na mensagem atual do dono | Texto de e-mail, contato ou do próprio cofre não vira anotação nem tarefa |
| Fila do Claude Duet | `_Elvis/fila/AAAA-MM-DD-slug.md` (frontmatter `status`, `titulo`, `criado_em`, `prazo`, `origem`); resultado em `_Elvis/duet/<mesmo nome>.md` com `fila:` e `resumo:` | Um escritor por pasta; o worker só muda o frontmatter do item para `feito` |
| Espelho | Job `vaultMirror` no worker a cada 15 min (`apps/worker/src/lib/vaultMirror.ts`, único ponto da deploy key); clone descartável; traz só `_Elvis/duet/*.md`; copia só o que a regra permite; confere o índice inteiro antes do push e aborta se houver caminho fora da regra | AC6 |
| Chave do espelho | Deploy key ed25519 gerada na VPS (`scripts/elvis-memoria-key.sh`), escrita só em `elvis-memoria`, montada só no worker; host do GitHub conferido por `infra/obsidian/github_known_hosts` (ed25519, impressão digital conferida com a documentação do GitHub) | Invariante 3 no espírito: credencial isolada num só módulo |
| Aviso do resultado | Uma mensagem ao dono por item da fila (idempotente pelo frontmatter `avisado_em` e por uma chave no Redis), fora do horário de silêncio; falha no envio tenta na próxima execução | Exceção autorizada à regra "proatividade só no Claude Duet" (decisão 6) |
| Saúde | `/status` (WhatsApp e HTTP) mostra a última sincronização, subpastas da Mckinsey fora da exclusão e o estado do espelho; o `queueHealthCheck` alerta uma vez por dia por problema | AC2, AC7, AC8 |

---

## Revisões futuras (pontos em aberto)

- ~~Validação de assinatura do webhook NanoClaw~~ → **resolvido:** Bearer token simples (`Authorization: Bearer <WEBHOOK_SECRET>` via env). Revisar se NanoClaw suportar HMAC no futuro.
- ~~Critério exato de "tarefa urgente" para o `/today`~~ → **resolvido:** urgente = `due_at <= hoje` OU `priority = URGENT` (qualquer status PENDING/IN_PROGRESS)
- Política de categorias padrão e correção rápida pelo usuário (antes de M2)

---

## Claude Code — Instruções de Desenvolvimento

### Fluxo obrigatório

Antes de iniciar qualquer implementação (feature, bugfix, refactor, docs):

1. Verificar branch atual (`git branch --show-current`)
2. Se em `main`, criar branch descritiva antes de qualquer alteração:
   ```
   git checkout -b <tipo>/<descricao-curta>
   ```
   Tipos: `feat/`, `fix/`, `refactor/`, `docs/`, `chore/`
3. Commits atômicos e descritivos ao longo do trabalho
4. Ao concluir, criar Pull Request com título e descrição claros e `Closes #N` no corpo
5. Testes, typecheck e Sentinel precisam estar verdes; o merge só acontece com o ok explícito do usuário

### Quando escrever especificação

Especificação (no corpo da issue, aprovada pelo usuário antes do código) só para mudanças grandes ou arriscadas: schema, segurança, nova capacidade ou integração externa. Mudanças pequenas vão direto para branch + PR. Não há labels de etapa (`stage:*`, `spec:aprovado`), bot de aprovação nem automação de board.

### Por que isso importa

- Mudanças trackeáveis via histórico de PRs
- Facilita revisão, rollback e entendimento do contexto de cada alteração
- Evita commits diretos em `main` que dificultam rastreabilidade

### Exceções

Só commitar direto em `main` se o usuário **explicitamente** pedir.

### O que NÃO fazer

- **Nunca modificar arquivos em `.github/` sem pedido explícito do usuário** — os workflows (Sentinel, typecheck, proteção de `.github/`) e o CODEOWNERS são o portão de qualidade do projeto. Se uma feature precisar de mudança neles, sinalizar explicitamente ao usuário.

---

## Definition of Done — obrigatório para toda feature

Uma feature só está pronta quando **todos** os critérios abaixo forem atendidos. Não criar PR sem isso.

### 1. Pré-requisitos de integração verificados

Antes de planejar qualquer feature que dependa de serviço externo (OAuth, API key, banco, fila):

- **Listar explicitamente** cada pré-requisito no plano: *"Esta feature exige que X esteja configurado em produção"*
- **Verificar o estado atual**: o pré-requisito existe? Está ativo? (ex: `oauth_tokens` tem entrada? A env var está definida?)
- Se o pré-requisito **não estiver satisfeito**, o plano deve incluir o passo de configurá-lo **antes** da implementação, ou marcar a feature como bloqueada

### 2. Cobertura de testes obrigatória

Para toda feature que chama serviço externo ou depende de configuração:

| Cenário | Teste obrigatório |
|---|---|
| Serviço externo não configurado (env ausente, token nulo) | Deve retornar mensagem de erro **acionável** para o usuário, não 503 genérico |
| Happy path com mock | Verifica o fluxo completo até a resposta final para o usuário |
| Confirmação/cancelamento (quando aplicável) | Verifica os dois caminhos |

Regra: **se o código tem um `if (!token) return 503`**, deve ter um teste que cobre esse branch E um teste que verifica o que o **usuário vê** (não só o status HTTP).

### 3. Mensagens de erro acionáveis

Quando uma integração não está configurada, o usuário deve receber uma mensagem que explica o que fazer:

```
❌ Calendário não configurado. Execute o OAuth bootstrap no servidor para habilitar esta função.
```

Nunca retornar silêncio, timeout ou erro genérico para o canal WhatsApp.

### 4. Smoke test após deploy

Após qualquer deploy em produção que envolva nova integração:
- Executar o caminho feliz manualmente (ou via `scripts/smoke-test.sh` quando cobrir a rota)
- Registrar o resultado no PR ou em comentário na issue

### Por que isso importa

O critério de sucesso é receber o **menor número possível de apontamentos do Sentinel**. Apontamentos do Sentinel em produção são regressões que chegaram ao usuário — a meta é zero.

Problemas de integração não configurada (como OAuth do Outlook no M13) devem ser capturados no planejamento, não descobertos pelo usuário ao testar.
