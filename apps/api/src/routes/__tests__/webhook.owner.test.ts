import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import express from 'express';

vi.mock('../../lib/prisma', () => ({
  default: {
    task: { findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
    userProfile: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    auditLog: { findMany: vi.fn(), create: vi.fn(), count: vi.fn() },
    communication: { create: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
    reminder: { create: vi.fn(), update: vi.fn() },
  },
}));
vi.mock('../../lib/nanoclawClient', () => ({ sendWhatsApp: vi.fn() }));
vi.mock('../../lib/emailService', () => ({ getEmailSummary: vi.fn() }));
vi.mock('../../lib/whisperService', () => ({ transcribeAudio: vi.fn() }));
vi.mock('../../lib/contactService', () => ({
  findByAlias: vi.fn().mockResolvedValue(null),
  findByName: vi.fn().mockResolvedValue(null),
  findByPhone: vi.fn(),
  addAlias: vi.fn(),
  listContacts: vi.fn(),
  updateContact: vi.fn(),
  deleteContact: vi.fn(),
}));
vi.mock('../../lib/llmService', () => ({
  classifyIntent: vi.fn().mockResolvedValue({ intent: 'UNKNOWN' }),
  suggestAction: vi.fn(),
  normalizeAudioCommand: vi.fn((t: string) => Promise.resolve(t)),
  extractReminder: vi.fn(),
  generateIntroduction: vi.fn(),
}));
vi.mock('../../lib/oauthService', () => ({ getToken: vi.fn() }));
vi.mock('../../lib/redis', () => ({
  default: { set: vi.fn(), get: vi.fn(), del: vi.fn() },
}));

import webhookRouter from '../webhook';
import prisma from '../../lib/prisma';
import redis from '../../lib/redis';
import { sendWhatsApp } from '../../lib/nanoclawClient';
import { findByPhone } from '../../lib/contactService';
import { transcribeAudio } from '../../lib/whisperService';

const app = express();
app.use(express.json());
app.use('/', webhookRouter);

const SECRET = 'test-secret';
const OWNER = '5541991352141';
const STRANGER = '5511988887777';

beforeEach(() => {
  vi.clearAllMocks();
  process.env.BAILEYS_WEBHOOK_SECRET = SECRET;
  process.env.WEBHOOK_SECRET = SECRET;
  process.env.OWNER_PHONE = OWNER;
  delete process.env.COMMAND_GROUP_JID;
  delete process.env.SELF_CHAT_JID;
  (redis.get as any).mockResolvedValue(null);
});

function textPost(path: string, sender: string, text: string) {
  return request(app)
    .post(path)
    .set('Authorization', `Bearer ${SECRET}`)
    .send({ sender_id: sender, message_text: text, message_id: 'm1', timestamp: 1 });
}

describe('Webhooks de comando — só o dono comanda', () => {
  it.each(['/webhook/baileys', '/webhook/nanoclaw'])('%s ignora remetente que não é o dono', async (path) => {
    const res = await textPost(path, STRANGER, 'manda para Ana: oi');
    expect(res.status).toBe(200);
    expect(sendWhatsApp).not.toHaveBeenCalled();
    expect(prisma.task.create).not.toHaveBeenCalled();
    expect(prisma.communication.create).not.toHaveBeenCalled();
  });

  it('estranho respondendo "1" não confirma pendência', async () => {
    (redis.get as any).mockResolvedValue('comm-123');
    await textPost('/webhook/baileys', STRANGER, '1');
    expect(redis.get).not.toHaveBeenCalled();
    expect(prisma.communication.findUnique).not.toHaveBeenCalled();
    expect(prisma.communication.update).not.toHaveBeenCalled();
  });

  it('o dono continua sendo atendido', async () => {
    (prisma.task.create as any).mockResolvedValue({ id: 't1', title: 'comprar pão' });
    await textPost('/webhook/baileys', OWNER, 'comprar pão');
    expect(sendWhatsApp).toHaveBeenCalledWith(OWNER, expect.any(String));
  });

  it('áudio de quem não é o dono é ignorado sem transcrever', async () => {
    const res = await request(app)
      .post('/webhook/baileys-audio')
      .set('Authorization', `Bearer ${SECRET}`)
      .attach('audio', Buffer.from('fake'), { filename: 'a.ogg', contentType: 'audio/ogg' })
      .field('sender_id', STRANGER)
      .field('is_forwarded', 'false');
    expect(res.status).toBe(200);
    expect(transcribeAudio).not.toHaveBeenCalled();
    expect(sendWhatsApp).not.toHaveBeenCalled();
  });
});

describe('POST /webhook/baileys-contact (#106 — resposta de contato)', () => {
  function contactPost(body: Record<string, unknown>, token = SECRET) {
    return request(app).post('/webhook/baileys-contact').set('Authorization', `Bearer ${token}`).send(body);
  }

  it('retorna 401 sem token válido', async () => {
    const res = await contactPost({ from_phone: STRANGER, message_text: 'oi' }, 'errado');
    expect(res.status).toBe(401);
  });

  it('encaminha ao dono a mensagem de um contato cadastrado, sem executar nada', async () => {
    (findByPhone as any).mockResolvedValue({ id: 'c1', name: 'Ana', phone: STRANGER, aliases: [] });

    const res = await contactPost({ from_phone: STRANGER, message_text: 'manda para João: 1', message_id: 'x' });

    expect(res.status).toBe(200);
    expect(sendWhatsApp).toHaveBeenCalledTimes(1);
    const [to, text] = (sendWhatsApp as any).mock.calls[0];
    expect(to).toBe(OWNER);
    expect(text).toContain('Ana');
    expect(text).toContain('manda para João: 1');
    expect(text).toContain('Não executei nada');
    expect(prisma.task.create).not.toHaveBeenCalled();
    expect(prisma.communication.create).not.toHaveBeenCalled();
    expect(prisma.communication.update).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ action: 'contact.reply_forwarded' }) }),
    );
  });

  it('ignora remetente desconhecido (não avisa o dono, não gasta limite de envio)', async () => {
    (findByPhone as any).mockResolvedValue(null);
    const res = await contactPost({ from_phone: STRANGER, message_text: 'oi' });
    expect(res.status).toBe(200);
    expect(sendWhatsApp).not.toHaveBeenCalled();
  });

  it('ignora quando o número não pôde ser identificado', async () => {
    const res = await contactPost({ from_phone: null, from_jid: '999@lid', message_text: 'oi' });
    expect(res.status).toBe(200);
    expect(findByPhone).not.toHaveBeenCalled();
    expect(sendWhatsApp).not.toHaveBeenCalled();
  });
});
