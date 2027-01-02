import { randomUUID } from 'crypto';
import { formatInTimeZone } from 'date-fns-tz';
import prisma from './prisma';
import redis from './redis';
import { sendWhatsApp } from './nanoclawClient';
import { createGmailClient } from './gmailClient';
import { isQuietHours } from './llmUsage';
import { sanitizeError } from './logger';
import type { NormalizedEmail } from './types/email';

/**
 * Vigia de e-mail (pedido do dono em 01/01/2027): avisa no WhatsApp quando chega no Gmail um e-mail de
 * um remetente com certas palavras, por exemplo uma campanha de uma marca numa loja de ofertas.
 *
 * - Só leitura do Gmail (escopo gmail.readonly já existente): remetente, assunto, data e trecho. O corpo
 *   não é lido, nenhum link é aberto, nenhum login é feito em site nenhum.
 * - Não usa a API da Anthropic: custo zero. Roda de hora em hora das 7h às 22h (EMAIL_WATCH_CRON).
 * - Cada e-mail é avisado uma vez (Redis, 30 dias). Só e-mails dos últimos 3 dias contam.
 * - Texto do e-mail é de terceiros: vai no aviso só o assunto, cortado e sem links, como informação.
 */

const TIMEZONE = 'America/Sao_Paulo';
export const MAX_ACTIVE_WATCHES = 10;
const SEEN_TTL_SECONDS = 30 * 86400;
const LOOKBACK = 'newer_than:3d';
const MAX_RESULTS = 50;
export const EMAIL_WATCH_STATE_KEY = 'emailwatch:state';
const GMAIL_FAIL_ALERT_KEY = 'emailwatch:gmail-fail-alert';

export interface EmailWatchRow {
  id: string;
  label: string;
  sender: string;
  keywords: string[];
  last_checked_at: Date | null;
  last_alert_at: Date | null;
}

/** Remetente aceito: domínio ou nome simples (letras, números, ponto, hífen, @). */
export function cleanSender(raw: string): string | null {
  const value = raw.trim().toLowerCase().replace(/^@/, '');
  return /^[\p{L}\p{N}.@-]{2,80}$/u.test(value) ? value : null;
}

/** Palavra aceita: sem aspas, parênteses nem operadores de busca do Gmail. */
export function cleanKeyword(raw: string): string | null {
  const value = raw
    .replace(/["(){}:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (value.length < 2 || value.length > 60) return null;
  if (/^(or|and|-)$/i.test(value) || value.startsWith('-')) return null;
  return value;
}

/** Consulta do Gmail: do remetente, com qualquer das palavras, nos últimos 3 dias. */
export function buildQuery(watch: Pick<EmailWatchRow, 'sender' | 'keywords'>): string {
  const words = watch.keywords.map((k) => `"${k}"`).join(' OR ');
  return `from:(${watch.sender}) (${words}) ${LOOKBACK}`;
}

function fold(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase();
}

/** Confere de novo, fora do Gmail, que o remetente bate (a busca do Gmail é ampla). */
export function senderMatches(email: NormalizedEmail, sender: string): boolean {
  const s = fold(sender);
  return fold(email.from).includes(s) || fold(email.fromName ?? '').includes(s);
}

/** Abreviações que parecem domínio mas não são: ficam no assunto como estão. */
const SUBJECT_ABBREVIATIONS = new Set(['p.ex', 'e.g', 'i.e', 'a.m', 'p.m', 'n.b', 'v.g', 'a.c', 'd.c', 'et.al']);

/** Assunto como informação: sem links, sem quebras, no máximo 150 caracteres. */
export function safeSubject(subject: string): string {
  const plain = subject
    // Formatação sai antes, para não esconder um endereço (ex.: loja*.com).
    .replace(/[*_~`]/g, '')
    .replace(/https?:\/\/\S+/gi, '[link]')
    .replace(/www\.\S+/gi, '[link]')
    // Qualquer domínio sem http (ex.: loja.com.br/oferta, loja.xyz, t.co) também vira [link].
    // Só abreviações conhecidas (ex.: p.ex., e.g.) ficam como estão.
    .replace(/\b[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.[a-z]{2,}\b(?:\/\S*)?/giu, (match) =>
      SUBJECT_ABBREVIATIONS.has(match.toLowerCase()) ? match : '[link]',
    )
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > 150 ? `${plain.slice(0, 147)}…` : plain || '(sem assunto)';
}

/**
 * O remetente precisa estar na mensagem do dono por inteiro (sem acento e sem caixa), ou o primeiro
 * pedaço do domínio precisa ser uma palavra dela. Mais estrito que comesFromOwner, que aceita prefixos.
 */
export function senderFromOwner(sender: string, ownerMessage: string): boolean {
  const s = fold(sender.trim().replace(/^@/, ''));
  if (!s) return false;
  const owner = fold(ownerMessage);
  const ownerWords = new Set(owner.match(/[\p{L}\p{N}-]+/gu) ?? []);
  // Para endereço (me@loja.com), o pedaço que vale é o do domínio, nunca o nome da caixa.
  const domain = s.includes('@') ? s.slice(s.lastIndexOf('@') + 1) : s;
  const head = domain.split('.').find((part) => part.length > 0) ?? domain;
  if (ownerWords.has(s) || ownerWords.has(head)) return true;
  // Remetente com espaço ou e-mail (ex.: "magazine luiza", news@loja.com): precisa aparecer inteiro,
  // com borda de palavra dos dois lados, para "priv" não passar por "Privalia".
  const escaped = s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\p{L}\\p{N}-])${escaped}($|[^\\p{L}\\p{N}-])`, 'u').test(owner);
}

// ── Lista ──

export async function listActiveWatches(): Promise<EmailWatchRow[]> {
  return prisma.emailWatch.findMany({ where: { active: true }, orderBy: { created_at: 'asc' } });
}

export async function addEmailWatch(input: { descricao: string; remetente: string; palavras: string[] }) {
  const sender = cleanSender(input.remetente);
  if (!sender) return { ok: false as const, reason: 'Remetente inválido: use o domínio ou o nome da loja, ex.: privalia.' };
  const keywords = [...new Set(input.palavras.map(cleanKeyword).filter((k): k is string => !!k))].slice(0, 5);
  if (keywords.length === 0) return { ok: false as const, reason: 'Diga ao menos uma palavra para procurar nos e-mails.' };
  const active = await prisma.emailWatch.count({ where: { active: true } });
  if (active >= MAX_ACTIVE_WATCHES) {
    return { ok: false as const, reason: `Já há ${MAX_ACTIVE_WATCHES} vigias de e-mail, o máximo. Peça para parar um antes.` };
  }
  const watch = await prisma.emailWatch.create({ data: { label: input.descricao.trim().slice(0, 120), sender, keywords } });
  return { ok: true as const, watch };
}

export async function stopEmailWatch(id: string) {
  const watch = await prisma.emailWatch.findFirst({ where: { id, active: true } });
  if (!watch) return null;
  await prisma.emailWatch.update({ where: { id }, data: { active: false } });
  return watch;
}

// ── Checagem ──

export interface WatchHit {
  watch: EmailWatchRow;
  emails: NormalizedEmail[];
  /** A busca bateu no limite de resultados: pode haver mais e-mails que não foram listados. */
  truncated?: boolean;
}

export interface EmailCheckResult {
  status: 'ok' | 'empty' | 'gmail_error';
  hits: WatchHit[];
  error?: string;
}

export interface EmailState {
  ok: boolean;
  at: string;
  message: string;
}

/** Lê o Gmail para cada vigia ativo e devolve os e-mails ainda não avisados. Não manda mensagem. */
export async function checkEmailWatches(now: Date = new Date()): Promise<EmailCheckResult> {
  const watches = await listActiveWatches();
  if (watches.length === 0) return { status: 'empty', hits: [] };

  let gmail: Awaited<ReturnType<typeof createGmailClient>>;
  try {
    gmail = await createGmailClient();
  } catch (err) {
    const error = `sem acesso ao Gmail (${(err as Error)?.message ?? 'erro'})`;
    await saveState({ ok: false, at: now.toISOString(), message: error });
    return { status: 'gmail_error', hits: [], error };
  }

  const hits: WatchHit[] = [];
  let error: string | undefined;
  for (const watch of watches) {
    let emails: NormalizedEmail[];
    try {
      emails = await gmail.searchEmails(buildQuery(watch), MAX_RESULTS);
    } catch (err) {
      // Uma busca que falha não segura os outros vigias: segue e devolve o erro no fim.
      const e = err as { code?: number; message?: string };
      console.error('[emailWatch] busca no Gmail falhou:', sanitizeError(err));
      error = `o Gmail recusou a leitura${e?.code ? ` (${e.code})` : ''}; o token pode ter expirado`;
      continue;
    }
    const fresh: NormalizedEmail[] = [];
    for (const email of emails.filter((m) => senderMatches(m, watch.sender))) {
      const seenKey = `emailwatch:seen:${watch.id}:${email.id}`;
      if ((await redis.get(seenKey)) === null) fresh.push(email);
    }
    await prisma.emailWatch.update({ where: { id: watch.id }, data: { last_checked_at: now } });
    if (fresh.length) hits.push({ watch, emails: fresh, truncated: emails.length >= MAX_RESULTS });
  }
  if (error) {
    await saveState({ ok: false, at: now.toISOString(), message: error });
    return { status: 'gmail_error', hits, error };
  }
  await saveState({ ok: true, at: now.toISOString(), message: 'Gmail lido' });
  return { status: 'ok', hits };
}

const CHECK_LOCK_KEY = 'emailwatch:lock';
const CHECK_LOCK_TTL_SECONDS = 900;
// Cada etapa tem prazo bem menor que a trava, para a checagem terminar antes de a trava vencer.
const GMAIL_DEADLINE_MS = 6 * 60_000;
const SEND_DEADLINE_MS = 3 * 60_000;

const RELEASE_IF_OWNER = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

class DeadlineError extends Error {}

function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DeadlineError(`passou de ${Math.round(ms / 1000)} s`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/**
 * Lê, avisa e marca como visto sob uma trava curta no Redis, para a checagem de hora em hora e o
 * /monitor agora não avisarem o mesmo e-mail duas vezes. Devolve null se outra checagem está rodando.
 * Os e-mails achados saem mesmo se a busca de outro vigia falhou (o erro vem em result.error).
 */
export async function checkAndAlert(to: string, now: Date = new Date()): Promise<EmailCheckResult | null> {
  const token = randomUUID();
  if ((await redis.set(CHECK_LOCK_KEY, token, 'EX', CHECK_LOCK_TTL_SECONDS, 'NX')) !== 'OK') return null;
  try {
    let result: EmailCheckResult;
    try {
      result = await withDeadline(checkEmailWatches(now), GMAIL_DEADLINE_MS);
    } catch (err) {
      if (!(err instanceof DeadlineError)) throw err;
      const error = `a leitura do Gmail demorou demais (${err.message})`;
      await saveState({ ok: false, at: now.toISOString(), message: error });
      return { status: 'gmail_error', hits: [], error };
    }
    if (result.hits.length) {
      // Envio que estoura o prazo conta como incerto ("unknown"): pode ter saído, então não repete.
      const sent = await withDeadline(sendWhatsApp(to, emailAlertText(result.hits)), SEND_DEADLINE_MS).catch(
        (err) => {
          if (err instanceof DeadlineError) return { ok: false as const, reason: 'unknown' as const };
          throw err;
        }
      );
      if (!sent.ok) console.warn(`[emailWatch] aviso não saiu: ${sent.reason}`);
      // Só marca como visto se o aviso saiu (ou pode ter saído); senão tenta na próxima.
      if (mayHaveSent(sent)) await markSeen(result.hits, now);
    }
    return result;
  } finally {
    // Só solta a trava se ela ainda é desta checagem.
    // Comparar e apagar numa operação só (Lua), para não apagar a trava de outra checagem.
    await redis.eval(RELEASE_IF_OWNER, 1, CHECK_LOCK_KEY, token).catch(() => undefined);
  }
}

async function saveState(state: EmailState): Promise<void> {
  await redis.set(EMAIL_WATCH_STATE_KEY, JSON.stringify(state)).catch(() => undefined);
}

export async function readState(): Promise<EmailState | null> {
  const raw = await redis.get(EMAIL_WATCH_STATE_KEY).catch(() => null);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as EmailState;
  } catch {
    return null;
  }
}

/** Marca como avisados para não repetir. */
export async function markSeen(hits: WatchHit[], now: Date = new Date()): Promise<void> {
  for (const hit of hits) {
    for (const email of hit.emails) {
      await redis.set(`emailwatch:seen:${hit.watch.id}:${email.id}`, '1', 'EX', SEEN_TTL_SECONDS);
    }
    await prisma.emailWatch.update({ where: { id: hit.watch.id }, data: { last_alert_at: now } });
  }
}

function when(iso: string): string {
  const date = iso ? new Date(iso) : null;
  return date && !Number.isNaN(date.getTime()) ? formatInTimeZone(date, TIMEZONE, "dd/MM 'às' HH:mm") : 'data não informada';
}

/** Aviso no contrato ternário. */
export function emailAlertText(hits: WatchHit[]): string {
  const blocks = hits.map((h) => {
    const lines = h.emails
      .slice(0, 3)
      .map((e) => `  – "${safeSubject(e.subject)}" (${when(e.receivedAt)})`)
      .join('\n');
    const more = h.emails.length > 3 ? `\n  e mais ${h.emails.length - 3} e-mail(s)` : '';
    const count = h.truncated ? `${h.emails.length} ou mais` : String(h.emails.length);
    const cap = h.truncated ? `\n  Passou de ${MAX_RESULTS} e-mails em 3 dias: veja a lista completa no Gmail.` : '';
    return `• *${h.watch.label}*: ${count} e-mail(s) de ${h.watch.sender} com ${h.watch.keywords.join(' ou ')}\n${lines}${more}${cap}`;
  });
  return (
    `📧 Entendi: chegou e-mail que você pediu para vigiar.\n\n${blocks.join('\n')}\n\n` +
    `✅ Feito: usei só o remetente e o assunto do Gmail. Não abri o e-mail, links nem site nenhum.\n` +
    `👉 Próximo passo: confira no app da loja. Se o e-mail pedir login ou pagamento fora do app, desconfie.`
  );
}

/**
 * true se o aviso saiu ou pode ter saído (reason "unknown": timeout ou conexão caída), para não
 * mandar de novo às cegas. Falha certa ou OWNER_PHONE ausente devolvem false e a próxima hora tenta.
 */
async function notifyOwner(text: string): Promise<boolean> {
  const owner = process.env.OWNER_PHONE;
  if (!owner) {
    console.warn('[emailWatch] OWNER_PHONE ausente: aviso não enviado');
    return false;
  }
  const result = await sendWhatsApp(owner, text);
  if (!result.ok) console.warn(`[emailWatch] aviso não saiu: ${result.reason}`);
  return mayHaveSent(result);
}

/** Saiu, ou o resultado é incerto e pode ter saído. */
export function mayHaveSent(result: { ok: boolean; reason?: string }): boolean {
  return result.ok || result.reason === 'unknown';
}

/**
 * Execução agendada: avisa os e-mails novos (fora do horário de silêncio; o que chegar de noite sai de
 * manhã) e, se o Gmail não puder ser lido, avisa uma vez por dia com o passo para resolver.
 */
export async function scheduledEmailWatch(now: Date = new Date()): Promise<EmailCheckResult> {
  if (isQuietHours(now)) return { status: 'ok', hits: [] };
  const owner = process.env.OWNER_PHONE;
  if (!owner) {
    console.warn('[emailWatch] OWNER_PHONE ausente: vigias de e-mail não checados');
    return { status: 'ok', hits: [] };
  }
  const result = await checkAndAlert(owner, now);
  if (!result) return { status: 'ok', hits: [] }; // outra checagem está rodando
  if (result.status === 'gmail_error') {
    if ((await redis.set(GMAIL_FAIL_ALERT_KEY, '1', 'EX', 24 * 3600, 'NX')) === 'OK') {
      const noticed = await notifyOwner(
        `⚠️ Entendi: você pediu para eu vigiar e-mails, mas não consegui ler o Gmail (${result.error}).\n\n` +
          `✅ Feito: avisei o que deu para ler; o resto fica para depois.\n` +
          `👉 Próximo passo: renove a autorização do Gmail no servidor (script gmail-oauth-bootstrap, em infra/OPERATIONS.md). Aviso de novo amanhã se continuar.`
      );
      // Se o aviso do erro não saiu, libera para a próxima hora tentar de novo.
      if (!noticed) await redis.del(GMAIL_FAIL_ALERT_KEY).catch(() => undefined);
    }
    return result;
  }
  await redis.del(GMAIL_FAIL_ALERT_KEY).catch(() => undefined);
  return result;
}

/** Linhas do /monitor sobre os vigias de e-mail. */
export async function formatEmailWatchLines(): Promise<string> {
  const [watches, state] = await Promise.all([listActiveWatches(), readState()]);
  if (watches.length === 0) return 'Vigias de e-mail: nenhum.';
  const lines = watches.map(
    (w) => `• *${w.label}*: e-mails de ${w.sender} com ${w.keywords.join(' ou ')}. id ${w.id.slice(0, 8)}`
  );
  const gmail = state
    ? `${state.ok ? '✅' : '⚠️'} Gmail: ${state.message} (${when(state.at)})`
    : 'Gmail: ainda não lido';
  return `Vigias de e-mail (de hora em hora, 7h às 22h, sem custo de API):\n${lines.join('\n')}\n${gmail}`;
}
