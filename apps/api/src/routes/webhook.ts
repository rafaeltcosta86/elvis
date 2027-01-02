import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { type Task } from '@prisma/client';
import { parseCommand, COMMAND_REGISTRY } from '../lib/commandParser';
import { sendWhatsApp } from '../lib/nanoclawClient';
import prisma from '../lib/prisma';
import { addDays, nextMonday, nextDay, format, parseISO, setHours, setMinutes } from 'date-fns';
import { utcToZonedTime, zonedTimeToUtc } from 'date-fns-tz';
import { getEmailSummary } from '../lib/emailService';
import { getOrCreateProfile } from '../lib/userModel';
import {
  findByAlias,
  findByName,
  addAlias,
  createContact,
  setOwnerAlias,
  updateContact,
  listContacts,
  deleteContact,
  findByPhone,
} from '../lib/contactService';
import { isOwnerSender } from '../lib/ownerGuard';
import {
  classifyIntent,
  suggestAction,
  normalizeAudioCommand,
  extractReminder,
  generateIntroduction,
} from '../lib/llmService';
import { getToken } from '../lib/oauthService';
import { transcribeAudio } from '../lib/whisperService';
import multer from 'multer';
import redis from '../lib/redis';
import { sanitizeError } from '../lib/logger';
import { runAgent, isAgentBrainEnabled } from '../lib/agentBrain';
import { formatVaultStatus } from '../lib/vaultStatus';
import { formatCostReport } from '../lib/llmUsage';
import { formatMonitorList, runPriceMonitor, runReportText, markAlerted } from '../lib/priceMonitor';
import { checkEmailWatches, markSeen, emailAlertText, mayHaveSent } from '../lib/emailWatch';
import {
  savePending,
  getPending,
  clearPending,
  draftPreview,
  eventPreview,
  deleteContactPreview,
  resolveMessageContact,
} from '../lib/approvalGate';

const router = Router();
const TIMEZONE = 'America/Sao_Paulo';

const DAY_MAP: Record<string, 0 | 1 | 2 | 3 | 4 | 5 | 6> = {
  domingo: 0,
  segunda: 1,
  terca: 2,
  quarta: 3,
  quinta: 4,
  sexta: 5,
  sabado: 6,
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
};

// Resolve relative date strings (e.g. "quinta", "amanhã", "YYYY-MM-DD") to ISO date
function resolveDate(dateStr: string): string {
  const now = utcToZonedTime(new Date(), TIMEZONE);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const lower = dateStr.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  if (lower === 'hoje' || lower === 'today') return format(today, 'yyyy-MM-dd');
  if (lower === 'amanha' || lower === 'tomorrow') return format(addDays(today, 1), 'yyyy-MM-dd');
  if (lower === 'proxima segunda' || lower === 'next monday') return format(nextMonday(today), 'yyyy-MM-dd');

  for (const [key, dayOfWeek] of Object.entries(DAY_MAP)) {
    if (lower.startsWith(key)) {
      const resolved = nextDay(today, dayOfWeek);
      return format(resolved, 'yyyy-MM-dd');
    }
  }

  // Already ISO (YYYY-MM-DD)
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return dateStr;

  // Fallback: tomorrow
  return format(addDays(today, 1), 'yyyy-MM-dd');
}

function buildEventStartISO(dateStr: string, timeStr: string): string {
  const datePart = resolveDate(dateStr);
  const [h, m] = timeStr.split(':').map(Number);
  const dt = setMinutes(setHours(parseISO(datePart), h ?? 0), m ?? 0);
  return format(dt, "yyyy-MM-dd'T'HH:mm:ss");
}

// Helper para centralizar lógica de envio de mensagem (dry-run/draft)
async function processSendMessage(sender_id: string, contactIdentifier: string, message: string, auditAction = 'whatsapp.draft') {
  const contact = await resolveMessageContact(contactIdentifier);

  if (!contact) {
    return `❌ "${contactIdentifier}" não encontrado. Cadastre com /criar-contato ou adicione em WHATSAPP_CONTACTS=nome:numero`;
  }

  const comm = await prisma.communication.create({
    data: {
      provider: 'WHATSAPP',
      type: 'DRAFT',
      to: contact.phone,
      body: message,
      status: 'AWAITING_APPROVAL',
      metadata: { contactName: contact.name, sender_id },
    },
  });

  await prisma.auditLog.create({
    data: {
      actor: 'user',
      action: auditAction,
      entity_type: 'Communication',
      entity_id: comm.id,
      summary: `Draft WhatsApp para ${contact.name} (${contact.phone})`,
    },
  });

  await savePending(sender_id, comm.id);
  return draftPreview(contact.name, message);
}

// Validate Bearer token against a given secret
function validateToken(authHeader: string | undefined, secret: string): boolean {
  if (!authHeader) return false;
  const parts = authHeader.split(' ');
  if (parts.length !== 2) return false;

  const [type, token] = parts;
  if (type !== 'Bearer') return false;

  const tokenBuffer = Buffer.from(token);
  const secretBuffer = Buffer.from(secret);

  if (tokenBuffer.length !== secretBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(tokenBuffer, secretBuffer);
}

const SEND_FAILURE_TEXT: Record<'blocked' | 'rate_limited' | 'failed', string> = {
  blocked: 'o número não está liberado para envio (allowlist)',
  rate_limited: 'atingi o limite de envios a terceiros (WHATSAPP_RATE_LIMIT_HOUR / WHATSAPP_RATE_LIMIT_DAY)',
  failed: 'o WhatsApp do Elvis recusou ou está desconectado',
};

/** Passa AWAITING_APPROVAL → SENT de forma atômica. false = outro "1" já levou. */
async function claimCommunication(id: string): Promise<boolean> {
  const { count } = await prisma.communication.updateMany({
    where: { id, status: 'AWAITING_APPROVAL' },
    data: { status: 'SENT', approved_at: new Date() },
  });
  return count === 1;
}

/**
 * Desfaz a trava quando a ação com certeza não aconteceu e torna esta proposta a pendente,
 * para o "1"/"2" oferecido na resposta valer para ela (e não para outra proposta mais nova).
 */
async function releaseCommunication(id: string, senderId: string): Promise<void> {
  await prisma.communication.updateMany({
    where: { id, status: 'SENT' },
    data: { status: 'AWAITING_APPROVAL', approved_at: null },
  });
  await savePending(senderId, id);
}

const RECENT_PROPOSAL_MS = 60 * 60 * 1000;

/** Descreve uma proposta para o dono, com o gênero certo para concordar o particípio. */
function describeProposal(meta: Record<string, unknown>, to: string | null): { text: string; fem: boolean } {
  if (meta?.kind === 'CREATE_EVENT') return { text: `o evento *${String(meta.title ?? '')}*`, fem: false };
  if (meta?.kind === 'DELETE_CONTACT') return { text: `a remoção do contato ${String(meta.contactName ?? '')}`, fem: true };
  if (meta?.source === 'audio_forwarded') return { text: 'a sugestão do áudio', fem: true };
  return { text: `a mensagem para ${String(meta?.contactName ?? to ?? 'o contato')}`, fem: true };
}

/**
 * Resposta para "1"/"2" sem pedido pendente: em vez de "Solicitação não encontrada",
 * conta o que aconteceu com o último pedido deste remetente na última hora.
 */
async function nothingPendingText(senderId: string, verb: 'confirmar' | 'cancelar'): Promise<string> {
  const head = `ℹ️ Nada pendente para ${verb}`;
  const none = '\n\n👉 Próximo passo: nenhum.';
  const last = await prisma.communication
    .findFirst({
      where: {
        metadata: { path: ['sender_id'], equals: senderId },
        created_at: { gte: new Date(Date.now() - RECENT_PROPOSAL_MS) },
      },
      orderBy: { created_at: 'desc' },
    })
    .catch(() => null);
  if (!last) return `${head}.${none}`;

  const { text, fem } = describeProposal(last.metadata as Record<string, unknown>, last.to);
  const end = fem ? 'a' : 'o';
  if (last.status === 'SENT') return `${head}: ${text} já foi confirmad${end}.${none}`;
  if (last.status === 'CANCELLED') return `${head}: ${text} foi cancelad${end}.${none}`;
  if (last.status === 'AWAITING_APPROVAL') {
    return `${head}: ${text} passou do prazo de confirmação.\n\n👉 Próximo passo: se ainda quiser, peça de novo.`;
  }
  return `${head}.${none}`;
}

const AGENT_FALLBACK_NOTICE = '⚠️ Cérebro novo indisponível agora; usei o modo simples.';

// Cérebro com Claude (ELVIS_BRAIN=agent). null = indisponível: segue o modo simples (Groq).
async function tryAgent(sender_id: string, text: string): Promise<string | null> {
  try {
    return await runAgent(sender_id, text);
  } catch (err) {
    console.error('[Webhook] cérebro novo indisponível, usando modo simples:', sanitizeError(err));
    return null;
  }
}

// Core handler — shared by all webhook providers
async function handleIncomingWhatsApp(
  sender_id: string,
  message_text: string
): Promise<string> {
  const pendingId = await getPending(sender_id);
  const trimmed = message_text.trim();

  // If there's a pending confirmation (like SEND_TO or CREATE_EVENT),
  // and the message is 1 or 2, it should be handled by standard parseCommand (CONFIRM/CANCEL)
  // AC4: confirmation has precedence over snooze.
  if (pendingId && (trimmed === '1' || trimmed === '2')) {
    // Let it fall through to parseCommand and then the switch(intent)
  } else {
    // Check for pending snooze
    const snoozeKey = `pending:snooze:${sender_id}`;
    const snoozeData = await redis.get(snoozeKey);

    if (snoozeData && ['1', '2', '3'].includes(trimmed)) {
      const { reminderId, originalHour, originalMinute } = JSON.parse(snoozeData);
      let newRemindAt: Date;
      const now = new Date();

      if (trimmed === '1') {
        newRemindAt = new Date(now.getTime() + 60 * 60 * 1000);
      } else if (trimmed === '2') {
        newRemindAt = new Date(now.getTime() + 4 * 60 * 60 * 1000);
      } else {
        // Option 3: next day same time BRT
        const brtNow = utcToZonedTime(now, TIMEZONE);
        let targetDate = addDays(brtNow, 1);
        targetDate = setHours(targetDate, originalHour);
        targetDate = setMinutes(targetDate, originalMinute);
        newRemindAt = zonedTimeToUtc(targetDate, TIMEZONE);
      }

      await prisma.reminder.update({
        where: { id: reminderId },
        data: { remind_at: newRemindAt, status: 'SCHEDULED' },
      });

      await redis.del(snoozeKey);
      const brtRescheduled = utcToZonedTime(newRemindAt, TIMEZONE);
      return `✅ Lembrete reagendado para ${format(brtRescheduled, 'dd/MM/yyyy')} às ${format(brtRescheduled, 'HH:mm')} (BRT).`;
    }
  }

  const { intent, args } = parseCommand(message_text);
  let responseText = '';
  let usedFallback = false;

  switch (intent) {
      case 'LIST_COMMANDS': {
        const list = COMMAND_REGISTRY.map((c) => `${c.usage || c.name} — ${c.desc}`).join('\n');
        responseText = `🗂️ Comandos disponíveis:\n\n${list}\n\n💡 Use /<comando> desc para saber mais sobre qualquer comando.`;
        break;
      }

      case 'DESCRIBE_COMMAND': {
        const cmd = COMMAND_REGISTRY.find((c) => c.name === args?.commandName);
        if (cmd) {
          responseText = `${cmd.name} — ${cmd.desc}${cmd.usage ? `\nUso: ${cmd.usage}` : ''}`;
        } else {
          responseText = '❌ Comando não reconhecido. Use /comandos para ver a lista completa.';
        }
        break;
      }

      case 'LIST_CONTACTS': {
        const contacts = await listContacts();
        if (contacts.length === 0) {
          responseText = '📋 Nenhum contato cadastrado.';
        } else {
          const list = contacts
            .map((c) => {
              const alias = c.aliases[0] || '';
              const formattedAlias = alias.startsWith('/') ? alias : `/${alias}`;
              return `• ${c.name} — ${formattedAlias}`;
            })
            .join('\n');
          responseText = `📋 Seus contatos (${contacts.length}):\n${list}`;
        }
        break;
      }

      case 'LIST_TASKS': {
        const tasks = await prisma.task.findMany({
          where: { status: { in: ['PENDING', 'IN_PROGRESS'] } },
          orderBy: { created_at: 'asc' },
        });

        if (tasks.length === 0) {
          responseText = 'Nenhuma tarefa pendente, pode relaxar! 😎';
        } else {
          const list = tasks
            .map((t, index) => `${index + 1}. ${t.title}`)
            .join('\n');
          responseText = list;
        }
        break;
      }

      case 'TODAY': {
        const today = utcToZonedTime(new Date(), TIMEZONE);
        const todayDate = new Date(
          today.getFullYear(),
          today.getMonth(),
          today.getDate()
        );
        const tomorrow = addDays(todayDate, 1);

        const tasks = await prisma.task.findMany({
          where: { status: { in: ['PENDING', 'IN_PROGRESS'] } },
        });

        const overdue = tasks.filter((t: Task) => t.due_at && t.due_at < todayDate);
        const urgent = tasks.filter(
          (t: Task) =>
            t.priority === 'URGENT' ||
            (t.due_at && t.due_at >= todayDate && t.due_at < tomorrow)
        );

        const top3 = [...overdue, ...urgent].slice(0, 3);
        const topText =
          top3.length > 0
            ? top3.map((t) => `• ${t.title}`).join('\n')
            : '(nenhuma)';

        responseText = `📅 Resumo do dia:\n• ${overdue.length} atrasados\n• ${urgent.length} urgentes\n\nTop 3:\n${topText}`;
        break;
      }

      case 'DONE': {
        if (!args?.taskId) {
          responseText = 'Qual tarefa marcar como pronta? Ex: /done <id>';
          break;
        }

        const task = await prisma.task.findUnique({
          where: { id: args.taskId },
        });

        if (!task) {
          responseText = `Tarefa ${args.taskId} não encontrada.`;
          break;
        }

        await prisma.task.update({
          where: { id: args.taskId },
          data: { status: 'DONE' },
        });

        responseText = `✅ Entendi: Tarefa "${task.title}" marcada como pronta!`;
        break;
      }

      case 'POSTPONE': {
        if (!args?.taskId || !args?.to) {
          responseText =
            'Como adiar? Ex: /adiar <id> tomorrow | /adiar <id> next_week';
          break;
        }

        const task = await prisma.task.findUnique({
          where: { id: args.taskId },
        });

        if (!task) {
          responseText = `Tarefa ${args.taskId} não encontrada.`;
          break;
        }

        const todayDate = utcToZonedTime(new Date(), TIMEZONE);
        let newDueAt: Date;

        if (args.to.toLowerCase() === 'tomorrow') {
          newDueAt = addDays(todayDate, 1);
        } else if (args.to.toLowerCase() === 'next_week') {
          newDueAt = nextMonday(todayDate);
        } else {
          newDueAt = new Date(args.to);
        }

        await prisma.task.update({
          where: { id: args.taskId },
          data: { due_at: newDueAt, status: 'PENDING' },
        });

        responseText = `⏭️  Entendi: Tarefa adiada para ${newDueAt.toLocaleDateString()}`;
        break;
      }

      case 'WEEK': {
        responseText = '📅 Integração de calendário em breve!';
        break;
      }

      case 'EMAIL': {
        const summary = await getEmailSummary().catch(() => null);
        if (!summary) {
          responseText =
            '📧 Não consegui buscar seus e-mails agora. Configure o OAuth ou tente novamente.';
        } else {
          const outlookLine = summary.outlook.disabled
            ? ''
            : `Outlook: ${summary.outlook.important.length} importantes / ${summary.outlook.total} total\n`;
          responseText =
            `📧 E-mails de hoje:\n` +
            outlookLine +
            `Gmail: ${summary.gmail.important.length} importante(s) / ${summary.gmail.total} total`;
        }
        break;
      }

      case 'ALIAS_SHORTCUT': {
        responseText = await processSendMessage(
          sender_id,
          args?.alias ?? '',
          args?.message ?? '',
          'whatsapp.draft.alias'
        );
        if (responseText.includes('não encontrado')) {
          // AC4: If message is "desc" and alias not found, it's likely an unknown command help request
          if (args?.message?.toLowerCase() === 'desc') {
            responseText = '❌ Comando não reconhecido. Use /comandos para ver a lista completa.';
            break;
          }

          if (isAgentBrainEnabled()) {
            const agentReply = await tryAgent(sender_id, message_text);
            if (agentReply !== null) {
              responseText = agentReply;
              break;
            }
            usedFallback = true;
          }

          // Alias not registered — fallback to task creation
          const newTask = await prisma.task.create({
            data: { title: message_text, category: 'outros' },
          });
          responseText = `✅ Tarefa criada: "${newTask.title}"`;
        }
        break;
      }

      case 'MORE_PROACTIVE': {
        const profile = await getOrCreateProfile();
        const newLevel = Math.min(5, profile.proactivity_level + 1);
        await prisma.userProfile.update({ where: { id: profile.id }, data: { proactivity_level: newLevel } });
        responseText = `✅ Entendi! Vou ser mais proativo. Nível atual: ${newLevel}/5`;
        break;
      }

      case 'LESS_PROACTIVE': {
        const profile = await getOrCreateProfile();
        const newLevel = Math.max(1, profile.proactivity_level - 1);
        await prisma.userProfile.update({ where: { id: profile.id }, data: { proactivity_level: newLevel } });
        responseText = `✅ Entendi! Vou ser menos insistente. Nível atual: ${newLevel}/5`;
        break;
      }

      case 'RESET_PREFS': {
        const profile = await getOrCreateProfile();
        await prisma.userProfile.update({
          where: { id: profile.id },
          data: { inferred_prefs: {}, confidence: {} },
        });
        responseText = '🔄 Preferências resetadas. Vou aprender seus hábitos do zero.';
        break;
      }


      case 'COST': {
        responseText = await formatCostReport();
        break;
      }

      case 'STATUS': {
        responseText = await formatVaultStatus();
        break;
      }

      case 'MONITOR': {
        responseText = await formatMonitorList();
        break;
      }

      case 'MONITOR_RUN': {
        // A checagem leva minutos: responde já e manda o resultado quando terminar.
        void (async () => {
          // Vigias de e-mail primeiro (só leitura do Gmail, sem custo), depois os preços.
          const emails = await checkEmailWatches();
          if (emails.status === 'gmail_error') {
            await sendWhatsApp(sender_id, `⚠️ Entendi: não consegui ler o Gmail para os vigias de e-mail (${emails.error}).\n\n👉 Próximo passo: renove a autorização do Gmail no servidor.`);
          } else if (emails.hits.length) {
            const sent = await sendWhatsApp(sender_id, emailAlertText(emails.hits));
            if (mayHaveSent(sent)) await markSeen(emails.hits);
          }
          const result = await runPriceMonitor();
          const report = await sendWhatsApp(sender_id, runReportText(result));
          if (mayHaveSent(report)) await markAlerted(result.checks);
        })()
          .catch(async (err) => {
            console.error('[priceMonitor] /monitor agora falhou:', sanitizeError(err));
            await sendWhatsApp(sender_id, '⚠️ Entendi: você pediu a checagem de preços, mas ela falhou no meio.\n\n👉 Próximo passo: tente /monitor agora de novo mais tarde.');
          });
        responseText =
          '🏷️ Entendi: você quer checar os preços agora.\n\n✅ Feito: comecei a checagem.\n👉 Próximo passo: te mando o resultado em alguns minutos, com o custo.';
        break;
      }

      case 'CONFIRM': {
        const commId = args?.communication_id ?? await getPending(sender_id);
        const comm = commId ? await prisma.communication.findUnique({ where: { id: commId } }) : null;
        if (!comm) {
          // "1" solto sem nada pendente (ex.: um segundo "1" depois do envio): diz o que houve com o último pedido.
          responseText = args?.communication_id ? `❌ Solicitação não encontrada.` : await nothingPendingText(sender_id, 'confirmar');
          break;
        }
        if (comm.status !== 'AWAITING_APPROVAL') {
          responseText = `⚠️ Esta solicitação já foi processada (${comm.status === 'SENT' ? 'confirmada' : 'cancelada'}).`;
          break;
        }

        const confirmMeta = comm.metadata as Record<string, unknown>;

        if (confirmMeta?.sender_id && confirmMeta.sender_id !== sender_id) {
          responseText = `❌ Você não tem permissão para aprovar esta mensagem.`;
          break;
        }

        // Trava atômica no banco: só um "1" executa, mesmo com dois "1" quase juntos ou a
        // mesma mensagem reentregue depois de um restart. Sobrevive a restart porque é o status.
        if (!(await claimCommunication(comm.id))) {
          responseText = `⚠️ Esta solicitação já foi processada (confirmada).`;
          break;
        }

        if (confirmMeta?.kind === 'CREATE_EVENT') {
          // Create calendar event via internal API call
          const { title, start, duration_min } = confirmMeta as { title: string; start: string; duration_min: number };
          let calendarError: string | null = null;
          try {
            const calendarRes = await fetch(`http://localhost:${process.env.PORT ?? 3000}/calendar/events`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.WEBHOOK_SECRET ?? ''}` },
              body: JSON.stringify({ title, start, duration_min, dry_run: false }),
            });
            const calendarData = await calendarRes.json() as { event?: { subject?: string; start?: { dateTime?: string } }; error?: string };
            if (calendarData.error) calendarError = calendarData.error;
            else if (!calendarRes.ok) calendarError = `HTTP ${calendarRes.status}`;
          } catch (err) {
            calendarError = err instanceof Error ? err.message : String(err);
          }
          if (calendarError) {
            // O evento não foi criado: devolve a proposta para o dono poder tentar de novo.
            await releaseCommunication(comm.id, sender_id);
            responseText =
              `❌ Entendi: criar o evento *${title}*.\n\nNão consegui criar (${calendarError}); nada foi marcado na agenda.\n\n` +
              `👉 Próximo passo: responda 1 para tentar de novo ou 2 para cancelar.`;
            break;
          }
          await clearPending(sender_id);
          await prisma.auditLog.create({
            data: {
              actor: 'user',
              action: 'calendar.event_created',
              entity_type: 'Communication',
              entity_id: comm.id,
              summary: `Evento criado: ${title} em ${start}`,
            },
          });
          responseText = `✅ Evento criado!\n*${title}*\n${start.replace('T', ' às ').substring(0, 16)}`;
          break;
        }

        if (confirmMeta?.kind === 'DELETE_CONTACT') {
          const { contactId, contactName } = confirmMeta as { contactId: string; contactName: string };
          try {
            await deleteContact(contactId);
          } catch (err) {
            await releaseCommunication(comm.id, sender_id);
            console.error('[Webhook] falha ao apagar contato:', sanitizeError(err));
            responseText =
              `❌ Entendi: apagar o contato ${contactName}.\n\nNão consegui apagar; o contato continua cadastrado.\n\n` +
              `👉 Próximo passo: responda 1 para tentar de novo ou 2 para cancelar.`;
            break;
          }
          await clearPending(sender_id);
          await prisma.auditLog.create({
            data: {
              actor: 'user',
              action: 'contact.deleted',
              entity_type: 'Contact',
              entity_id: contactId,
              summary: `Contato ${contactName} removido`,
            },
          });
          responseText = `✅ Contato ${contactName} removido.`;
          break;
        }

        const meta = comm.metadata as Record<string, string>;
        const recipient = meta?.contactName ?? comm.to;
        const result = await sendWhatsApp(comm.to!, comm.body!);

        if (result.ok) {
          await clearPending(sender_id);
          await prisma.auditLog.create({
            data: {
              actor: 'user',
              action: 'whatsapp.sent',
              entity_type: 'Communication',
              entity_id: comm.id,
              summary: `WhatsApp enviado para ${comm.to}`,
            },
          });
          responseText = `✉️ Enviado para ${recipient}.`;
          break;
        }

        if (result.reason === 'unknown') {
          // O pedido saiu, mas a resposta não voltou: a mensagem pode ter sido entregue.
          // Fica como SENT para um novo "1" não mandar de novo; o dono confere no aparelho.
          await clearPending(sender_id);
          await prisma.auditLog.create({
            data: {
              actor: 'user',
              action: 'whatsapp.send_unknown',
              entity_type: 'Communication',
              entity_id: comm.id,
              summary: `WhatsApp para ${comm.to} sem confirmação (${result.detail ?? 'sem detalhe'})`,
            },
          });
          responseText =
            `⚠️ Entendi: enviar a mensagem para ${recipient}.\n\n` +
            `Pedi o envio, mas o WhatsApp do Elvis não respondeu a tempo, então não sei se ela saiu. Não vou reenviar sozinho.\n\n` +
            `👉 Próximo passo: confira no WhatsApp do Elvis. Se não saiu, peça a mensagem de novo.`;
          break;
        }

        // Com certeza não saiu: devolve a proposta para AWAITING_APPROVAL e a deixa como a pendente.
        await releaseCommunication(comm.id, sender_id);
        await prisma.auditLog.create({
          data: {
            actor: 'user',
            action: 'whatsapp.send_failed',
            entity_type: 'Communication',
            entity_id: comm.id,
            summary: `WhatsApp para ${comm.to} não enviado (${result.reason}: ${result.detail ?? 'sem detalhe'})`,
          },
        });
        responseText =
          `❌ Entendi: enviar a mensagem para ${recipient}.\n\nNão enviei: ${SEND_FAILURE_TEXT[result.reason]}.\n\n` +
          `👉 Próximo passo: responda 1 para tentar de novo ou 2 para cancelar.`;
        break;
      }

      case 'CANCEL': {
        const commId = args?.communication_id ?? await getPending(sender_id);
        const comm = commId ? await prisma.communication.findUnique({ where: { id: commId } }) : null;
        if (!comm) {
          responseText = args?.communication_id ? `❌ Solicitação não encontrada.` : await nothingPendingText(sender_id, 'cancelar');
          break;
        }
        if (comm.status !== 'AWAITING_APPROVAL') {
          responseText = `⚠️ Esta mensagem já foi processada.`;
          break;
        }

        const cancelMeta = comm.metadata as Record<string, unknown>;

        if (cancelMeta?.sender_id && cancelMeta.sender_id !== sender_id) {
          responseText = `❌ Você não tem permissão para cancelar esta mensagem.`;
          break;
        }

        await prisma.communication.update({
          where: { id: comm.id },
          data: { status: 'CANCELLED' },
        });
        await clearPending(sender_id);
        await prisma.auditLog.create({
          data: {
            actor: 'user',
            action: cancelMeta?.kind === 'DELETE_CONTACT' ? 'contact.deletion_cancelled' : 'whatsapp.cancelled',
            entity_type: 'Communication',
            entity_id: comm.id,
            summary: cancelMeta?.kind === 'DELETE_CONTACT' ? `Deleção de contato cancelada` : `WhatsApp cancelado para ${comm.to}`,
          },
        });

        if (cancelMeta?.kind === 'DELETE_CONTACT') {
          responseText = `❌ Deleção cancelada.`;
        } else {
          responseText = `🚫 Mensagem cancelada.`;
        }
        break;
      }

      case 'UNKNOWN': {
        if (isAgentBrainEnabled()) {
          const agentReply = await tryAgent(sender_id, args?.rawText ?? '');
          if (agentReply !== null) {
            responseText = agentReply;
            break;
          }
          usedFallback = true;
        }

        // Try LLM classification for any unknown command or plain text
        const classification = await classifyIntent(args?.rawText ?? '');

        if (classification.intent === 'REGISTER_ALIAS') {
          try {
            await addAlias(classification.contact_name, classification.alias);
            responseText = `✅ Registrado! Agora *${classification.alias}* = ${classification.contact_name}.`;
          } catch {
            responseText = `❌ Contato "${classification.contact_name}" não encontrado. Cadastre-o primeiro.`;
          }
          break;
        }

        if (classification.intent === 'CREATE_CONTACT') {
          const alias = '/' + classification.contact_name.toLowerCase().replace(/\s+/g, '');
          try {
            await createContact(classification.contact_name, classification.phone, [alias], classification.owner_alias);
            responseText = `✅ Contato *${classification.contact_name}* criado! Use ${alias} <msg> para mandar mensagem.`;
          } catch {
            responseText = `❌ Não consegui criar o contato. Verifique se o nome já existe.`;
          }
          break;
        }

        if (classification.intent === 'SET_OWNER_ALIAS') {
          try {
            await setOwnerAlias(classification.contact_name, classification.owner_alias);
            responseText = `✅ Pronto! Agora nas mensagens para *${classification.contact_name}* você é *${classification.owner_alias}*.`;
          } catch {
            responseText = `❌ Contato "${classification.contact_name}" não encontrado.`;
          }
          break;
        }

        if (classification.intent === 'EDIT_CONTACT') {
          try {
            const updated = await updateContact(
              classification.contact_name,
              classification.field,
              classification.new_value
            );
            responseText = `✅ Contato atualizado: ${updated.name}`;
          } catch (err: any) {
            if (err.code === 'P2002') {
              responseText = `❌ Erro: Já existe um contato com esse nome ou alias.`;
            } else {
              responseText = `❌ Não encontrei nenhum contato com esse nome. Verifique com /contatos.`;
            }
          }
          break;
        }

        if (classification.intent === 'DELETE_CONTACT') {
          const identifier = classification.contact_identifier;
          const contact = identifier.startsWith('/')
            ? await findByAlias(identifier)
            : await findByName(identifier);

          if (!contact) {
            responseText = `❌ Não encontrei nenhum contato com esse nome ou alias. Verifique com /contatos.`;
            break;
          }

          const alias = contact.aliases[0] || '';
          const formattedAlias = alias.startsWith('/') ? alias : `/${alias}`;

          const comm = await prisma.communication.create({
            data: {
              provider: 'WHATSAPP',
              type: 'DRAFT',
              to: null,
              body: null,
              status: 'AWAITING_APPROVAL',
              metadata: {
                kind: 'DELETE_CONTACT',
                contactId: contact.id,
                contactName: contact.name,
                sender_id,
              },
            },
          });
          await savePending(sender_id, comm.id);
          responseText = deleteContactPreview(contact.name, formattedAlias, contact.phone);
          break;
        }

        if (classification.intent === 'INTRODUCE_SELF') {
          const contact = (await findByName(classification.contact_name)) || (await findByAlias(classification.contact_name));

          if (!contact) {
            responseText = `❌ Contato "${classification.contact_name}" não encontrado.`;
            break;
          }

          const ownerAlias = contact.owner_alias || process.env.OWNER_NAME || 'Rafael';
          const generatedMessage = await generateIntroduction(contact.name, classification.context, ownerAlias);

          const comm = await prisma.communication.create({
            data: {
              provider: 'WHATSAPP',
              type: 'DRAFT',
              to: contact.phone,
              body: generatedMessage,
              status: 'AWAITING_APPROVAL',
              metadata: { contactName: contact.name, sender_id },
            },
          });
          await savePending(sender_id, comm.id);
          responseText = `Entendi: Apresentação para ${contact.name}\n\n${draftPreview(contact.name, generatedMessage)}`;
          break;
        }

        if (classification.intent === 'SEND_MESSAGE') {
          responseText = await processSendMessage(
            sender_id,
            classification.contact_name,
            classification.message,
            'whatsapp.draft.llm'
          );
          break;
        }

        if (classification.intent === 'CREATE_EVENT') {
          const calendarToken = await getToken();
          if (!calendarToken) {
            responseText = '❌ Calendário não configurado. Execute o OAuth bootstrap no servidor para habilitar agendamento.';
            break;
          }
          const startISO = buildEventStartISO(classification.date, classification.time);
          const comm = await prisma.communication.create({
            data: {
              provider: 'WHATSAPP',
              type: 'DRAFT',
              to: null,
              body: null,
              status: 'AWAITING_APPROVAL',
              metadata: {
                kind: 'CREATE_EVENT',
                title: classification.title,
                start: startISO,
                duration_min: classification.duration_min,
                sender_id,
              },
            },
          });
          await savePending(sender_id, comm.id);
          responseText = eventPreview(classification.title, startISO, classification.duration_min);
          break;
        }

        const taskTitle = args?.rawText || 'Sem título';
        const newTask = await prisma.task.create({
          data: {
            title: taskTitle,
            category: 'outros',
          },
        });

        const reminder = await extractReminder(taskTitle, TIMEZONE);
        if (reminder) {
          await prisma.reminder.create({
            data: {
              task_id: newTask.id,
              remind_at: new Date(reminder.remind_at),
              channel: 'whatsapp',
              status: 'SCHEDULED',
            },
          });
        }

        responseText = `✅ Tarefa criada: "${newTask.title}"`;
        break;
      }
    }

  if (usedFallback) {
    responseText = `${responseText}\n\n${AGENT_FALLBACK_NOTICE}`;
  }

  return responseText;
}

async function processWebhook(
  req: Request,
  res: Response,
  provider: string,
  secret: string
) {
  try {
    if (!validateToken(req.headers.authorization, secret)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    const { sender_id, message_text } = req.body;
    if (!sender_id || !message_text) return res.json({ ok: true });

    // Só o dono comanda o Elvis: outro remetente nunca vira comando nem confirmação.
    if (!isOwnerSender(sender_id)) {
      console.warn(`[Webhook ${provider}] remetente não é o dono — ignorado`);
      return res.json({ ok: true, ignored: true });
    }

    const responseText = await handleIncomingWhatsApp(sender_id, message_text);
    const finalResponse = responseText.startsWith('✅ Tarefa criada:')
      ? `🎙️ Entendi: "${message_text}"\n\n${responseText}`
      : responseText;
    await sendWhatsApp(sender_id, finalResponse);
    res.json({ ok: true });
  } catch (err) {
    console.error(`Webhook ${provider} error:`, sanitizeError(err));
    res.json({ ok: true });
  }
}

// ── NanoClaw webhook ────────────────────────────────────────────────────────
router.post('/webhook/nanoclaw', async (req, res) => {
  await processWebhook(req, res, 'nanoclaw', process.env.WEBHOOK_SECRET ?? '');
});

// ── Baileys audio webhook ───────────────────────────────────────────────────
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

router.post('/webhook/baileys-audio', upload.single('audio'), async (req, res) => {
  try {
    if (!validateToken(req.headers.authorization, process.env.BAILEYS_WEBHOOK_SECRET ?? '')) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    if (!req.file) {
      return res.status(400).json({ error: 'campo audio ausente' });
    }

    const sender_id: string = req.body.sender_id ?? '';
    if (!isOwnerSender(sender_id)) {
      console.warn('[Webhook baileys-audio] remetente não é o dono — ignorado');
      return res.json({ ok: true, ignored: true });
    }
    const is_forwarded = req.body.is_forwarded === 'true';
    const mimetype: string = req.body.mimetype ?? req.file.mimetype ?? 'audio/ogg; codecs=opus';

    const text = await transcribeAudio(req.file.buffer, mimetype);

    if (!text) {
      await sendWhatsApp(sender_id, '🎙️ Não consegui entender o áudio. Tente novamente.');
      return res.json({ ok: true });
    }

    let responseText: string;

    if (is_forwarded) {
      const suggestion = await suggestAction(text);
      if (!suggestion) {
        responseText = `🎙️ Transcrevi: "${text}"\n\nNão identifiquei uma ação clara. O que devo fazer com isso?`;
        await sendWhatsApp(sender_id, responseText);
      } else {
        responseText = `🎙️ Áudio de terceiro: "${text}"\n\n💡 Sugestão: ${suggestion.title}\n\n1️⃣ Confirmar  |  2️⃣ Cancelar`;
        const comm = await prisma.communication.create({
          data: {
            provider: 'WHATSAPP',
            type: 'DRAFT',
            to: sender_id,
            body: suggestion.title,
            status: 'AWAITING_APPROVAL',
            metadata: { source: 'audio_forwarded', action: suggestion.action, sender_id },
          },
        });
        await savePending(sender_id, comm.id);
        await sendWhatsApp(sender_id, responseText);
      }
    } else if (isAgentBrainEnabled()) {
      // Cérebro com Claude: a transcrição vai direto, sem normalizeAudioCommand
      // (a perspectiva da mensagem é tratada pelo próprio laço).
      const result = await handleIncomingWhatsApp(sender_id, text);
      await sendWhatsApp(sender_id, `🎙️ Entendi: "${text}"\n\n${result}`);
    } else {
      // Passo 1: normalizar com OWNER_NAME global para detectar o contato
      const normalized = await normalizeAudioCommand(text);
      let finalNormalized = normalized;

      // Passo 2: detectar se é um comando de envio para buscar owner_alias específico do contato
      // O formato esperado do normalizeAudioCommand é "manda para <nome>: <mensagem>"
      const audioSendMatch = /^manda para (.*?):/i.exec(normalized);
      if (audioSendMatch) {
        const contactName = audioSendMatch[1].trim();
        const contact = await findByName(contactName);
        const contactAlias = contact?.owner_alias;
        const defaultAlias = process.env.OWNER_NAME ?? 'Rafael';
        if (contactAlias && contactAlias !== defaultAlias) {
          finalNormalized = await normalizeAudioCommand(text, contactAlias);
        }
      }

      const result = await handleIncomingWhatsApp(sender_id, finalNormalized);
      await sendWhatsApp(sender_id, `🎙️ Entendi: "${text}"\n\n${result}`);
    }

    res.json({ ok: true });
  } catch (err) {
    console.error('Webhook baileys-audio error:', sanitizeError(err));
    res.json({ ok: true });
  }
});

// ── Resposta de contato (issue #106, opção B: detectar pelo remetente) ─────
// A ponte Baileys manda para cá mensagens de quem NÃO é o dono. Nada aqui vira
// comando: se o remetente for um contato cadastrado, o dono só é avisado.
// Remetente desconhecido é ignorado (não gasta o limite de envio do WhatsApp).
router.post('/webhook/baileys-contact', async (req, res) => {
  try {
    if (!validateToken(req.headers.authorization, process.env.BAILEYS_WEBHOOK_SECRET ?? '')) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    const { from_phone, message_text } = req.body ?? {};
    const text = typeof message_text === 'string' ? message_text.trim() : '';
    if (!from_phone || !text) return res.json({ ok: true, ignored: true });

    const contact = await findByPhone(String(from_phone));
    if (!contact) {
      console.log('[Webhook baileys-contact] remetente desconhecido — ignorado');
      return res.json({ ok: true, ignored: true });
    }

    const ownerPhone = process.env.OWNER_PHONE ?? '';
    if (!ownerPhone) return res.json({ ok: true, ignored: true });

    await sendWhatsApp(
      ownerPhone,
      `📩 *${contact.name}* respondeu ao Elvis:\n"${text}"\n\n` +
        `ℹ️ Não executei nada, só estou te avisando.\n` +
        `👉 Se quiser responder, me diga: manda para ${contact.name}: <sua mensagem>`
    );
    await prisma.auditLog.create({
      data: {
        actor: 'contact',
        action: 'contact.reply_forwarded',
        entity_type: 'Contact',
        entity_id: contact.id,
        summary: `Resposta de ${contact.name} encaminhada ao dono`,
      },
    });
    res.json({ ok: true, forwarded: true });
  } catch (err) {
    console.error('Webhook baileys-contact error:', sanitizeError(err));
    res.json({ ok: true });
  }
});

// ── Baileys webhook (internal — called by apps/baileys service) ─────────────
router.post('/webhook/baileys', async (req, res) => {
  await processWebhook(
    req,
    res,
    'baileys',
    process.env.BAILEYS_WEBHOOK_SECRET ?? ''
  );
});

export default router;
