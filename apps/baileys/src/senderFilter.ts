/**
 * Classifica uma mensagem recebida pelo chip do Elvis.
 *
 * Regra de segurança (issue #106 + auditoria 2026-12): só o dono comanda o Elvis.
 * Antes, todo DM não-grupo era tratado como comando do dono e reescrito para
 * OWNER_PHONE — um estranho que descobrisse o número podia pedir envios e
 * confirmar com "1". Agora o remetente de um DM precisa ser comprovadamente o
 * dono (número resolvido a partir do JID, do JID alternativo ou do mapa LID→PN,
 * ou o OWNER_LID configurado). Qualquer outro remetente nunca vira comando.
 */

export interface IncomingKey {
  remoteJid?: string | null;
  fromMe?: boolean | null;
  participant?: string | null;
  remoteJidAlt?: string | null;
  participantAlt?: string | null;
}

export interface FilterConfig {
  ownerPhone: string;
  /** JID do self-chat do dono (padrão: OWNER_PHONE@s.whatsapp.net) */
  selfChatJid: string;
  /** JID do grupo de comandos ('' = desativado) */
  commandGroupJid: string;
  /** LID do dono (ex.: 123456789@lid), opcional — usado quando o PN não pode ser resolvido */
  ownerLid?: string;
}

export type Classification =
  | { kind: 'owner'; channel: 'self' | 'group' | 'dm'; replyTo: string }
  | { kind: 'contact'; phone: string | null; jid: string }
  | { kind: 'ignore'; reason: string };

/** Extrai o número de um JID de telefone (`5541...@s.whatsapp.net`, com ou sem `:device`). */
export function phoneFromJid(jid?: string | null): string | null {
  if (!jid) return null;
  const [user, server] = jid.split('@');
  if (server !== 's.whatsapp.net' && server !== 'c.us') return null;
  const digits = (user ?? '').split(':')[0].replace(/\D/g, '');
  return digits || null;
}

/** Remove o sufixo `:device` de um JID para comparação. */
function bareJid(jid?: string | null): string {
  if (!jid) return '';
  const [user, server] = jid.split('@');
  return `${(user ?? '').split(':')[0]}@${server ?? ''}`;
}

/**
 * Compara dois números ignorando formatação. Tolera o 9º dígito de celulares
 * brasileiros (5541991352141 == 554191352141).
 */
export function samePhone(a?: string | null, b?: string | null): boolean {
  const da = (a ?? '').replace(/\D/g, '');
  const db = (b ?? '').replace(/\D/g, '');
  if (!da || !db) return false;
  if (da === db) return true;
  const strip9 = (d: string) => (d.length === 13 && d.startsWith('55') && d[4] === '9' ? d.slice(0, 4) + d.slice(5) : d);
  return strip9(da) === strip9(db);
}

function isGroup(jid: string): boolean {
  return jid.endsWith('@g.us');
}

/**
 * @param resolvedPn número do remetente já resolvido pelo chamador via mapa LID→PN
 *                   (quando o JID é @lid e o Baileys não entregou o JID alternativo).
 */
export function classifyIncoming(
  key: IncomingKey,
  cfg: FilterConfig,
  resolvedPn?: string | null,
): Classification {
  const remoteJid = key.remoteJid ?? '';
  const fromMe = key.fromMe ?? false;
  const owner = cfg.ownerPhone;

  if (!remoteJid) return { kind: 'ignore', reason: 'sem remoteJid' };
  if (remoteJid.endsWith('@broadcast') || remoteJid.endsWith('@newsletter')) {
    return { kind: 'ignore', reason: 'broadcast/status' };
  }

  const isOwnerIdentity = (...candidates: Array<string | null | undefined>): boolean =>
    candidates.some((c) => {
      if (!c) return false;
      if (cfg.ownerLid && bareJid(c) === bareJid(cfg.ownerLid)) return true;
      const pn = c.includes('@') ? phoneFromJid(c) : c;
      return samePhone(pn, owner);
    });

  // ── Self-chat (mensagem escrita pelo próprio chip no chat configurado) ──
  // Baileys 7 pode entregar esse chat com remoteJid @lid e o JID de telefone em remoteJidAlt.
  if (fromMe && (remoteJid === cfg.selfChatJid || isOwnerIdentity(remoteJid, key.remoteJidAlt, resolvedPn))) {
    return { kind: 'owner', channel: 'self', replyTo: owner };
  }

  // ── Grupo de comandos: só vale se o autor for o dono ──
  if (isGroup(remoteJid)) {
    if (!cfg.commandGroupJid || remoteJid !== cfg.commandGroupJid) {
      return { kind: 'ignore', reason: 'grupo não configurado' };
    }
    const participant = key.participant ?? '';
    const ownerInGroup =
      fromMe ||
      (!!participant && participant === cfg.selfChatJid) ||
      isOwnerIdentity(participant, key.participantAlt, resolvedPn);
    if (!ownerInGroup) return { kind: 'ignore', reason: 'autor do grupo não é o dono' };
    return { kind: 'owner', channel: 'group', replyTo: remoteJid };
  }

  // Mensagens enviadas pelo próprio chip para outras conversas não são comandos.
  if (fromMe) return { kind: 'ignore', reason: 'enviada pelo próprio chip' };

  // ── DM: só o dono comanda; demais remetentes viram "contato" (nunca comando) ──
  if (isOwnerIdentity(remoteJid, key.remoteJidAlt, resolvedPn)) {
    return { kind: 'owner', channel: 'dm', replyTo: owner };
  }

  const phone = phoneFromJid(remoteJid) ?? phoneFromJid(key.remoteJidAlt) ?? (resolvedPn ? resolvedPn.replace(/\D/g, '') || null : null);
  return { kind: 'contact', phone, jid: remoteJid };
}
