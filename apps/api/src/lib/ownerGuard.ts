/**
 * Só o dono comanda o Elvis. Defesa em profundidade para os webhooks: mesmo que a
 * ponte Baileys (ou outro gateway) encaminhe algo indevido, a API só processa comandos
 * e confirmações vindos do número do dono, do self-chat ou do grupo de comandos.
 */

/**
 * Compara dois números ignorando formatação e sufixos de JID. Tolera o 9º dígito de
 * celulares brasileiros (5541991352141 == 554191352141).
 */
export function samePhone(a?: string | null, b?: string | null): boolean {
  const digits = (v?: string | null) => (v ?? '').split('@')[0].split(':')[0].replace(/\D/g, '');
  const da = digits(a);
  const db = digits(b);
  if (!da || !db) return false;
  if (da === db) return true;
  const strip9 = (d: string) =>
    d.length === 13 && d.startsWith('55') && d[4] === '9' ? d.slice(0, 4) + d.slice(5) : d;
  return strip9(da) === strip9(db);
}

/** true se o sender_id recebido pelo webhook pertence ao dono. */
export function isOwnerSender(senderId?: string | null): boolean {
  const id = (senderId ?? '').trim();
  if (!id) return false;

  const commandGroup = process.env.COMMAND_GROUP_JID ?? '';
  if (commandGroup && id === commandGroup) return true;

  const selfChat = process.env.SELF_CHAT_JID ?? '';
  if (selfChat && id === selfChat) return true;

  // Grupos que não são o grupo de comandos nunca comandam
  if (id.endsWith('@g.us')) return false;

  return samePhone(id, process.env.OWNER_PHONE);
}
