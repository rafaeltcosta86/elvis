import redis from './redis';
import { findByAlias, findByName } from './contactService';

/**
 * Peças do approval gate compartilhadas entre o webhook (comandos e modo simples)
 * e o cérebro com Claude (ferramentas propor_*). Toda escrita externa nasce como
 * Communication AWAITING_APPROVAL + `pending:<dono>` no Redis, e só o CONFIRM
 * (mensagem "1") executa.
 */
export const PENDING_TTL = 600; // 10 minutos

export async function savePending(senderId: string, commId: string): Promise<void> {
  await redis.set(`pending:${senderId}`, commId, 'EX', PENDING_TTL);
}

export async function getPending(senderId: string): Promise<string | null> {
  return redis.get(`pending:${senderId}`);
}

export async function clearPending(senderId: string): Promise<void> {
  await redis.del(`pending:${senderId}`);
}

export function draftPreview(contactName: string, message: string): string {
  return `📋 Vou mandar para *${contactName}*:\n"${message}"\n\n1️⃣ Confirmar  |  2️⃣ Cancelar`;
}

export function eventPreview(title: string, startISO: string, durationMin: number): string {
  const [datePart, timePart] = startISO.split('T');
  const time = (timePart ?? '').substring(0, 5);
  return `📅 Vou marcar:\n*${title}*\n${datePart} às ${time} (${durationMin}min)\n\n1️⃣ Confirmar  |  2️⃣ Cancelar`;
}

export function deleteContactPreview(name: string, alias: string, phone: string): string {
  return `🗑️ Confirmar deleção?\n\nNome: ${name}\nAlias: ${alias}\nTelefone: ${phone}\n\n1️⃣ Confirmar  |  2️⃣ Cancelar`;
}

// Parse WHATSAPP_CONTACTS=nome:numero,nome2:numero2
export function parseContacts(raw: string): Array<{ name: string; phone: string }> {
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [name, phone] = entry.split(':');
      return { name: (name ?? '').trim(), phone: (phone ?? '').trim() };
    })
    .filter((c) => c.name && c.phone);
}

/** Destinatário de mensagem: contato do banco (nome ou atalho) ou de WHATSAPP_CONTACTS. */
export async function resolveMessageContact(
  identifier: string
): Promise<{ name: string; phone: string } | null> {
  const dbContact = (await findByName(identifier)) || (await findByAlias(identifier));
  if (dbContact) return { name: dbContact.name, phone: dbContact.phone };
  const envContact = parseContacts(process.env.WHATSAPP_CONTACTS ?? '').find(
    (c) => c.name.toLowerCase() === identifier.toLowerCase()
  );
  return envContact ? { name: envContact.name, phone: envContact.phone } : null;
}
