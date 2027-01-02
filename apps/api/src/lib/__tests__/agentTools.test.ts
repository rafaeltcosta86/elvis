import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fsp } from 'fs';
import os from 'os';
import path from 'path';

vi.mock('../prisma', () => ({
  default: {
    task: { findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
    reminder: { create: vi.fn() },
    priceWatchItem: { findMany: vi.fn(), count: vi.fn(), create: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
    emailWatch: { findMany: vi.fn().mockResolvedValue([]), count: vi.fn(), create: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
    communication: { create: vi.fn() },
    auditLog: { create: vi.fn(), update: vi.fn(), delete: vi.fn(), deleteMany: vi.fn(), updateMany: vi.fn() },
  },
}));
vi.mock('../redis', () => ({ default: { set: vi.fn().mockResolvedValue('OK'), get: vi.fn(), del: vi.fn() } }));
vi.mock('../contactService', () => ({
  findByAlias: vi.fn(),
  findByName: vi.fn(),
  addAlias: vi.fn(),
  createContact: vi.fn(),
  setOwnerAlias: vi.fn(),
  updateContact: vi.fn(),
  listContacts: vi.fn(),
}));
vi.mock('../oauthService', () => ({ getToken: vi.fn() }));
vi.mock('../emailService', () => ({ getEmailSummary: vi.fn() }));
vi.mock('../calendarService', () => ({ getTodayEvents: vi.fn(), getWeekEvents: vi.fn() }));
vi.mock('../nanoclawClient', () => ({ sendWhatsApp: vi.fn() }));

import prisma from '../prisma';
import redis from '../redis';
import { findByName, findByAlias, createContact } from '../contactService';
import { getToken } from '../oauthService';
import { sendWhatsApp } from '../nanoclawClient';
import { AGENT_TOOLS, executeTool, type ToolContext } from '../agentTools';

const OWNER = '551199999999';
const newCtx = (ownerMessage = ''): ToolContext => ({ senderId: OWNER, ownerMessage, proposal: null });

beforeEach(() => {
  vi.clearAllMocks();
  (redis.set as any).mockResolvedValue('OK');
  (findByName as any).mockResolvedValue(null);
  (findByAlias as any).mockResolvedValue(null);
});

describe('definição das ferramentas', () => {
  it('AC6: lista fixa, sem nenhuma ferramenta que confirme, cancele, envie ou apague direto', () => {
    expect(AGENT_TOOLS.map((t) => t.name)).toMatchInlineSnapshot(`
      [
        "listar_tarefas",
        "resumo_do_dia",
        "ver_agenda",
        "resumo_emails",
        "listar_contatos",
        "buscar_contato",
        "criar_tarefa",
        "concluir_tarefa",
        "adiar_tarefa",
        "criar_contato",
        "editar_contato",
        "registrar_atalho",
        "definir_como_me_chama",
        "propor_mensagem_whatsapp",
        "propor_evento_agenda",
        "propor_apagar_contato",
        "buscar_no_cofre",
        "ler_nota",
        "anotar_no_cofre",
        "delegar_ao_duet",
        "vigiar_produto",
        "vigiar_emails",
        "listar_monitor",
        "parar_de_vigiar",
      ]
    `);
    for (const t of AGENT_TOOLS) {
      expect(t.name).not.toMatch(/confirm|cancel|aprov|enviar|send|^apagar|delet/i);
    }
    const destructive = AGENT_TOOLS.filter((t) => /apagar|mensagem|evento/.test(t.name)).map((t) => t.name);
    expect(destructive.every((n) => n.startsWith('propor_'))).toBe(true);
  });

  it('nenhum campo combina "type" em lista com enum ou const (o Sonnet 5.6 devolve 400)', () => {
    for (const t of AGENT_TOOLS) {
      const props = ((t.input_schema as any).properties ?? {}) as Record<string, any>;
      for (const [name, prop] of Object.entries(props)) {
        if (Array.isArray(prop.type)) {
          expect({ tool: t.name, field: name, enum: prop.enum, const: prop.const }).toEqual({
            tool: t.name,
            field: name,
            enum: undefined,
            const: undefined,
          });
        }
        expect(prop).not.toHaveProperty('nullable');
      }
    }
  });

  it('todas são strict, com additionalProperties false e todos os campos obrigatórios', () => {
    for (const t of AGENT_TOOLS) {
      expect(t.strict).toBe(true);
      const schema = t.input_schema as any;
      expect(schema.additionalProperties).toBe(false);
      expect([...schema.required].sort()).toEqual(Object.keys(schema.properties ?? {}).sort());
    }
  });
});

describe('escritas internas', () => {
  it('AC2/AC7: criar_tarefa com lembrete cria Task, Reminder e audit_log do agente', async () => {
    (prisma.task.create as any).mockResolvedValue({ id: 't1', title: 'Pagar o IPTU' });
    const when = new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString();

    const out = await executeTool(
      'criar_tarefa',
      { titulo: 'Pagar o IPTU', descricao: null, prioridade: null, prazo: null, lembrete_em: when },
      newCtx()
    );

    expect(out.isError).toBe(false);
    expect(prisma.task.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ title: 'Pagar o IPTU', category: 'outros', priority: 'MEDIUM' }),
    });
    expect(prisma.reminder.create).toHaveBeenCalledWith({
      data: { task_id: 't1', remind_at: new Date(when), channel: 'whatsapp', status: 'SCHEDULED' },
    });
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ actor: 'elvis-agent', action: 'task.created', entity_type: 'Task', entity_id: 't1' }),
    });
  });

  it('criar_tarefa recusa lembrete no passado sem criar nada', async () => {
    const out = await executeTool(
      'criar_tarefa',
      { titulo: 'x', descricao: null, prioridade: null, prazo: null, lembrete_em: '2020-01-01T09:00:00-03:00' },
      newCtx()
    );
    expect(out.isError).toBe(true);
    expect(prisma.task.create).not.toHaveBeenCalled();
  });

  it('prazo YYYY-MM-DD vira o início do dia em São Paulo', async () => {
    (prisma.task.create as any).mockResolvedValue({ id: 't2', title: 'x' });
    await executeTool('criar_tarefa', { titulo: 'x', descricao: null, prioridade: 'HIGH', prazo: '2027-01-08', lembrete_em: null }, newCtx());
    const data = (prisma.task.create as any).mock.calls[0][0].data;
    expect(data.due_at.toISOString()).toBe('2027-01-08T03:00:00.000Z');
    expect(data.priority).toBe('HIGH');
    expect(prisma.reminder.create).not.toHaveBeenCalled();
  });

  it('AC7: concluir_tarefa grava audit_log e só faz INSERT nele', async () => {
    (prisma.task.findUnique as any).mockResolvedValue({ id: 't1', title: 'IPTU' });
    const out = await executeTool('concluir_tarefa', { id: 't1' }, newCtx());
    expect(out.isError).toBe(false);
    expect(prisma.task.update).toHaveBeenCalledWith({ where: { id: 't1' }, data: { status: 'DONE' } });
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ actor: 'elvis-agent', action: 'task.done' }),
    });
    expect(prisma.auditLog.update).not.toHaveBeenCalled();
    expect(prisma.auditLog.delete).not.toHaveBeenCalled();
    expect(prisma.auditLog.deleteMany).not.toHaveBeenCalled();
    expect(prisma.auditLog.updateMany).not.toHaveBeenCalled();
  });

  it('criar_contato cria o atalho /nome e grava audit_log', async () => {
    (createContact as any).mockResolvedValue({ id: 'c1', name: 'Ana Paula' });
    const out = await executeTool('criar_contato', { nome: 'Ana Paula', telefone: '5541999990000', como_me_chama: null }, newCtx());
    expect(out.isError).toBe(false);
    expect(createContact).toHaveBeenCalledWith('Ana Paula', '5541999990000', ['/anapaula'], undefined);
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ actor: 'elvis-agent', action: 'contact.created' }),
    });
  });

  it('argumentos inválidos viram erro para o modelo, sem executar', async () => {
    const out = await executeTool('criar_contato', { nome: 'Ana', telefone: '+55 41 9999', como_me_chama: null }, newCtx());
    expect(out.isError).toBe(true);
    expect(out.content).toContain('telefone');
    expect(createContact).not.toHaveBeenCalled();
  });

  it('ferramenta desconhecida vira erro', async () => {
    const out = await executeTool('enviar_whatsapp', { para: 'x' }, newCtx());
    expect(out.isError).toBe(true);
  });
});

describe('propostas', () => {
  const ana = { id: 'c-ana', name: 'Ana', phone: '5541999990001', aliases: ['/ana'], owner_alias: 'Rafael' };

  it('AC3/AC7: propor_mensagem_whatsapp cria Communication aguardando aprovação e não envia', async () => {
    (findByName as any).mockResolvedValue(ana);
    (prisma.communication.create as any).mockResolvedValue({ id: 'comm-1', body: 'o Rafael chega às 18h' });
    const ctx = newCtx();

    const out = await executeTool('propor_mensagem_whatsapp', { contato: 'Ana', mensagem: 'o Rafael chega às 18h' }, ctx);

    expect(out.isError).toBe(false);
    const data = (prisma.communication.create as any).mock.calls[0][0].data;
    expect(data).toMatchObject({ provider: 'WHATSAPP', type: 'DRAFT', to: ana.phone, status: 'AWAITING_APPROVAL' });
    expect(data.metadata).toEqual({ contactName: 'Ana', sender_id: OWNER, source: 'agent' });
    expect(data.metadata.kind).toBeUndefined();
    expect(redis.set).toHaveBeenCalledWith(`pending:${OWNER}`, 'comm-1', 'EX', 600);
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ actor: 'elvis-agent', action: 'whatsapp.draft.agent', entity_id: 'comm-1' }),
    });
    expect(sendWhatsApp).not.toHaveBeenCalled();
    expect(ctx.proposal?.preview).toBe('📋 Vou mandar para *Ana*:\n"o Rafael chega às 18h"\n\n1️⃣ Confirmar  |  2️⃣ Cancelar');
  });

  it('AC5: a segunda proposta na mesma mensagem volta erro e não cria nada', async () => {
    (findByName as any).mockResolvedValue(ana);
    (getToken as any).mockResolvedValue('token');
    (prisma.communication.create as any).mockResolvedValue({ id: 'comm-1', body: 'oi' });
    const ctx = newCtx();

    await executeTool('propor_mensagem_whatsapp', { contato: 'Ana', mensagem: 'oi' }, ctx);
    const second = await executeTool('propor_evento_agenda', { titulo: 'Café', data: '2027-01-08', hora: '15:00', duracao_min: 60 }, ctx);

    expect(second.isError).toBe(true);
    expect(second.content).toContain('Já existe uma ação aguardando confirmação');
    expect(prisma.communication.create).toHaveBeenCalledTimes(1);
  });

  it('propor_evento_agenda usa o mesmo formato do CONFIRM atual (kind CREATE_EVENT)', async () => {
    (getToken as any).mockResolvedValue('token');
    (prisma.communication.create as any).mockResolvedValue({ id: 'comm-ev' });
    const ctx = newCtx();
    const out = await executeTool('propor_evento_agenda', { titulo: 'Reunião com Ana', data: '2027-01-07', hora: '16:00', duracao_min: 30 }, ctx);
    expect(out.isError).toBe(false);
    expect((prisma.communication.create as any).mock.calls[0][0].data.metadata).toEqual({
      kind: 'CREATE_EVENT',
      title: 'Reunião com Ana',
      start: '2027-01-07T16:00:00',
      duration_min: 30,
      sender_id: OWNER,
      source: 'agent',
    });
    expect(ctx.proposal?.preview).toContain('2027-01-07 às 16:00 (30min)');
  });

  it('propor_evento_agenda sem OAuth do Outlook volta erro acionável', async () => {
    (getToken as any).mockResolvedValue(null);
    const out = await executeTool('propor_evento_agenda', { titulo: 'x', data: '2027-01-07', hora: '16:00', duracao_min: 30 }, newCtx());
    expect(out.isError).toBe(true);
    expect(out.content).toContain('OAuth');
    expect(prisma.communication.create).not.toHaveBeenCalled();
  });

  it('propor_apagar_contato prepara DELETE_CONTACT sem apagar', async () => {
    (findByName as any).mockResolvedValue(ana);
    (prisma.communication.create as any).mockResolvedValue({ id: 'comm-del' });
    const ctx = newCtx();
    await executeTool('propor_apagar_contato', { contato: 'Ana' }, ctx);
    expect((prisma.communication.create as any).mock.calls[0][0].data.metadata).toMatchObject({
      kind: 'DELETE_CONTACT',
      contactId: 'c-ana',
    });
    expect(ctx.proposal?.preview).toContain('Confirmar deleção');
  });

  it('contato inexistente volta erro e não cria proposta', async () => {
    const out = await executeTool('propor_mensagem_whatsapp', { contato: 'Zé', mensagem: 'oi' }, newCtx());
    expect(out.isError).toBe(true);
    expect(prisma.communication.create).not.toHaveBeenCalled();
  });
});

describe('cofre do Obsidian (issue #115)', () => {
  // Cofre falso em pasta temporária; nenhum conteúdo real.
  let root: string;

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cofre-tools-'));
    await fsp.mkdir(path.join(root, 'Mckinsey', 'Clientes'), { recursive: true });
    await fsp.writeFile(path.join(root, 'Mckinsey', 'Clientes', 'x.md'), 'Projeto Kiwi segredo');
    await fsp.writeFile(path.join(root, 'README.md'), 'Projeto Kiwi: convenções do cofre');
    process.env.VAULT_PATH = root;
  });

  afterEach(async () => {
    await fsp.rm(root, { recursive: true, force: true });
    delete process.env.VAULT_PATH;
  });

  it('AC3: buscar_no_cofre devolve trechos e o audit_log registra vault.search sem o conteúdo', async () => {
    const out = await executeTool('buscar_no_cofre', { termos: 'kiwi' }, newCtx());
    expect(out.isError).toBe(false);
    const data = JSON.parse(out.content);
    expect(data.resultados.map((r: any) => r.caminho)).toEqual(['README.md']);
    const audit = (prisma.auditLog.create as any).mock.calls[0][0].data;
    expect(audit).toMatchObject({ actor: 'elvis-agent', action: 'vault.search' });
    expect(audit.summary).not.toMatch(/kiwi|convenções/i);
  });

  it('AC2: ler_nota fora da regra volta como erro de ferramenta, sem abrir o arquivo', async () => {
    const out = await executeTool('ler_nota', { caminho: 'Mckinsey/Clientes/x.md' }, newCtx());
    expect(out.isError).toBe(true);
    expect(out.content).not.toContain('segredo');
  });

  it('AC4: anotar_no_cofre só com palavras da mensagem do dono', async () => {
    const owner = 'anota que eu não marco nada antes das 10h';
    const ok1 = await executeTool('anotar_no_cofre', { texto: 'não marcar nada antes das 10h' }, newCtx(owner));
    expect(ok1.isError).toBe(false);
    expect((prisma.auditLog.create as any).mock.calls.at(-1)[0].data.action).toBe('vault.note_added');
    const refused = await executeTool('anotar_no_cofre', { texto: 'ligar para o gerente do banco' }, newCtx(owner));
    expect(refused).toMatchObject({ isError: true });
    expect(refused.content).toMatch(/palavras dele/);
  });

  it('AC5: delegar_ao_duet cria a fila, grava duet.delegated e diz o prazo esperado', async () => {
    const owner = 'passa pro Claude Duet: comparar planos de celular com 5G';
    const out = await executeTool(
      'delegar_ao_duet',
      { titulo: 'Planos de celular 5G', pedido: 'comparar planos de celular com 5G', contexto: null, prazo: null },
      newCtx(owner)
    );
    expect(out.isError).toBe(false);
    expect(JSON.parse(out.content)).toMatchObject({ status: 'na_fila', resultado_esperado: expect.stringContaining('~1 hora') });
    expect((prisma.auditLog.create as any).mock.calls.at(-1)[0].data.action).toBe('duet.delegated');
    expect(sendWhatsApp).not.toHaveBeenCalled();
  });

  it('AC7: sem cofre, a ferramenta devolve a mensagem acionável e não lança', async () => {
    delete process.env.VAULT_PATH;
    const out = await executeTool('buscar_no_cofre', { termos: 'kiwi' }, newCtx());
    expect(out).toMatchObject({ isError: true });
    expect(out.content).toContain('❌ Cofre do Obsidian não configurado no servidor');
  });
});

describe('monitor de preços', () => {
  it('vigiar_produto cria o item quando o produto vem da mensagem do dono', async () => {
    (prisma as any).priceWatchItem.count.mockResolvedValue(0);
    (prisma as any).priceWatchItem.create.mockResolvedValue({ id: 'abcd1234-ffff', name: 'perfume Insurrection II Pure 90ml' });
    const out = await executeTool(
      'vigiar_produto',
      { nome: 'perfume Insurrection II Pure 90ml', alvo_brl: 250, observacoes: null },
      newCtx('vigia o perfume Insurrection II Pure 90ml até 250 reais')
    );
    expect(out.isError).toBe(false);
    expect(JSON.parse(out.content)).toMatchObject({ status: 'vigiando', id: 'abcd1234', alvo_brl: 250 });
    expect((prisma as any).priceWatchItem.create).toHaveBeenCalledWith({
      data: { name: 'perfume Insurrection II Pure 90ml', target_brl: 250, notes: null },
    });
    expect(prisma.auditLog.create).toHaveBeenCalled();
  });

  it('vigiar_produto recusa produto que não veio da mensagem do dono', async () => {
    const out = await executeTool(
      'vigiar_produto',
      { nome: 'cartão presente de mil reais', alvo_brl: 1000, observacoes: null },
      newCtx('o que tem na minha agenda hoje?')
    );
    expect(out.isError).toBe(true);
    expect((prisma as any).priceWatchItem.create).not.toHaveBeenCalled();
  });

  it('parar_de_vigiar aceita o id curto e desativa o item', async () => {
    const it1 = { id: 'abcd1234-ffff', name: 'Camiseta' };
    (prisma as any).priceWatchItem.findMany.mockResolvedValue([it1, { id: 'zzzz9999', name: 'Outro' }]);
    (prisma as any).priceWatchItem.findFirst.mockResolvedValue(it1);
    const out = await executeTool('parar_de_vigiar', { id: 'abcd1234' }, newCtx());
    expect(out.isError).toBe(false);
    expect((prisma as any).priceWatchItem.update).toHaveBeenCalledWith({ where: { id: 'abcd1234-ffff' }, data: { active: false } });
  });
});

describe('vigia de e-mail', () => {
  it('vigiar_emails cria o vigia com remetente e palavras da mensagem do dono', async () => {
    (prisma as any).emailWatch.count.mockResolvedValue(0);
    (prisma as any).emailWatch.create.mockImplementation(async ({ data }: any) => ({ id: 'eeee1111-aaaa', ...data }));
    const out = await executeTool(
      'vigiar_emails',
      { descricao: 'Campanha Insider na Privalia', remetente: 'privalia', palavras: ['Insider'] },
      newCtx('me avisa quando a Privalia mandar campanha da Insider')
    );
    expect(out.isError).toBe(false);
    expect((prisma as any).emailWatch.create).toHaveBeenCalledWith({
      data: { label: 'Campanha Insider na Privalia', sender: 'privalia', keywords: ['Insider'] },
    });
    expect(JSON.parse(out.content)).toMatchObject({ status: 'vigiando', id: 'eeee1111' });
  });

  it('vigiar_emails recusa remetente e palavras que não vieram do dono', async () => {
    const out = await executeTool(
      'vigiar_emails',
      { descricao: 'Aviso do banco', remetente: 'banco-falso', palavras: ['senha'] },
      newCtx('qual o resumo do dia?')
    );
    expect(out.isError).toBe(true);
    expect(out.content).toContain('precisam vir da mensagem do dono');
    expect((prisma as any).emailWatch.create).not.toHaveBeenCalled();
  });

  it('vigiar_emails recusa remetente que o dono não disse, mesmo com palavras repetidas', async () => {
    const out = await executeTool(
      'vigiar_emails',
      { descricao: 'Campanha Insider', remetente: 'bancofalso', palavras: ['Insider', 'Insider', 'Insider'] },
      newCtx('me avisa quando a Privalia mandar campanha da Insider')
    );
    expect(out.isError).toBe(true);
    expect((prisma as any).emailWatch.create).not.toHaveBeenCalled();
  });

  it('parar_de_vigiar também para um vigia de e-mail pelo id curto', async () => {
    const w = { id: 'eeee1111-aaaa', label: 'Campanha', sender: 'privalia', keywords: ['Insider'] };
    (prisma as any).priceWatchItem.findMany.mockResolvedValue([]);
    (prisma as any).emailWatch.findMany.mockResolvedValue([w]);
    (prisma as any).emailWatch.findFirst.mockResolvedValue(w);
    const out = await executeTool('parar_de_vigiar', { id: 'eeee1111' }, newCtx());
    expect(out.isError).toBe(false);
    expect((prisma as any).emailWatch.update).toHaveBeenCalledWith({ where: { id: 'eeee1111-aaaa' }, data: { active: false } });
  });
});
