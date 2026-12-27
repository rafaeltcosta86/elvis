import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import express from 'express';

vi.mock('../../lib/prisma', () => ({
  default: {
    task: { findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
    userProfile: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    auditLog: { create: vi.fn() },
    communication: { create: vi.fn(), findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn(), findFirst: vi.fn() },
    reminder: { create: vi.fn(), update: vi.fn() },
  },
}));
vi.mock('../../lib/nanoclawClient', () => ({ sendWhatsApp: vi.fn() }));
vi.mock('../../lib/emailService', () => ({ getEmailSummary: vi.fn() }));
vi.mock('../../lib/contactService', () => ({
  findByAlias: vi.fn(),
  findByName: vi.fn(),
  addAlias: vi.fn(),
  listContacts: vi.fn(),
  updateContact: vi.fn(),
  deleteContact: vi.fn(),
  createContact: vi.fn(),
}));
vi.mock('../../lib/llmService', () => ({
  classifyIntent: vi.fn(),
  suggestAction: vi.fn(),
  normalizeAudioCommand: vi.fn(),
  extractReminder: vi.fn(),
  generateIntroduction: vi.fn(),
}));
vi.mock('../../lib/whisperService', () => ({ transcribeAudio: vi.fn() }));
vi.mock('../../lib/oauthService', () => ({ getToken: vi.fn() }));
vi.mock('../../lib/redis', () => ({ default: { set: vi.fn(), get: vi.fn(), del: vi.fn() } }));
vi.mock('../../lib/llmUsage', () => ({ formatCostReport: vi.fn() }));
vi.mock('../../lib/agentBrain', () => ({
  runAgent: vi.fn(),
  isAgentBrainEnabled: () => process.env.ELVIS_BRAIN === 'agent',
}));

import webhookRouter from '../webhook';
import prisma from '../../lib/prisma';
import redis from '../../lib/redis';
import { sendWhatsApp } from '../../lib/nanoclawClient';
import { getEmailSummary } from '../../lib/emailService';
import { findByAlias, listContacts } from '../../lib/contactService';
import { classifyIntent, extractReminder, normalizeAudioCommand, suggestAction } from '../../lib/llmService';
import { transcribeAudio } from '../../lib/whisperService';
import { formatCostReport } from '../../lib/llmUsage';
import { runAgent } from '../../lib/agentBrain';

const OWNER = '551199999999';
const SECRET = 'test-secret';
process.env.OWNER_PHONE = OWNER;
process.env.WEBHOOK_SECRET = SECRET;
process.env.BAILEYS_WEBHOOK_SECRET = SECRET;

const app = express();
app.use(express.json());
app.use('/', webhookRouter);

function post(text: string) {
  return request(app)
    .post('/webhook/nanoclaw')
    .set('Authorization', `Bearer ${SECRET}`)
    .send({ sender_id: OWNER, message_text: text });
}

function lastSent(): string {
  const calls = (sendWhatsApp as any).mock.calls;
  return calls[calls.length - 1][1];
}

const NOTICE = '⚠️ Cérebro novo indisponível agora; usei o modo simples.';

function setupMocks() {
  vi.clearAllMocks();
  (sendWhatsApp as any).mockResolvedValue({ ok: true });
  (prisma.communication.updateMany as any).mockResolvedValue({ count: 1 });
  (prisma.task.findMany as any).mockResolvedValue([{ id: 't1', title: 'Pagar luz', status: 'PENDING', priority: 'URGENT', due_at: null }]);
  (prisma.task.findUnique as any).mockResolvedValue({ id: 't1', title: 'Pagar luz' });
  (prisma.task.update as any).mockResolvedValue({});
  (prisma.task.create as any).mockImplementation(async ({ data }: any) => ({ id: 't9', ...data }));
  (prisma.userProfile.findFirst as any).mockResolvedValue({ id: 'p1', proactivity_level: 3 });
  (prisma.userProfile.update as any).mockResolvedValue({});
  (prisma.communication.findUnique as any).mockResolvedValue({
    id: 'comm-1',
    status: 'AWAITING_APPROVAL',
    to: '5541999990001',
    body: 'oi',
    metadata: { contactName: 'Ana', sender_id: OWNER },
  });
  (prisma.communication.create as any).mockResolvedValue({ id: 'comm-2' });
  (redis.get as any).mockImplementation(async (k: string) => (k === `pending:${OWNER}` ? 'comm-1' : null));
  (redis.set as any).mockResolvedValue('OK');
  (getEmailSummary as any).mockResolvedValue({ outlook: { important: [], total: 0, disabled: true }, gmail: { important: [], total: 3 } });
  (listContacts as any).mockResolvedValue([{ name: 'Ana', aliases: ['/ana'] }]);
  (findByAlias as any).mockImplementation(async (a: string) =>
    a === '/linic' ? { id: 'c-l', name: 'Linic', phone: '5511988880000', aliases: ['/linic'] } : null
  );
  (formatCostReport as any).mockResolvedValue('💰 Entendi: gasto. Hoje: US$ 0,10');
  (classifyIntent as any).mockResolvedValue({ intent: 'UNKNOWN' });
  (extractReminder as any).mockResolvedValue(null);
  (runAgent as any).mockResolvedValue('resposta do Claude');
}

afterEach(() => {
  delete process.env.ELVIS_BRAIN;
});

describe('ELVIS_BRAIN=agent — comandos fixos (AC1)', () => {
  const FIXED = [
    '/hoje',
    '/tarefas',
    '/contatos',
    '/comandos',
    '/hoje desc',
    '/done t1',
    '/adiar t1 tomorrow',
    '/email',
    '/mais-proativo',
    '/menos-proativo',
    '/corrigir',
    '/custo',
    '/status',
    '1',
    '2',
    '/linic oi',
  ];

  it.each(FIXED)('"%s" não chama o modelo e responde igual ao modo atual', async (cmd) => {
    setupMocks();
    await post(cmd);
    const legacyReply = lastSent();

    setupMocks();
    process.env.ELVIS_BRAIN = 'agent';
    await post(cmd);

    expect(runAgent).not.toHaveBeenCalled();
    expect(classifyIntent).not.toHaveBeenCalled();
    expect(lastSent()).toBe(legacyReply);
  });
});

describe('ELVIS_BRAIN=agent — texto livre (AC2)', () => {
  beforeEach(() => {
    setupMocks();
    process.env.ELVIS_BRAIN = 'agent';
  });

  it('texto livre vai para o laço e a resposta dele vai ao dono, sem o Groq', async () => {
    await post('lembra de pagar o IPTU sexta às 9h');
    expect(runAgent).toHaveBeenCalledWith(OWNER, 'lembra de pagar o IPTU sexta às 9h');
    expect(classifyIntent).not.toHaveBeenCalled();
    expect(prisma.task.create).not.toHaveBeenCalled();
    expect(lastSent()).toBe('resposta do Claude');
  });

  it('atalho desconhecido (/xyz texto) também vai para o laço', async () => {
    await post('/xyz compra pão');
    expect(runAgent).toHaveBeenCalledWith(OWNER, '/xyz compra pão');
    expect(prisma.task.create).not.toHaveBeenCalled();
  });

  it('AC12: laço indisponível cai no Groq e a resposta ganha a linha de aviso', async () => {
    (runAgent as any).mockRejectedValue(new Error('sem chave'));
    await post('compra pão');
    expect(classifyIntent).toHaveBeenCalledWith('compra pão');
    expect(lastSent()).toContain('✅ Tarefa criada: "compra pão"');
    expect(lastSent().endsWith(NOTICE)).toBe(true);
  });

  it('AC12: atalho desconhecido com laço indisponível vira tarefa, com aviso', async () => {
    (runAgent as any).mockRejectedValue(new Error('429'));
    await post('/xyz compra pão');
    expect(prisma.task.create).toHaveBeenCalled();
    expect(lastSent().endsWith(NOTICE)).toBe(true);
  });
});

describe('modo legado (AC16)', () => {
  it('sem ELVIS_BRAIN, texto livre segue no Groq e não chama o laço', async () => {
    setupMocks();
    await post('compra pão');
    expect(runAgent).not.toHaveBeenCalled();
    expect(classifyIntent).toHaveBeenCalled();
    expect(lastSent()).not.toContain(NOTICE);
  });
});

describe('/custo (AC9)', () => {
  it('responde o relatório de custo sem chamar o modelo', async () => {
    setupMocks();
    await post('/custo');
    expect(formatCostReport).toHaveBeenCalled();
    expect(lastSent()).toBe('💰 Entendi: gasto. Hoje: US$ 0,10');
  });

  it('/custo aparece em /comandos', async () => {
    setupMocks();
    await post('/comandos');
    expect(lastSent()).toContain('/custo');
  });
});

describe('áudio (AC15)', () => {
  function audio(fields: Record<string, string>) {
    const req = request(app).post('/webhook/baileys-audio').set('Authorization', `Bearer ${SECRET}`);
    req.attach('audio', Buffer.from('fake'), { filename: 'a.ogg', contentType: 'audio/ogg' });
    Object.entries(fields).forEach(([k, v]) => req.field(k, v));
    return req;
  }

  beforeEach(() => {
    setupMocks();
    (redis.get as any).mockResolvedValue(null);
    (transcribeAudio as any).mockResolvedValue('avisa a Ana que eu chego às 18h');
  });

  it('áudio do dono vai direto ao laço, sem normalizeAudioCommand', async () => {
    process.env.ELVIS_BRAIN = 'agent';
    await audio({ sender_id: OWNER, is_forwarded: 'false' });
    expect(normalizeAudioCommand).not.toHaveBeenCalled();
    expect(runAgent).toHaveBeenCalledWith(OWNER, 'avisa a Ana que eu chego às 18h');
    expect(lastSent()).toBe('🎙️ Entendi: "avisa a Ana que eu chego às 18h"\n\nresposta do Claude');
  });

  it('áudio encaminhado continua no fluxo suggestAction', async () => {
    process.env.ELVIS_BRAIN = 'agent';
    (suggestAction as any).mockResolvedValue({ action: 'criar tarefa', title: 'Ligar para a Ana' });
    await audio({ sender_id: OWNER, is_forwarded: 'true' });
    expect(suggestAction).toHaveBeenCalled();
    expect(runAgent).not.toHaveBeenCalled();
  });

  it('modo legado: áudio do dono continua passando por normalizeAudioCommand', async () => {
    (normalizeAudioCommand as any).mockResolvedValue('avisa a Ana que o Rafael chega às 18h');
    await audio({ sender_id: OWNER, is_forwarded: 'false' });
    expect(normalizeAudioCommand).toHaveBeenCalled();
    expect(runAgent).not.toHaveBeenCalled();
  });
});
