import { createWhatsAppService, type SendResult } from '@elvis/shared';
import prisma from './prisma';

const _service = createWhatsAppService(undefined, async (phone) => {
  const contact = await prisma.contact.findFirst({ where: { phone } });
  return !!contact;
});

/** Nunca lança. Quem precisa saber se a mensagem saiu (CONFIRM) lê o resultado. */
export async function sendWhatsApp(to: string, text: string): Promise<SendResult> {
  return _service.send(to, text);
}
