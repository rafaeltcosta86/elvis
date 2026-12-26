import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  WASocket,
  downloadMediaMessage,
} from 'baileys';
import type { proto } from 'baileys';
import axios from 'axios';
import FormData from 'form-data';
import express from 'express';
import { readdirSync, unlinkSync, existsSync } from 'fs';
import { join } from 'path';
import { classifyIncoming, type Classification, type FilterConfig } from './senderFilter';

// Message store for getMessage retries (Signal protocol re-encryption)
const msgStore = new Map<string, proto.IMessage>();

// Dedup: prevent processing the same message twice (WhatsApp sometimes re-delivers)
const processedIds = new Set<string>();
function markProcessed(id: string): boolean {
  if (processedIds.has(id)) return false;
  processedIds.add(id);
  if (processedIds.size > 200) processedIds.delete(processedIds.values().next().value!);
  return true;
}
function storeMsg(id: string | null | undefined, msg: proto.IMessage | null | undefined) {
  if (!id || !msg) return;
  msgStore.set(id, msg);
  if (msgStore.size > 1000) {
    msgStore.delete(msgStore.keys().next().value!);
  }
}

const PORT = parseInt(process.env.PORT ?? '3001', 10);
const OWNER_PHONE = process.env.OWNER_PHONE ?? '';
const ELVIS_API_URL = process.env.ELVIS_API_URL ?? 'http://api:3000';
const BAILEYS_WEBHOOK_SECRET = process.env.BAILEYS_WEBHOOK_SECRET ?? '';
const AUTH_DIR = process.env.AUTH_DIR ?? '/data/auth';

let sock: WASocket | null = null;
let connected = false;
let sessionReady = false; // true after WhatsApp finishes offline-notif sync
let qrCode: string | null = null;
let isFirstConnect = true;

function filterConfig(): FilterConfig {
  const ownerJid = `${OWNER_PHONE}@s.whatsapp.net`;
  return {
    ownerPhone: OWNER_PHONE,
    selfChatJid: process.env.SELF_CHAT_JID ?? ownerJid,
    commandGroupJid: process.env.COMMAND_GROUP_JID ?? '',
    ownerLid: process.env.OWNER_LID || undefined,
  };
}

/** Resolve um @lid para o número (PN) usando o mapa LID→PN do Baileys 7. */
async function resolveLidToPn(lid: string): Promise<string | null> {
  try {
    const pn = await sock?.signalRepository?.lidMapping?.getPNForLID(lid);
    return pn ?? null;
  } catch {
    return null;
  }
}

/**
 * Mensagem de alguém que não é o dono: nunca vira comando. Encaminha o texto à API,
 * que só avisa o dono se o remetente for um contato cadastrado (issue #106, opção B).
 */
async function forwardContactMessage(
  msg: proto.IWebMessageInfo,
  cls: Extract<Classification, { kind: 'contact' }>,
): Promise<void> {
  // Por ora só texto: áudio/mídia de contato não é encaminhado nem processado (fora do
  // escopo do M13; ver #106). Nunca vira comando.
  const text = msg.message?.conversation ?? msg.message?.extendedTextMessage?.text ?? '';
  if (!text.trim()) {
    console.log(`[FILTER] mensagem sem texto de não-dono ignorada jid=${cls.jid}`);
    return;
  }
  const msgId = msg.key?.id ?? '';
  if (!markProcessed(msgId)) return;
  try {
    await axios.post(
      `${ELVIS_API_URL}/webhook/baileys-contact`,
      {
        from_phone: cls.phone,
        from_jid: cls.jid,
        push_name: msg.pushName ?? null,
        message_text: text,
        message_id: msgId,
      },
      { headers: { Authorization: `Bearer ${BAILEYS_WEBHOOK_SECRET}` }, timeout: 10_000 },
    );
  } catch (err) {
    console.error('[Baileys] Erro ao encaminhar mensagem de contato:', err instanceof Error ? err.message : err);
  }
}

// ─── Baileys connection ────────────────────────────────────────────────────

function clearStaleSessions(): void {
  if (!existsSync(AUTH_DIR)) return;
  const files = readdirSync(AUTH_DIR).filter(f => f.startsWith('session-'));
  for (const file of files) {
    unlinkSync(join(AUTH_DIR, file));
  }
  if (files.length > 0) {
    console.log(`[Baileys] ${files.length} sessão(ões) removida(s) — serão re-estabelecidas`);
  }
}

async function connect(): Promise<void> {
  if (isFirstConnect) {
    clearStaleSessions();
    isFirstConnect = false;
  }
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  // Patch: sessions marked closed === -1 cause assertSessions to throw "Session closed"
  // during message retries. Returning undefined instead forces Baileys to create a fresh
  // session rather than failing permanently, which resolves "Waiting for this message".
  const baseKeyStore = makeCacheableSignalKeyStore(state.keys, console as any);
  const originalGet = baseKeyStore.get.bind(baseKeyStore);
  (baseKeyStore as any).get = async (type: string, ids: string[]) => {
    const result = await originalGet(type as any, ids);
    if (type === 'session') {
      for (const id of ids) {
        if ((result as any)[id]?.closed === -1) {
          console.log(`[Baileys] Sessão fechada para ${id} — criando nova sessão`);
          delete (result as any)[id];
        }
      }
    }
    return result;
  };

  sock = makeWASocket({
    version,
    auth: {
      creds: state.creds,
      keys: baseKeyStore,
    },
    printQRInTerminal: true,
    browser: ['Elvis', 'Chrome', '1.0.0'],
    syncFullHistory: false,
    getMessage: async (key) => key.id ? msgStore.get(key.id) : undefined,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr, receivedPendingNotifications }) => {
    if (qr) {
      qrCode = qr;
      console.log('[Baileys] QR code gerado — escaneie com seu WhatsApp');
    }

    if (connection === 'open') {
      connected = true;
      qrCode = null;
      if (sessionReady) {
        console.log('[Baileys] Conectado ao WhatsApp — sessão já sincronizada');
      } else {
        console.log('[Baileys] Conectado ao WhatsApp — aguardando sync...');
      }
    }

    if (receivedPendingNotifications) {
      sessionReady = true;
      console.log('[Baileys] Sessão sincronizada — pronto para enviar');
    }

    if (connection === 'close') {
      connected = false;
      sessionReady = false;
      const status = (lastDisconnect?.error as any)?.output?.statusCode;
      const shouldReconnect = status !== DisconnectReason.loggedOut;
      console.log(`[Baileys] Conexão encerrada (status=${status}). Reconectar: ${shouldReconnect}`);
      if (shouldReconnect) {
        setTimeout(() => { connect().catch(console.error); }, 3000);
      } else {
        console.log('[Baileys] Deslogado — delete /data/auth e reinicie para reconectar');
      }
    }
  });

  // ── ACK tracking (SERVER_ACK=1, DELIVERY_ACK=2, READ=3) ───────────────
  sock.ev.on('messages.update', (updates) => {
    for (const { key, update } of updates) {
      if (key.fromMe && update.status !== undefined) {
        console.log(`[ACK] jid=${key.remoteJid} id=${key.id?.slice(0, 8)} status=${update.status}`);
      }
    }
  });

  // ── Incoming messages ──────────────────────────────────────────────────
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    // Store all messages for getMessage retries (Signal protocol)
    for (const msg of messages) {
      storeMsg(msg.key.id, msg.message);
    }

    for (const msg of messages) {
      const remoteJid = msg.key.remoteJid ?? '';
      const fromMe = msg.key.fromMe ?? false;
      const ownerJid = `${OWNER_PHONE}@s.whatsapp.net`;
      const participant = msg.key.participant ?? '';
      console.log(`[DEBUG] type=${type} fromMe=${fromMe} jid=${remoteJid} participant=${participant} ownerJid=${ownerJid} hasMsg=${!!msg.message}`);
    }

    if (type !== 'notify') return;

    for (const msg of messages) {
      if (!msg.message) continue;

      const remoteJid = msg.key.remoteJid ?? '';
      const participant = msg.key.participant ?? '';

      // Só o dono comanda o Elvis (ver senderFilter.ts). WhatsApp usa @lid em DMs; quando o
      // Baileys não entrega o JID alternativo (remoteJidAlt/participantAlt), resolvemos pelo mapa LID→PN.
      const isGroupMsg = remoteJid.endsWith('@g.us');
      const lidToResolve = isGroupMsg
        ? (participant.endsWith('@lid') && !msg.key.participantAlt ? participant : '')
        : (remoteJid.endsWith('@lid') && !msg.key.remoteJidAlt ? remoteJid : '');
      const resolvedPn = lidToResolve ? await resolveLidToPn(lidToResolve) : null;

      const cls = classifyIncoming(msg.key, filterConfig(), resolvedPn);
      console.log(`[FILTER] kind=${cls.kind} remoteJid="${remoteJid}" participant="${participant}" resolvedPn=${resolvedPn ?? '-'}`);
      if (cls.kind === 'ignore') continue;
      if (cls.kind === 'contact') {
        if (remoteJid.endsWith('@lid') && !cls.phone) {
          console.log('[FILTER] DM @lid sem número resolvido — não é tratado como comando. Se for você, defina OWNER_LID com este JID no .env.prod');
        }
        await forwardContactMessage(msg, cls);
        continue;
      }
      const replyTo = cls.replyTo;

      // ── Áudio (PTT ou audioMessage encaminhado) ──────────────────────────
      const audioMsg = msg.message.audioMessage ?? msg.message.ptvMessage ?? null;
      if (audioMsg) {
        const msgId = msg.key.id ?? '';
        if (!markProcessed(msgId)) {
          console.log(`[Baileys] duplicata de áudio ignorada id=${msgId}`);
          continue;
        }
        try {
          const buffer = await downloadMediaMessage(msg, 'buffer', {});
          const mimetype = audioMsg.mimetype ?? 'audio/ogg; codecs=opus';
          const isForwarded = !!(
            (msg.message.audioMessage as any)?.contextInfo?.isForwarded ??
            (msg.message.ptvMessage as any)?.contextInfo?.isForwarded
          );
          console.log(`[Baileys] áudio recebido — mimetype=${mimetype} forwarded=${isForwarded} size=${(buffer as Buffer).length}`);

          const form = new FormData();
          form.append('audio', buffer as Buffer, { filename: 'audio.ogg', contentType: mimetype });
          form.append('sender_id', replyTo);
          form.append('is_forwarded', String(isForwarded));
          form.append('mimetype', mimetype);

          await axios.post(`${ELVIS_API_URL}/webhook/baileys-audio`, form, {
            headers: { ...form.getHeaders(), Authorization: `Bearer ${BAILEYS_WEBHOOK_SECRET}` },
            timeout: 30_000,
          });
        } catch (err) {
          console.error('[Baileys] Falha ao processar áudio:', err instanceof Error ? err.message : err);
        }
        continue;
      }

      // ── Texto ─────────────────────────────────────────────────────────────
      const text =
        msg.message.conversation ??
        msg.message.extendedTextMessage?.text ??
        '';
      if (!text.trim()) continue;

      const msgId = msg.key.id ?? '';
      if (!markProcessed(msgId)) {
        console.log(`[Baileys] duplicata ignorada id=${msgId}`);
        continue;
      }

      console.log(`[Baileys] comando do dono (${cls.channel}) → "${text}"`);

      try {
        await axios.post(
          `${ELVIS_API_URL}/webhook/baileys`,
          {
            sender_id: replyTo,
            message_text: text,
            message_id: msg.key.id ?? '',
            timestamp: msg.messageTimestamp ?? Math.floor(Date.now() / 1000),
          },
          {
            headers: { Authorization: `Bearer ${BAILEYS_WEBHOOK_SECRET}` },
            timeout: 10_000,
          }
        );
      } catch (err) {
        console.error('[Baileys] Erro ao encaminhar para Elvis:', err instanceof Error ? err.message : err);
      }
    }
  });
}

// ─── Express API ───────────────────────────────────────────────────────────

const app = express();
app.use(express.json());

app.get('/status', (_req, res) => {
  res.json({ connected, qr: qrCode ?? undefined });
});

// Diagnóstico: verifica se USyncQuery funciona para um número
app.get('/check/:phone', async (req, res) => {
  if (!sock || !connected) { res.status(503).json({ error: 'not connected' }); return; }
  try {
    const result = await sock.onWhatsApp(req.params.phone);
    res.json({ result });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/send', async (req, res) => {
  const { to, text } = req.body as { to?: string; text?: string };
  if (!to || !text) {
    res.status(400).json({ error: 'to and text are required' });
    return;
  }
  if (!sock || !connected) {
    res.status(503).json({ error: 'WhatsApp not connected' });
    return;
  }
  if (!sessionReady) {
    // Wait up to 30s for session sync before giving up
    const deadline = Date.now() + 30_000;
    while (!sessionReady && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 500));
    }
    if (!sessionReady) {
      console.warn('[Baileys] /send: sessão não sincronizada após 30s — enviando mesmo assim');
    }
  }
  try {
    // Groups (@g.us) and phone numbers work fine.
    // @lid cannot be used for sending — fallback to OWNER_PHONE.
    // Brazilian numbers: WhatsApp may register without the 9th digit (e.g. 554191352141
    // instead of 5541991352141). Resolve via onWhatsApp() to get the canonical JID.
    let jid: string;
    if (to.endsWith('@lid')) {
      jid = `${OWNER_PHONE}@s.whatsapp.net`;
    } else if (to.includes('@')) {
      jid = to;
    } else {
      // Resolve canonical JID for phone numbers
      try {
        const results = await sock.onWhatsApp(to);
        const resolved = results?.[0];
        jid = resolved?.jid ?? `${to}@s.whatsapp.net`;
        if (resolved?.jid && resolved.jid !== `${to}@s.whatsapp.net`) {
          console.log(`[Baileys] JID resolvido: ${to} → ${resolved.jid}`);
        }
      } catch {
        jid = `${to}@s.whatsapp.net`;
      }
    }
    console.log(`[Baileys] /send → jid="${jid}" text="${text.substring(0, 50)}"`);
    const result = await sock.sendMessage(jid, { text });
    if (result) storeMsg(result.key.id, result.message);
    console.log(`[Baileys] /send ✓ enviado para ${jid}`);
    res.json({ ok: true });
  } catch (err) {
    console.error('[Baileys] Erro ao enviar:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'send failed' });
  }
});

app.listen(PORT, () => {
  console.log(`[Baileys] Serviço rodando na porta ${PORT}`);
});

// ─── Start ─────────────────────────────────────────────────────────────────

connect().catch(console.error);
