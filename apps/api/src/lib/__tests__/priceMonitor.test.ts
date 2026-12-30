import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../prisma', () => ({
  default: {
    priceWatchItem: { findMany: vi.fn(), count: vi.fn(), create: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
    auditLog: { create: vi.fn() },
  },
}));
vi.mock('../redis', () => ({
  default: {
    set: vi.fn().mockResolvedValue('OK'),
    del: vi.fn().mockResolvedValue(1),
    incr: vi.fn().mockResolvedValue(1),
    expire: vi.fn(),
  },
}));
vi.mock('../nanoclawClient', () => ({ sendWhatsApp: vi.fn().mockResolvedValue({ ok: true }) }));
vi.mock('../llmUsage', () => ({
  MONITOR_CONVERSATION_PREFIX: 'monitor:',
  recordUsage: vi.fn(),
  getMonitorCostSummary: vi.fn(),
  getCostSummary: vi.fn(),
  monthlyBudgetUsd: () => 50,
  monitorMonthlyBudgetUsd: () => 10,
  isQuietHours: vi.fn().mockReturnValue(false),
  usd: (v: number) => `US$ ${v.toFixed(2).replace('.', ',')}`,
}));

import prisma from '../prisma';
import redis from '../redis';
import { sendWhatsApp } from '../nanoclawClient';
import { recordUsage, getMonitorCostSummary, getCostSummary, isQuietHours } from '../llmUsage';
import {
  normalizeUrl,
  fetchedUrls,
  isNews,
  checkItem,
  runPriceMonitor,
  scheduledPriceMonitor,
  setMonitorClientFactory,
  addWatchItem,
  MAX_ACTIVE_ITEMS,
  type WatchItem,
} from '../priceMonitor';

const NOW = new Date('2026-12-30T11:42:00Z'); // 08:42 em São Paulo
const PAGE = 'https://www.loja.com.br/produto/perfume-x';

const item = (over: Partial<WatchItem> = {}): WatchItem => ({
  id: 'item-0001-aaaa',
  name: 'Perfume X 90ml',
  target_brl: 250,
  notes: null,
  last_best_price_brl: null,
  last_best_store: null,
  last_checked_at: null,
  last_alert_price_brl: null,
  last_alert_at: null,
  ...over,
});

const report = (over: Record<string, unknown> = {}) => ({
  encontrou_oferta: true,
  preco_brl: 229.9,
  loja: 'Loja Boa',
  vendedor: null,
  url: PAGE,
  disponivel: true,
  versao: null,
  observacao: 'preço lido na página',
  lojas_nao_abertas: ['Amazon'],
  ...over,
});

const fetchBlock = (url: string) => ({
  type: 'web_fetch_tool_result',
  tool_use_id: 'srv_1',
  content: { type: 'web_fetch_result', url, retrieved_at: null, content: { type: 'document' } },
});

function response(stop: string, content: unknown[]) {
  return {
    model: 'claude-sonnet-5-6',
    stop_reason: stop,
    usage: { input_tokens: 1000, output_tokens: 100, server_tool_use: { web_search_requests: 2, web_fetch_requests: 1 } },
    content,
    container: null,
  };
}

function fakeClient(...responses: unknown[]) {
  const create = vi.fn();
  for (const r of responses) create.mockResolvedValueOnce(r);
  return { client: { beta: { messages: { create } } } as any, create };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.ANTHROPIC_API_KEY = 'test-key';
  process.env.OWNER_PHONE = '551199999999';
  delete process.env.PRICE_MONITOR_MAX_RUN_USD;
  (redis.set as any).mockResolvedValue('OK');
  (isQuietHours as any).mockReturnValue(false);
  (recordUsage as any).mockResolvedValue(0.05);
  (getMonitorCostSummary as any).mockResolvedValue({ todayUsd: 0, monthUsd: 1, monthSearches: 0, runs: 0, budgetUsd: 10 });
  (getCostSummary as any).mockResolvedValue({ todayUsd: 0, monthUsd: 5, conversations: 0, budgetUsd: 50, percentOfBudget: 10 });
  setMonitorClientFactory(null);
});

describe('conferência das URLs', () => {
  it('normaliza só https, sem fragmento e sem barra final', () => {
    expect(normalizeUrl('https://a.com.br/p/#x')).toBe('https://a.com.br/p');
    expect(normalizeUrl('http://a.com.br/p')).toBeNull();
    expect(normalizeUrl('não é url')).toBeNull();
  });

  it('pega só as páginas abertas com web_fetch', () => {
    const urls = fetchedUrls([
      fetchBlock(PAGE),
      { type: 'web_fetch_tool_result', content: { type: 'web_fetch_tool_result_error', error_code: 'url_not_accessible' } },
      { type: 'web_search_tool_result', content: [{ type: 'web_search_result', url: 'https://outra.com.br/x' }] },
    ] as any);
    expect(urls).toEqual([PAGE]);
  });
});

describe('isNews', () => {
  const offer = report() as any;
  it('avisa até 10% acima do alvo, disponível, nunca avisado', () => {
    expect(isNews(item(), offer)).toBe(true);
    expect(isNews(item({ target_brl: 209 }), offer)).toBe(true); // 229,90 <= 229,90
    expect(isNews(item({ target_brl: 200 }), offer)).toBe(false);
  });
  it('não avisa esgotado, sem link ou o mesmo preço de novo', () => {
    expect(isNews(item(), { ...offer, disponivel: false })).toBe(false);
    expect(isNews(item(), { ...offer, url: null })).toBe(false);
    expect(isNews(item({ last_alert_price_brl: 229.9 }), offer)).toBe(false);
    expect(isNews(item({ last_alert_price_brl: 240 }), offer)).toBe(true);
  });
});

describe('checkItem', () => {
  it('continua após pause_turn e aceita o preço da página aberta com web_fetch', async () => {
    const { client, create } = fakeClient(
      response('pause_turn', [fetchBlock(PAGE)]),
      response('end_turn', [{ type: 'text', text: JSON.stringify(report()) }])
    );
    const check = await checkItem(client, item(), 'run-1', NOW);
    expect(create).toHaveBeenCalledTimes(2);
    expect(check.error).toBeNull();
    expect(check.offer?.preco_brl).toBe(229.9);
    expect(check.news).toBe(true);
    expect(check.costUsd).toBeCloseTo(0.1);
    expect((recordUsage as any).mock.calls[0][0].conversationId).toBe('monitor:run-1');

    const params = create.mock.calls[0][0];
    expect(params.tools.map((t: any) => t.type)).toEqual(['web_search_20260318', 'web_fetch_20260318']);
    expect(params.tools.every((t: any) => t.max_uses > 0)).toBe(true);
    expect(params.output_config.format.type).toBe('json_schema');
    // O segundo pedido manda a resposta pausada de volta, sem mensagem nova do usuário.
    expect(create.mock.calls[1][0].messages.at(-1).role).toBe('assistant');
  });

  it('preço cuja página não foi aberta nesta checagem não vale e não gera aviso', async () => {
    const { client } = fakeClient(response('end_turn', [{ type: 'text', text: JSON.stringify(report()) }]));
    const check = await checkItem(client, item(), 'run-1', NOW);
    expect(check.offer).toBeNull();
    expect(check.news).toBe(false);
    expect(check.report?.preco_brl).toBe(229.9);
  });

  it('erro da API vira erro do item, sem lançar', async () => {
    const create = vi.fn().mockRejectedValue(Object.assign(new Error('boom'), { status: 529 }));
    const check = await checkItem({ beta: { messages: { create } } } as any, item(), 'run-1', NOW);
    expect(check.error).toContain('529');
    expect(check.news).toBe(false);
  });

  it('resposta fora do formato vira erro', async () => {
    const { client } = fakeClient(response('end_turn', [{ type: 'text', text: 'não é json' }]));
    expect((await checkItem(client, item(), 'r', NOW)).error).toBe('resposta fora do formato');
  });
});

describe('runPriceMonitor: tetos de custo', () => {
  it('lista vazia não chama a API', async () => {
    (prisma.priceWatchItem.findMany as any).mockResolvedValue([]);
    const factory = vi.fn();
    setMonitorClientFactory(factory);
    expect((await runPriceMonitor(NOW)).status).toBe('empty');
    expect(factory).not.toHaveBeenCalled();
  });

  it('para no teto mensal do monitor', async () => {
    (prisma.priceWatchItem.findMany as any).mockResolvedValue([item()]);
    (getMonitorCostSummary as any).mockResolvedValue({ todayUsd: 0, monthUsd: 10, monthSearches: 0, runs: 0, budgetUsd: 10 });
    const factory = vi.fn();
    setMonitorClientFactory(factory);
    const r = await runPriceMonitor(NOW);
    expect(r.status).toBe('monitor_budget');
    expect(factory).not.toHaveBeenCalled();
  });

  it('para se o gasto total do mês passou de 90% do teto geral', async () => {
    (prisma.priceWatchItem.findMany as any).mockResolvedValue([item()]);
    (getCostSummary as any).mockResolvedValue({ todayUsd: 0, monthUsd: 45, conversations: 0, budgetUsd: 50, percentOfBudget: 90 });
    expect((await runPriceMonitor(NOW)).status).toBe('global_budget');
  });

  it('pula os itens que passariam do teto por execução', async () => {
    process.env.PRICE_MONITOR_MAX_RUN_USD = '0.08';
    (prisma.priceWatchItem.findMany as any).mockResolvedValue([item(), item({ id: 'item-2', name: 'Camiseta' })]);
    const { client } = fakeClient(
      response('pause_turn', [fetchBlock(PAGE)]),
      response('end_turn', [{ type: 'text', text: JSON.stringify(report()) }])
    );
    setMonitorClientFactory(() => client);
    const r = await runPriceMonitor(NOW);
    expect(r.status).toBe('ok');
    expect(r.checks).toHaveLength(1);
    expect(r.skipped.map((i) => i.name)).toEqual(['Camiseta']);
    expect(r.runCostUsd).toBeCloseTo(0.1);
    expect(prisma.auditLog.create).toHaveBeenCalled();
    expect(redis.del).toHaveBeenCalledWith('monitor:running');
  });

  it('não roda duas checagens ao mesmo tempo', async () => {
    (prisma.priceWatchItem.findMany as any).mockResolvedValue([item()]);
    (redis.set as any).mockResolvedValue(null);
    expect((await runPriceMonitor(NOW)).status).toBe('busy');
  });
});

describe('scheduledPriceMonitor', () => {
  it('avisa o dono só com novidade, com o custo, e marca o preço avisado', async () => {
    (prisma.priceWatchItem.findMany as any).mockResolvedValue([item()]);
    const { client } = fakeClient(
      response('end_turn', [fetchBlock(PAGE), { type: 'text', text: JSON.stringify(report()) }])
    );
    setMonitorClientFactory(() => client);
    await scheduledPriceMonitor(NOW);
    expect(sendWhatsApp).toHaveBeenCalledTimes(1);
    const text = (sendWhatsApp as any).mock.calls[0][1] as string;
    expect(text).toContain('Entendi');
    expect(text).toContain('R$ 229,90 em Loja Boa');
    expect(text).toContain(PAGE);
    expect(text).toContain('Esta checagem custou US$ 0,05');
    expect(text).toContain('Eu não compro nada');
    expect(prisma.priceWatchItem.update).toHaveBeenCalledWith({
      where: { id: 'item-0001-aaaa' },
      data: { last_alert_at: NOW, last_alert_price_brl: 229.9 },
    });
  });

  it('sem novidade não manda nada', async () => {
    (prisma.priceWatchItem.findMany as any).mockResolvedValue([item({ target_brl: 100 })]);
    const { client } = fakeClient(
      response('end_turn', [fetchBlock(PAGE), { type: 'text', text: JSON.stringify(report()) }])
    );
    setMonitorClientFactory(() => client);
    await scheduledPriceMonitor(NOW);
    expect(sendWhatsApp).not.toHaveBeenCalled();
  });

  it('avisa uma vez quando o monitor bate o teto do mês', async () => {
    (prisma.priceWatchItem.findMany as any).mockResolvedValue([item()]);
    (getMonitorCostSummary as any).mockResolvedValue({ todayUsd: 0, monthUsd: 10, monthSearches: 0, runs: 0, budgetUsd: 10 });
    await scheduledPriceMonitor(NOW);
    expect(sendWhatsApp).toHaveBeenCalledTimes(1);
    expect((sendWhatsApp as any).mock.calls[0][1]).toContain('teto do mês');
    expect(redis.set).toHaveBeenCalledWith('monitor:budget-hit:2026-12', '1', 'EX', expect.any(Number), 'NX');
  });

  it('avisa ao passar de 80% do teto do monitor', async () => {
    (prisma.priceWatchItem.findMany as any).mockResolvedValue([item({ target_brl: 100 })]);
    (getMonitorCostSummary as any).mockResolvedValue({ todayUsd: 0, monthUsd: 7.98, monthSearches: 0, runs: 0, budgetUsd: 10 });
    const { client } = fakeClient(
      response('end_turn', [fetchBlock(PAGE), { type: 'text', text: JSON.stringify(report()) }])
    );
    setMonitorClientFactory(() => client);
    await scheduledPriceMonitor(NOW);
    expect(sendWhatsApp).toHaveBeenCalledTimes(1);
    expect((sendWhatsApp as any).mock.calls[0][1]).toContain('80% do teto');
  });
});

describe('addWatchItem', () => {
  it(`recusa passar de ${MAX_ACTIVE_ITEMS} itens ativos`, async () => {
    (prisma.priceWatchItem.count as any).mockResolvedValue(MAX_ACTIVE_ITEMS);
    const r = await addWatchItem({ nome: 'x', alvo_brl: 1, observacoes: null });
    expect(r.ok).toBe(false);
    expect(prisma.priceWatchItem.create).not.toHaveBeenCalled();
  });
});
