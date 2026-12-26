import type { WhatsAppAdapter } from './types';
import { MockAdapter } from './adapters/mockAdapter';
import { NanoclawAdapter } from './adapters/nanoclawAdapter';
import { BaileysAdapter } from './adapters/baileysAdapter';

export interface RateLimitStore {
  increment(key: string, ttlSeconds: number): Promise<number>;
}

// In-memory fallback (per-process, resets on restart)
class InMemoryRateLimitStore implements RateLimitStore {
  private counts: Map<string, { value: number; expiresAt: number }> = new Map();

  async increment(key: string, ttlSeconds: number): Promise<number> {
    const now = Date.now();
    const entry = this.counts.get(key);
    if (!entry || entry.expiresAt < now) {
      this.counts.set(key, { value: 1, expiresAt: now + ttlSeconds * 1000 });
      return 1;
    }
    entry.value += 1;
    return entry.value;
  }
}

/**
 * Resultado de um envio. `send` nunca lança: quem precisa saber se a mensagem saiu
 * (ex.: o CONFIRM de uma mensagem a terceiro) lê este resultado.
 * - ok: o adaptador confirmou o envio (ou o envio está desligado e foi só logado: mock).
 * - blocked / rate_limited / failed: a mensagem com certeza NÃO saiu; pode tentar de novo.
 * - unknown: o pedido saiu, mas a resposta não voltou (timeout, conexão caída no meio).
 *   A mensagem pode ter sido entregue; não reenviar sozinho.
 */
export type SendResult =
  | { ok: true; mocked?: boolean }
  | { ok: false; reason: 'blocked' | 'rate_limited' | 'failed' | 'unknown'; detail?: string };

export interface WhatsAppService {
  send(to: string, text: string): Promise<SendResult>;
}

/** Compara números ignorando formatação e o 9º dígito de celulares brasileiros. */
function samePhone(a: string, b: string): boolean {
  const da = a.replace(/\D/g, '');
  const db = b.replace(/\D/g, '');
  if (!da || !db) return false;
  if (da === db) return true;
  const strip9 = (d: string) => (d.length === 13 && d.startsWith('55') && d[4] === '9' ? d.slice(0, 4) + d.slice(5) : d);
  return strip9(da) === strip9(db);
}

/** Erro sem resposta do outro lado no meio do pedido: não dá para saber se a mensagem saiu. */
const AMBIGUOUS_CODES = new Set(['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'ERR_CANCELED']);

export function classifySendError(err: unknown): SendResult {
  const e = err as { code?: string; response?: { status?: number }; message?: string } | null;
  const detail = e?.response?.status ? `HTTP ${e.response.status}` : (e?.code ?? e?.message ?? String(err));
  if (e?.response) return { ok: false, reason: 'failed', detail };
  if (e?.code && AMBIGUOUS_CODES.has(e.code)) return { ok: false, reason: 'unknown', detail };
  if (/timeout|socket hang up/i.test(e?.message ?? '')) return { ok: false, reason: 'unknown', detail };
  return { ok: false, reason: 'failed', detail };
}

export function createWhatsAppService(
  store?: RateLimitStore,
  phoneChecker?: (phone: string) => Promise<boolean>
): WhatsAppService {
  const enabled = process.env.WHATSAPP_ENABLED === 'true';
  const provider = process.env.WHATSAPP_PROVIDER ?? 'mock';
  const ownerPhone = process.env.OWNER_PHONE ?? '';
  const allowlistRaw = process.env.WHATSAPP_ALLOWLIST ?? '';
  const limitHour = parseInt(process.env.WHATSAPP_RATE_LIMIT_HOUR ?? '10', 10);
  const limitDay = parseInt(process.env.WHATSAPP_RATE_LIMIT_DAY ?? '30', 10);

  // Allowlist: empty → only OWNER_PHONE; '*' → all
  const allowAll = allowlistRaw === '*';
  const allowlist: Set<string> = allowAll
    ? new Set()
    : new Set([ownerPhone, ...allowlistRaw.split(',').map((p) => p.trim()).filter(Boolean)]);

  const rateLimitStore: RateLimitStore = store ?? new InMemoryRateLimitStore();
  const commandGroupJid = process.env.COMMAND_GROUP_JID ?? '';

  /**
   * Destinos que são o próprio dono: o número dele, o self-chat (@lid, que o Baileys manda
   * para OWNER_PHONE) e o grupo de comandos. Respostas ao dono não contam no limite de envios,
   * que existe para proteger terceiros e o chip contra banimento.
   */
  function isOwnerDestination(to: string): boolean {
    if (to.endsWith('@lid')) return true;
    if (commandGroupJid && to === commandGroupJid) return true;
    const user = to.includes('@') ? (to.endsWith('@s.whatsapp.net') || to.endsWith('@c.us') ? to.split('@')[0] : '') : to;
    return !!ownerPhone && !!user && samePhone(user.split(':')[0], ownerPhone);
  }

  function selectAdapter(): WhatsAppAdapter {
    if (!enabled) return new MockAdapter();
    if (provider === 'nanoclaw') {
      const apiUrl = process.env.NANOCLAW_API_URL ?? '';
      const apiKey = process.env.NANOCLAW_API_KEY ?? '';
      if (!apiUrl || !apiKey) {
        console.warn('[WhatsApp] NANOCLAW_API_URL/KEY not set — falling back to mock');
        return new MockAdapter();
      }
      return new NanoclawAdapter(apiUrl, apiKey);
    }
    if (provider === 'baileys') {
      return new BaileysAdapter();
    }
    return new MockAdapter();
  }

  const adapter = selectAdapter();

  return {
    async send(to: string, text: string): Promise<SendResult> {
      try {
        // Kill switch
        if (!enabled) {
          console.log(`[MOCK WhatsApp] → ${to}: ${text}`);
          return { ok: true, mocked: true };
        }

        const toOwner = isOwnerDestination(to);

        // Allowlist — dono (inclui @lid do self-chat), lista estática ou contato cadastrado
        const inStaticList = allowAll || toOwner || allowlist.has(to);
        const inDynamic = !inStaticList && phoneChecker ? await phoneChecker(to) : false;
        if (!inStaticList && !inDynamic) {
          console.warn(`[WhatsApp] blocked: ${to} not in allowlist`);
          return { ok: false, reason: 'blocked', detail: 'número fora da allowlist' };
        }

        // Rate limit: só para terceiros. Responder ao dono nunca é bloqueado.
        if (!toOwner) {
          const now = new Date();
          const hourKey = `wapp:rl:h:${now.toISOString().slice(0, 13)}`;
          const dayKey = `wapp:rl:d:${now.toISOString().slice(0, 10)}`;

          const [hourCount, dayCount] = await Promise.all([
            rateLimitStore.increment(hourKey, 3600),
            rateLimitStore.increment(dayKey, 86400),
          ]);

          if (hourCount > limitHour) {
            console.warn(`[WhatsApp] rate limit (hour): ${hourCount}/${limitHour} — skipping`);
            return { ok: false, reason: 'rate_limited', detail: `limite de ${limitHour} por hora` };
          }
          if (dayCount > limitDay) {
            console.warn(`[WhatsApp] rate limit (day): ${dayCount}/${limitDay} — skipping`);
            return { ok: false, reason: 'rate_limited', detail: `limite de ${limitDay} por dia` };
          }
        }
      } catch (err) {
        // Falha antes de chamar o adaptador (ex.: Redis fora): a mensagem não saiu.
        console.error('[WhatsApp] send error:', err instanceof Error ? err.message : err);
        return { ok: false, reason: 'failed', detail: err instanceof Error ? err.message : String(err) };
      }

      try {
        await adapter.send(to, text);
        return { ok: true };
      } catch (err) {
        const result = classifySendError(err);
        console.error(
          `[WhatsApp] send error (${result.ok ? 'ok' : result.reason}):`,
          err instanceof Error ? err.message : err
        );
        // Never throw — callers (jobs, webhook) must not fail because of send errors
        return result;
      }
    },
  };
}
