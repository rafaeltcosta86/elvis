import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import express from 'express';

vi.mock('../../lib/prisma', () => ({
  default: {
    task: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      create: vi.fn(),
    },
    userProfile: {
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    auditLog: {
      findMany: vi.fn(),
      create: vi.fn(),
      count: vi.fn(),
    },
    communication: {
      create: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      findFirst: vi.fn(),
    },
    reminder: {
      create: vi.fn(),
      update: vi.fn(),
    },
  },
}));

vi.mock('../../lib/nanoclawClient', () => ({
  sendWhatsApp: vi.fn(),
}));

vi.mock('../../lib/emailService', () => ({
  getEmailSummary: vi.fn(),
}));

vi.mock('../../lib/contactService', () => ({
  findByAlias: vi.fn(),
  findByName: vi.fn().mockImplementation((name) => name === 'assistente' ? Promise.resolve({ id: 'c-ast', name: 'assistente', phone: '5511988880000', aliases: [] }) : Promise.resolve(null)),
  addAlias: vi.fn(),
  listContacts: vi.fn(),
  updateContact: vi.fn(),
  deleteContact: vi.fn(),
}));

vi.mock('../../lib/llmService', () => ({
  classifyIntent: vi.fn(),
  suggestAction: vi.fn(),
  extractReminder: vi.fn(),
  generateIntroduction: vi.fn(),
}));

vi.mock('../../lib/oauthService', () => ({
  getToken: vi.fn(),
}));

vi.mock('../../lib/redis', () => ({
  default: { set: vi.fn().mockResolvedValue('OK'), get: vi.fn().mockResolvedValue(null), del: vi.fn().mockResolvedValue(1) },
}));

import webhookRouter from '../webhook';
import { getEmailSummary } from '../../lib/emailService';
import { getToken } from '../../lib/oauthService';
import { sendWhatsApp } from '../../lib/nanoclawClient';
import prisma from '../../lib/prisma';
import redis from '../../lib/redis';
import {
  findByAlias,
  findByName,
  addAlias,
  listContacts,
  updateContact,
} from '../../lib/contactService';
// findByName is mocked to return null by default (env var contacts used instead)
import { classifyIntent, generateIntroduction } from '../../lib/llmService';

// Só o dono comanda o Elvis (ownerGuard): o sender_id dos testes é o dono.
process.env.OWNER_PHONE = '551199999999';

const app = express();
app.use(express.json());
app.use('/', webhookRouter);

const WEBHOOK_SECRET = 'test-secret';

function webhookPost(messageText: string) {
  return request(app)
    .post('/webhook/nanoclaw')
    .set('Authorization', `Bearer ${WEBHOOK_SECRET}`)
    .send({
      sender_id: '551199999999',
      message_text: messageText,
      message_id: 'msg-001',
      timestamp: 1700000000,
    });
}

const baseProfile = { id: 'p1', proactivity_level: 3 };

describe('Webhook — LIST_CONTACTS', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;
    (sendWhatsApp as any).mockResolvedValue(undefined);
    (findByName as any).mockResolvedValue(null);
    (findByAlias as any).mockResolvedValue(null);
  });

  it('retorna mensagem de lista vazia quando não há contatos', async () => {
    (listContacts as any).mockResolvedValue([]);

    await webhookPost('/contatos');

    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('Nenhum contato cadastrado');
  });

  it('retorna lista de contatos formatada', async () => {
    (listContacts as any).mockResolvedValue([
      { name: 'João Silva', aliases: ['/joao'] },
      { name: 'Maria Costa', aliases: ['/maria'] },
    ]);

    await webhookPost('/contatos');

    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('Seus contatos (2)');
    expect(sentText).toContain('João Silva — /joao');
    expect(sentText).toContain('Maria Costa — /maria');
  });

  it('formata alias com / se não estiver presente', async () => {
    (listContacts as any).mockResolvedValue([
      { name: 'Pedro Alves', aliases: ['pedro_alves'] },
    ]);

    await webhookPost('/contatos');

    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('Pedro Alves — /pedro_alves');
  });
});

describe('Webhook — proactivity commands', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;
    (prisma.userProfile.findFirst as any).mockResolvedValue(baseProfile);
    (prisma.userProfile.update as any).mockResolvedValue({ ...baseProfile, proactivity_level: 4 });
    (sendWhatsApp as any).mockResolvedValue(undefined);
  });

  it('/mais-proativo sends MORE_PROACTIVE response with level', async () => {
    (prisma.userProfile.update as any).mockResolvedValue({ ...baseProfile, proactivity_level: 4 });

    await webhookPost('/mais-proativo');

    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('proativo');
    expect(sentText).toContain('4/5');
  });

  it('/menos-proativo sends LESS_PROACTIVE response with level', async () => {
    (prisma.userProfile.update as any).mockResolvedValue({ ...baseProfile, proactivity_level: 2 });

    await webhookPost('/menos-proativo');

    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('insistente');
    expect(sentText).toContain('2/5');
  });

  it('/corrigir sends RESET_PREFS response', async () => {
    (prisma.userProfile.update as any).mockResolvedValue(baseProfile);

    await webhookPost('/corrigir');

    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('resetadas');
  });

  it('returns 200 for proactivity commands', async () => {
    (prisma.userProfile.update as any).mockResolvedValue({ ...baseProfile, proactivity_level: 4 });

    const res = await webhookPost('/mais-proativo');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });
});

describe('Webhook — ALIAS_SHORTCUT', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;
    (sendWhatsApp as any).mockResolvedValue(undefined);
    (prisma.communication.create as any).mockResolvedValue({
      id: 'comm-alias-001',
      status: 'AWAITING_APPROVAL',
    });
    (prisma.auditLog.create as any).mockResolvedValue({});
  });

  it('resolves alias and creates draft when alias is found', async () => {
    (findByAlias as any).mockResolvedValue({
      id: 'c1',
      name: 'Linic',
      phone: '5511988880000',
      aliases: ['/linic'],
    });

    await webhookPost('/linic olá tudo bem');

    expect(findByAlias).toHaveBeenCalledWith('/linic');
    expect(prisma.communication.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          provider: 'WHATSAPP',
          status: 'AWAITING_APPROVAL',
          to: '5511988880000',
          body: 'olá tudo bem',
        }),
      })
    );
    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('Linic');
    expect(sentText).toContain('1️⃣');
  });

  it('falls through to task creation when alias is not found', async () => {
    (findByAlias as any).mockResolvedValue(null);
    (classifyIntent as any).mockResolvedValue({ intent: 'UNKNOWN' });
    (prisma.task.create as any).mockResolvedValue({ id: 'task-1', title: '/xpto oi' });

    await webhookPost('/xpto oi');

    expect(prisma.task.create).toHaveBeenCalled();
    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toBe('🎙️ Entendi: "/xpto oi"\n\n✅ Tarefa criada: "/xpto oi"');
  });
});

describe('Webhook — REGISTER_ALIAS (LLM semântico)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;
    (sendWhatsApp as any).mockResolvedValue(undefined);
    (classifyIntent as any).mockResolvedValue({ intent: 'UNKNOWN' });
  });

  it('registers new alias when LLM detects REGISTER_ALIAS intent', async () => {
    (classifyIntent as any).mockResolvedValue({
      intent: 'REGISTER_ALIAS',
      alias: '/li',
      contact_name: 'Linic',
    });
    (addAlias as any).mockResolvedValue({ name: 'Linic', aliases: ['/linic', '/li'] });

    await webhookPost('de agora em diante /li é a Linic');

    expect(classifyIntent).toHaveBeenCalledWith('de agora em diante /li é a Linic');
    expect(addAlias).toHaveBeenCalledWith('Linic', '/li');
    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('/li');
    expect(sentText).toContain('Linic');
  });

  it('replies with error when contact not found during alias registration', async () => {
    (classifyIntent as any).mockResolvedValue({
      intent: 'REGISTER_ALIAS',
      alias: '/li',
      contact_name: 'Desconhecido',
    });
    (addAlias as any).mockRejectedValue(new Error('Contact "Desconhecido" not found'));

    await webhookPost('de agora em diante /li é a Desconhecido');

    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('não encontrado');
  });

  it('updates contact when LLM detects EDIT_CONTACT intent', async () => {
    (classifyIntent as any).mockResolvedValue({
      intent: 'EDIT_CONTACT',
      contact_name: 'Siqueira',
      field: 'name',
      new_value: 'Rafa Siqueira',
    });
    (updateContact as any).mockResolvedValue({ name: 'Rafa Siqueira' });

    await webhookPost('mude o nome do Siqueira para Rafa Siqueira');

    expect(classifyIntent).toHaveBeenCalledWith('mude o nome do Siqueira para Rafa Siqueira');
    expect(updateContact).toHaveBeenCalledWith('Siqueira', 'name', 'Rafa Siqueira');
    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('Contato atualizado: Rafa Siqueira');
  });

  it('replies with error when contact not found during EDIT_CONTACT', async () => {
    (classifyIntent as any).mockResolvedValue({
      intent: 'EDIT_CONTACT',
      contact_name: 'Desconhecido',
      field: 'name',
      new_value: 'Novo Nome',
    });
    (updateContact as any).mockRejectedValue(new Error('Contact "Desconhecido" not found'));

    await webhookPost('mude o nome do Desconhecido para Novo Nome');

    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('Não encontrei nenhum contato');
  });

  it('creates task when LLM returns UNKNOWN', async () => {
    (classifyIntent as any).mockResolvedValue({ intent: 'UNKNOWN' });
    (prisma.task.create as any).mockResolvedValue({ id: 't1', title: 'comprar pão' });

    await webhookPost('comprar pão amanhã');

    expect(prisma.task.create).toHaveBeenCalled();
    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toBe('🎙️ Entendi: "comprar pão amanhã"\n\n✅ Tarefa criada: "comprar pão"');
  });
});

describe('Webhook — SEND_MESSAGE (via LLM UNKNOWN path)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;
    process.env.WHATSAPP_CONTACTS = 'assistente:5511988880000';
    (sendWhatsApp as any).mockResolvedValue(undefined);
    (prisma.communication.create as any).mockResolvedValue({
      id: 'comm-uuid-001',
      status: 'AWAITING_APPROVAL',
    });
    (prisma.auditLog.create as any).mockResolvedValue({});
  });

  it('does NOT send WhatsApp immediately when SEND_MESSAGE is triggered', async () => {
    (classifyIntent as any).mockResolvedValue({
      intent: 'SEND_MESSAGE',
      contact_name: 'assistente',
      message: 'olá tudo bem',
    });

    await webhookPost('manda um oi para assistente');

    // sendWhatsApp must only be called once — to reply to the owner (preview), not to the contact
    const calls = (sendWhatsApp as any).mock.calls;
    const sentToContact = calls.some(([to]: [string]) => to === '5511988880000');
    expect(sentToContact).toBe(false);
  });

  it('creates a Communication record with AWAITING_APPROVAL when SEND_MESSAGE is detected', async () => {
    (classifyIntent as any).mockResolvedValue({
      intent: 'SEND_MESSAGE',
      contact_name: 'assistente',
      message: 'olá tudo bem',
    });

    await webhookPost('manda um oi para assistente');

    expect(prisma.communication.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          provider: 'WHATSAPP',
          status: 'AWAITING_APPROVAL',
          to: '5511988880000',
          body: 'olá tudo bem',
        }),
      })
    );
  });

  it('replies to owner with a preview and confirmation instructions', async () => {
    (classifyIntent as any).mockResolvedValue({
      intent: 'SEND_MESSAGE',
      contact_name: 'assistente',
      message: 'olá tudo bem',
    });

    await webhookPost('manda um oi para assistente');

    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('assistente');
    expect(sentText).toContain('olá tudo bem');
    expect(sentText).toContain('1️⃣');
    expect(sentText).toContain('2️⃣');
  });

  it('replies with error if contact is not found', async () => {
    (classifyIntent as any).mockResolvedValue({
      intent: 'SEND_MESSAGE',
      contact_name: 'desconhecido',
      message: 'oi',
    });

    await webhookPost('manda oi para o desconhecido');

    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('não encontrado');
  });
});

describe('Webhook — CONFIRM intent', () => {
  const PENDING_COMM = {
    id: 'comm-uuid-001',
    provider: 'WHATSAPP',
    status: 'AWAITING_APPROVAL',
    to: '5511988880000',
    body: 'olá tudo bem',
    metadata: { contactName: 'assistente' },
  };
  const ownerText = (): string =>
    (sendWhatsApp as any).mock.calls.find(([to]: [string]) => to === '551199999999')?.[1];

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;
    (sendWhatsApp as any).mockResolvedValue({ ok: true });
    (prisma.auditLog.create as any).mockResolvedValue({});
    (prisma.communication.updateMany as any).mockResolvedValue({ count: 1 });
  });

  it('claims atomically, sends and confirms "Enviado" only after a successful send', async () => {
    (prisma.communication.findUnique as any).mockResolvedValue(PENDING_COMM);

    await webhookPost('/confirmar comm-uuid-001');

    expect(prisma.communication.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'comm-uuid-001', status: 'AWAITING_APPROVAL' },
        data: expect.objectContaining({ status: 'SENT' }),
      })
    );
    expect(sendWhatsApp).toHaveBeenCalledWith('5511988880000', 'olá tudo bem');
    expect(prisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ action: 'whatsapp.sent' }) })
    );
    expect(ownerText()).toContain('Enviado para');
  });

  it('does not send twice when another "1" already claimed it', async () => {
    (prisma.communication.findUnique as any).mockResolvedValue(PENDING_COMM);
    (prisma.communication.updateMany as any).mockResolvedValue({ count: 0 });

    await webhookPost('/confirmar comm-uuid-001');

    expect(sendWhatsApp).not.toHaveBeenCalledWith('5511988880000', expect.anything());
    expect(ownerText()).toContain('já foi processada');
  });

  it('when the send surely failed, says it was not sent, releases the claim and offers 1 again', async () => {
    (prisma.communication.findUnique as any).mockResolvedValue(PENDING_COMM);
    (sendWhatsApp as any).mockImplementation(async (to: string) =>
      to === '5511988880000' ? { ok: false, reason: 'rate_limited', detail: 'limite de 30 por dia' } : { ok: true }
    );

    await webhookPost('/confirmar comm-uuid-001');

    const text = ownerText();
    expect(text).not.toContain('Enviado para');
    expect(text).toContain('Não enviei');
    expect(text).toContain('limite de envios');
    expect(text).toContain('responda 1');
    expect(prisma.communication.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { id: 'comm-uuid-001', status: 'SENT' },
        data: expect.objectContaining({ status: 'AWAITING_APPROVAL' }),
      })
    );
    expect(prisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ action: 'whatsapp.send_failed' }) })
    );
  });

  it('after a failed send of a proposal confirmed by id, the offered "1" points to that proposal', async () => {
    (prisma.communication.findUnique as any).mockResolvedValue(PENDING_COMM);
    (sendWhatsApp as any).mockImplementation(async (to: string) =>
      to === '5511988880000' ? { ok: false, reason: 'failed', detail: 'HTTP 503' } : { ok: true }
    );

    await webhookPost('/confirmar comm-uuid-001');

    expect(redis.set).toHaveBeenCalledWith('pending:551199999999', 'comm-uuid-001', 'EX', expect.any(Number));
  });

  it('when the outcome is unknown (timeout), says it may have gone out and does not release for a resend', async () => {
    (prisma.communication.findUnique as any).mockResolvedValue(PENDING_COMM);
    (sendWhatsApp as any).mockImplementation(async (to: string) =>
      to === '5511988880000' ? { ok: false, reason: 'unknown', detail: 'ECONNABORTED' } : { ok: true }
    );

    await webhookPost('/confirmar comm-uuid-001');

    const text = ownerText();
    expect(text).not.toContain('Enviado para');
    expect(text).toContain('não sei se ela saiu');
    expect(prisma.communication.updateMany).toHaveBeenCalledTimes(1); // só a trava, sem liberar
    expect(prisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ action: 'whatsapp.send_unknown' }) })
    );
  });

  it('replies with error if communication_id not found on confirm', async () => {
    (prisma.communication.findUnique as any).mockResolvedValue(null);

    await webhookPost('/confirmar comm-nao-existe');

    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('não encontrada');
  });

  it('replies with error if communication is not AWAITING_APPROVAL', async () => {
    (prisma.communication.findUnique as any).mockResolvedValue({
      id: 'comm-uuid-001',
      status: 'SENT',
      to: '5511988880000',
      body: 'olá',
      metadata: {},
    });

    await webhookPost('/confirmar comm-uuid-001');

    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('já foi');
    expect(prisma.communication.updateMany).not.toHaveBeenCalled();
  });
});

describe('Webhook — "1"/"2" sem pedido pendente', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;
    (sendWhatsApp as any).mockResolvedValue({ ok: true });
  });

  it('um segundo "1" diz que a última mensagem já foi confirmada e não reenvia', async () => {
    (prisma.communication.findFirst as any).mockResolvedValue({
      id: 'comm-1', status: 'SENT', to: '5511988880000', metadata: { contactName: 'Mãe', sender_id: '551199999999' },
    });

    await webhookPost('1');

    const text: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(text).toBe('ℹ️ Nada pendente para confirmar: a mensagem para Mãe já foi confirmada.\n\n👉 Próximo passo: nenhum.');
    expect(sendWhatsApp).toHaveBeenCalledTimes(1);
    expect(prisma.communication.updateMany).not.toHaveBeenCalled();
    expect(prisma.communication.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ metadata: { path: ['sender_id'], equals: '551199999999' } }),
        orderBy: { created_at: 'desc' },
      })
    );
  });

  it('um "2" depois de cancelar diz que já foi cancelado', async () => {
    (prisma.communication.findFirst as any).mockResolvedValue({
      id: 'comm-2', status: 'CANCELLED', to: null, metadata: { kind: 'CREATE_EVENT', title: 'Dentista', sender_id: '551199999999' },
    });

    await webhookPost('2');

    const text: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(text).toBe('ℹ️ Nada pendente para cancelar: o evento *Dentista* foi cancelado.\n\n👉 Próximo passo: nenhum.');
  });

  it('pedido que expirou sem confirmação pede para repetir', async () => {
    (prisma.communication.findFirst as any).mockResolvedValue({
      id: 'comm-3', status: 'AWAITING_APPROVAL', to: '5511988880000', metadata: { contactName: 'Ana', sender_id: '551199999999' },
    });

    await webhookPost('1');

    const text: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(text).toContain('a mensagem para Ana passou do prazo');
    expect(text).toContain('peça de novo');
  });

  it('sem pedido recente, responde só que não há nada pendente', async () => {
    (prisma.communication.findFirst as any).mockResolvedValue(null);

    await webhookPost('1');

    const text: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(text).toBe('ℹ️ Nada pendente para confirmar.\n\n👉 Próximo passo: nenhum.');
  });
});

describe('Webhook — CANCEL intent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;
    (sendWhatsApp as any).mockResolvedValue(undefined);
    (prisma.auditLog.create as any).mockResolvedValue({});
  });

  it('cancels the communication and does not send WhatsApp on cancel', async () => {
    (prisma.communication.findUnique as any).mockResolvedValue({
      id: 'comm-uuid-001',
      provider: 'WHATSAPP',
      status: 'AWAITING_APPROVAL',
      to: '5511988880000',
      body: 'olá tudo bem',
      metadata: { contactName: 'assistente' },
    });
    (prisma.communication.update as any).mockResolvedValue({});

    await webhookPost('/cancelar comm-uuid-001');

    const sentToContact = (sendWhatsApp as any).mock.calls.some(
      ([to]: [string]) => to === '5511988880000'
    );
    expect(sentToContact).toBe(false);
    expect(prisma.communication.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'comm-uuid-001' },
        data: expect.objectContaining({ status: 'CANCELLED' }),
      })
    );
    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('cancelada');
  });
});

describe('Webhook — EMAIL intent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;
  });

  it('should call getEmailSummary when intent is EMAIL', async () => {
    (getEmailSummary as any).mockResolvedValue({
      outlook: { important: [], total: 0 },
      gmail: { important: [], total: 0 },
    });

    await webhookPost('/email');

    expect(getEmailSummary).toHaveBeenCalledTimes(1);
  });

  it('omite a linha do Outlook quando o Outlook Mail está desligado', async () => {
    (getEmailSummary as any).mockResolvedValue({
      outlook: { important: [], total: 0, disabled: true },
      gmail: { important: [{ id: 'g1' }], total: 3 },
    });

    await webhookPost('/email');

    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).not.toContain('Outlook');
    expect(sentText).toContain('Gmail: 1 importante(s) / 3 total');
  });

  it('should send formatted WhatsApp message with email counts', async () => {
    (getEmailSummary as any).mockResolvedValue({
      outlook: { important: [{ id: 'e1' }], total: 8 },
      gmail: { important: [{ id: 'g1' }, { id: 'g2' }], total: 5 },
    });

    await webhookPost('/email');

    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('Outlook');
    expect(sentText).toContain('8');
    expect(sentText).toContain('Gmail');
    expect(sentText).toContain('5');
  });

  it('should return 200 even when getEmailSummary throws', async () => {
    (getEmailSummary as any).mockRejectedValue(new Error('OAuth not configured'));

    const res = await webhookPost('/email');

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it('should send fallback message when getEmailSummary returns null or throws', async () => {
    (getEmailSummary as any).mockRejectedValue(new Error('OAuth not configured'));

    await webhookPost('/email');

    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('e-mails');
  });
});

describe('Webhook — CREATE_EVENT', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;
    (sendWhatsApp as any).mockResolvedValue(undefined);
    (prisma.userProfile.findFirst as any).mockResolvedValue(baseProfile);
  });

  it('retorna mensagem acionável quando OAuth do Outlook não está configurado', async () => {
    (getToken as any).mockResolvedValue(null);
    (classifyIntent as any).mockResolvedValue({ intent: 'CREATE_EVENT', title: 'Reunião', date: 'quinta', time: '15:00', duration_min: 60 });

    await webhookPost('marca uma reunião quinta às 15h');

    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('❌');
    expect(sentText.toLowerCase()).toMatch(/calendário|oauth|bootstrap/i);
  });

  it('mostra preview do evento quando OAuth está configurado e LLM retorna CREATE_EVENT', async () => {
    (getToken as any).mockResolvedValue('fake-token');
    (classifyIntent as any).mockResolvedValue({
      intent: 'CREATE_EVENT',
      title: 'Reunião com Linic',
      date: '2026-04-17',
      time: '15:00',
      duration_min: 60,
    });
    (prisma.communication.create as any).mockResolvedValue({ id: 'comm-1' });

    await webhookPost('marca reunião com Linic quinta às 15h');

    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('📅');
    expect(sentText).toContain('Reunião com Linic');
    expect(sentText).toContain('1️⃣');
  });

  it('cria tarefa (fallback) quando LLM não detecta CREATE_EVENT', async () => {
    (getToken as any).mockResolvedValue('fake-token');
    (classifyIntent as any).mockResolvedValue({ intent: 'UNKNOWN' });
    (prisma.task.create as any).mockResolvedValue({ id: 't1', title: 'marca alguma coisa' });

    await webhookPost('marca alguma coisa');

    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('✅ Tarefa criada: "marca alguma coisa"');
  });
});

describe('Webhook — INTRODUCE_SELF', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;
    (sendWhatsApp as any).mockResolvedValue(undefined);
    (prisma.communication.create as any).mockResolvedValue({ id: 'comm-intro-001' });
    (prisma.auditLog.create as any).mockResolvedValue({});
  });

  it('retorna erro quando o contato não é encontrado', async () => {
    (classifyIntent as any).mockResolvedValue({
      intent: 'INTRODUCE_SELF',
      contact_name: 'Inexistente',
    });
    (findByName as any).mockResolvedValue(null);
    (findByAlias as any).mockResolvedValue(null);

    await webhookPost('se apresenta pro Inexistente');

    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('❌ Contato "Inexistente" não encontrado');
  });

  it('cria draft e retorna preview ternário quando contato existe', async () => {
    const contact = { id: 'c1', name: 'João', phone: '5511988887777', owner_alias: 'Rafael', aliases: [] };
    (classifyIntent as any).mockResolvedValue({
      intent: 'INTRODUCE_SELF',
      contact_name: 'João',
      context: 'McKinsey',
    });
    (findByName as any).mockResolvedValue(contact);
    (generateIntroduction as any).mockResolvedValue('Olá João, sou o Elvis assistente do Rafael da McKinsey.');

    await webhookPost('se apresenta pro João, diz que somos da McKinsey');

    expect(generateIntroduction).toHaveBeenCalledWith('João', 'McKinsey', 'Rafael');
    expect(prisma.communication.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          to: '5511988887777',
          body: 'Olá João, sou o Elvis assistente do Rafael da McKinsey.',
          status: 'AWAITING_APPROVAL',
        }),
      })
    );

    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('Apresentação para João');
    expect(sentText).toContain('Olá João, sou o Elvis assistente do Rafael da McKinsey.');
    expect(sentText).toContain('1️⃣ Confirmar');
  });
});

describe('Webhook — LIST_COMMANDS / DESCRIBE_COMMAND', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;
    (sendWhatsApp as any).mockResolvedValue(undefined);
    (findByName as any).mockResolvedValue(null);
    (findByAlias as any).mockResolvedValue(null);
  });

  it('retorna lista de comandos formatada com usage (AC1)', async () => {
    await webhookPost('/comandos');

    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('🗂️ Comandos disponíveis:');
    expect(sentText).toContain('/adiar <id> <data> — Adia');
    expect(sentText).toContain('/done <id> — Marca');
    expect(sentText).toContain('/hoje — Resumo');
    expect(sentText).toContain('💡 Use /<comando> desc');
  });

  it('retorna descrição de um comando existente (AC2)', async () => {
    await webhookPost('/contatos desc');

    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('/contatos — Lista todos os contatos');
  });

  it('retorna erro para comando não reconhecido em desc (AC4)', async () => {
    await webhookPost('/naoexiste desc');

    const sentText: string = (sendWhatsApp as any).mock.calls[0][1];
    expect(sentText).toContain('❌ Comando não reconhecido');
  });
});
