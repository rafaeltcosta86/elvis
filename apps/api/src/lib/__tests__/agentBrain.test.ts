import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const store = new Map<string, string>();
vi.mock('../redis', () => ({
  default: {
    get: vi.fn(async (k: string) => store.get(k) ?? null),
    set: vi.fn(async (k: string, v: string) => {
      store.set(k, v);
      return 'OK';
    }),
    del: vi.fn(async (k: string) => (store.delete(k) ? 1 : 0)),
  },
}));
vi.mock('../prisma', () => ({
  default: {
    task: { findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
    reminder: { create: vi.fn() },
    communication: { create: vi.fn() },
    auditLog: { create: vi.fn() },
  },
}));
vi.mock('../contactService', () => ({
  findByAlias: vi.fn().mockResolvedValue(null),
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
vi.mock('../llmUsage', () => ({ recordUsage: vi.fn().mockResolvedValue(0), maybeWarnBudget: vi.fn() }));

import prisma from '../prisma';
import { findByName } from '../contactService';
import { sendWhatsApp } from '../nanoclawClient';
import { recordUsage, maybeWarnBudget } from '../llmUsage';
import Anthropic from '@anthropic-ai/sdk';
import { runAgent, setAnthropicClientFactory, AgentUnavailableError, MAX_ITERATIONS, describeAnthropicError } from '../agentBrain';

const OWNER = '551199999999';
const NOW = new Date('2026-12-26T15:00:00Z');
const usage = { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };

function response(stop_reason: string, content: any[]) {
  return { id: 'msg', type: 'message', role: 'assistant', model: 'claude-sonnet-5-6', stop_reason, content, usage };
}
const text = (t: string) => ({ type: 'text', text: t });
const toolUse = (id: string, name: string, input: unknown) => ({ type: 'tool_use', id, name, input });

let create: ReturnType<typeof vi.fn>;

function requests(): any[] {
  return create.mock.calls.map((c) => JSON.parse(JSON.stringify(c[0])));
}

beforeEach(() => {
  vi.clearAllMocks();
  store.clear();
  process.env.ANTHROPIC_API_KEY = 'sk-test-nao-real';
  delete process.env.LLM_MODEL;
  delete process.env.LLM_EFFORT;
  create = vi.fn();
  setAnthropicClientFactory(() => ({ beta: { messages: { create } } }) as any);
});

afterEach(() => {
  setAnthropicClientFactory(null);
  delete process.env.ANTHROPIC_API_KEY;
});

describe('runAgent — laço', () => {
  it('AC2: roda criar_tarefa uma vez, devolve o resultado com o tool_use_id certo e responde o texto final', async () => {
    (prisma.task.create as any).mockResolvedValue({ id: 't1', title: 'Pagar o IPTU' });
    create
      .mockResolvedValueOnce(
        response('tool_use', [
          toolUse('toolu_1', 'criar_tarefa', {
            titulo: 'Pagar o IPTU',
            descricao: null,
            prioridade: null,
            prazo: null,
            lembrete_em: '2099-01-01T09:00:00-03:00',
          }),
        ])
      )
      .mockResolvedValueOnce(response('end_turn', [text('Entendi: IPTU. Fiz: tarefa com lembrete. Próximo passo: te aviso.')]));

    const reply = await runAgent(OWNER, 'lembra de pagar o IPTU sexta às 9h', NOW);

    expect(reply).toBe('Entendi: IPTU. Fiz: tarefa com lembrete. Próximo passo: te aviso.');
    expect(prisma.task.create).toHaveBeenCalledTimes(1);
    expect(prisma.reminder.create).toHaveBeenCalledTimes(1);
    const second = requests()[1];
    const toolResults = second.messages[second.messages.length - 1];
    expect(toolResults.role).toBe('user');
    expect(toolResults.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu_1', is_error: false });
    expect(recordUsage).toHaveBeenCalledTimes(2);
    expect(maybeWarnBudget).toHaveBeenCalledWith(OWNER, NOW);
  });

  it('resposta com bloco thinking antes do tool_use: roda a ferramenta e devolve o bloco intacto na ida seguinte', async () => {
    (prisma.task.findMany as any).mockResolvedValue([]);
    const thinking = { type: 'thinking', thinking: '', signature: 'sig-xyz' };
    const firstContent = [thinking, toolUse('toolu_t', 'listar_tarefas', {})];
    create
      .mockResolvedValueOnce(response('tool_use', firstContent))
      .mockResolvedValueOnce(response('end_turn', [{ type: 'thinking', thinking: '', signature: 'sig-2' }, text('Você não tem tarefas.')]));

    const reply = await runAgent(OWNER, 'o que tenho pra fazer?', NOW);

    expect(reply).toBe('Você não tem tarefas.');
    const second = requests()[1];
    expect(second.messages[1]).toEqual({ role: 'assistant', content: firstContent });
    expect(second.messages[2].content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu_t' });
  });

  it('parâmetros da chamada: Sonnet 5.6, fallback do servidor, esforço low, sem thinking, temperature nem tool_choice', async () => {
    create.mockResolvedValueOnce(response('end_turn', [text('ok')]));
    await runAgent(OWNER, 'oi', NOW);
    const req = requests()[0];
    expect(req.model).toBe('claude-sonnet-5-6');
    expect(req.max_tokens).toBe(16000);
    expect(req.betas).toEqual(['server-side-fallback-2026-07-01']);
    expect(req.fallbacks).toBe('default');
    expect(req.output_config).toEqual({ effort: 'low' });
    expect(req).not.toHaveProperty('thinking');
    expect(req).not.toHaveProperty('temperature');
    expect(req).not.toHaveProperty('tool_choice');
    expect(req.messages[0].content).toContain('[Agora: sábado, 26/12/2026 às 12:00 (-03:00), fuso de São Paulo]');
  });

  it('LLM_EFFORT e LLM_MODEL são configuráveis; valor de esforço inválido volta a low', async () => {
    process.env.LLM_EFFORT = 'medium';
    process.env.LLM_MODEL = 'claude-sonnet-5-5';
    create.mockResolvedValue(response('end_turn', [text('ok')]));
    await runAgent(OWNER, 'oi', NOW);
    process.env.LLM_EFFORT = 'turbo';
    await runAgent(OWNER, 'oi', NOW);
    expect(requests()[0].output_config.effort).toBe('medium');
    expect(requests()[0].model).toBe('claude-sonnet-5-5');
    expect(requests()[1].output_config.effort).toBe('low');
  });

  it('AC4: com proposta, a resposta termina com a prévia montada pelo código, não pelo modelo', async () => {
    (findByName as any).mockResolvedValue({ id: 'c', name: 'Ana', phone: '5541999990001', aliases: ['/ana'] });
    (prisma.communication.create as any).mockImplementation(async ({ data }: any) => ({ id: 'comm-1', ...data }));
    create
      .mockResolvedValueOnce(
        response('tool_use', [toolUse('toolu_1', 'propor_mensagem_whatsapp', { contato: 'Ana', mensagem: 'o Rafael chega às 18h' })])
      )
      .mockResolvedValueOnce(response('end_turn', [text('Entendi: aviso para a Ana. Enviei!')]));

    const reply = await runAgent(OWNER, 'avisa a Ana que chego às 18h', NOW);

    expect(reply.endsWith('📋 Vou mandar para *Ana*:\n"o Rafael chega às 18h"\n\n1️⃣ Confirmar  |  2️⃣ Cancelar')).toBe(true);
    expect(sendWhatsApp).not.toHaveBeenCalled();
  });

  it('AC11: para na 6ª ida, sem rodar as ferramentas dela, e diz que não concluiu', async () => {
    (prisma.task.findMany as any).mockResolvedValue([]);
    create.mockImplementation(async () => response('tool_use', [toolUse(`toolu_${Math.random()}`, 'listar_tarefas', {})]));

    const reply = await runAgent(OWNER, 'faz um monte de coisa', NOW);

    expect(create).toHaveBeenCalledTimes(MAX_ITERATIONS);
    expect(prisma.task.findMany).toHaveBeenCalledTimes(MAX_ITERATIONS - 1);
    expect(reply).toContain('parei antes de concluir');
    // O histórico salvo não termina com tool_use sem resposta
    const saved = JSON.parse(store.get(`llm:conv:${OWNER}`)!);
    expect(saved.messages[saved.messages.length - 1].role).toBe('user');
  });

  it.each([
    ['refusal', 'checagem automática de segurança'],
    ['max_tokens', 'grande demais'],
    ['schema_enforcement_failed', 'não executei nada'],
  ])('AC11: em %s responde com a mensagem certa e não roda ferramentas', async (stop, expected) => {
    create.mockResolvedValueOnce(response(stop, [toolUse('toolu_x', 'criar_tarefa', { titulo: 'x' })]));
    const reply = await runAgent(OWNER, 'faz algo', NOW);
    expect(reply).toContain(expected);
    expect(prisma.task.create).not.toHaveBeenCalled();
    const saved = JSON.parse(store.get(`llm:conv:${OWNER}`)!);
    expect(JSON.stringify(saved)).not.toContain('toolu_x');
  });
});

describe('runAgent — indisponível (AC12)', () => {
  it('sem ANTHROPIC_API_KEY lança AgentUnavailableError sem chamar a API', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    await expect(runAgent(OWNER, 'oi', NOW)).rejects.toBeInstanceOf(AgentUnavailableError);
    expect(create).not.toHaveBeenCalled();
  });

  it('erro da API (401, 429, 5xx, teto) antes de qualquer ação lança AgentUnavailableError e não grava o turno', async () => {
    create.mockRejectedValueOnce(Object.assign(new Error('429 rate limited'), { status: 429 }));
    await expect(runAgent(OWNER, 'oi', NOW)).rejects.toBeInstanceOf(AgentUnavailableError);
    expect(store.has(`llm:conv:${OWNER}`)).toBe(false);
  });

  it('erro da API depois de uma escrita não cai no modo simples (evita duplicar a ação)', async () => {
    (prisma.task.create as any).mockResolvedValue({ id: 't1', title: 'x' });
    create
      .mockResolvedValueOnce(
        response('tool_use', [toolUse('toolu_1', 'criar_tarefa', { titulo: 'x', descricao: null, prioridade: null, prazo: null, lembrete_em: null })])
      )
      .mockRejectedValueOnce(Object.assign(new Error('500'), { status: 500 }));
    const reply = await runAgent(OWNER, 'cria x', NOW);
    expect(reply).toContain('fiz uma parte');
  });
});

describe('runAgent — conversa e cache', () => {
  it('AC13: a segunda mensagem leva a primeira troca inteira, sem edição, na mesma conversa', async () => {
    const firstContent = [{ type: 'thinking', thinking: '', signature: 'sig-abc' }, text('Qual o título?')];
    create.mockResolvedValueOnce(response('end_turn', firstContent)).mockResolvedValueOnce(response('end_turn', [text('ok')]));

    await runAgent(OWNER, 'marca reunião com a Ana quinta 15h', NOW);
    const convId = JSON.parse(store.get(`llm:conv:${OWNER}`)!).id;
    await runAgent(OWNER, 'na verdade às 16h', new Date(NOW.getTime() + 5 * 60 * 1000));

    const [first, second] = requests();
    expect(second.messages.slice(0, 2)).toEqual([first.messages[0], { role: 'assistant', content: firstContent }]);
    expect(second.messages[2].content).toContain('na verdade às 16h');
    expect(JSON.parse(store.get(`llm:conv:${OWNER}`)!).id).toBe(convId);
    expect((recordUsage as any).mock.calls.every((c: any[]) => c[0].conversationId === convId)).toBe(true);
  });

  it('AC13: a conversa expira em 30 minutos (TTL no Redis)', async () => {
    const redis = (await import('../redis')).default;
    create.mockResolvedValueOnce(response('end_turn', [text('ok')]));
    await runAgent(OWNER, 'oi', NOW);
    expect(redis.set).toHaveBeenCalledWith(`llm:conv:${OWNER}`, expect.any(String), 'EX', 1800);
  });

  it('AC13: sem conversa guardada (expirou), abre uma nova', async () => {
    create.mockResolvedValue(response('end_turn', [text('ok')]));
    await runAgent(OWNER, 'oi', NOW);
    const firstId = JSON.parse(store.get(`llm:conv:${OWNER}`)!).id;
    store.clear(); // simula a expiração
    await runAgent(OWNER, 'oi de novo', NOW);
    expect(JSON.parse(store.get(`llm:conv:${OWNER}`)!).id).not.toBe(firstId);
    expect(requests()[1].messages).toHaveLength(1);
  });

  it('AC14: system e tools idênticos byte a byte entre chamadas, com cache_control no bloco fixo', async () => {
    create.mockResolvedValue(response('end_turn', [text('ok')]));
    await runAgent(OWNER, 'oi', NOW);
    await runAgent(OWNER, 'tudo bem?', new Date(NOW.getTime() + 3 * 3600 * 1000));
    const [a, b] = requests();
    expect(JSON.stringify(b.system)).toBe(JSON.stringify(a.system));
    expect(JSON.stringify(b.tools)).toBe(JSON.stringify(a.tools));
    expect(a.system[0].cache_control).toEqual({ type: 'ephemeral' });
    expect(JSON.stringify(a.system)).not.toMatch(/\d{2}\/\d{2}\/\d{4}|\d{4}-\d{2}-\d{2}/);
  });
});

describe('log do erro da API', () => {
  const apiError = () =>
    Anthropic.APIError.generate(
      400,
      { type: 'error', error: { type: 'invalid_request_error', message: 'tools.0.input_schema: bad schema' } },
      undefined,
      new Headers({ 'request-id': 'req_123' })
    );

  it('resume status, tipo, mensagem e id da requisição', () => {
    expect(describeAnthropicError(apiError())).toMatchObject({
      status: 400,
      type: 'invalid_request_error',
      message: 'tools.0.input_schema: bad schema',
      request_id: 'req_123',
    });
  });

  it('erro de conexão traz a causa (ex.: DNS) sem status', () => {
    const err = new Anthropic.APIConnectionError({
      cause: Object.assign(new Error('getaddrinfo ENOTFOUND api.anthropic.com'), { code: 'ENOTFOUND' }),
    });
    expect(describeAnthropicError(err)).toMatchObject({ status: null, cause: 'ENOTFOUND' });
  });

  it('nunca deixa uma chave aparecer no resumo', () => {
    const err = Anthropic.APIError.generate(
      401,
      { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key sk-ant-api03-abcDEF_123' } },
      undefined,
      new Headers()
    );
    expect(JSON.stringify(describeAnthropicError(err))).not.toContain('sk-ant-api03');
  });

  it('runAgent registra o motivo no log e no erro, sem a chave', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    create.mockRejectedValueOnce(apiError());

    const promise = runAgent(OWNER, 'oi', NOW);
    await expect(promise).rejects.toBeInstanceOf(AgentUnavailableError);
    await expect(runAgent(OWNER, 'oi', NOW).catch((e) => e.message)).resolves.toBeDefined();

    const logged = spy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('"status":400');
    expect(logged).toContain('invalid_request_error');
    expect(logged).not.toContain('sk-test-nao-real');
    spy.mockRestore();
  });

  it('a mensagem do AgentUnavailableError traz status e tipo', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    create.mockRejectedValueOnce(apiError());
    await expect(runAgent(OWNER, 'oi', NOW)).rejects.toThrow('chamada à API da Anthropic falhou (400 invalid_request_error)');
  });
});
